import {before,after,test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import {get as httpGet} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import ExcelJS from 'exceljs';
import {chromium} from 'playwright';
import WebSocket from 'ws';
import {createLogger} from '../lib/logging.mjs';
import {VERSION} from '../lib/version.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const data=fs.mkdtempSync(path.join(os.tmpdir(),'xianyu-http-test-'));
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const control='fixture-local-control-token',instance='integration-test-node';
const now=new Date().toISOString();
const phone=id=>({id,title:'小米 12S Pro 自用整机',description:'京东购买，自用整机出售',sellerId:'s-'+id,price:1200,publishTime:now,publishSource:'first_publish'});
let child,exit,base,csrf,stderr='';
async function request(url,{method='GET',body,headers={}}={}){
  const res=await fetch(base+url,{method,headers:{...(csrf?{'X-CSRF-Token':csrf}:{}),...(body!==undefined?{'content-type':'application/json'}:{}),...headers},body:body===undefined?undefined:JSON.stringify(body)});
  return res;
}
async function json(url,opts){const res=await request(url,opts);const out=await res.json();assert.ok(res.ok,JSON.stringify(out));return out;}
before(async()=>{
  fs.writeFileSync(path.join(data,'config.json'),'{}');
  const fix=path.join(data,'fixture.json');fs.writeFileSync(fix,JSON.stringify({items:[phone('fixture')],replies:[{id:'f1',sellerId:'s-fixture',productId:'fixture',text:'京东买的，有发票。'}]}));
  const probe=net.createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(r=>probe.close(r));
  base='http://127.0.0.1:'+port;
  child=spawn(process.execPath,['server.mjs'],{cwd:root,windowsHide:true,stdio:['ignore','ignore','pipe'],env:{...process.env,PORT:String(port),TEST_MODE:'true',TEST_FIXTURE_PATH:fix,PRODUCTION_MODE:'false',XIANYU_MONITOR_DATA_DIR:data,XIANYU_MONITOR_INSTANCE_ID:instance,XIANYU_MONITOR_CONTROL_TOKEN:control,XIANYU_MONITOR_UPDATE_BOOT:'1'}});
  child.stderr.on('data',b=>stderr+=b);exit=once(child,'exit');
  for(let i=0;i<300;i++){
    if(child.exitCode!==null)throw new Error('Server exited during startup: '+stderr);
    try{const h=await json('/api/health');if(h.pid===child.pid){csrf=(await json('/api/session')).csrfToken;return;}}catch{}
    await sleep(80);
  }
  throw new Error('Timed out starting test service: '+stderr);
});
after(async()=>{
  if(child?.pid && child.exitCode===null){child.kill();await Promise.race([exit,sleep(1500)]);if(child.exitCode===null && child.signalCode===null)child.kill('SIGKILL');await exit;}
  if(path.dirname(data)===os.tmpdir()&&path.basename(data).startsWith('xianyu-http-test-')) fs.rmSync(data,{recursive:true,force:true,maxRetries:5,retryDelay:100});
});

test('HTTP: maintenance, host/origin, CSRF and upgrade activation controls',async()=>{
  const h=await json('/api/health');
  assert.equal(h.app,'XianyuMonitor');assert.equal(h.database,'ok');assert.equal(h.instanceId,instance);assert.equal(h.maintenance,true);
  assert.equal((await request('/api/monitor/run',{method:'POST'})).status,503);
  // Fetch constructs its own Host. Send the header on the actual HTTP request.
  const wrongHost=await new Promise((resolve,reject)=>httpGet(base+'/api/session',{headers:{Host:'not-local.test'}},r=>{r.resume();resolve(r.statusCode)}).on('error',reject));
  assert.equal(wrongHost,403);
  assert.equal((await request('/api/session',{headers:{Origin:'https://foreign.example'}})).status,403);
  assert.equal((await request('/api/service/activate',{method:'POST'})).status,403);
  assert.equal((await fetch(base+'/api/service/stop',{method:'POST'})).status,403);
  await json('/api/service/activate',{method:'POST',headers:{'X-Xianyu-Control':control}});
  assert.equal((await json('/api/health')).maintenance,false);
  await json('/api/monitor/settings',{method:'PUT',body:{schedule:[],keywords:['小米 12S Pro']}});
  assert.equal((await fetch(base+'/api/monitor/settings',{method:'PUT',body:'{}',headers:{'content-type':'application/json'}})).status,403);
  const badWs=new WebSocket(base.replace('http:','ws:'),{origin:'https://foreign.example'});
  const [e]=await once(badWs,'error');assert.match(e.message,/403/);
});

test('HTTP: primary node switch, fixture run, successful contact and invoice classification',async()=>{
  await json('/api/monitor/settings',{method:'PUT',body:{primaryNode:false}});
  assert.equal((await json('/api/monitor/run',{method:'POST'})).status,'inactive_node');
  await json('/api/monitor/settings',{method:'PUT',body:{primaryNode:true}});
  await json('/api/monitor/run',{method:'POST'});await json('/api/monitor/run',{method:'POST'});
  const products=await json('/api/monitor/products');
  assert.equal(products.find(p=>p.platform_product_id==='fixture')?.status,'has_invoice');
  const history=await json('/api/monitor/sellers/s-fixture');
  assert.equal(history.contacts.length,1);assert.equal(history.replies.length,1);assert.equal(history.replies[0].purchase_channel,'京东');
});

test('HTTP: supplied items follow filters; manual registration and repeat import preserve contact identity',async()=>{
  await json('/api/monitor/settings',{method:'PUT',body:{priceMin:900}});
  const items=[{...phone('formula'),title:'=1+1 小米 12S Pro 自用整机'}, {...phone('cheap'),price:10}];
  await json('/api/monitor/import',{method:'POST',body:{items}});
  const all=await json('/api/monitor/products');const p=all.find(x=>x.platform_product_id==='formula');
  assert.equal(all.find(x=>x.platform_product_id==='cheap').status,'rejected');
  assert.equal(p.status,'pending_contact');
  await json('/api/monitor/contacts/manual',{method:'POST',body:{productId:p.id,confirmed:true}});
  assert.equal((await request('/api/monitor/contacts/manual',{method:'POST',body:{productId:p.id,confirmed:true}})).status,409);
  const reply=await json('/api/monitor/replies/manual',{method:'POST',body:{productId:p.id,text:'没发票，但是订单还在。'}});
  assert.equal(reply.classification.category,'B');
  const again=await json('/api/monitor/import',{method:'POST',body:{items:[{...phone('formula'),sellerId:'wrong-seller'}]}});
  assert.equal(again.created,0);
  assert.equal((await json('/api/monitor/products/'+p.id)).product.seller_id,p.seller_id);
  assert.equal((await request('/api/monitor/import',{method:'POST',body:{items:[{...phone('invalid'),url:'javascript:alert(1)'}]}})).status,400);
});

test('HTTP: daily XLSX opens in ExcelJS and CSV protects formula cells',async()=>{
  const csv=await (await request('/api/monitor/report.csv')).text();
  assert.ok(csv.includes("'=1+1"));assert.match(csv,/重复采集次数/);
  const xlsx=await request('/api/monitor/report.xlsx'),book=new ExcelJS.Workbook();
  await book.xlsx.load(Buffer.from(await xlsx.arrayBuffer()));
  assert.equal(book.worksheets.length,3);assert.ok(book.getWorksheet('商品').actualRowCount>=4);
  const summary=new Map(book.getWorksheet('每日统计').getRows(1,book.getWorksheet('每日统计').actualRowCount).map(r=>[r.getCell(1).text,r.getCell(2).value]));
  assert.ok(Number(summary.get('重复采集次数'))>=1);
  assert.equal(summary.get('符合要求数量'),2,'后续进入有发票或有订单状态后仍计入符合数量');
});

test('HTTP: product evidence distinguishes unknown, absent and present, with seller history and order screenshots',async()=>{
  const rows=await json('/api/monitor/products');
  const invoice=rows.find(p=>p.platform_product_id==='fixture'),order=rows.find(p=>p.platform_product_id==='formula');
  const cheap=rows.find(p=>p.platform_product_id==='cheap');
  assert.deepEqual([invoice.contact_state,invoice.has_invoice,invoice.has_order],['success',1,null]);
  assert.deepEqual([order.contact_state,order.has_invoice,order.has_order,order.has_order_screenshot],['success',0,1,null]);
  assert.deepEqual([cheap.contact_state,cheap.has_invoice,cheap.has_order],[null,null,null]);
  const before=await json('/api/monitor/dashboard');
  assert.equal(before.hasOrder,1);assert.equal(before.hasOrderScreenshot,0);
  for(const text of ['京东订单截图还在。','晚上回家帮你找。']){
    await json('/api/monitor/replies/manual',{method:'POST',body:{productId:order.id,text}});
  }
  const saved=(await json('/api/monitor/products')).find(p=>p.id===order.id);
  assert.deepEqual([saved.has_invoice,saved.has_order,saved.has_order_screenshot],[0,1,1]);
  assert.equal((await json('/api/monitor/dashboard')).hasOrderScreenshot,1);
  await json('/api/monitor/sellers/s-formula/notes',{method:'PUT',body:{notes:'已核实卖家 ID'}});
  const seller=(await json('/api/monitor/sellers')).find(s=>s.seller_id==='s-formula');
  assert.deepEqual([seller.notes,seller.contact_state,seller.latest_proof_category,seller.product_count],['已核实卖家 ID','success','B',1]);
});

test('HTTP: manual import ignores forged approval, contact and timestamp flags',async()=>{
  const spoof={...phone('spoofed'),publishSource:'edited',publish_confidence:'verified',status:'pending_contact',qualified_at:now,ai_result:{recommended:true}};
  await json('/api/monitor/import',{method:'POST',body:{items:[spoof]}});
  const saved=(await json('/api/monitor/products')).find(p=>p.platform_product_id===spoof.id);
  assert.equal(saved.status,'pending_review');assert.notEqual(saved.publish_confidence,'verified');
  assert.equal((await request('/api/monitor/contacts/manual',{method:'POST',body:{confirmed:true,productId:saved.id}})).status,409);
});

test('HTTP: damaged legacy input fails candidate health and blocks inquiry and schedule writes',async t=>{
  const isolated=fs.mkdtempSync(path.join(data,'damaged-'));
  const input=path.join(isolated,'tasks.json'),marker='fixture-private-legacy-body';
  fs.writeFileSync(input,marker);fs.writeFileSync(path.join(isolated,'config.json'),'{}');
  // Redirect only the legacy input filename. Never touch the repository's real data/tasks.json.
  const preload=path.join(isolated,'use-fixture.mjs');
  const dbUrl=new URL('../lib/db.mjs',import.meta.url).href;
  fs.writeFileSync(preload,`import {MonitorStore} from ${JSON.stringify(dbUrl)};const original=MonitorStore.prototype.migrateLegacyTasks;MonitorStore.prototype.migrateLegacyTasks=function(){return original.call(this,${JSON.stringify(input)})};`);
  const probe=net.createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(r=>probe.close(r));
  const bad=spawn(process.execPath,['--import',pathToFileURL(preload).href,'server.mjs'],{cwd:root,stdio:'ignore',windowsHide:true,env:{...process.env,PORT:String(port),XIANYU_MONITOR_UPDATE_BOOT:'1',XIANYU_MONITOR_DATA_DIR:isolated,TEST_MODE:'false',PRODUCTION_MODE:'false',XIANYU_MONITOR_CONTROL_TOKEN:control}});
  const closed=once(bad,'exit');t.after(async()=>{if(bad.exitCode===null&&bad.signalCode===null)bad.kill();await closed;});
  const url='http://127.0.0.1:'+port;let h;
  for(let i=0;i<100;i++){if(bad.exitCode!==null)break;try{h=await fetch(url+'/api/health');break}catch{await sleep(60)}}
  assert.ok(h,'隔离服务未能启动');assert.equal(h.status,503);const report=await h.json();assert.equal(report.database,'migration_error');assert.equal(report.pid,bad.pid);
  const token=(await(await fetch(url+'/api/session')).json()).csrfToken;
  for(const endpoint of ['/api/monitor/run','/api/monitor/contacts/manual','/api/service/activate']){
    const r=await fetch(url+endpoint,{method:'POST',headers:{'X-CSRF-Token':token,'X-Xianyu-Control':control}});assert.equal(r.status,503,endpoint);
  }
  assert.equal((await (await fetch(url+'/api/monitor/runs')).json()).length,0);
  const logs=await(await fetch(url+'/api/monitor/logs')).text();assert.match(logs,/migration:failed/);assert.ok(!logs.includes(marker));
  assert.equal(fs.readFileSync(input,'utf8'),marker);
});

test('HTTP: keys masked, changing endpoint clears old key, logs omit secrets and nested bodies',async()=>{
  const firstBad = await request('/api/config',{method:'POST',body:{baseUrl:'not-a-url'}});
  assert.equal(firstBad.status,400);
  assert.match((await firstBad.json()).error,/API 地址无效/);
  const key='fixture-secret-sensitive-value';
  await json('/api/config',{method:'POST',body:{provider:'custom',model:'fixture',baseUrl:'http://localhost:13451',apiKey:key}});
  assert.ok(!(await (await request('/api/config')).text()).includes(key));
  await json('/api/config',{method:'POST',body:{baseUrl:'http://localhost:23451'}});
  assert.equal((await json('/api/config')).hasKey,false);
  // Two-step bypass check: clearing baseUrl must also clear apiKey so setting a new host cannot reuse it.
  await json('/api/config',{method:'POST',body:{provider:'custom',model:'fixture',baseUrl:'http://localhost:13451',apiKey:key}});
  await json('/api/config',{method:'POST',body:{baseUrl:''}});
  assert.equal((await json('/api/config')).hasKey,false);
  await json('/api/config',{method:'POST',body:{baseUrl:'http://localhost:23451'}});
  assert.equal((await json('/api/config')).hasKey,false);
  // /api/config/test must not follow HTTP redirects.
  let targetHits = 0;
  const http = await import('node:http');
  const targetSrv = http.createServer((_req,res)=>{targetHits++;res.end('{}');});
  await new Promise(r=>targetSrv.listen(0,'127.0.0.1',r));
  const redirectSrv = http.createServer((_req,res)=>{res.writeHead(307,{Location:`http://127.0.0.1:${targetSrv.address().port}/chat/completions`});res.end();});
  await new Promise(r=>redirectSrv.listen(0,'127.0.0.1',r));
  try {
    await json('/api/config',{method:'POST',body:{provider:'custom',model:'fixture',baseUrl:`http://127.0.0.1:${redirectSrv.address().port}`,apiKey:key}});
    const testRes = await request('/api/config/test',{method:'POST'});
    assert.equal(testRes.ok,false);
    assert.equal(targetHits,0);
  } finally {
    await new Promise(r=>redirectSrv.close(r));
    await new Promise(r=>targetSrv.close(r));
    await json('/api/config',{method:'POST',body:{provider:'',model:'',baseUrl:'',apiKey:''}});
  }
  const log=createLogger(data,{secrets:()=>[key]});log.log('WARNING','test:privacy',{error:'failed '+key,metadata:{apiKey:key,cookie:'privatecookie'},password:'do-not-log'});
  const entries=await json('/api/monitor/logs?level=WARNING');assert.ok(entries.some(item=>item.event==='test:privacy'));
  assert.doesNotMatch(JSON.stringify(entries),/fixture-secret-sensitive-value|privatecookie|do-not-log/);
});

test('HTTP: update source restrictions and source checkout install gate',async()=>{
  assert.equal((await json('/api/updates')).portable,false);
  for(const bad of ['Disrush/xianyu-hunter','../gists','owner/..','./repo']){
    assert.equal((await request('/api/updates/repository',{method:'PUT',body:{repository:bad}})).status,400,bad);
  }
  assert.ok(!(await request('/api/updates/apply',{method:'POST'})).ok);
});

const browserExe=[process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,chromium.executablePath(),process.platform==='win32'&&path.join(process.env['ProgramFiles(x86)']||'C:/Program Files (x86)','Microsoft/Edge/Application/msedge.exe')].find(p=>p&&fs.existsSync(p));
test('Browser: monitor opens, settings persist, product and reply details render', {skip:!browserExe},async()=>{
  const browser=await chromium.launch({executablePath:browserExe,headless:true});
  try {
    const page=await browser.newPage(),errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(base);await page.locator('#stats .stat').first().waitFor();
    await page.getByText('已确认有订单截图',{exact:true}).waitFor();
    await page.locator('[data-view=settings]').click();
    await page.getByText('未设置',{exact:true}).waitFor();
    await page.locator('#provider').selectOption('deepseek');
    assert.equal(await page.locator('#base-url').inputValue(),'https://api.deepseek.com');
    assert.equal(await page.locator('#model').inputValue(),'deepseek-chat');
    await page.locator('#provider').selectOption('custom');
    assert.equal(await page.locator('#base-url').inputValue(),'');
    assert.equal(await page.locator('#model').inputValue(),'');
    await page.locator('#price-min').fill('901');await page.locator('#publish-within-hours').fill('3');
    await page.locator('#settings-form button[type=submit]').click();await page.getByText('设置已保存',{exact:true}).waitFor();
    assert.equal((await json('/api/monitor/settings')).priceMin,901);
    assert.equal((await json('/api/monitor/settings')).publishWithinHours,3);
    await page.locator('[data-view=products]').click();const row=page.locator('#products-body tr').filter({hasText:'=1+1'});
    await row.getByText('已联系',{exact:true}).waitFor();
    assert.deepEqual((await row.locator('td').allTextContents()).slice(8,11),['无','有','有']);
    await row.getByText('详情',{exact:true}).click();await page.locator('dialog[open]').waitFor();
    assert.match(await page.locator('#dialog-content').innerText(),/s-formula/);await page.locator('#dialog-close').click();
    await page.locator('[data-view=sellers]').click();await page.locator('#sellers-body').getByText('已核实卖家 ID',{exact:true}).waitFor();
    await page.locator('[data-view=runs]').click();await page.locator('#plan-body').getByText('小米 12S Pro',{exact:true}).waitFor();
    await page.locator('#runs-body').getByText('手动监测',{exact:true}).first().waitFor();
    assert.equal(await page.locator('#runs-pagination button', { hasText: '上一页' }).isDisabled(), true);
    assert.equal(await page.locator('#runs-pagination button', { hasText: '下一页' }).isDisabled(), true);
    await page.locator('[data-view=settings]').click();
    assert.equal(await page.locator('#ai-test').getAttribute('type'), 'button');
    assert.equal(await page.locator('#ai-clear-key').getAttribute('type'), 'button');
    assert.equal(await page.locator('#notify-test').getAttribute('type'), 'button');
    assert.equal(await page.locator('#notify-clear').getAttribute('type'), 'button');
    await page.locator('#notify-ev-daily').check();
    await page.locator('#notify-form button[type=submit]').click();
    await page.getByText('飞书提醒设置已保存', { exact: true }).waitFor();
    assert.equal((await json('/api/notify/settings')).events.dailySummary, true);
    await page.locator('[data-view=replies]').click();await page.locator('#replies-body').getByText('有原始发票',{exact:true}).waitFor();
    await page.locator('[data-view=updates]').click();await page.getByText(`当前版本：v${VERSION}`,{exact:true}).waitFor();
    await page.locator('[data-view=sellers]').click();
    await page.getByText('登记以前联系过的卖家',{exact:true}).click();
    await page.locator('#historical-seller-ids').fill('ui-history-id');
    await page.locator('#historical-contacts-confirm').check();
    await page.locator('#historical-contacts-form button').click();
    await page.locator('#sellers-body').getByText('ui-history-id',{exact:true}).waitFor();
    assert.deepEqual(errors,[]);
  }finally{await browser.close();}
});

test('HTTP: historical seller registration requires confirmation, blocks existing drafts and preserves daily counts', async () => {
  const endpoint = '/api/monitor/sellers/contact-history';
  const id = 'history-draft-id';
  const item = {...phone('existing-draft'), sellerId:id};
  await json('/api/monitor/import', {method:'POST', body:{items:[item]}});
  const draft = (await json('/api/monitor/products')).find(p => p.platform_product_id === item.id);
  assert.equal(draft.status, 'pending_contact');
  const before = await json('/api/monitor/dashboard');
  const body = {sellerIds:[id,id,'no-product-yet'],confirmed:true};
  assert.equal((await request(endpoint,{method:'POST',body:{...body,confirmed:false}})).status,400);
  assert.deepEqual(await json(endpoint,{method:'POST',body}),{added:2,skipped:1});
  assert.deepEqual(await json(endpoint,{method:'POST',body}),{added:0,skipped:3});
  const totals = await json('/api/monitor/dashboard');
  assert.equal(totals.contactedSellers, before.contactedSellers + 2);
  assert.equal(totals.newContacts, before.newContacts);
  const seller = await json('/api/monitor/sellers/no-product-yet');
  assert.equal(seller.products.length,0);
  assert.equal(seller.contacts.length,1);
  const closed = (await json('/api/monitor/products/'+draft.id)).product;
  assert.equal(closed.status,'seller_contacted');
  assert.equal(JSON.parse(closed.ai_result).inquiryDraft,undefined);
  assert.equal((await request('/api/monitor/contacts/manual',{method:'POST',body:{productId:draft.id,confirmed:true}})).status,409);
  assert.equal((await request(`/api/monitor/products/${draft.id}/analyze`,{method:'POST'})).status,400);
});

test('HTTP: re-analyze preserves imported sellerLocation and personalSeller metadata', async () => {
  await json('/api/monitor/settings',{method:'PUT',body:{region:'北京',personalSeller:true}});
  try {
    const item = {...phone('reanalyze-meta'), sellerLocation:'北京', personalSeller:true};
    await json('/api/monitor/import',{method:'POST',body:{items:[item]}});
    const before = (await json('/api/monitor/products')).find(p=>p.platform_product_id===item.id);
    assert.equal(before.status,'pending_contact');
    const after = await json(`/api/monitor/products/${before.id}/analyze`,{method:'POST'});
    assert.equal(after.status,'pending_contact');
  } finally {
    await json('/api/monitor/settings',{method:'PUT',body:{region:'',personalSeller:false}});
  }
});

test('HTTP: restoreBackup blocks concurrent stop, and deferred SIGTERM exits cleanly after non-monitor job', async t => {
  const http = await import('node:http');
  const isolated = fs.mkdtempSync(path.join(data, 'lifecycle-'));
  fs.writeFileSync(path.join(isolated, 'config.json'), '{}');
  let releaseUpstream;
  let upstreamArrived;
  const upstreamArrivedP = new Promise(r => { upstreamArrived = r; });
  const slowUpstream = http.createServer((_req, res) => {
    upstreamArrived();
    new Promise(r => { releaseUpstream = r; }).then(() => {
      res.setHeader('content-type', 'application/json');
      res.end('{"choices":[{"message":{"content":"OK"}}]}');
    });
  });
  await new Promise(r => slowUpstream.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => slowUpstream.close(r)));

  const preload = path.join(isolated, 'slow-restore.mjs');
  const dbUrl = new URL('../lib/db.mjs', import.meta.url).href;
  fs.writeFileSync(preload, `
    import { MonitorStore } from ${JSON.stringify(dbUrl)};
    const origRestore = MonitorStore.prototype.restoreBackup;
    MonitorStore.prototype.restoreBackup = async function(name) {
      await new Promise(r => setTimeout(r, 400));
      return origRestore.call(this, name);
    };
    // Trigger graceful SIGTERM from inside the process on custom env-gated trigger file
    import fs from 'node:fs';
    import path from 'node:path';
    const trigger = path.join(process.env.XIANYU_MONITOR_DATA_DIR, 'trigger-sigterm');
    const iv = setInterval(() => {
      if (fs.existsSync(trigger)) { fs.unlinkSync(trigger); clearInterval(iv); process.emit('SIGTERM'); }
    }, 30);
    iv.unref();
  `);
  const probe = net.createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = probe.address().port; await new Promise(r => probe.close(r));
  const srv = spawn(process.execPath, ['--import', pathToFileURL(preload).href, 'server.mjs'], {
    cwd: root, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, PORT: String(port), XIANYU_MONITOR_DATA_DIR: isolated, TEST_MODE: 'true', PRODUCTION_MODE: 'false', XIANYU_MONITOR_CONTROL_TOKEN: control },
  });
  const exited = once(srv, 'exit');
  t.after(async () => { if (srv.exitCode === null && srv.signalCode === null) { srv.kill(); await exited; } });
  const url = `http://127.0.0.1:${port}`;
  let token;
  for (let i = 0; i < 150; i++) {
    if (srv.exitCode !== null) throw new Error('lifecycle test server exited prematurely');
    try {
      const h = await fetch(url + '/api/health');
      if (h.ok) { token = (await (await fetch(url + '/api/session')).json()).csrfToken; break; }
    } catch {}
    await sleep(80);
  }
  assert.ok(token, 'lifecycle server failed to start');
  const post = (p, body = {}) => fetch(url + p, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token, 'X-Xianyu-Control': control }, body: JSON.stringify(body) });

  // 1. Concurrent /api/service/stop during restoreBackup must be rejected.
  const bak = await (await post('/api/monitor/backups')).json();
  const restoreP = post('/api/monitor/backups/restore', { name: bak.filename });
  await sleep(100);
  const stopDuringRestore = await post('/api/service/stop');
  assert.equal(stopDuringRestore.status, 400);
  assert.equal((await restoreP).status, 200);

  // 2. SIGTERM during slow /api/config/test (non-monitor job) must exit cleanly after job completes.
  await post('/api/config', { provider: 'custom', model: 'm', baseUrl: `http://127.0.0.1:${slowUpstream.address().port}`, apiKey: 'fixture-key' });
  const jobP = post('/api/config/test');
  await upstreamArrivedP;
  fs.writeFileSync(path.join(isolated, 'trigger-sigterm'), '1');
  await sleep(120);
  assert.equal(srv.exitCode, null, 'must wait for active job before exiting');
  releaseUpstream();
  const jobRes = await jobP;
  assert.equal(jobRes.status, 200);
  const [code] = await Promise.race([exited, sleep(5000).then(() => ['TIMEOUT'])]);
  assert.equal(code, 0, 'server must exit with code 0 once non-monitor job completes');
});

test('HTTP: LAN/Tailscale private network access policy, optional password login, and Feishu notify settings API', async t => {
  const isolated = fs.mkdtempSync(path.join(data, 'lan-auth-'));
  fs.writeFileSync(path.join(isolated, 'config.json'), '{}');
  const probe = net.createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = probe.address().port; await new Promise(r => probe.close(r));
  const srv = spawn(process.execPath, ['server.mjs'], {
    cwd: root, stdio: 'ignore', windowsHide: true,
    env: {
      ...process.env, PORT: String(port), HOST: '127.0.0.1',
      ALLOW_PRIVATE_NETWORK: 'true', XIANYU_ACCESS_PASSWORD: 'lan-secret-pass',
      XIANYU_MONITOR_DATA_DIR: isolated, TEST_MODE: 'true', PRODUCTION_MODE: 'false',
      XIANYU_MONITOR_CONTROL_TOKEN: control,
    },
  });
  const exited = once(srv, 'exit');
  t.after(async () => { if (srv.exitCode === null && srv.signalCode === null) { srv.kill(); await exited; } });
  const baseUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 150; i++) {
    if (srv.exitCode !== null) throw new Error('lan-auth test server exited prematurely');
    try { if ((await fetch(baseUrl + '/api/health')).ok) break; } catch {}
    await sleep(80);
  }

  // Host header check: private LAN and Tailscale MagicDNS allowed, public domain rejected.
  const rawReq = (reqPath, headers = {}) => new Promise((resolve, reject) => {
    httpGet(baseUrl + reqPath, { headers }, r => {
      let body = ''; r.on('data', c => body += c); r.on('end', () => resolve({ status: r.statusCode, body }));
    }).on('error', reject);
  });
  assert.equal((await rawReq('/api/session', { Host: `192.168.1.50:${port}` })).status, 200);
  assert.equal((await rawReq('/api/session', { Host: `home-box.ts.net:${port}` })).status, 200);
  assert.equal((await rawReq('/api/session', { Host: `public-evil.example:${port}` })).status, 403);
  assert.equal((await rawReq('/api/session', { Host: `192.168.1.50:${port}`, Origin: 'https://evil.example' })).status, 403);

  // Unauthenticated session omits csrfToken and blocks API routes.
  const s0 = await (await fetch(baseUrl + '/api/session')).json();
  assert.deepEqual(s0, { authRequired: true, authenticated: false });
  assert.equal((await fetch(baseUrl + '/api/monitor/dashboard')).status, 401);

  // Wrong password rejected; correct password issues session cookie and csrfToken.
  const badLogin = await fetch(baseUrl + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'wrong' }),
  });
  assert.equal(badLogin.status, 401);
  const okLogin = await fetch(baseUrl + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'lan-secret-pass' }),
  });
  assert.equal(okLogin.status, 200);
  const cookie = okLogin.headers.get('set-cookie').split(';')[0];
  const { csrfToken: authedCsrf } = await okLogin.json();
  assert.ok(cookie.startsWith('xianyu_session=') && authedCsrf);

  // Authenticated requests work, including Feishu notify settings SSRF check & save.
  const authedHeaders = { Cookie: cookie, 'X-CSRF-Token': authedCsrf, 'Content-Type': 'application/json' };
  assert.equal((await fetch(baseUrl + '/api/monitor/dashboard', { headers: authedHeaders })).status, 200);
  const badHook = await fetch(baseUrl + '/api/notify/settings', {
    method: 'PUT', headers: authedHeaders, body: JSON.stringify({ feishuWebhook: 'https://evil.example/hook/1' }),
  });
  assert.equal(badHook.status, 400);
  const okHook = await fetch(baseUrl + '/api/notify/settings', {
    method: 'PUT', headers: authedHeaders,
    body: JSON.stringify({ enabled: true, feishuWebhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-1234', events: { dailySummary: true } }),
  });
  assert.equal(okHook.status, 200);
  const notifyData = await okHook.json();
  assert.equal(notifyData.hasWebhook, true);
  assert.equal(notifyData.events.dailySummary, true);
  assert.ok(!notifyData.webhookMasked.includes('test-1234'));

  // Logout invalidates the session cookie.
  assert.equal((await fetch(baseUrl + '/api/auth/logout', { method: 'POST', headers: authedHeaders })).status, 200);
  assert.equal((await fetch(baseUrl + '/api/monitor/dashboard', { headers: authedHeaders })).status, 401);
});
