import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
if (process.platform !== 'win32') throw new Error('Build the Windows portable artifact on Windows.');
const args = process.argv.slice(2);
const includeBrowser = args.includes('--with-browser');
const releaseName = `XianyuMonitor-v${pkg.version}-portable-win-${process.arch}`;
const dist = path.join(root, 'dist');
fs.mkdirSync(dist, { recursive: true });
const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'xianyu-build-'));
const payload = path.join(staging, releaseName);
fs.mkdirSync(payload);
try {
  // Explicit allowlist: runtime credentials, databases, browser profiles, dead legacy files, and Git metadata never enter the artifact.
  const excludedRuntimeFiles = new Set([
    path.join(root, 'lib', 'login.mjs'),
    path.join(root, 'lib', 'search.mjs'),
    path.join(root, 'lib', 'filter.mjs'),
    path.join(root, 'lib', 'task.mjs'),
    path.join(root, 'public', 'index.html'),
    path.join(root, 'public', 'app.js'),
    path.join(root, 'public', 'style.css'),
    path.join(root, 'scripts', 'build-portable.mjs'),
    path.join(root, 'scripts', 'delivery.test.mjs'),
  ]);
  for (const name of ['package.json', 'package-lock.json', 'server.mjs', 'README.md', 'start.bat', 'lib', 'public', 'scripts', 'LICENSE', 'NOTICE']) {
    const source = path.join(root, name);
    if (fs.existsSync(source)) {
      fs.cpSync(source, path.join(payload, name), {
        recursive: true, dereference: false,
        filter: current => !excludedRuntimeFiles.has(path.resolve(current)),
      });
    }
  }
  fs.mkdirSync(path.join(payload, 'docs'));
  for (const name of ['ARCHITECTURE.md','CURRENT-STATE.md','DATA-MIGRATION.md','DEPLOYMENT.md','RISKS.md','SECURITY.md','TESTING.md','TEST-REPORT.md','TROUBLESHOOTING.md','UPDATE.md','REQUIREMENTS.md','WORK-PLAN.md']) {
    fs.copyFileSync(path.join(root, 'docs', name), path.join(payload, 'docs', name));
  }
  if (!fs.existsSync(path.join(root, 'node_modules', 'express', 'package.json'))) throw new Error('Run npm ci before building.');
  fs.cpSync(path.join(root, 'node_modules'), path.join(payload, 'node_modules'), { recursive: true,
    filter: source => !['.cache', '.package-lock.json'].includes(path.basename(source)) });
  fs.mkdirSync(path.join(payload, 'runtime'));
  fs.copyFileSync(process.execPath, path.join(payload, 'runtime', 'node.exe'));
  const installedLicense = path.join(path.dirname(process.execPath), 'LICENSE');
  const downloadedLicense = path.join(staging, 'node-runtime-LICENSE');
  if (!fs.existsSync(installedLicense)) {
    // Windows PowerShell honors the machine's network/proxy settings.
    const download = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; Invoke-WebRequest -UseBasicParsing -Uri $env:XIANYU_LICENSE_URL -OutFile $env:XIANYU_LICENSE_TARGET -TimeoutSec 30"], {
      env: { ...process.env, XIANYU_LICENSE_URL: `https://raw.githubusercontent.com/nodejs/node/v${process.versions.node}/LICENSE`,
        XIANYU_LICENSE_TARGET: downloadedLicense }, stdio:'inherit', windowsHide:true, timeout:45_000,
    });
    if (download.status !== 0) throw new Error('Node runtime license download failed. Check Windows network/proxy settings.');
  }
  const license = fs.readFileSync(fs.existsSync(installedLicense) ? installedLicense : downloadedLicense, 'utf8');
  if (!license.includes('Copyright') || license.length < 1000) throw new Error('Node license text is invalid.');
  fs.writeFileSync(path.join(payload, 'runtime', 'LICENSE'), license);
  fs.writeFileSync(path.join(payload, 'THIRD-PARTY-NOTICES.md'), `# Third-party provenance\n\nBased on https://github.com/Disrush/xianyu-hunter (baseline de268ba). The upstream package declares MIT; the baseline did not contain a complete LICENSE file. Confirm the upstream permission text before public redistribution.\n\nNode.js ${process.version}: see runtime/LICENSE. npm dependencies retain their LICENSE/NOTICE files under node_modules. Chromium, if installed, retains its own license files in browsers.\n`);
  fs.writeFileSync(path.join(payload, '.portable-install.json'), JSON.stringify({ app: 'XianyuMonitor', version: pkg.version, platform: 'win32', arch: process.arch, node: process.version, browsersIncluded: includeBrowser }, null, 2));
  for (const [file, command] of [['stop.bat','stop'],['restart.bat','restart'],['status.bat','status']]) {
    fs.writeFileSync(path.join(payload, file), `@echo off\r\nchcp 65001 >nul\r\nsetlocal\r\npushd "%~dp0"\r\n"%CD%\\runtime\\node.exe" "%CD%\\scripts\\service.mjs" ${command}\r\npause\r\npopd\r\n`);
  }
  fs.writeFileSync(path.join(payload, 'install-startup.bat'), '@echo off\r\nchcp 65001 >nul\r\nsetlocal\r\npushd "%~dp0"\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File "%CD%\\scripts\\install-startup.ps1" -Shortcuts\r\npause\r\npopd\r\n');
  fs.writeFileSync(path.join(payload, 'install-browser.bat'), '@echo off\r\nchcp 65001 >nul\r\nsetlocal\r\npushd "%~dp0"\r\n"%CD%\\runtime\\node.exe" "%CD%\\scripts\\install-browser.mjs"\r\npause\r\npopd\r\n');
  fs.writeFileSync(path.join(payload, 'verify-installed.bat'), '@echo off\r\nchcp 65001 >nul\r\nsetlocal\r\npushd "%~dp0"\r\n"%CD%\\runtime\\node.exe" "%CD%\\scripts\\verify-installed.mjs"\r\npause\r\npopd\r\n');
  // The working tree may use LF even on Windows. Ship batch entry points in cmd.exe's native format.
  for (const folder of [payload, path.join(payload, 'scripts')]) {
    for (const file of fs.readdirSync(folder).filter(name => name.endsWith('.bat'))) {
      const filename = path.join(folder, file);
      fs.writeFileSync(filename, fs.readFileSync(filename, 'utf8').replace(/\r?\n/g, '\r\n'));
    }
  }
  if (includeBrowser) {
    const result = spawnSync(process.execPath, [path.join(payload, 'node_modules', 'playwright', 'cli.js'), 'install', 'chromium'], {
      env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: path.join(payload, 'browsers') }, stdio: 'inherit', windowsHide: true,
    });
    if (result.status !== 0) throw new Error('Chromium installation failed.');
  }
  const archive = path.join(dist, `${releaseName}.zip`);
  if (fs.existsSync(archive) && !args.includes('--replace')) throw new Error(`Artifact already exists: ${archive}. Use --replace to rebuild.`);
  const temporary = path.join(dist, `${releaseName}.${crypto.randomUUID()}.building.zip`);
  try {
    const packed = spawnSync('powershell.exe', ['-NoProfile', '-Command', "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:XIANYU_BUILD_SOURCE,$env:XIANYU_BUILD_ARCHIVE,[IO.Compression.CompressionLevel]::Optimal,$true)"], {
      env: { ...process.env, XIANYU_BUILD_SOURCE: payload, XIANYU_BUILD_ARCHIVE: temporary }, stdio: 'inherit', windowsHide: true,
    });
    if (packed.status !== 0) throw new Error('Archive creation failed.');
    fs.renameSync(temporary, archive);
  } finally { fs.rmSync(temporary, { force: true }); }
  const digest = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  fs.writeFileSync(`${archive}.sha256`, `${digest}  ${path.basename(archive)}\n`);
  console.log(JSON.stringify({ archive, sha256: digest, bytes: fs.statSync(archive).size, runtime: process.version, browsersIncluded: includeBrowser }, null, 2));
} finally {
  const resolved = path.resolve(staging);
  if (resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(resolved).startsWith('xianyu-build-')) fs.rmSync(resolved, { recursive: true, force: true });
}
