import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
function validRepository(repository) {
  if (typeof repository !== 'string' || !repositoryPattern.test(repository)) return false;
  const [owner, name] = repository.split('/');
  if (owner === '.' || owner === '..' || name === '.' || name === '..') return false;
  return repository.toLowerCase() !== 'disrush/xianyu-hunter';
}
export function isNewerVersion(candidate, current) {
  if (!versionPattern.test(candidate) || !versionPattern.test(current)) return false;
  const left = candidate.split('.').map(Number), right = current.split('.').map(Number);
  for (let index = 0; index < 3; index++) if (left[index] !== right[index]) return left[index] > right[index];
  return false;
}
export function inMonitoringWindow(at = new Date()) {
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
  return time >= '07:00' && time < '08:00';
}
function within(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}
function trustedDownload(url) {
  const parsed = new URL(url);
  return parsed.protocol === 'https:' && !parsed.username && !parsed.password
    && (['github.com', 'api.github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(parsed.hostname));
}
async function get(url, { json = false, limit = 1024 * 1024, fetchImpl = fetch } = {}) {
  for (let redirect = 0; redirect < 6; redirect++) {
    if (!trustedDownload(url)) throw new Error('更新地址必须属于 GitHub 官方 HTTPS 下载域名');
    const response = await fetchImpl(url, { redirect: 'manual', headers: { 'User-Agent': 'XianyuMonitor-Updater', Accept: json ? 'application/vnd.github+json' : 'application/octet-stream' }, signal: AbortSignal.timeout(120_000) });
    if ([301,302,303,307,308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error('更新重定向缺少目标地址');
      url = new URL(location, url).href;
      continue;
    }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`GitHub 更新请求失败：HTTP ${response.status}`); }
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > limit) { await response.body?.cancel(); throw new Error('更新文件超过允许大小'); }
    const chunks = []; let size = 0;
    for await (const chunk of response.body) { size += chunk.length; if (size > limit) throw new Error('更新文件超过允许大小'); chunks.push(chunk); }
    const bytes = Buffer.concat(chunks);
    return json ? JSON.parse(bytes.toString('utf8')) : bytes;
  }
  throw new Error('更新下载重定向过多');
}
async function downloadArchive(url, filename, fetchImpl) {
  const limit = 2 * 1024 * 1024 * 1024;
  for (let redirect = 0; redirect < 6; redirect++) {
    if (!trustedDownload(url)) throw new Error('更新地址必须属于 GitHub 官方 HTTPS 下载域名');
    const response = await fetchImpl(url, { redirect: 'manual', headers: { 'User-Agent': 'XianyuMonitor-Updater' }, signal: AbortSignal.timeout(10 * 60_000) });
    if ([301,302,303,307,308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error('更新重定向缺少目标地址');
      url = new URL(location, url).href;
      continue;
    }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`GitHub 更新下载失败：HTTP ${response.status}`); }
    if (Number(response.headers.get('content-length') || 0) > limit) { await response.body?.cancel(); throw new Error('更新包超过 2 GB'); }
    const hash = createHash('sha256');
    let size = 0;
    const descriptor = fs.openSync(filename, 'wx');
    try {
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > limit) throw new Error('更新包超过 2 GB');
        hash.update(chunk);
        fs.writeSync(descriptor, chunk);
      }
      fs.fsyncSync(descriptor);
    } finally { fs.closeSync(descriptor); }
    return hash.digest('hex');
  }
  throw new Error('更新下载重定向过多');
}
export class UpdateManager {
  constructor({ dataDir, projectDir, currentVersion, repository = '', prepareUpdate, resume, shutdown, port = 3000, fetchImpl = fetch, clock = () => new Date() }) {
    Object.assign(this, { dataDir: path.resolve(dataDir), projectDir: path.resolve(projectDir), currentVersion, repository, prepareUpdate, resume, shutdown, port, fetchImpl, clock });
    this.busy = false;
    this.latest = null;
  }
  status() {
    let lastJob = null;
    try { lastJob = JSON.parse(fs.readFileSync(path.join(this.dataDir, 'updates', 'last-result.json'), 'utf8').replace(/^\uFEFF/, '')); } catch {}
    return { currentVersion: this.currentVersion, latest: this.latest, busy: this.busy, repository: typeof this.repository === 'function' ? this.repository() : this.repository,
      portable: fs.existsSync(path.join(this.projectDir, '.portable-install.json')), lastJob, blockedWindow: inMonitoringWindow(this.clock()) };
  }
  async check() {
    const repository = typeof this.repository === 'function' ? this.repository() : this.repository;
    if (!validRepository(repository)) throw new Error('请先设置用户自己的 GitHub Release 仓库 owner/repository');
    const release = await get(`https://api.github.com/repos/${repository}/releases/latest`, { json: true, limit: 2 * 1024 * 1024, fetchImpl: this.fetchImpl });
    const version = String(release.tag_name || '').replace(/^v/, '');
    if (!versionPattern.test(version) || release.draft || release.prerelease) throw new Error('仅支持正式 Semantic Versioning Release');
    const name = `XianyuMonitor-v${version}-portable-win-${process.arch}.zip`;
    const asset = release.assets?.find(value => value.name === name);
    const checksum = release.assets?.find(value => value.name === `${name}.sha256`);
    if (!asset || !checksum || !trustedDownload(asset.browser_download_url) || !trustedDownload(checksum.browser_download_url)) throw new Error('Release 缺少匹配本机架构的 portable ZIP 或 SHA256 文件');
    // URLs remain bound to this repository's returned release, never supplied by a client apply request.
    this.latest = { version, available: isNewerVersion(version, this.currentVersion), publishedAt: release.published_at, notes: String(release.body || '').slice(0, 100_000),
      url: release.html_url, assetName: name, assetUrl: asset.browser_download_url, checksumUrl: checksum.browser_download_url };
    return this.status();
  }
  async apply() {
    if (this.busy) throw new Error('已有升级正在进行');
    if (inMonitoringWindow(this.clock())) throw new Error('北京时间 07:00—08:00 禁止升级');
    if (process.platform !== 'win32') throw new Error('自动安装仅支持 Windows portable 部署');
    const markerFile = path.join(this.projectDir, '.portable-install.json');
    if (!fs.existsSync(markerFile)) throw new Error('开发源码目录请通过 Git 更新；自动更新只安装到 portable 目录');
    const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
    if (marker.app !== 'XianyuMonitor' || marker.arch !== process.arch) throw new Error('Portable 安装标识无效');
    if (within(this.projectDir, this.dataDir)) throw new Error('升级前必须把用户数据目录放在程序目录之外');
    if (typeof this.prepareUpdate !== 'function' || typeof this.shutdown !== 'function') throw new Error('升级生命周期未接入');
    this.busy = true;
    let prepared = false;
    try {
      await this.check();
      if (!this.latest.available) throw new Error('当前已经是最新版本');
      const id = randomUUID();
      const jobDir = path.join(this.dataDir, 'updates', id);
      fs.mkdirSync(jobDir, { recursive: true });
      const backup = await this.prepareUpdate();
      prepared = true;
      if (!backup?.databaseBackup || !fs.existsSync(backup.databaseBackup)) throw new Error('升级前数据库备份失败');
      const databaseSnapshot = path.join(jobDir, 'database.sqlite');
      fs.copyFileSync(backup.databaseBackup, databaseSnapshot);
      const configFile = path.join(this.dataDir, 'config.json');
      if (fs.existsSync(configFile)) fs.copyFileSync(configFile, path.join(jobDir, 'config.json'));
      const checksumText = (await get(this.latest.checksumUrl, { limit: 4096, fetchImpl: this.fetchImpl })).toString('utf8');
      const checksum = checksumText.trim().match(/^([a-fA-F0-9]{64})\s+\*?([^\r\n]+)$/);
      if (!checksum || checksum[2] !== this.latest.assetName) throw new Error('SHA256 文件格式或文件名不匹配');
      const archive = path.join(jobDir, this.latest.assetName);
      const digest = await downloadArchive(this.latest.assetUrl, archive, this.fetchImpl);
      if (digest !== checksum[1].toLowerCase()) throw new Error('更新包 SHA256 校验失败');
      const plan = { id, app: 'XianyuMonitor', waitForHandoff: true, parentPid: process.pid, installDir: this.projectDir, dataDir: this.dataDir,
        databaseFile: backup.databaseFile || path.join(this.dataDir, 'database.sqlite'), databaseSnapshot,
        hadConfig: fs.existsSync(configFile), archive, sha256: digest, version: this.latest.version, oldVersion: this.currentVersion,
        port: this.port, arch: process.arch, createdAt: this.clock().toISOString() };
      fs.writeFileSync(path.join(jobDir, 'plan.json'), JSON.stringify(plan, null, 2), { mode: 0o600 });
      const worker = path.join(jobDir, 'apply-update.ps1');
      fs.copyFileSync(path.join(this.projectDir, 'scripts', 'apply-update.ps1'), worker);
      // Start-Process creates a hidden Windows process with usable PowerShell handles.
      // DETACHED_PROCESS can cause Windows PowerShell 5.1 to exit before executing -File.
      const launcher = path.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
      const launchCommand = `$ErrorActionPreference='Stop'
        $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $env:XIANYU_WORKER_SCRIPT + '" -PlanPath "' + $env:XIANYU_WORKER_PLAN + '"'
        (Start-Process -FilePath (Join-Path $PSHOME powershell.exe) -ArgumentList $arguments -WorkingDirectory $PSHOME -WindowStyle Hidden -PassThru).Id`;
      const started = await promisify(execFile)(launcher,['-NoProfile','-NonInteractive','-Command',launchCommand],{
        windowsHide:true, timeout:15000, env:{...process.env, XIANYU_WORKER_SCRIPT:worker, XIANYU_WORKER_PLAN:path.join(jobDir,'plan.json')},
      });
      const workerPid = Number(started.stdout.trim());
      if (!Number.isSafeInteger(workerPid) || workerPid <= 0) throw new Error('升级包准备失败：无法识别更新进程');
      // The original process stays healthy until the worker has verified the ZIP and
      // staged a runnable candidate on the target drive. A corrupt ZIP cannot strand it.
      const resultPath = path.join(jobDir, 'result.json');
      const deadline = Date.now() + 10 * 60_000;
      while (true) {
        let alive = true;
        try { process.kill(workerPid, 0); } catch (error) {
          if (error.code === 'ESRCH') alive = false;
        }
        let state;
        try { state = JSON.parse(fs.readFileSync(resultPath, 'utf8').replace(/^\uFEFF/, '')); } catch {}
        if (state?.status === 'failed' || state?.status === 'recovery_required') throw new Error('升级包准备失败：' + state.message);
        if (!alive) throw new Error('升级包准备失败：更新器已退出，请查看本机更新记录');
        if (state?.status === 'ready') {
          await new Promise(resolve => setTimeout(resolve, 150));
          try { process.kill(workerPid, 0); } catch (error) {
            if (error.code === 'ESRCH') throw new Error('升级包准备失败：更新器已退出，请查看本机更新记录');
          }
          break;
        }
        if (Date.now() >= deadline) throw new Error('解压升级包超时，旧版本仍在运行');
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      fs.writeFileSync(path.join(jobDir, 'handoff'), id, { flag: 'wx' });
      const result = { accepted: true, jobId: id, version: plan.version };
      setTimeout(() => Promise.resolve(this.shutdown()).catch(() => {}), 500).unref();
      return result;
    } catch (error) {
      this.busy = false;
      if (prepared && this.resume) await this.resume();
      throw error;
    }
  }
}
