import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { UpdateManager, inMonitoringWindow, isNewerVersion } from '../lib/updater.mjs';
const exec = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = (program, args, options = {}) => exec(program, args, { windowsHide: true, timeout: 100_000, maxBuffer: 1024 * 1024, ...options });

test('version and Shanghai update window guards', () => {
  assert.equal(isNewerVersion('1.10.0', '1.9.9'), true);
  assert.equal(isNewerVersion('1.0.0-beta.1', '1.0.0'), false);
  assert.equal(isNewerVersion('1.0.0', '1.0.0'), false);
  assert.equal(inMonitoringWindow(new Date('2026-11-05T23:15:00Z')), true);
  assert.equal(inMonitoringWindow(new Date('2026-11-06T00:00:00Z')), false);
});

test('release lookup validates repository, stable version and paired checksum', async () => {
  const version = '1.2.0';
  const asset = `XianyuMonitor-v${version}-portable-win-${process.arch}.zip`;
  const manager = new UpdateManager({ dataDir: os.tmpdir(), projectDir: root, currentVersion: '1.0.0', repository: 'test-owner/test-repo', fetchImpl: async url => {
    assert.equal(url, 'https://api.github.com/repos/test-owner/test-repo/releases/latest');
    return new Response(JSON.stringify({ tag_name: `v${version}`, body: 'release', assets: [asset,`${asset}.sha256`].map(name => ({ name, browser_download_url: `https://github.com/test-owner/test-repo/releases/download/v${version}/${name}` })) }));
  } });
  assert.equal((await manager.check()).latest.available, true);
  for (const bad of ['Disrush/xianyu-hunter', 'unsafe/../../repo', '../gists', 'owner/..', './repo']) {
    manager.repository = bad;
    await assert.rejects(manager.check(), /自己的/, bad);
  }
  const missingLoc = new UpdateManager({ dataDir: os.tmpdir(), projectDir: root, currentVersion: '1.0.0', repository: 'test-owner/test-repo', fetchImpl: async () => new Response(null, { status: 302 }) });
  await assert.rejects(missingLoc.check(), /重定向缺少目标地址/);
});

test('source checkout refuses in-place automatic upgrade', async () => {
  const manager = new UpdateManager({ dataDir: os.tmpdir(), projectDir: root, currentVersion: '1.0.0', clock: () => new Date('2026-11-05T12:00:00Z') });
  await assert.rejects(manager.apply(), /portable|Windows/);
});

test('portable refuses update when private data is inside application directory', { skip: process.platform !== 'win32' }, async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'xianyu-layout-test-'));
  try {
    fs.writeFileSync(path.join(fixture, '.portable-install.json'), JSON.stringify({ app: 'XianyuMonitor', arch: process.arch }));
    const manager = new UpdateManager({ dataDir: path.join(fixture, 'data'), projectDir: fixture, currentVersion: '1.0.0', clock: () => new Date('2026-11-05T12:00:00Z') });
    await assert.rejects(manager.apply(), /数据目录/);
  } finally { if (path.basename(fixture).startsWith('xianyu-layout-test-')) fs.rmSync(fixture, { recursive: true }); }
});

test('PowerShell installer rejects ZIP traversal before touching the installation', { skip: process.platform !== 'win32', timeout: 30_000 }, async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'xianyu-zipslip-test-'));
  const install = path.join(fixture, 'app'), data = path.join(fixture, 'private-data');
  const id = randomUUID(), job = path.join(data, 'updates', id);
  fs.mkdirSync(install); fs.mkdirSync(job, { recursive: true });
  fs.writeFileSync(path.join(install, '.portable-install.json'), JSON.stringify({ app: 'XianyuMonitor', version: '1.0.0', arch: process.arch }));
  fs.writeFileSync(path.join(install, 'sentinel'), 'original installation');
  fs.writeFileSync(path.join(job, 'database.sqlite'), 'snapshot');
  const archive = path.join(job, 'unsafe.zip');
  try {
    await run('powershell.exe', ['-NoProfile', '-Command', "Add-Type -AssemblyName System.IO.Compression.FileSystem; Add-Type -AssemblyName System.IO.Compression; $z=[IO.Compression.ZipFile]::Open($env:TEST_ARCHIVE,[IO.Compression.ZipArchiveMode]::Create); $e=$z.CreateEntry('../escaped.txt'); $w=New-Object IO.StreamWriter($e.Open()); $w.Write('unsafe'); $w.Dispose(); $z.Dispose()"], { env: { ...process.env, TEST_ARCHIVE: archive } });
    const plan = { id, app: 'XianyuMonitor', parentPid: process.pid, installDir: install, dataDir: data,
      databaseFile: path.join(data, 'database.sqlite'), databaseSnapshot: path.join(job, 'database.sqlite'), hadConfig: false,
      archive, sha256: createHash('sha256').update(fs.readFileSync(archive)).digest('hex'), version: '1.1.0', oldVersion: '1.0.0', port: 3000, arch: process.arch };
    const planFile = path.join(job, 'plan.json'); fs.writeFileSync(planFile, JSON.stringify(plan));
    await assert.rejects(run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'apply-update.ps1'), '-PlanPath', planFile]));
    const result = JSON.parse(fs.readFileSync(path.join(job, 'result.json'), 'utf8').replace(/^\uFEFF/, ''));
    assert.equal(result.status, 'failed');
    assert.match(result.message, /unsafe paths/);
    assert.equal(fs.readFileSync(path.join(install, 'sentinel'), 'utf8'), 'original installation');
    assert.equal(fs.existsSync(path.join(job, 'escaped.txt')), false);
  } finally { if (path.basename(fixture).startsWith('xianyu-zipslip-test-')) fs.rmSync(fixture, { recursive: true, force: true }); }
});

test('checksum mismatch resumes paused work and never launches installer', { skip: process.platform !== 'win32' }, async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'xianyu-checksum-test-'));
  const install = path.join(fixture, 'app'), data = path.join(fixture, 'data');
  fs.mkdirSync(install); fs.mkdirSync(data);
  fs.writeFileSync(path.join(install, '.portable-install.json'), JSON.stringify({ app: 'XianyuMonitor', arch: process.arch }));
  const backup = path.join(data, 'backup.sqlite'); fs.writeFileSync(backup, 'test database backup');
  const asset = `XianyuMonitor-v1.1.0-portable-win-${process.arch}.zip`;
  let pauses = 0, resumes = 0, shutdowns = 0;
  const manager = new UpdateManager({ dataDir: data, projectDir: install, currentVersion: '1.0.0', repository: 'test-owner/test-repo', clock: () => new Date('2026-11-05T12:00:00Z'),
    prepareUpdate: async () => { pauses++; return { databaseBackup: backup }; }, resume: async () => { resumes++; }, shutdown: async () => { shutdowns++; },
    fetchImpl: async url => {
      if (url.includes('/releases/latest')) return new Response(JSON.stringify({ tag_name: 'v1.1.0', assets: [asset,`${asset}.sha256`].map(name => ({ name, browser_download_url: `https://github.com/test-owner/test-repo/releases/download/v1.1.0/${name}` })) }));
      if (url.endsWith('.sha256')) return new Response(`${'0'.repeat(64)}  ${asset}\n`);
      return new Response('tampered content');
    },
  });
  try {
    await assert.rejects(manager.apply(), /SHA256/);
    assert.deepEqual([pauses,resumes,shutdowns,manager.busy], [1,1,0,false]);
  } finally { if (path.basename(fixture).startsWith('xianyu-checksum-test-')) fs.rmSync(fixture, { recursive: true }); }
});

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('valid checksum with invalid ZIP keeps old service alive and resumes paused work', { skip: process.platform !== 'win32', timeout: 30_000 }, async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'xianyu-handoff-test-'));
  const install = path.join(fixture, 'app'), data = path.join(fixture, 'data');
  fs.mkdirSync(path.join(install, 'scripts'), { recursive: true }); fs.mkdirSync(data);
  fs.copyFileSync(path.join(root, 'scripts', 'apply-update.ps1'), path.join(install, 'scripts', 'apply-update.ps1'));
  fs.writeFileSync(path.join(install, '.portable-install.json'), JSON.stringify({app:'XianyuMonitor',version:'1.0.0',arch:process.arch}));
  const backup = path.join(data,'snapshot.sqlite'); fs.writeFileSync(backup,'old local contact database');
  const asset = `XianyuMonitor-v1.1.0-portable-win-${process.arch}.zip`;
  const bad = Buffer.from('valid checksum but not an installable archive');
  let resumes=0, shutdowns=0;
  const manager = new UpdateManager({ dataDir:data,projectDir:install,currentVersion:'1.0.0',repository:'test-owner/test-repo',clock:()=>new Date('2026-11-05T12:00:00Z'),
    prepareUpdate:async()=>({databaseBackup:backup}),resume:async()=>{resumes++;},shutdown:async()=>{shutdowns++;},
    fetchImpl:async url=>{
      if(url.includes('/releases/latest')) return new Response(JSON.stringify({tag_name:'v1.1.0',assets:[asset,`${asset}.sha256`].map(name=>({name,browser_download_url:`https://github.com/test-owner/test-repo/releases/download/v1.1.0/${name}`}))}));
      if(url.endsWith('.sha256')) return new Response(`${createHash('sha256').update(bad).digest('hex')}  ${asset}`);
      return new Response(bad);
    }
  });
  try {
    await assert.rejects(manager.apply(), /准备失败/);
    assert.equal(resumes,1);assert.equal(shutdowns,0);assert.equal(manager.busy,false);
    assert.equal(fs.readFileSync(backup,'utf8'),'old local contact database');
  } finally {
    if (path.dirname(path.resolve(fixture)) === path.resolve(os.tmpdir()) && path.basename(fixture).startsWith('xianyu-handoff-test-')) fs.rmSync(fixture,{recursive:true,force:true,maxRetries:8,retryDelay:250});
  }
});

test('prepareUpdate failure does not call resume; dead worker with ready status does not shut down old service', { skip: process.platform !== 'win32', timeout: 30_000 }, async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'xianyu-deadready-test-'));
  const install = path.join(fixture, 'app'), data = path.join(fixture, 'data');
  fs.mkdirSync(path.join(install, 'scripts'), { recursive: true }); fs.mkdirSync(data);
  fs.writeFileSync(path.join(install, '.portable-install.json'), JSON.stringify({ app: 'XianyuMonitor', version: '1.0.0', arch: process.arch }));
  const asset = `XianyuMonitor-v1.1.0-portable-win-${process.arch}.zip`;
  const payload = Buffer.from('placeholder-bytes');
  const fetchImpl = async url => {
    if (url.includes('/releases/latest')) return new Response(JSON.stringify({ tag_name: 'v1.1.0', assets: [asset, `${asset}.sha256`].map(name => ({ name, browser_download_url: `https://github.com/test-owner/test-repo/releases/download/v1.1.0/${name}` })) }));
    if (url.endsWith('.sha256')) return new Response(`${createHash('sha256').update(payload).digest('hex')}  ${asset}`);
    return new Response(payload);
  };
  try {
    // 1. prepareUpdate throws -> resume must NOT be called.
    let resumes = 0;
    const m1 = new UpdateManager({ dataDir: data, projectDir: install, currentVersion: '1.0.0', repository: 'test-owner/test-repo', clock: () => new Date('2026-11-05T12:00:00Z'),
      prepareUpdate: async () => { throw new Error('busy-before-prepare'); }, resume: () => { resumes++; }, shutdown: () => {}, fetchImpl });
    await assert.rejects(m1.apply(), /busy-before-prepare/);
    assert.deepEqual([resumes, m1.busy], [0, false]);

    // 2. Worker writes status=ready then exits immediately -> apply must reject and NOT call shutdown.
    fs.writeFileSync(path.join(install, 'scripts', 'apply-update.ps1'), `param([string]$PlanPath)\n$jobDir = Split-Path -Parent $PlanPath\n'{"status":"ready"}' | Set-Content -LiteralPath (Join-Path $jobDir 'result.json') -Encoding UTF8\nexit 1\n`);
    const backup = path.join(data, 'snapshot.sqlite'); fs.writeFileSync(backup, 'backup');
    let shutdowns = 0; resumes = 0;
    const m2 = new UpdateManager({ dataDir: data, projectDir: install, currentVersion: '1.0.0', repository: 'test-owner/test-repo', clock: () => new Date('2026-11-05T12:00:00Z'),
      prepareUpdate: async () => ({ databaseBackup: backup }), resume: () => { resumes++; }, shutdown: () => { shutdowns++; }, fetchImpl });
    await assert.rejects(m2.apply(), /更新器已退出/);
    assert.deepEqual([shutdowns, resumes, m2.busy], [0, 1, false]);
  } finally {
    if (path.dirname(path.resolve(fixture)) === path.resolve(os.tmpdir()) && path.basename(fixture).startsWith('xianyu-deadready-test-')) fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

const fixtureServer = `
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const pkg=JSON.parse(fs.readFileSync(new URL('./package.json',import.meta.url)));
const db=new DatabaseSync(path.join(process.env.XIANYU_MONITOR_DATA_DIR,'database.sqlite'));
if(pkg.breakStartup){db.exec("UPDATE contact_history SET seller_id='CORRUPTED-BY-MIGRATION'");db.close();process.exit(1);}
const app=http.createServer((req,res)=>{
 res.setHeader('content-type','application/json');
 if(req.url==='/api/health'){res.end(JSON.stringify({ok:true,app:'XianyuMonitor',database:'ok',version:pkg.version,instanceId:process.env.XIANYU_MONITOR_INSTANCE_ID,pid:process.pid}));return;}
 if(req.headers['x-xianyu-control']!==process.env.XIANYU_MONITOR_CONTROL_TOKEN){res.statusCode=403;res.end('{}');return;}
 if(req.url==='/api/service/stop'){res.end('{}');setTimeout(()=>{app.close();db.close();process.exit(0);},100);return;}
 if(req.url==='/api/service/activate'){res.end('{}');return;}
 res.statusCode=404;res.end('{}');
});
app.listen(Number(process.env.PORT),'127.0.0.1');
`;

async function fixtureApp(dir, version, breakStartup = false) {
  fs.mkdirSync(path.join(dir, 'runtime'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.copyFileSync(process.execPath, path.join(dir, 'runtime', 'node.exe'));
  fs.copyFileSync(path.join(root, 'scripts', 'service.mjs'), path.join(dir, 'scripts', 'service.mjs'));
  fs.writeFileSync(path.join(dir, 'server.mjs'), fixtureServer);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', version, breakStartup }));
  fs.writeFileSync(path.join(dir, '.portable-install.json'), JSON.stringify({ app: 'XianyuMonitor', version, arch: process.arch }));
}

test('launcher accepts its server identity after an EFS replacement conflict', {skip:process.platform !== 'win32'}, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xianyu-efs-test-'));
  const app = path.join(directory, 'app'), data = path.join(directory, 'data');
  fs.mkdirSync(data);
  const database = new DatabaseSync(path.join(data, 'database.sqlite'));
  database.close();
  await fixtureApp(app, '1.0.0');
  const preload = path.join(directory, 'efs-conflict.mjs');
  fs.writeFileSync(preload, `
    import fs from 'node:fs';
    const rename = fs.renameSync;
    fs.renameSync = (source, destination) => {
      if (source.endsWith('service.json.tmp')) {
        // Reproduce the server winning the identity write before replacement fails.
        fs.copyFileSync(source, destination);
        throw Object.assign(new Error('simulated EFS replacement conflict'), {code:'EXDEV'});
      }
      return rename(source, destination);
    };
  `);
  const env = {...process.env, XIANYU_MONITOR_DATA_DIR:data, PORT:String(await freePort()), TEST_MODE:'true', PRODUCTION_MODE:'false'};
  const command = path.join(app, 'scripts', 'service.mjs');
  try {
    await run(process.execPath, ['--import',pathToFileURL(preload).href,command,'start'], {env});
    const status = JSON.parse((await run(process.execPath,[command,'status'],{env})).stdout);
    assert.equal(status.healthy,true);
    assert.equal(fs.existsSync(path.join(data,'service.json.tmp')),false);
  } finally {
    await run(process.execPath,[command,'stop'],{env});
    if (path.dirname(directory) === path.resolve(os.tmpdir()) && path.basename(directory).startsWith('xianyu-efs-test-')) fs.rmSync(directory,{recursive:true,force:true,maxRetries:5,retryDelay:200});
  }
});

test('launcher chooses a free port, remains single-instance and leaves unrelated listener intact', { skip: process.platform !== 'win32', timeout: 30_000 }, async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'xianyu-launch-test-'));
  const app = path.join(fixture, 'app'), data = path.join(fixture, 'data');
  fs.mkdirSync(data);
  const database = new DatabaseSync(path.join(data, 'database.sqlite'));
  database.close();
  await fixtureApp(app, '1.0.0');
  const foreign = net.createServer(socket => socket.end());
  await new Promise(resolve => foreign.listen(0, '127.0.0.1', resolve));
  const port = foreign.address().port;
  const env = { ...process.env, PORT: String(port), XIANYU_MONITOR_DATA_DIR: data };
  const command = path.join(app, 'scripts', 'service.mjs');
  try {
    await run(process.execPath, [command, 'start'], { env });
    const first = JSON.parse(fs.readFileSync(path.join(data, 'service.json'), 'utf8'));
    assert.notEqual(first.port, port);
    await run(process.execPath, [command, 'start'], { env });
    assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'service.json'), 'utf8')).pid, first.pid);
    await run(process.execPath, [command, 'stop'], { env });
    assert.equal(foreign.listening, true);
  } finally {
    try { await run(process.execPath, [command, 'stop'], { env }); } catch {}
    await new Promise(resolve => foreign.close(resolve));
    if (path.basename(fixture).startsWith('xianyu-launch-test-')) fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
});

for (const failure of [false, true]) test(`Windows update ${failure ? 'rolls back failed migration and old contact records' : 'installs candidate and preserves contact records'}`, { skip: process.platform !== 'win32', timeout: 120_000 }, async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'xianyu-delivery-test-'));
  const buildTestRoot = path.join(root, '.test-data');
  fs.mkdirSync(buildTestRoot, { recursive: true });
  // Exercise per-user data on the OS drive and installs on the development drive.
  const programFixture = fs.mkdtempSync(path.join(buildTestRoot, 'xianyu-delivery-app-'));
  const install = path.join(programFixture, 'app');
  const data = path.join(fixture, 'private-data');
  const id = randomUUID();
  const job = path.join(data, 'updates', id);
  fs.mkdirSync(job, { recursive: true });
  const database = path.join(data, 'database.sqlite');
  let db = new DatabaseSync(database);
  db.exec("CREATE TABLE contact_history(seller_id TEXT PRIMARY KEY); INSERT INTO contact_history VALUES('seller-contacted-yesterday');");
  db.close();
  fs.copyFileSync(database, path.join(job, 'database.sqlite'));
  fs.writeFileSync(path.join(data, 'config.json'), '{"testSecret":"stays-local"}');
  fs.copyFileSync(path.join(data, 'config.json'), path.join(job, 'config.json'));
  const candidate = path.join(job, 'payload', 'XianyuMonitor-v1.1.0');
  await fixtureApp(install, '1.0.0');
  await fixtureApp(candidate, '1.1.0', failure);
  fs.copyFileSync(path.join(root,'scripts','apply-update.ps1'),path.join(install,'scripts','apply-update.ps1'));
  const port = await freePort();
  const env = { ...process.env, XIANYU_MONITOR_DATA_DIR: data, PORT: String(port), TEST_MODE: 'true', PRODUCTION_MODE: 'false' };
  const archive = path.join(job, 'candidate.zip');
  try {
    await run('powershell.exe', ['-NoProfile', '-Command', 'Compress-Archive -LiteralPath $env:TEST_PAYLOAD -DestinationPath $env:TEST_ARCHIVE'], { env: { ...env, TEST_PAYLOAD: candidate, TEST_ARCHIVE: archive } });
    // Run UpdateManager inside the old bundled runtime. The worker must survive this
    // parent's actual exit, stage on the install drive, and switch/restore executable files.
    const launcher = `
      import fs from 'node:fs';
      import {createHash} from 'node:crypto';
      import {UpdateManager} from ${JSON.stringify(new URL('../lib/updater.mjs',import.meta.url).href)};
      const [projectDir,dataDir,archive,databaseBackup,databaseFile,port]=process.argv.slice(1);
      const bytes=fs.readFileSync(archive);
      const asset='XianyuMonitor-v1.1.0-portable-win-'+process.arch+'.zip';
      const hold=setInterval(()=>{},10000);
      const manager=new UpdateManager({projectDir,dataDir,currentVersion:'1.0.0',repository:'test-owner/test-repo',port:Number(port),clock:()=>new Date('2026-11-05T12:00:00Z'),
        prepareUpdate:async()=>({databaseBackup,databaseFile}),shutdown:()=>process.exit(0),resume:()=>{},fetchImpl:async url=>{
          if(url.includes('/releases/latest'))return new Response(JSON.stringify({tag_name:'v1.1.0',assets:[asset,asset+'.sha256'].map(name=>({name,browser_download_url:'https://github.com/test-owner/test-repo/releases/download/v1.1.0/'+name}))}));
          return new Response(url.endsWith('.sha256')?createHash('sha256').update(bytes).digest('hex')+'  '+asset:bytes);
        }});
      try {console.log(JSON.stringify(await manager.apply()));} catch(error){clearInterval(hold);throw error;}
    `;
    const result = await run(path.join(install,'runtime','node.exe'),['--input-type=module','-e',launcher,install,data,archive,path.join(job,'database.sqlite'),database,String(port)],{env,cwd:install,windowsHide:true,timeout:60_000});
    const handoff=JSON.parse(result.stdout);
    assert.equal(handoff.accepted,true);
    let report;
    for(let i=0;i<200;i++){
      try {report=JSON.parse(fs.readFileSync(path.join(data,'updates',handoff.jobId,'result.json'),'utf8').replace(/^\uFEFF/,''));} catch{}
      if(['rolled_back','success','recovery_required','failed'].includes(report?.status))break;
      await new Promise(r=>setTimeout(r,250));
    }
    assert.equal(report?.status, failure ? 'rolled_back' : 'success', JSON.stringify(report));
    const live = JSON.parse(fs.readFileSync(path.join(data, 'service.json'), 'utf8'));
    const health = await (await fetch(`http://127.0.0.1:${live.port}/api/health`)).json();
    assert.equal(health.version, failure ? '1.0.0' : '1.1.0');
    db = new DatabaseSync(database, { readOnly: true });
    assert.equal(db.prepare('SELECT seller_id FROM contact_history').get().seller_id, 'seller-contacted-yesterday');
    db.close();
    assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8')).testSecret, 'stays-local');
    await run(path.join(install, 'runtime', 'node.exe'), [path.join(install, 'scripts', 'service.mjs'), 'stop'], { env });
  } finally {
    try { await run(path.join(install, 'runtime', 'node.exe'), [path.join(install, 'scripts', 'service.mjs'), 'stop'], { env }); } catch {}
    const resolved = path.resolve(fixture);
    if (resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(resolved).startsWith('xianyu-delivery-test-')) fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    if (path.dirname(path.resolve(programFixture)) === buildTestRoot && path.basename(programFixture).startsWith('xianyu-delivery-app-')) fs.rmSync(programFixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
});
