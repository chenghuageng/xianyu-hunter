export function buildDailyReport(store, { day } = {}) {
  day ||= new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) throw new Error('日期格式应为 YYYY-MM-DD');
  const year = Number(match[1]), month = Number(match[2]), date = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, date));
  if (month < 1 || month > 12 || check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== date) {
    throw new Error('日期无效，应为合法的 YYYY-MM-DD');
  }
  const start=new Date(`${day}T00:00:00+08:00`).toISOString();
  const end=new Date(new Date(start).getTime()+86400000).toISOString();
  return {day,summary:store.dashboard(start,end),
    products:store.db.prepare('SELECT * FROM products WHERE first_seen_time>=? AND first_seen_time<? ORDER BY id').all(start,end),
    runs:store.db.prepare('SELECT * FROM task_runs WHERE start_time>=? AND start_time<? ORDER BY id').all(start,end)};
}
const labels={found:'发现商品数量',qualified:'符合要求数量',rejected:'排除数量',duplicateProducts:'重复采集次数',historicalSellerSkips:'历史联系卖家跳过次数',contactedSellers:'累计已联系卖家',newContacts:'新联系卖家',waitingReply:'等待回复',hasInvoice:'有发票',hasOrder:'有订单记录',hasOrderScreenshot:'有订单截图',noProof:'无凭证',errors:'任务异常'};
const headers=['商品ID','标题','价格','卖家ID','首次发布时间','首次发现时间','状态'];
const productRow=p=>[p.platform_product_id,p.title,p.price,p.seller_id,p.publish_time,p.first_seen_time,p.status];
function safe(value){const s=String(value??'');return /^[\s]*[=+@-]/.test(s)?`'${s}`:s;}
export function reportCsv(report) {
  const rows=[['闲鱼小米 12S Pro 每日监测报告',report.day],...Object.entries(labels).map(([key,label])=>[label,report.summary[key]??0]),
    [],headers,...report.products.map(productRow),[],['任务ID','状态','异常'],...report.runs.map(r=>[r.id,r.status,r.error_message])];
  return '\uFEFF'+rows.map(row=>row.map(value=>`"${safe(value).replaceAll('"','""')}"`).join(',')).join('\r\n');
}
export async function reportXlsx(report) {
  const { default: ExcelJS } = await import('exceljs');
  const workbook=new ExcelJS.Workbook();
  workbook.creator='XianyuMonitor';
  const summary=workbook.addWorksheet('每日统计');
  summary.addRow(['闲鱼小米 12S Pro 每日监测报告',report.day]);
  for(const [key,label] of Object.entries(labels))summary.addRow([label,report.summary[key]??0]);
  const products=workbook.addWorksheet('商品'); products.addRow(headers);
  for(const p of report.products) products.addRow(productRow(p));
  const runs=workbook.addWorksheet('任务异常');runs.addRow(['任务ID','状态','异常']);
  for(const r of report.runs)runs.addRow([r.id,r.status,r.error_message]);
  for(const sheet of workbook.worksheets){sheet.getRow(1).font={bold:true};sheet.columns.forEach(c=>c.width=24);sheet.views=[{state:'frozen',ySplit:1}];}
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
