import express from 'express';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { MonitorStore } from './lib/db.mjs';
import { dataDir, projectDir } from './lib/paths.mjs';
import { MonitorRunner, getMonitorSettings, saveMonitorSettings, todayBounds } from './lib/monitor.mjs';
import { MonitorScheduler } from './lib/scheduler.mjs';
import { analyzeReply } from './lib/reply.mjs';
import { makeInquiry } from './lib/inquiry.mjs';
import { PROVIDERS, getConfig, saveConfig, getSafeConfig, isConfigured, getCurrentModel, getAvailableModels, setCurrentModel } from './lib/config.mjs';
import { UpdateManager } from './lib/updater.mjs';
import { createLogger, redact } from './lib/logging.mjs';
import { buildDailyReport, reportCsv, reportXlsx } from './lib/reports.mjs';
import { createAccessPolicy, createAuthGate } from './lib/network.mjs';
import { FeishuNotifier } from './lib/notify.mjs';

const processStartedAt=process.env.XIANYU_MONITOR_STARTED_AT||new Date().toISOString();
const version=JSON.parse(fs.readFileSync(path.join(projectDir,'package.json'),'utf8')).version;
const port=Number(process.env.PORT||3000);
const host=(process.env.HOST||'127.0.0.1').trim()||'127.0.0.1';
if(!Number.isInteger(port)||port<1||port>65535)throw new Error('PORT 无效');
const allowPrivateNetwork=process.env.ALLOW_PRIVATE_NETWORK==='true';
const allowedHosts=(process.env.ALLOWED_HOSTS||'').split(',').map(x=>x.trim()).filter(Boolean);
const allowedOrigins=(process.env.ALLOWED_ORIGINS||'').split(',').map(x=>x.trim()).filter(Boolean);
const accessPolicy=createAccessPolicy({listenHost:host,port,allowPrivateNetwork,allowedHosts,allowedOrigins});
const accessPassword=process.env.XIANYU_ACCESS_PASSWORD||'';
const auth=createAuthGate({password:accessPassword});
const novncUrl=(()=>{try{const raw=(process.env.XIANYU_NOVNC_URL||'').trim();if(!raw)return '';const u=new URL(raw);return ['http:','https:'].includes(u.protocol)&&!u.username&&!u.password?u.href:'';}catch{return '';}})();
const instanceId=process.env.XIANYU_MONITOR_INSTANCE_ID||randomUUID();
const controlToken=process.env.XIANYU_MONITOR_CONTROL_TOKEN||randomBytes(32).toString('hex');
const csrfToken=randomBytes(32).toString('hex');
function isProcessAlive(pid){if(!Number.isInteger(pid)||pid<=0)return false;try{process.kill(pid,0);return true;}catch(error){return error?.code!=='ESRCH';}}
fs.mkdirSync(dataDir,{recursive:true});
const instanceLock=path.join(dataDir,'server.lock');
try{fs.writeFileSync(instanceLock,JSON.stringify({pid:process.pid,instanceId}),{flag:'wx'});}
catch(error){
  if(error?.code!=='EEXIST')throw error;
  let old;try{old=JSON.parse(fs.readFileSync(instanceLock,'utf8'));}catch{}
  if(isProcessAlive(old?.pid))throw new Error('此数据目录已有后台服务，请使用原实例');
  fs.unlinkSync(instanceLock);
  fs.writeFileSync(instanceLock,JSON.stringify({pid:process.pid,instanceId}),{flag:'wx'});
}
const releaseLock=()=>{try{const current=JSON.parse(fs.readFileSync(instanceLock,'utf8'));if(current.instanceId===instanceId)fs.unlinkSync(instanceLock);}catch{}};
process.on('exit',releaseLock);
const store=new MonitorStore(undefined,{migrateLegacy:process.env.TEST_MODE!=='true'});
let notifier;
const allSecrets=()=>[getConfig().apiKey,controlToken,csrfToken,accessPassword,...(notifier?notifier.getSecrets():[])].filter(Boolean);
const logger=createLogger(dataDir,{secrets:allSecrets});
notifier=new FeishuNotifier(store,{dataDir,logger});
// A failed migration can leave valid SQLite pages but incomplete contact history.
// Do not log raw JSON parser errors: they can contain fragments of old messages.
const migrationIssue=store.migrationError?'旧任务迁移失败，已暂停监测和联系登记。请检查原 JSON 格式、备份目录权限及磁盘空间，修复后重启。':null;
if(migrationIssue)logger.log('ERROR','migration:failed',{reason:migrationIssue});
const app=express();app.disable('x-powered-by');
const server=createServer(app);
server.keepAliveTimeout=65000;
server.headersTimeout=66000;
let maintenance=process.env.XIANYU_MONITOR_UPDATE_BOOT==='1', activeJobs=0, stopping=false, shutdownPending=false, backupTimer;
const isControl=req=>equalToken(req.headers['x-xianyu-control'],controlToken);
function equalToken(left,right){if(typeof left!=='string')return false;const a=Buffer.from(left),b=Buffer.from(right);return a.length===b.length&&timingSafeEqual(a,b);}
function validHost(req){return accessPolicy.isValidHost(req);}
function validOrigin(req){return accessPolicy.isValidOrigin(req);}
const wss=new WebSocketServer({server,maxPayload:65536,verifyClient:({req},done)=>done(validHost(req)&&accessPolicy.isValidOrigin(req,{requireOrigin:true})&&auth.isAuthenticated(req),403)});
function broadcast(event){
  logger.log(event.event.includes('error')?'ERROR':'INFO',event.event,event.data||{});
  for(const ws of wss.clients)if(ws.readyState===1)ws.send(JSON.stringify(event));
  if(event.event==='monitor:qualified'&&event.data?.productId){
    const product=store.getProduct(event.data.productId);
    if(product)notifier.notifyQualified(product,event.data.inquiryDraft||'').catch(()=>{});
  }
  if(event.event==='monitor:reply'&&event.data?.replyId){
    const product=event.data.productId?store.getProduct(event.data.productId):null;
    notifier.notifyReply({product,replyId:event.data.replyId,text:event.data.text,classification:event.data.classification}).catch(()=>{});
  }
  if(event.event==='monitor:finished'){
    activeJobs++;
    Promise.resolve().then(async()=>{
      const report=buildDailyReport(store),dir=path.join(dataDir,'reports');
      fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,report.day+'.csv'),reportCsv(report));
      fs.writeFileSync(path.join(dir,report.day+'.xlsx'),await reportXlsx(report));
      if(event.data?.error||(event.data?.stats?.errors||0)>0){
        await notifier.notifyTaskError({runId:event.data?.runId,error:event.data?.error,stats:event.data?.stats});
      }
      await notifier.notifyDailySummary({report,runId:event.data?.runId});
    }).catch(error=>logger.log('ERROR','report:failed',{error:error.message})).finally(()=>{
      activeJobs--;
      maybeCompleteShutdown();
    });
  }
}
const runner=new MonitorRunner(store,{onEvent:broadcast});
// Imports supply their own details, and use the same two filtering stages without any platform adapter.
const manualRunner=new MonitorRunner(store,{adapter:{detail:async item=>item},messageAdapter:null,onEvent:event=>{
  if(event.event==='monitor:qualified'&&event.data?.productId){
    const product=store.getProduct(event.data.productId);
    if(product)notifier.notifyQualified(product,event.data.inquiryDraft||'').catch(()=>{});
  }
}});
const scheduler=new MonitorScheduler(store,runner);
function fail(res,error,status=400){logger.log(status>=500?'ERROR':'WARNING','api:error',{error:error.message});res.status(status).json({error:redact(error.message||String(error),allSecrets())});}
const route=fn=>(req,res,next)=>Promise.resolve().then(()=>fn(req,res)).catch(next);
const job=fn=>route(async(req,res)=>{activeJobs++;try{return await fn(req,res);}finally{activeJobs--;maybeCompleteShutdown();}});
function requireIdle(){if(runner.running||activeJobs>0)throw new Error('任务或数据操作进行中，请稍后再试');}
function maybeCompleteShutdown(){if(shutdownPending&&!runner.running&&activeJobs===0&&!updater.busy)shutdown();}
async function shutdown(){
  if(stopping)return;stopping=true;maintenance=true;scheduler.stop();clearInterval(backupTimer);
  for(const ws of wss.clients)ws.close();
  server.close(()=>{store.close();releaseLock();process.exit(0);});
  setTimeout(()=>{try{store.close();}catch{}releaseLock();process.exit(0);},5000).unref();
}
const updater=new UpdateManager({dataDir,projectDir,currentVersion:version,port,
  repository:()=>store.getSetting('update_repository',''),
  prepareUpdate:async()=>{requireIdle();maintenance=true;scheduler.stop();try{return {databaseBackup:await store.backup({prefix:'pre-update',keep:20}),databaseFile:store.filename};}catch(e){if(!stopping&&!shutdownPending){maintenance=false;if(!migrationIssue)scheduler.start();}throw e;}},
  resume:()=>{if(!stopping&&!shutdownPending){maintenance=false;if(process.env.XIANYU_MONITOR_UPDATE_BOOT!=='1'&&!migrationIssue)scheduler.start();}maybeCompleteShutdown();},shutdown});

app.use((req,res,next)=>{
  res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('X-Frame-Options','DENY');res.setHeader('Cache-Control','no-store');
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: http:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  if(!validHost(req)||!validOrigin(req))return res.status(403).json({error:'仅允许本机或已授权内网同源请求'});
  const control=isControl(req)&&req.path.startsWith('/api/service/');
  const publicAuthPath=['/api/health','/api/session','/api/auth/login','/api/auth/logout'].includes(req.path);
  if(auth.enabled&&req.path.startsWith('/api/')&&!publicAuthPath&&!control&&!auth.isAuthenticated(req)){
    return res.status(401).json({error:'请先输入访问口令登录',authRequired:true});
  }
  if(!['GET','HEAD','OPTIONS'].includes(req.method)){
    const loginPost=req.path==='/api/auth/login';
    if(!control&&!loginPost&&!equalToken(req.headers['x-csrf-token'],csrfToken))return res.status(403).json({error:'页面会话已失效，请刷新'});
    if(migrationIssue&&!['/api/service/stop','/api/service/restart','/api/monitor/backups','/api/monitor/backups/restore','/api/auth/login','/api/auth/logout'].includes(req.path))return res.status(503).json({error:migrationIssue});
    if(maintenance&&!req.path.startsWith('/api/service/')&&!req.path.startsWith('/api/auth/'))return res.status(503).json({error:'维护期间暂停数据写入'});
  }
  next();
});
app.use(express.json({limit:'2mb'}));
// Body parsing is asynchronous; check again if a backup/upgrade started during upload.
app.use((req,res,next)=>maintenance&&!['GET','HEAD','OPTIONS'].includes(req.method)&&!req.path.startsWith('/api/service/')&&!req.path.startsWith('/api/auth/')
  ? res.status(503).json({error:'维护期间暂停数据写入'}) : next());
app.get('/',(_req,res)=>res.redirect('/monitor.html'));
app.get('/index.html',(_req,res)=>res.redirect('/monitor.html#archive'));
app.use(express.static(path.join(projectDir,'public'),{index:false}));
app.get('/api/session',(req,res)=>{
  const authenticated=auth.isAuthenticated(req);
  res.json(authenticated?{csrfToken,authRequired:auth.enabled,authenticated:true}:{authRequired:true,authenticated:false});
});
app.post('/api/auth/login',route((req,res)=>{
  if(!auth.enabled)return res.json({ok:true,csrfToken,authRequired:false});
  if(!auth.checkRateLimit(req))return res.status(429).json({error:'尝试次数过多，请 5 分钟后再试'});
  if(!auth.verifyPassword(req.body?.password)){
    auth.recordFailure(req);
    logger.log('WARNING','auth:failed',{});
    return res.status(401).json({error:'访问口令错误'});
  }
  auth.clearFailures(req);
  auth.issueSession(res,req);
  logger.log('INFO','auth:login',{});
  res.json({ok:true,csrfToken,authRequired:true});
}));
app.post('/api/auth/logout',route((req,res)=>{
  auth.clearSession(req,res);
  res.json({ok:true});
}));
app.get('/api/health',(_req,res)=>{
  if(migrationIssue)return res.status(503).json({ok:false,app:'XianyuMonitor',version,instanceId,pid:process.pid,database:'migration_error',maintenance,issue:migrationIssue});
  try{const ok=store.db.prepare('PRAGMA quick_check').get().quick_check==='ok';res.status(ok?200:503).json({ok,app:'XianyuMonitor',version,instanceId,pid:process.pid,database:ok?'ok':'error',maintenance});}
  catch(e){res.status(503).json({ok:false,app:'XianyuMonitor',version,instanceId,pid:process.pid,database:'error'});}
});
app.get('/api/service/status',(_req,res)=>res.json({running:true,pid:process.pid,version,maintenance,issue:migrationIssue,taskRunning:runner.running,nextRun:migrationIssue?null:scheduler.nextRun()}));
app.post('/api/service/activate',route((req,res)=>{
  if(!isControl(req))return res.status(403).json({error:'控制凭据无效'});
  if(process.env.XIANYU_MONITOR_UPDATE_BOOT!=='1')return res.status(409).json({error:'当前不处于候选版本健康检查阶段'});
  maintenance=false;delete process.env.XIANYU_MONITOR_UPDATE_BOOT;activate();res.json({ok:true});
}));
for(const command of ['stop','restart'])app.post('/api/service/'+command,route((req,res)=>{
  requireIdle();if(updater.busy)throw new Error('升级进行中不能操作后台服务');
  res.json({ok:true});
  if(command==='restart'){
    const child=spawn(process.execPath,[path.join(projectDir,'scripts','service.mjs'),'restart'],{cwd:projectDir,detached:true,windowsHide:true,stdio:'ignore',env:{...process.env,PORT:String(port)}});
    child.unref();
  }else setTimeout(shutdown,100).unref();
}));
app.get('/api/capabilities',(_req,res)=>res.json({...runner.adapter.capabilities,productionMode:process.env.PRODUCTION_MODE==='true',testMode:process.env.TEST_MODE==='true',platform:process.platform,allowPrivateNetwork:accessPolicy.allowPrivateNetwork,authRequired:auth.enabled,novncUrl}));
app.get('/api/monitor/settings',(_req,res)=>res.json(getMonitorSettings(store)));
app.put('/api/monitor/settings',route((req,res)=>res.json(saveMonitorSettings(store,req.body))));
app.get('/api/monitor/dashboard',(_req,res)=>{const b=todayBounds();res.json({...store.dashboard(b.start,b.end),nextRun:scheduler.nextRun(),running:runner.running,day:b.day});});
function pagination(req){
  const limit=Number(req.query.limit??50),offset=Number(req.query.offset??0);
  if(!Number.isInteger(limit)||limit<1||limit>500||!Number.isInteger(offset)||offset<0)throw new Error('分页参数无效');
  return {limit,offset};
}
for(const [name,method]of [['products','listProducts'],['sellers','listSellers'],['contacts','listContacts'],['replies','listReplies'],['runs','listRuns']]){
  app.get('/api/monitor/'+name,route((req,res)=>{
    const options=pagination(req);
    if(name==='products'){options.status=req.query.status||undefined;options.withSummary=true;}
    res.json(store[method](options));
  }));
}
app.get('/api/monitor/products/:id',route((req,res)=>{
  const p=store.getProduct(Number(req.params.id));if(!p)return res.status(404).json({error:'商品不存在'});
  res.json({product:p,contacts:store.db.prepare('SELECT * FROM contact_history WHERE seller_id=? ORDER BY id DESC').all(p.seller_id),replies:store.db.prepare('SELECT * FROM replies WHERE seller_id=? ORDER BY id DESC').all(p.seller_id)});
}));
app.get('/api/monitor/sellers/:id',route((req,res)=>{
  const seller=store.db.prepare('SELECT * FROM sellers WHERE seller_id=?').get(req.params.id);
  if(!seller)return res.status(404).json({error:'卖家不存在'});
  res.json({seller,products:store.db.prepare('SELECT * FROM products WHERE seller_id=? ORDER BY id DESC').all(req.params.id),contacts:store.db.prepare('SELECT * FROM contact_history WHERE seller_id=? ORDER BY id DESC').all(req.params.id),replies:store.db.prepare('SELECT * FROM replies WHERE seller_id=? ORDER BY id DESC').all(req.params.id)});
}));
app.put('/api/monitor/sellers/:id/notes',route((req,res)=>{
  if(typeof req.body.notes!=='string'||req.body.notes.length>2000)throw new Error('备注不能超过 2000 字');
  store.db.prepare('UPDATE sellers SET notes=? WHERE seller_id=?').run(req.body.notes,req.params.id);res.json({ok:true});
}));
app.post('/api/monitor/sellers/contact-history',route((req,res)=>{
  if (req.body?.confirmed !== true) throw new Error('请确认这些卖家此前确实已联系');
  const result = store.registerHistoricalContacts(req.body.sellerIds);
  logger.log('INFO','contact:historical-import',result);
  res.json(result);
}));
app.post('/api/monitor/run',job(async(_req,res)=>{
  if(runner.running)return res.status(409).json({error:'监测任务已在运行'});
  const result=await runner.run();res.status(result.status==='error'?503:200).json(result);
}));
async function analyzeSupplied(item,sellerDrafts=new Set()){
  await manualRunner.processProduct(item,{settings:getMonitorSettings(store),at:new Date(),ai:true,
    stats:{found:0,qualified:0,skipped:0,contacted:0,errors:0,duplicates:0},sellerDrafts});
  return store.getProductByPlatformId(item.id);
}
app.post('/api/monitor/products/:id/analyze',job(async(req,res)=>{
  const p=store.getProduct(Number(req.params.id));if(!p)return res.status(404).json({error:'商品不存在'});
  if(['contacting','contacted','seller_contacted','waiting_reply','has_invoice','has_order','no_proof','seller_refused','closed'].includes(p.status))throw new Error('该商品已跟进或关闭，请保留现有处理状态');
  store.setProductStatus(p.id,'pending_review');
  res.json(await analyzeSupplied({id:p.platform_product_id,title:p.title,price:p.price,description:p.description,sellerId:p.seller_id,sellerName:p.seller_name,sellerLocation:p.seller_location||undefined,personalSeller:p.personal_seller===null||p.personal_seller===undefined?undefined:Boolean(p.personal_seller),url:p.url,image:p.image,publishTime:p.publish_time,publishSource:p.publish_confidence==='verified'?'first_publish':undefined}));
}));
app.post('/api/monitor/import',job(async(req,res)=>{
  const items=req.body.items;if(!Array.isArray(items)||!items.length||items.length>500)throw new Error('每次导入 1—500 个商品');
  for(const item of items){
    if(!item||typeof item!=='object'||typeof (item.platform_product_id||item.id)!=='string'||!(item.platform_product_id||item.id).trim()||typeof item.title!=='string')throw new Error('商品必须包含字符串 id 和 title');
    for(const key of ['title','description','sellerId','seller_id','sellerName','seller_name','url','href','image','publishTime','publishSource'])if(item[key]!==undefined&&item[key]!==null&&(typeof item[key]!=='string'||item[key].length>10000))throw new Error('商品字段格式无效');
    for(const key of ['url','href','image'])if(item[key]){const u=new URL(item[key]);if(!['https:','http:'].includes(u.protocol)||u.username||u.password)throw new Error('商品链接仅支持 HTTP(S)');}
    if(item.personalSeller!==undefined&&typeof item.personalSeller!=='boolean')throw new Error('个人卖家标记需为布尔值');
    if(item.sellerLocation!==undefined&&typeof item.sellerLocation!=='string')throw new Error('地区必须是文字');
    if(item.price!=null&&!['number','string'].includes(typeof item.price))throw new Error('价格格式无效');
  }
  let created=0;const sellerDrafts=new Set();
  for(const input of items){
    const item=Object.fromEntries(['title','description','price','sellerName','sellerLocation','personalSeller','url','href','image','publishTime','publishSource'].map(k=>[k,input[k]]));
    item.id=input.platform_product_id||input.id;item.sellerId=input.sellerId||input.seller_id;
    if(store.getProductByPlatformId(item.id))continue;
    await analyzeSupplied(item,sellerDrafts);created++;
  }
  logger.log('INFO','manual:import',{count:items.length,created});res.json({ok:true,count:items.length,created});
}));
app.post('/api/monitor/products/:id/status',route((req,res)=>{
  if(!['pending_review','closed'].includes(req.body.status))throw new Error('状态不允许手工设置');
  if(!store.getProduct(Number(req.params.id)))return res.status(404).json({error:'商品不存在'});
  store.setProductStatus(Number(req.params.id),req.body.status);res.json({ok:true});
}));
app.post('/api/monitor/contacts/manual',route((req,res)=>{
  const p=store.getProduct(Number(req.body.productId));if(!p?.seller_id)throw new Error('商品不存在或缺少稳定 seller_id');
  if(req.body.confirmed!==true)throw new Error('请确认已在平台人工发送询价');
  if(p.status!=='pending_contact')return res.status(409).json({error:'商品不处于待询价状态'});
  const id=store.reserveContact(p.seller_id,p.id,makeInquiry(p));if(!id)return res.status(409).json({error:'卖家已有成功或待核实联系记录'});
  store.completeContact(id,'用户确认已人工发送');logger.log('INFO','contact:manual',{contactId:id});res.json({ok:true,id});
}));
app.post('/api/monitor/replies/manual',job(async(req,res)=>{
  const p=store.getProduct(Number(req.body.productId));if(!p?.seller_id||!store.hasContactGuard(p.seller_id))throw new Error('商品不存在或无联系记录');
  if(typeof req.body.text!=='string'||!req.body.text.trim()||req.body.text.length>10000)throw new Error('回复内容应为 1—10000 字');
  const classification=await analyzeReply(req.body.text);
  const id=store.addReply({sellerId:p.seller_id,productId:p.id,text:req.body.text,classification});
  notifier.notifyReply({product:store.getProduct(p.id),replyId:id,text:req.body.text,classification}).catch(()=>{});
  res.json({ok:true,id,classification});
}));
app.get('/api/notify/settings',(_req,res)=>res.json(notifier.getSafeSettings()));
app.put('/api/notify/settings',route((req,res)=>res.json(notifier.saveSettings(req.body))));
app.post('/api/notify/test',job(async(_req,res)=>res.json(await notifier.sendTest())));
app.get('/api/monitor/logs',route((req,res)=>res.json(logger.read({...pagination(req),level:req.query.level}))));
app.get('/api/monitor/backups',(_req,res)=>res.json(store.listBackups()));
app.post('/api/monitor/backups',job(async(_req,res)=>res.json({ok:true,filename:path.basename(await store.backup({prefix:'manual',keep:20}))})));
app.post('/api/monitor/backups/restore',route(async(req,res)=>{
  requireIdle();
  if(updater.busy)throw new Error('升级进行中不能恢复备份');
  activeJobs++;maintenance=true;scheduler.stop();
  try{await store.restoreBackup(req.body.name);logger.log('INFO','backup:restore',{});res.json({ok:true});}
  finally{
    activeJobs--;
    if(!stopping&&!shutdownPending){maintenance=false;if(!migrationIssue)scheduler.start();}
    maybeCompleteShutdown();
  }
}));
for(const format of ['csv','xlsx'])app.get('/api/monitor/report.'+format,route(async(req,res)=>{
  const report=buildDailyReport(store,{day:req.query.day});
  res.setHeader('Content-Type',format==='csv'?'text/csv; charset=utf-8':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition','attachment; filename="xianyu-report-'+report.day+'.'+format+'"');
  res.send(format==='csv'?reportCsv(report):await reportXlsx(report));
}));
app.get('/api/providers',(_req,res)=>res.json(PROVIDERS));
app.get('/api/config',(_req,res)=>res.json(getSafeConfig()));
app.post('/api/config',route((req,res)=>{
  const update={};for(const key of ['provider','apiKey','baseUrl','model','customModels'])if(req.body[key]!==undefined)update[key]=req.body[key];
  const previous=getConfig();
  if('baseUrl' in update){
    if(typeof update.baseUrl!=='string')throw new Error('API 地址无效');
    if(update.baseUrl===''){
      if(!('apiKey' in update))update.apiKey='';
    }else{
      let nextOrigin, prevOrigin;
      try{nextOrigin=new URL(update.baseUrl).origin;}catch{throw new Error('API 地址无效');}
      try{prevOrigin=previous.baseUrl?new URL(previous.baseUrl).origin:'';}catch{prevOrigin='';}
      if(prevOrigin!==nextOrigin&&!('apiKey' in update))update.apiKey='';
    }
  }
  saveConfig(update);res.json({ok:true,config:getSafeConfig()});
}));
app.post('/api/config/test',job(async(_req,res)=>{
  const cfg=getConfig();if(!isConfigured())throw new Error('请先填写 API 密钥、服务地址和模型');
  const response=await fetch(cfg.baseUrl.replace(/\/$/,'')+'/chat/completions',{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+cfg.apiKey,'Content-Type':'application/json'},body:JSON.stringify({model:cfg.model,messages:[{role:'user',content:'回复OK'}],max_tokens:10}),signal:AbortSignal.timeout(15000)});
  await response.body?.cancel();
  res.json({ok:response.ok,status:response.status});
}));
app.get('/api/tasks',(_req,res)=>res.json(store.db.prepare('SELECT snapshot FROM legacy_tasks').all().map(row=>JSON.parse(row.snapshot))));
app.get('/api/tasks/:id',(req,res)=>{const row=store.db.prepare('SELECT snapshot FROM legacy_tasks WHERE id=?').get(req.params.id);res.status(row?200:404).json(row?JSON.parse(row.snapshot):{error:'旧任务不存在'});});
app.all('/api/tasks*',(req,res)=>res.status(410).json({error:'旧任务已归档为只读，请使用监测中心'}));
app.get('/api/model',(_req,res)=>res.json({current:getCurrentModel(),models:getAvailableModels()}));
app.post('/api/model',route((req,res)=>{if(typeof req.body.modelId!=='string'||!req.body.modelId.trim())throw new Error('模型名无效');setCurrentModel(req.body.modelId);res.json({ok:true,current:getCurrentModel()});}));
app.get('/api/updates',(_req,res)=>res.json(updater.status()));
function validRepository(repo){
  if(typeof repo!=='string'||!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo))return false;
  const [owner,name]=repo.split('/');
  if(owner==='.'||owner==='..'||name==='.'||name==='..')return false;
  return repo.toLowerCase()!=='disrush/xianyu-hunter';
}
app.put('/api/updates/repository',route((req,res)=>{if(!validRepository(req.body.repository))throw new Error('请填写用户自己的 owner/repository');store.setSetting('update_repository',req.body.repository);res.json(updater.status());}));
app.post('/api/updates/check',route(async(_req,res)=>res.json(await updater.check())));
app.post('/api/updates/apply',route(async(_req,res)=>res.json(await updater.apply())));
app.use((error,_req,res,_next)=>fail(res,error.type==='entity.parse.failed'?new Error('请求体不是有效 JSON'):error,error.status||400));
async function ensureBackup(){
  if(maintenance||activeJobs)return;const day=todayBounds().day;if(store.getSetting('last_daily_backup')===day)return;
  activeJobs++;try{await store.backup({prefix:'daily',keep:7});store.setSetting('last_daily_backup',day);logger.log('INFO','backup:daily',{});}catch(e){logger.log('ERROR','backup:failed',{error:e.message});}finally{activeJobs--;maybeCompleteShutdown();}
}
function activate(){
  if(migrationIssue)return;
  scheduler.start();ensureBackup();if(!backupTimer)backupTimer=setInterval(ensureBackup,3600000).unref();
}
function writeServiceState(){
  const statePath=path.join(dataDir,'service.json');
  const tempPath=path.join(dataDir,`service.json.${process.pid}.tmp`);
  const payload=JSON.stringify({app:'XianyuMonitor',pid:process.pid,instanceId,controlToken,port,appDir:projectDir,startedAt:processStartedAt});
  fs.writeFileSync(tempPath,payload,{mode:0o600});
  try{fs.renameSync(tempPath,statePath);}
  catch(error){
    try{fs.unlinkSync(tempPath);}catch{}
    try{
      const saved=JSON.parse(fs.readFileSync(statePath,'utf8'));
      if(saved?.instanceId===instanceId&&saved.pid===process.pid&&saved.controlToken===controlToken)return;
    }catch{}
    fs.writeFileSync(statePath,payload,{mode:0o600});
  }
}
function requestShutdown(){
  if(runner.running||activeJobs>0||updater.busy){shutdownPending=true;maintenance=true;scheduler.stop();}
  else shutdown();
}
server.on('error',error=>{logger.log('ERROR','server:error',{error:error.message});store.close();releaseLock();process.exitCode=1;});
server.listen(port,host,()=>{writeServiceState();logger.log('INFO','server:started',{port,version});console.log('闲鱼监测助手: http://'+host+':'+port);if(!maintenance)activate();});
process.on('SIGINT',requestShutdown);
process.on('SIGTERM',requestShutdown);
