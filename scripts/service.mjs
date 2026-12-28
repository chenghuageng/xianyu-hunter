import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataName = process.env.TEST_MODE === 'true' ? 'XianyuMonitor-Test' : 'XianyuMonitor';
const dataDir = process.env.XIANYU_MONITOR_DATA_DIR
  || (process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(appDir, 'data'), dataName)
    : path.join(process.env.XDG_DATA_HOME || path.join(process.env.HOME || appDir, '.local', 'share'), dataName));
const statePath = path.join(dataDir, 'service.json');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function readState() { try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return null; } }
async function health(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok && response.status !== 503) return null;
    const body = await response.json();
    return { ...body, ready: response.ok && body.ok === true && body.database === 'ok' };
  } catch { return null; }
}
async function ownedService(state) {
  if (!state) return false;
  const value = await health(state.port);
  return value?.app === 'XianyuMonitor' && value.instanceId === state.instanceId && value.pid === state.pid ? value : null;
}
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code !== 'ESRCH'; }
}
function stateProcessAlive(state) {
  return isProcessAlive(state?.pid);
}
async function portAvailable(port) {
  return new Promise(resolve => {
    const socket = net.createServer();
    socket.once('error', () => resolve(false));
    socket.listen(port, '127.0.0.1', () => socket.close(() => resolve(true)));
  });
}
function openBrowser(port) {
  if (process.platform === 'win32') spawn('powershell.exe', ['-NoProfile', '-Command', `Start-Process 'http://127.0.0.1:${port}'`], { windowsHide: true, stdio: 'ignore' }).unref();
}
async function start() {
  fs.mkdirSync(dataDir, { recursive: true });
  const prior = readState();
  const existing = await ownedService(prior);
  if (existing) {
    if (!existing.ready) throw new Error('Managed service is running but database health failed. Check logs or stop this instance.');
    console.log(`Service already running: http://127.0.0.1:${prior.port}`);
    if (process.argv.includes('--open')) openBrowser(prior.port);
    return;
  }
  const lockPath = path.join(dataDir, 'launcher.lock');
  let lock;
  try { lock = fs.openSync(lockPath, 'wx'); }
  catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    let holder;
    try { holder = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch {}
    const alive = isProcessAlive(holder?.pid);
    let recent = false;
    try { recent = Date.now() - fs.statSync(lockPath).mtimeMs < 60_000; }
    catch (statError) { if (statError?.code !== 'ENOENT') throw statError; }
    if (alive || recent) throw new Error('Another launcher is active. Retry in a minute.');
    try { fs.unlinkSync(lockPath); } catch (unlinkError) { if (unlinkError?.code !== 'ENOENT') throw unlinkError; }
    lock = fs.openSync(lockPath, 'wx');
  }
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }));
  try {
    // Another launcher may have completed between the initial check and taking the lock.
    const current = readState();
    const currentHealth = await ownedService(current);
    if (currentHealth) {
      if (!currentHealth.ready) throw new Error('Managed service is running but database health failed. Check logs or stop this instance.');
      console.log(`Service already running: http://127.0.0.1:${current.port}`);
      if (process.argv.includes('--open')) openBrowser(current.port);
      return;
    }
    if (stateProcessAlive(current)) throw new Error('Recorded service process is still alive but health is unavailable. Inspect logs before starting another instance.');
    const basePort = Number(process.env.PORT || prior?.port || 3000);
    if (!Number.isInteger(basePort) || basePort < 1024 || basePort > 65535) throw new Error('PORT must be 1024..65535');
    const lastPort = Math.min(basePort + 9, 65535);
    let port = basePort;
    while (port <= lastPort && !await portAvailable(port)) port++;
    if (port > lastPort) throw new Error('No free local port. Existing applications were left running.');
    const instanceId = randomUUID();
    const controlToken = randomBytes(32).toString('hex');
    const startedAt = new Date().toISOString();
    fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
    const out = fs.openSync(path.join(dataDir, 'logs', 'service.log'), 'a');
    const child = spawn(process.execPath, [path.join(appDir, 'server.mjs')], {
      cwd: appDir, detached: true, windowsHide: true, stdio: ['ignore', out, out],
      env: { ...process.env, PORT: String(port), XIANYU_MONITOR_DATA_DIR: dataDir,
        XIANYU_MONITOR_INSTANCE_ID: instanceId, XIANYU_MONITOR_CONTROL_TOKEN: controlToken,
        XIANYU_MONITOR_STARTED_AT: startedAt,
        PLAYWRIGHT_BROWSERS_PATH: fs.existsSync(path.join(appDir, 'browsers')) ? path.join(appDir, 'browsers') : process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(dataDir, 'browsers') },
    });
    fs.closeSync(out);
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
    const state = { app: 'XianyuMonitor', pid: child.pid, instanceId, controlToken, port, appDir, startedAt };
    fs.writeFileSync(`${statePath}.tmp`, JSON.stringify(state, null, 2), { mode: 0o600 });
    try {
      fs.renameSync(`${statePath}.tmp`, statePath);
    } catch (error) {
      // The server also records its identity when it starts listening. On Windows
      // EFS the concurrent replacement can fail even though that record is valid.
      const saved = readState();
      if (saved?.instanceId !== instanceId || saved.pid !== child.pid || saved.controlToken !== controlToken) throw error;
      fs.unlinkSync(`${statePath}.tmp`);
    }
    for (let index = 0; index < 60; index++) {
      const ownHealth = await ownedService(state);
      if (ownHealth && !ownHealth.ready) throw new Error('Service health check failed; inspect the local service log.');
      if (ownHealth) {
        console.log(`Service ready: http://127.0.0.1:${port}`);
        if (process.argv.includes('--open')) openBrowser(port);
        return;
      }
      if (!isProcessAlive(child.pid)) throw new Error(`Service exited. See ${path.join(dataDir, 'logs', 'service.log')}`);
      await sleep(500);
    }
    throw new Error('Service health check timed out. Check logs; no unrelated process was terminated.');
  } finally { fs.closeSync(lock); fs.unlinkSync(lockPath); }
}
async function stop() {
  const state = readState();
  if (!await ownedService(state)) { console.log('Managed service is not running.'); return; }
  const response = await fetch(`http://127.0.0.1:${state.port}/api/service/stop`, {
    method: 'POST', headers: { 'X-Xianyu-Control': state.controlToken }, signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Service rejected shutdown (${response.status})`);
  for (let index = 0; index < 60; index++) {
    if (!stateProcessAlive(state)) { console.log('Service stopped.'); return; }
    await sleep(500);
  }
  throw new Error('Service has not stopped; check active task state.');
}
try {
  const command = process.argv[2] || 'start';
  if (command === 'start') await start();
  else if (command === 'stop') await stop();
  else if (command === 'restart') { await stop(); await start(); }
  else if (command === 'status') {
    const state = readState();
    const mine = await ownedService(state);
    console.log(JSON.stringify({ running: Boolean(mine), healthy: Boolean(mine?.ready), port: state?.port || null, dataDir }));
  } else throw new Error('Usage: service.mjs start|stop|restart|status [--open]');
} catch (error) { console.error(error.message); process.exitCode = 1; }
