const $ = id => document.getElementById(id);
const statusNames = { new:'新发现',pending_review:'待核实',qualified:'符合要求',rejected:'已排除',seller_contacted:'卖家已联系',pending_contact:'待首次询价',contacting:'正在发送',contacted:'首次询价成功',waiting_reply:'等待回复',has_invoice:'有发票',has_order:'有订单',no_proof:'无凭证',seller_refused:'拒绝提供',closed:'流程结束',error:'异常' };
const categoryNames = { A:'有原始发票',B:'有官方订单',C:'有其他凭证',D:'无凭证',E:'稍后提供',F:'未明确回答',G:'拒绝提供' };
const statNames = { found:'今日发现',qualified:'今日符合',rejected:'今日排除',contactedSellers:'历史已联系卖家',newContacts:'今日新联系',waitingReply:'等待回复',hasInvoice:'有发票',hasOrder:'有订单记录',hasOrderScreenshot:'已确认有订单截图',noProof:'无凭证',errors:'异常任务' };
const contactNames = {success:'已联系',reserved:'正在发送',uncertain:'发送结果待核实',failed:'发送失败'};
const decisionNames = {pass:'通过',reject:'排除',uncertain:'待核实'};
const capabilityNames = {test:'模拟',verified:'已验证',unverified:'未验证',restricted:'受平台权限限制'};
const runNames = {running:'运行中',completed:'已完成',interrupted:'中断待恢复',error:'异常'};
let providerPresets = [];
let productRows = [];
let serverPlatform = 'win32';
const offsets={products:0,sellers:0,contacts:0,replies:0,runs:0};
const paginationControls={};
let dialogSeq=0;
let dialogAbort=null;
let sessionPromise=fetch('/api/session').then(r=>r.json());
function safeUrl(value){try{const u=new URL(value);return ['http:','https:'].includes(u.protocol)&&!u.username&&!u.password?u.href:null}catch{return null}}

function requireLogin() {
  const dlg=$('auth-dialog');
  if(!dlg.open)dlg.showModal();
  $('auth-password').focus();
}

async function api(url, options={}) {
  const auth=await sessionPromise;
  const headers={'Content-Type':'application/json',...(auth.csrfToken?{'X-CSRF-Token':auth.csrfToken}:{}),...options.headers};
  const response = await fetch(url, { ...options, headers });
  const data = await response.json();
  if (response.status === 401 && data.authRequired) {
    requireLogin();
    throw new Error(data.error || '请先输入访问口令登录');
  }
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function notice(text, good=false) { $('notice').textContent=text; $('notice').style.color=good?'#126b47':'#a53324'; }
function td(row, value) { const cell=document.createElement('td'); cell.textContent=value ?? ''; row.append(cell); return cell; }
function button(label, action) { const b=document.createElement('button'); b.textContent=label; b.addEventListener('click', action); return b; }
function clear(id) { $(id).replaceChildren(); }
function stamp(value) { return value ? new Date(value).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}) : '待核实'; }
function lines(value) { return value.split(/\r?\n/).map(x=>x.trim()).filter(Boolean); }
function yesNo(value) { return value===1 || value===true ? '有' : value===0 || value===false ? '无' : '未确认'; }
function contactLabel(row) { return contactNames[row.contact_state] || (row.contacted ? '已联系' : row.seller_id ? '无本机联系记录' : '卖家身份待核实'); }
function analysisOf(product) { try { return JSON.parse(product.ai_result) || {}; } catch { return {}; } }
function stageText(stage) {
  if(!stage) return '尚无判断';
  const source=stage.source==='rules_and_ai'?'规则与 AI':'规则';
  const confidence=Number.isFinite(stage.confidence)?`，置信度 ${Math.round(stage.confidence*100)}%`:'';
  return `${source} · ${decisionNames[stage.decision]||'待核实'}${confidence}\n${stage.reason||''}`.trim();
}
function historyText(contacts,replies) {
  const messages=contacts.map(c=>`${stamp(c.send_time||c.created_at)} · ${contactNames[c.send_status]||'待核实'}\n${c.message||c.send_result||''}`);
  const answers=replies.map(r=>`${stamp(r.reply_time)} · ${categoryNames[r.ai_classification]||'待核实'}\n${r.reply_text}`);
  return `联系记录\n${messages.join('\n\n')||'暂无'}\n\n卖家回复\n${answers.join('\n\n')||'暂无'}`;
}

async function dashboard() {
  const d=await api('/api/monitor/dashboard'); clear('stats');
  for(const [key,label] of Object.entries(statNames)) {
    const card=document.createElement('div'); card.className='stat';
    const title=document.createElement('span'); title.textContent=label;
    const count=document.createElement('strong'); count.textContent=d[key];
    card.append(title,count); $('stats').append(card);
  }
  $('next-run').textContent=`下一次执行：${d.nextRun?stamp(d.nextRun):'未安排'} · ${d.running?'任务运行中':'空闲'}`;
  const service=await api('/api/service/status');$('service-state').textContent=`后台服务：${service.issue|| (service.maintenance?'维护中':'运行中')} · v${service.version}`;
}

function updatePagination(view, rowCount) {
  const ctrl=paginationControls[view];
  if(!ctrl)return;
  ctrl.label.textContent=`第 ${offsets[view]/50+1} 页`;
  ctrl.prev.disabled=offsets[view]===0;
  ctrl.next.disabled=rowCount<50;
}

async function showProduct(p) {
  dialogAbort?.abort();
  const seq=++dialogSeq;
  dialogAbort=new AbortController();
  $('dialog-title').textContent=p.title || '商品详情';
  const result=analysisOf(p);
  const detail=[`商品 ID：${p.platform_product_id}`,`卖家 ID：${p.seller_id||'待核实'}`,`商品描述：${p.description||'无'}`,
    `首次发布时间：${stamp(p.publish_time)}`,`商品状态：${statusNames[p.status]||p.status}`,
    `一级粗筛：${stageText(result.coarse)}`,`二级细筛：${stageText(result.fine)}`];
  if(result.fine) detail.push(`首次发布判断：${result.fine.publishReason||'待核实'}`);
  if(result.reason) detail.push(`处理原因：${result.reason}`);
  detail.push(`询价草稿：\n${result.inquiryDraft||'尚无草稿'}`);
  $('dialog-content').textContent=detail.join('\n\n');
  if(!$('product-dialog').open)$('product-dialog').showModal();
  try{
    const h=await api(`/api/monitor/products/${p.id}`,{signal:dialogAbort.signal});
    if(seq!==dialogSeq||!$('product-dialog').open)return;
    $('dialog-content').textContent+='\n\n'+historyText(h.contacts,h.replies);
  }catch(e){if(e.name!=='AbortError')notice(e.message)}
}

async function products() {
  productRows=await api(`/api/monitor/products?limit=50&offset=${offsets.products}`); clear('products-body');
  updatePagination('products', productRows.length);
  for(const p of productRows) {
    const tr=document.createElement('tr');
    const first=td(tr,''); if(safeUrl(p.image)){const img=document.createElement('img');img.src=safeUrl(p.image);img.alt='商品图片';img.loading='lazy';first.append(img)}
    const link=document.createElement('a'); if(safeUrl(p.url))link.href=safeUrl(p.url);link.textContent=p.title||p.platform_product_id;link.target='_blank';link.rel='noopener noreferrer';first.append(link);
    td(tr,p.price);td(tr,`${p.seller_name||''}\n${p.seller_id||'ID 待核实'}`);
    td(tr,p.publish_confidence==='verified'?stamp(p.publish_time):'发布时间待核实');td(tr,stamp(p.first_seen_time));
    const analysis=analysisOf(p);
    const judgment=td(tr,analysis.reason||stageText(analysis.fine||analysis.coarse));
    judgment.classList.add('judgment');
    td(tr,statusNames[p.status]||p.status);td(tr,contactLabel(p));
    td(tr,yesNo(p.has_invoice));td(tr,yesNo(p.has_order));td(tr,yesNo(p.has_order_screenshot));
    const actions=td(tr,'');actions.append(button('详情',()=>showProduct(p)));
    if(['new','error','pending_review','rejected','qualified','pending_contact'].includes(p.status))actions.append(button('重新分析',async()=>{try{await api(`/api/monitor/products/${p.id}/analyze`,{method:'POST'});await products()}catch(e){notice(e.message)}}));
    if(p.status==='pending_contact') actions.append(button('已人工发送',async()=>{
      if(!confirm(`请先在闲鱼手工发送询价，再确认记录卖家 ${p.seller_id} 为已联系。`))return;
      try{await api('/api/monitor/contacts/manual',{method:'POST',body:JSON.stringify({productId:p.id,confirmed:true})});notice('已记录人工发送',true);await products();await dashboard()}catch(e){notice(e.message)}
    }));
    if(p.status!=='closed') actions.append(button('停止跟进',async()=>{
      try{await api(`/api/monitor/products/${p.id}/status`,{method:'POST',body:JSON.stringify({status:'closed'})});await products()}catch(e){notice(e.message)}
    }));
    if(['success','reserved','uncertain'].includes(p.contact_state)&&!['closed','rejected'].includes(p.status)) actions.append(button('录入回复',async()=>{
      const text=prompt('请粘贴卖家回复：');if(!text)return;
      try{const r=await api('/api/monitor/replies/manual',{method:'POST',body:JSON.stringify({productId:p.id,text})});notice(`回复已分类：${categoryNames[r.classification.category]}`,true);await products();await dashboard()}catch(e){notice(e.message)}
    }));
    $('products-body').append(tr);
  }
}

async function simpleTable(url,bodyId,columns) {
  const view=bodyId.replace('-body','');const rows=await api(`${url}?limit=50&offset=${offsets[view]||0}`);clear(bodyId);
  updatePagination(view, rows.length);
  for(const item of rows) {const tr=document.createElement('tr');for(const column of columns) td(tr,column(item));
    if(view==='sellers'){
      const cell=td(tr,'');
      cell.append(button('历史与备注',async()=>{
        dialogAbort?.abort();
        const seq=++dialogSeq;
        dialogAbort=new AbortController();
        try{
          const h=await api(`/api/monitor/sellers/${encodeURIComponent(item.seller_id)}`,{signal:dialogAbort.signal});
          if(seq!==dialogSeq)return;
          const items=h.products.map(p=>`${p.title||p.platform_product_id} · ${statusNames[p.status]||p.status}`);
          $('dialog-title').textContent='卖家历史';
          $('dialog-content').textContent=`卖家 ID：${item.seller_id}\n备注：${h.seller.notes||'未填写'}\n\n发现的商品\n${items.join('\n')||'暂无'}\n\n${historyText(h.contacts,h.replies)}`;
          if(!$('product-dialog').open)$('product-dialog').showModal();
        }catch(e){if(e.name!=='AbortError')notice(e.message)}
      }));
      cell.append(button('编辑备注',async()=>{const notes=prompt('卖家备注',item.notes||'');if(notes===null)return;try{await api(`/api/monitor/sellers/${encodeURIComponent(item.seller_id)}/notes`,{method:'PUT',body:JSON.stringify({notes})});await load('sellers')}catch(e){notice(e.message)}}));
    }
    $(bodyId).append(tr)}
}

async function settings() {
  const s=await api('/api/monitor/settings');
  $('keywords').value=s.keywords.join('\n');$('schedule').value=s.schedule.join('\n');
  $('price-min').value=s.priceMin??'';$('price-max').value=s.priceMax??'';$('region').value=s.region;
  $('publish-within-hours').value=s.publishWithinHours??'';
  $('max-pages').value=s.maxPages;$('max-products').value=s.maxProducts;
  $('include-keywords').value=s.includeKeywords.join('\n');$('exclude-keywords').value=s.excludeKeywords.join('\n');
  $('personal-seller').checked=s.personalSeller;$('paused').checked=s.paused;
  $('primary-node').checked=s.primaryNode!==false;
  providerPresets=await api('/api/providers');clear('provider');$('provider').append(new Option('请选择服务商',''));
  for(const p of providerPresets)$('provider').append(new Option(p.name,p.id));
  const ai=await api('/api/config');$('provider').value=ai.provider;$('model').value=ai.model;
  showModelOptions(providerPresets.find(p=>p.id===ai.provider));
  $('base-url').value=ai.baseUrl;$('api-key').value='';
  $('key-status').textContent=ai.hasKey?(ai.keySource==='env'?`已通过环境变量配置 ${ai.apiKey}`:`已保存 ${ai.apiKey}`):'未设置';
  const n=await api('/api/notify/settings');
  $('notify-enabled').checked=Boolean(n.enabled);
  $('notify-webhook').value='';
  $('notify-webhook-status').textContent=n.hasWebhook?(n.webhookSource==='env'?`已通过环境变量配置 ${n.webhookMasked}`:`已保存 ${n.webhookMasked}`):'未配置 Webhook';
  $('notify-secret').value='';
  $('notify-secret-status').textContent=n.hasSecret?(n.secretSource==='env'?'已通过环境变量配置':'已保存签名密钥'):'未设置（可选）';
  $('notify-dashboard-url').value=n.dashboardUrl||'';
  $('notify-error-cooldown').value=n.errorCooldownMinutes??30;
  $('notify-quiet-enabled').checked=Boolean(n.quietHoursEnabled);
  $('notify-quiet-start').value=n.quietStart||'23:00';
  $('notify-quiet-end').value=n.quietEnd||'06:50';
  $('notify-ev-qualified').checked=Boolean(n.events?.qualifiedProduct);
  $('notify-ev-proof').checked=Boolean(n.events?.proofReply);
  $('notify-ev-all-replies').checked=Boolean(n.events?.allReplies);
  $('notify-ev-error').checked=Boolean(n.events?.taskError);
  $('notify-ev-daily').checked=Boolean(n.events?.dailySummary);
}

function showModelOptions(provider){
  clear('preset-models');
  for(const model of provider?.models||[]) $('preset-models').append(new Option(model.name,model.id));
}
$('provider').addEventListener('change',()=>{
  const provider=providerPresets.find(p=>p.id===$('provider').value);
  $('base-url').value=provider?.baseUrl||'';
  $('model').value=provider?.models[0]?.id||'';
  $('api-key').value='';
  showModelOptions(provider);
});

async function runs(){
  const [settings,dashboard,logs]=await Promise.all([api('/api/monitor/settings'),api('/api/monitor/dashboard'),api('/api/monitor/logs?limit=100')]);
  clear('plan-body');
  const plan=document.createElement('tr');
  td(plan,'小米 12S Pro 监测');td(plan,settings.keywords.join('、'));td(plan,settings.schedule.join('、')||'未安排');
  td(plan,!settings.primaryNode?'非主运行节点':settings.paused?'已暂停':dashboard.running?'任务运行中':'空闲');
  td(plan,dashboard.nextRun?stamp(dashboard.nextRun):'未安排');$('plan-body').append(plan);
  await simpleTable('/api/monitor/runs','runs-body',[
    x=>x.task_type==='monitor'?(x.scheduled_time?'定时监测':'手动监测'):x.task_type,
    x=>stamp(x.start_time),x=>x.scheduled_time?stamp(x.scheduled_time):'—',x=>runNames[x.status]||x.status,
    x=>x.found_count,x=>x.qualified_count,x=>x.skipped_count,x=>x.contacted_count,x=>x.error_message||x.error_count
  ]);
  $('recent-logs').textContent=logs.map(l=>`${stamp(l.time)} ${l.level} ${l.event} ${JSON.stringify(l.details)}`).join('\n');
}

async function backups() {
  const files=await api('/api/monitor/backups');clear('backup-list');
  for(const file of files){const li=document.createElement('li');li.textContent=file;
    li.append(button('恢复',async()=>{if(!confirm(`确认从 ${file} 恢复数据库？当前数据库会先另行备份。`))return;
      try{await api('/api/monitor/backups/restore',{method:'POST',body:JSON.stringify({name:file})});for(const key of Object.keys(offsets))offsets[key]=0;notice('数据库已恢复',true);await backups();await dashboard()}catch(e){notice(e.message)}
    }));$('backup-list').append(li)}
}

async function load(view) {
  try {
    if(view==='dashboard') await dashboard();
    if(view==='archive'){
      const tasks=await api('/api/tasks');clear('archive-list');
      if(!tasks.length)$('archive-list').textContent='没有迁移的旧任务。';
      for(const t of tasks){const d=document.createElement('details'),s=document.createElement('summary'),p=document.createElement('pre');
        s.textContent=t.name||String(t.id);p.textContent=JSON.stringify(t,null,2);d.append(s,p);$('archive-list').append(d);}
    }
    if(view==='products') await products();
    if(view==='sellers') await simpleTable('/api/monitor/sellers','sellers-body',[
      x=>x.seller_id,x=>x.seller_name,x=>x.product_count,x=>stamp(x.first_seen_time),x=>stamp(x.last_seen_time),contactLabel,
      x=>x.first_contact_time?stamp(x.first_contact_time):'—',x=>statusNames[x.latest_product_status]||'暂无商品',
      x=>categoryNames[x.latest_proof_category]||'未确认',x=>x.notes||'—'
    ]);
    if(view==='contacts') await simpleTable('/api/monitor/contacts','contacts-body',[x=>x.seller_id,x=>x.product_id,x=>contactNames[x.send_status]||'待核实',x=>stamp(x.send_time||x.created_at),x=>x.send_result]);
    if(view==='replies') await simpleTable('/api/monitor/replies','replies-body',[x=>x.seller_id,x=>x.reply_text,x=>categoryNames[x.ai_classification]||x.ai_classification,x=>x.purchase_channel,x=>stamp(x.reply_time)]);
    if(view==='runs') await runs();
    if(view==='settings') await settings();
    if(view==='backups') await backups();
    if(view==='updates')await updates();
  } catch(e){notice(e.message)}
}

for(const b of document.querySelectorAll('nav button')) b.addEventListener('click',()=>{
  document.querySelectorAll('nav button,.view').forEach(x=>x.classList.remove('active'));
  b.classList.add('active');$(b.dataset.view).classList.add('active');load(b.dataset.view);
});
$('run-now').addEventListener('click',async()=>{notice('任务运行中…',true);try{const r=await api('/api/monitor/run',{method:'POST'});notice(r.status==='inactive_node'?'本机未启用主运行节点，此次未执行':r.status==='already_running'?'已有监测任务运行中':`运行完成：发现 ${r.stats.found} 件`,true)}catch(e){notice(e.message)}await dashboard()});
$('settings-form').addEventListener('submit',async e=>{e.preventDefault();const s={keywords:lines($('keywords').value),schedule:lines($('schedule').value),priceMin:$('price-min').value?Number($('price-min').value):null,priceMax:$('price-max').value?Number($('price-max').value):null,publishWithinHours:$('publish-within-hours').valueAsNumber||null,region:$('region').value.trim(),maxPages:Number($('max-pages').value),maxProducts:Number($('max-products').value),includeKeywords:lines($('include-keywords').value),excludeKeywords:lines($('exclude-keywords').value),personalSeller:$('personal-seller').checked,paused:$('paused').checked,primaryNode:$('primary-node').checked};try{await api('/api/monitor/settings',{method:'PUT',body:JSON.stringify(s)});notice('设置已保存',true)}catch(err){notice(err.message)}});
$('ai-form').addEventListener('submit',async e=>{e.preventDefault();const s={provider:$('provider').value,model:$('model').value,baseUrl:$('base-url').value};if($('api-key').value)s.apiKey=$('api-key').value;try{await api('/api/config',{method:'POST',body:JSON.stringify(s)});notice('AI 设置已保存',true);await settings()}catch(err){notice(err.message)}});
$('ai-test').addEventListener('click',async()=>{notice('正在测试 AI 连接…',true);try{const r=await api('/api/config/test',{method:'POST'});notice(r.ok?`AI 连接正常（HTTP ${r.status}）`:`AI 服务返回异常（HTTP ${r.status}）`,r.ok)}catch(err){notice(err.message)}});
$('ai-clear-key').addEventListener('click',async()=>{if(!confirm('确认清除本机已保存的 AI API Key？'))return;try{await api('/api/config',{method:'POST',body:JSON.stringify({apiKey:''})});notice('已清除 API Key',true);await settings()}catch(err){notice(err.message)}});
$('notify-form').addEventListener('submit',async e=>{
  e.preventDefault();
  const payload={
    enabled:$('notify-enabled').checked,
    dashboardUrl:$('notify-dashboard-url').value.trim(),
    errorCooldownMinutes:Number($('notify-error-cooldown').value),
    quietHoursEnabled:$('notify-quiet-enabled').checked,
    quietStart:$('notify-quiet-start').value.trim(),
    quietEnd:$('notify-quiet-end').value.trim(),
    events:{
      qualifiedProduct:$('notify-ev-qualified').checked,
      proofReply:$('notify-ev-proof').checked,
      allReplies:$('notify-ev-all-replies').checked,
      taskError:$('notify-ev-error').checked,
      dailySummary:$('notify-ev-daily').checked,
    },
  };
  if($('notify-webhook').value.trim())payload.feishuWebhook=$('notify-webhook').value.trim();
  if($('notify-secret').value.trim())payload.feishuSecret=$('notify-secret').value.trim();
  try{await api('/api/notify/settings',{method:'PUT',body:JSON.stringify(payload)});notice('飞书提醒设置已保存',true);await settings()}catch(err){notice(err.message)}
});
$('notify-test').addEventListener('click',async()=>{notice('正在发送飞书测试通知…',true);try{await api('/api/notify/test',{method:'POST'});notice('飞书测试通知发送成功，请在群聊查看',true)}catch(err){notice(err.message)}});
$('notify-clear').addEventListener('click',async()=>{if(!confirm('确认清除已保存的飞书 Webhook 与签名密钥？'))return;try{await api('/api/notify/settings',{method:'PUT',body:JSON.stringify({enabled:false,clearWebhook:true,clearSecret:true})});notice('已清除飞书 Webhook 与密钥',true);await settings()}catch(err){notice(err.message)}});
$('backup-now').addEventListener('click',async()=>{try{await api('/api/monitor/backups',{method:'POST'});notice('备份已创建',true);await backups()}catch(e){notice(e.message)}});
$('dialog-close').addEventListener('click',()=>$('product-dialog').close());
$('product-dialog').addEventListener('close',()=>{dialogSeq++;dialogAbort?.abort();dialogAbort=null;});
$('auth-dialog').addEventListener('cancel',e=>e.preventDefault());
$('auth-form').addEventListener('submit',async e=>{
  e.preventDefault();
  $('auth-error').textContent='';
  try{
    const res=await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:$('auth-password').value})});
    const data=await res.json();
    if(!res.ok)throw new Error(data.error||`HTTP ${res.status}`);
    $('auth-password').value='';
    sessionPromise=Promise.resolve({csrfToken:data.csrfToken,authRequired:true,authenticated:true});
    $('auth-dialog').close();
    $('auth-logout').hidden=false;
    await initApp();
  }catch(err){$('auth-error').textContent=err.message;}
});
$('auth-logout').addEventListener('click',async()=>{
  try{await api('/api/auth/logout',{method:'POST'});}catch{}
  sessionPromise=Promise.resolve({authRequired:true,authenticated:false});
  $('auth-logout').hidden=true;
  requireLogin();
});
async function loadCapabilities(){
  const c=await api('/api/capabilities');
  serverPlatform=c.platform||'win32';
  const el=$('capability');
  el.textContent=`搜索：${capabilityNames[c.search]} · 消息：${capabilityNames[c.message]} · 回复：${capabilityNames[c.reply]} · ${c.testMode?'测试模式':'本地模式'}`;
  if(c.novncUrl&&safeUrl(c.novncUrl)){
    const link=document.createElement('a');link.href=safeUrl(c.novncUrl);link.textContent='远程浏览器 (noVNC)';link.target='_blank';link.rel='noopener noreferrer';el.append(link);
  }
}
async function updates(){const u=await api('/api/updates');$('version').textContent=`当前版本：v${u.currentVersion}`;$('update-repository').value=u.repository||'';$('update-info').textContent=u.latest?`最新版本：${u.latest.version}\n发布日期：${stamp(u.latest.publishedAt)}\n${u.latest.notes||''}`:'尚未检查新版本';if(serverPlatform!=='win32')$('update-info').textContent+='\n提示：Linux / Docker 环境请通过 git pull + 重启 systemd 或重建容器升级。';if(u.lastJob)$('update-info').textContent+='\n上次更新：'+JSON.stringify(u.lastJob);$('update-apply').disabled=!u.latest?.available||u.busy||!u.portable||u.blockedWindow;}
for(const view of Object.keys(offsets)){const controls=document.createElement('div');controls.className='pagination';const label=document.createElement('span');label.textContent='第 1 页';const prev=button('上一页',()=>{offsets[view]=Math.max(0,offsets[view]-50);load(view)});prev.disabled=true;const next=button('下一页',()=>{offsets[view]+=50;load(view)});paginationControls[view]={prev,next,label};controls.append(prev,label,next);(view==='runs'?$('runs-pagination'):$(view)).append(controls);}
$('import-submit').addEventListener('click',async()=>{try{const items=JSON.parse($('import-items').value);const r=await api('/api/monitor/import',{method:'POST',body:JSON.stringify({items})});notice(`导入 ${r.count} 件，新增 ${r.created} 件`,true);await products()}catch(e){notice(e.message)}});
$('update-save').addEventListener('click',async()=>{try{await api('/api/updates/repository',{method:'PUT',body:JSON.stringify({repository:$('update-repository').value.trim()})});notice('更新仓库已保存',true);await updates()}catch(e){notice(e.message)}});
$('update-check').addEventListener('click',async()=>{try{await api('/api/updates/check',{method:'POST'});await updates()}catch(e){notice(e.message)}});
$('update-apply').addEventListener('click',async()=>{if(!confirm('将暂停任务、备份数据并安装新版本，继续吗？'))return;try{await api('/api/updates/apply',{method:'POST'});notice('更新已启动，服务恢复后请刷新页面',true)}catch(e){notice(e.message)}});
for(const action of ['stop','restart'])$('service-'+action).addEventListener('click',async()=>{if(!confirm(action==='stop'?'确认退出后台服务？关闭浏览器后定时任务也将停止。':'确认重启后台服务？'))return;try{await api('/api/service/'+action,{method:'POST'});notice(action==='stop'?'后台正在退出。双击启动脚本可再次启动。':'后台正在重启，请稍后刷新页面。',true)}catch(e){notice(e.message)}});
async function initApp(){
  const s=await sessionPromise;
  if(s.authRequired&&!s.authenticated){requireLogin();return;}
  $('auth-logout').hidden=!s.authRequired;
  loadCapabilities().catch(e=>notice(e.message));
  if(location.hash==='#archive')document.querySelector('[data-view="archive"]').click();else load('dashboard');
}
initApp();

$('historical-contacts-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('button[type=submit]');
  submit.disabled = true;
  try {
    const result = await api('/api/monitor/sellers/contact-history', {
      method: 'POST',
      body: JSON.stringify({
        sellerIds: lines($('historical-seller-ids').value),
        confirmed: $('historical-contacts-confirm').checked
      })
    });
    form.reset();
    notice(`已登记 ${result.added} 个卖家，已保护或重复 ${result.skipped} 个`, true);
    await load('sellers');
  } catch (error) {
    notice(error.message);
  } finally {
    submit.disabled = false;
  }
});
