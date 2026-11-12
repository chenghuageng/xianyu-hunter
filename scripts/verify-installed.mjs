// Offline smoke test: use only the extracted runtime, loopback and disposable user data.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runtime = path.join(app, 'runtime', 'node.exe');
if (!fs.existsSync(runtime) || !fs.existsSync(path.join(app, '.portable-install.json'))) {
  throw new Error('Extract the Windows portable ZIP and run verify-installed.bat from its application folder.');
}
const manifest = JSON.parse(fs.readFileSync(path.join(app, '.portable-install.json'), 'utf8'));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'xianyu-installed-check-'));
const listener = net.createServer();
await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); });
const port = listener.address().port;
await new Promise(resolve => listener.close(resolve));
const env = { ...process.env, PORT: String(port), TEST_MODE: 'true', PRODUCTION_MODE: 'false',
  XIANYU_MONITOR_DATA_DIR: temp, TEST_FIXTURE_PATH: path.join(temp, 'fixture.json') };
delete env.NODE_OPTIONS;
delete env.NODE_PATH;
delete env.XIANYU_MONITOR_UPDATE_BOOT;
const phone = {id:'smoke-phone', sellerId:'smoke-seller', title:'小米 12S Pro 自用整机', description:'京东购买，闲置出售',
  price:1200, publishTime:new Date().toISOString(), publishSource:'first_publish'};
fs.writeFileSync(env.TEST_FIXTURE_PATH, JSON.stringify({items:[phone, {...phone,id:'smoke-case',title:'小米 12S Pro 手机壳'}],
  replies:[{id:'smoke-reply',productId:phone.id,sellerId:phone.sellerId,text:'京东买的，有发票。'}]}));
fs.writeFileSync(path.join(temp, 'config.json'), '{}');
const command = op => exec(runtime, [path.join(app, 'scripts', 'service.mjs'), op], { cwd: app, env, windowsHide: true, timeout: 60_000 });
const since = performance.now();
let started = false;
let verified;
try {
  await command('start'); started = true;
  const { running, port: actualPort } = JSON.parse((await command('status')).stdout);
  if (!running) throw new Error('Packaged service did not become ready.');
  const base = `http://127.0.0.1:${actualPort}`;
  const get = route => fetch(base + route, { signal: AbortSignal.timeout(5000) });
  const [health, capabilities, page, dashboard] = await Promise.all([
    get('/api/health').then(r => r.json()), get('/api/capabilities').then(r => r.json()), get('/monitor.html'), get('/api/monitor/dashboard').then(r => r.json()),
  ]);
  if (!health.ok || health.app !== 'XianyuMonitor' || health.database !== 'ok' || health.version !== manifest.version) throw new Error('Packaged identity, version or database health mismatch.');
  if (!page.ok || !(await page.text()).includes('12S Pro') || typeof dashboard.found !== 'number') throw new Error('Packaged management UI or dashboard unavailable.');
  if (capabilities.testMode !== true || capabilities.productionMode === true) throw new Error('Service isolation check failed.');
  const startAndCheckMs = Math.round(performance.now() - since);
  const write = async (route, method, body) => {
    const {csrfToken} = await (await get('/api/session')).json();
    const response = await fetch(base + route, {method, headers:{'Content-Type':'application/json','X-CSRF-Token':csrfToken},
      body:JSON.stringify(body), signal:AbortSignal.timeout(15_000)});
    if (!response.ok) throw new Error('Packaged request failed: '+route+' HTTP '+response.status);
    return response.json();
  };
  await write('/api/monitor/settings','PUT',{paused:true});
  for (let i=0; i<100 && (await (await get('/api/service/status')).json()).taskRunning; i++) await delay(100);
  await write('/api/monitor/run','POST',{});
  const contacts = await (await get('/api/monitor/contacts')).json();
  const replies = await (await get('/api/monitor/replies')).json();
  if (contacts.length !== 1 || contacts[0].send_status !== 'success' || replies.length !== 1 || replies[0].ai_classification !== 'A') {
    throw new Error('Packaged fixture inquiry or reply classification failed.');
  }
  const repeated = await write('/api/monitor/run','POST',{});
  if (repeated.stats.contacted !== 0 || (await (await get('/api/monitor/contacts')).json()).length !== 1) throw new Error('Packaged repeat scan duplicated an inquiry.');
  verified = { app: health.app, version: health.version, runtime: manifest.node, windows: os.release(), arch: process.arch, database: health.database,
    managementUI:'ok', simulatedInquiries:contacts.length, replyCategory:replies[0].ai_classification, repeatInquiries:repeated.stats.contacted, startAndCheckMs };
} finally {
  if (started || fs.existsSync(path.join(temp,'service.json'))) await command('stop');
  const status = JSON.parse((await command('status')).stdout);
  if (status.running) throw new Error('Isolated service did not stop.');
  if (path.dirname(path.resolve(temp)) === path.resolve(os.tmpdir()) && path.basename(temp).startsWith('xianyu-installed-check-')) fs.rmSync(temp, { recursive:true, force:true, maxRetries:8, retryDelay:250 });
}
console.log(JSON.stringify({ ...verified, stopped:true, isolatedDataRemoved:!fs.existsSync(temp) }, null, 2));
