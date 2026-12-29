import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// Set these before importing modules that resolve their data directory once.
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xianyu-acceptance-'));
fs.writeFileSync(path.join(tempRoot, 'config.json'), '{}');
process.env.XIANYU_MONITOR_DATA_DIR = tempRoot;
process.env.TEST_MODE = 'true';
delete process.env.PRODUCTION_MODE;
const { MonitorStore } = await import('../lib/db.mjs');
const { MonitorRunner, saveMonitorSettings, todayBounds } = await import('../lib/monitor.mjs');
const { localRule, publicationStatus, evaluateProduct } = await import('../lib/product-rules.mjs');
const { sendFirstInquiry, makeInquiry } = await import('../lib/inquiry.mjs');
const { classifyReply } = await import('../lib/reply.mjs');
const { FixtureSearchAdapter, UnverifiedPlatformAdapter, NoSendAdapter } = await import('../lib/adapters.mjs');
const { MonitorScheduler } = await import('../lib/scheduler.mjs');
const { saveConfig } = await import('../lib/config.mjs');

const at = new Date('2026-11-05T07:30:00+08:00');
let sequence = 0;
function phone(overrides = {}) {
  return {
    id: `product-${++sequence}`, title: '小米 12S Pro 自用闲置完整手机',
    description: '自用整机出售，功能正常，京东购买。', price: 1200,
    sellerId: `seller-${sequence}`, sellerName: '测试卖家',
    publishSource: 'first_publish', publishTime: '2026-11-05T06:10:00+08:00',
    ...overrides,
  };
}

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(tempRoot, 'case-'));
  const filename = path.join(directory, 'database.sqlite');
  let store = new MonitorStore(filename, { migrateLegacy: false });
  const close = () => { if (store) { store.close(); store = null; } };
  t.after(close);
  return {
    directory, filename, get store() { return store; }, close,
    reopen() { close(); store = new MonitorStore(filename, { migrateLegacy: false }); return store; },
  };
}

function sentAdapter() {
  const sent = [];
  return { sent, async send(message) { sent.push(message); return { success: true, reference: `fixture-${sent.length}` }; } };
}

function runner(store, items, messageAdapter = null, extra = {}) {
  saveMonitorSettings(store, { keywords: ['小米 12S Pro'] });
  return new MonitorRunner(store, { adapter: new FixtureSearchAdapter({ items }), messageAdapter, ...extra });
}

after(() => {
  mock.restoreAll();
  const resolved = path.resolve(tempRoot);
  assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith('xianyu-acceptance-'));
  fs.rmSync(resolved, { recursive: true, force: true });
});

test('Test 01: 小米 12S Pro 完整在售手机通过规则与细筛', async () => {
  for (const title of ['小米 12S Pro', '小米12S Pro', '小米12spro', '12S Pro', '12spro', 'Xiaomi 12S Pro']) {
    const result = await evaluateProduct(phone({ title }), { detail: true, at, ai: false });
    assert.equal(result.decision, 'pass', title);
    assert.equal(result.recommended, true, title);
  }
});

test('人工历史批量登记不需要商品，重启后防重，保留预留与未知结果', async t => {
  const db = fixture(t);
  const {store} = db;
  for (const id of ['reserved-id', 'uncertain-id', 'success-id']) {
    const product = store.upsertProduct(phone({sellerId:id})).product;
    const contact = store.reserveContact(id, product.id, 'fixture');
    if (id === 'uncertain-id') store.failContact(contact, 'timeout');
    if (id === 'success-id') store.completeContact(contact, 'fixture receipt');
  }
  const guardedBefore = store.listContacts();
  assert.throws(() => store.registerHistoricalContacts(['unused', 'bad id']));
  assert.equal(store.hasContactGuard('unused'), false);
  assert.deepEqual(store.registerHistoricalContacts([' reserved-id ', 'uncertain-id', 'success-id', '001234', '001234']),
    {added:1, skipped:4});
  assert.deepEqual(store.listContacts().filter(row => row.seller_id !== '001234'), guardedBefore);
  const imported = store.listContacts().find(row => row.seller_id === '001234');
  assert.equal(imported.product_id, null);
  assert.equal(imported.send_time, null);
  assert.match(imported.send_result, /人工登记/);
  const active = db.reopen();
  const outgoing = sentAdapter();
  const item = phone({sellerId:'001234'});
  await runner(active, [item], outgoing).run({at, ai:false});
  assert.equal(active.getProductByPlatformId(item.id).status, 'seller_contacted');
  assert.equal(outgoing.sent.length, 0);
  assert.equal(active.reserveContact('001234', null, 'again'), null);
});

for (const [number, title] of [[2, '小米 12 Pro'], [3, '小米 12S Ultra'], [4, '小米 12S'],
  [5, '小米12S Pro手机壳'], [6, '小米12S Pro屏幕维修'], [7, '求购12S Pro']]) {
  test(`Test ${String(number).padStart(2, '0')}: 排除 ${title}`, () => {
    assert.equal(localRule(phone({ title })).decision, 'reject');
  });
}

test('Test 08: 昨日发布不能标为今日，即使今天刚活跃', async (t) => {
  const { store } = fixture(t);
  const item = phone({ publishTime: '2026-11-04T23:59:59+08:00', activityTime: at.toISOString() });
  assert.equal(publicationStatus(item, at).status, 'older');
  const send = sentAdapter();
  await runner(store, [item], send).run({ at, ai: false });
  assert.equal(store.getProductByPlatformId(item.id).status, 'rejected');
  assert.equal(send.sent.length, 0);
});

test('Test 09: 跨关键词、轮次重复商品在数据库只保留一条', async (t) => {
  const { store } = fixture(t);
  const item = phone();
  const run = runner(store, [item, item]);
  saveMonitorSettings(store, { keywords: ['小米 12S Pro', '12spro'] });
  await run.run({ at, ai: false });
  await run.run({ at, ai: false });
  assert.equal(store.listProducts().length, 1);
  assert.equal(store.listSellers().length, 1);
});

test('Test 10: 相同卖家两个商品只发送一次首次询价', async (t) => {
  const { store } = fixture(t);
  const send = sentAdapter();
  const items = [phone({ sellerId: 'same-seller' }), phone({ sellerId: 'same-seller' })];
  await runner(store, items, send).run({ at, ai: false });
  assert.equal(send.sent.length, 1);
  assert.equal(store.listProducts().length, 2);
  assert.equal(store.listContacts().length, 1);
  assert.equal(store.listContacts()[0].send_status, 'success');
});

test('Test 11: 昨日已联系卖家今日发布新商品不再联系', async (t) => {
  const { store } = fixture(t);
  const send = sentAdapter();
  const yesterday = store.upsertProduct(phone({ sellerId: 'returning-seller' })).product;
  await sendFirstInquiry(store, send, yesterday);
  store.db.prepare('UPDATE contact_history SET send_time=?').run('2026-11-04T23:00:00+08:00');
  const next = phone({ sellerId: 'returning-seller' });
  await runner(store, [next], send).run({ at, ai: false });
  assert.equal(send.sent.length, 1);
  assert.equal(store.getProductByPlatformId(next.id).status, 'seller_contacted');
});

test('Test 12: 关闭并重新打开 SQLite 后历史卖家去重仍有效', async (t) => {
  const f = fixture(t);
  const send = sentAdapter();
  const product = f.store.upsertProduct(phone()).product;
  await sendFirstInquiry(f.store, send, product);
  f.reopen();
  const result = await sendFirstInquiry(f.store, send, f.store.getProduct(product.id));
  assert.equal(result.status, 'seller_contacted');
  assert.equal(send.sent.length, 1);
  assert.equal(f.store.listContacts().length, 1);
});

test('Test 13: 详情采集中进程硬退出，重启继续且已联系卖家不重发', async (t) => {
  const f = fixture(t);
  const done = phone();
  const interrupted = phone();
  f.close();
  const script = `
    import { MonitorStore } from ${JSON.stringify(new URL('../lib/db.mjs', import.meta.url).href)};
    import { MonitorRunner, saveMonitorSettings } from ${JSON.stringify(new URL('../lib/monitor.mjs', import.meta.url).href)};
    import { FixtureSearchAdapter } from ${JSON.stringify(new URL('../lib/adapters.mjs', import.meta.url).href)};
    const store = new MonitorStore(process.argv[1], { migrateLegacy: false });
    saveMonitorSettings(store, { keywords: ['小米 12S Pro'] });
    const items = JSON.parse(process.argv[2]);
    const adapter = new FixtureSearchAdapter({ items });
    adapter.detail = async item => { if (item.id === items[1].id) process.exit(78); return item; };
    const run = new MonitorRunner(store, { adapter, messageAdapter: { send: async () => ({ success: true, reference: 'fixture-only' }) } });
    await run.run({ at: new Date(process.argv[3]), ai: false });
  `;
  const crash = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.filename,
    JSON.stringify([done, interrupted]), at.toISOString()], { encoding: 'utf8' });
  assert.equal(crash.status, 78, crash.stderr);
  f.reopen();
  assert.equal(f.store.listContacts().filter(c => c.send_status === 'success').length, 1);
  const send = sentAdapter();
  // The interrupted item has disappeared from the next search. Its saved work must still resume.
  await runner(f.store, [done], send).run({ at, ai: false });
  assert.equal(send.sent.length, 1, '中断商品必须继续处理');
  assert.equal(send.sent[0].sellerId, interrupted.sellerId);
  assert.equal(f.store.listContacts().filter(c => c.send_status === 'success').length, 2);
  assert.equal(f.store.getProductByPlatformId(interrupted.id).status, 'waiting_reply');
});

test('Test 14: AI API 中断保留原数据，并记录新商品待核实', async (t) => {
  const f = fixture(t);
  const historical = f.store.upsertProduct(phone()).product;
  await sendFirstInquiry(f.store, sentAdapter(), historical);
  const item = phone();
  saveConfig({ apiKey: 'test-only-not-a-secret', baseUrl: 'http://127.0.0.1:1', model: 'fixture-model' });
  const fetchMock = mock.method(globalThis, 'fetch', async () => { throw new TypeError('fixture AI offline'); });
  try {
    const result = await runner(f.store, [item]).run({ at, ai: true });
    assert.equal(result.status, 'completed');
    assert.ok(fetchMock.mock.callCount() > 0, '必须实际走到 AI 调用失败分支');
    assert.equal(f.store.listProducts().length, 2);
    assert.equal(f.store.listContacts()[0].send_status, 'success');
    assert.equal(f.store.getProductByPlatformId(item.id).status, 'pending_review');
  } finally {
    fetchMock.mock.restore();
    saveConfig({ apiKey: '', baseUrl: '', model: '' });
  }
});

test('Test 15: 明确发送失败不得写为联系成功，允许安全重试', async (t) => {
  const { store } = fixture(t);
  const product = store.upsertProduct(phone()).product;
  const failed = await sendFirstInquiry(store, { send: async () => ({ success: false, definiteFailure: true }) }, product);
  assert.equal(failed.status, 'failed');
  assert.equal(store.listContacts()[0].send_status, 'failed');
  assert.equal(store.listSellers()[0].contacted, 0);
  assert.equal(store.hasContactGuard(product.seller_id), false);
  const retry = await sendFirstInquiry(store, sentAdapter(), product);
  assert.equal(retry.status, 'contacted');
  assert.equal(store.listContacts().filter(c => c.send_status === 'success').length, 1);
});

test('Test 16: 模拟发送成功后进程硬退出，重启后禁止再次发送', async (t) => {
  const f = fixture(t);
  const product = f.store.upsertProduct(phone()).product;
  f.close();
  const receipt = path.join(f.directory, 'fixture-sent.txt');
  const moduleUrl = new URL('../lib/db.mjs', import.meta.url).href;
  const script = `
    import fs from 'node:fs';
    import { MonitorStore } from ${JSON.stringify(moduleUrl)};
    import { sendFirstInquiry } from ${JSON.stringify(new URL('../lib/inquiry.mjs', import.meta.url).href)};
    const store = new MonitorStore(process.argv[1], { migrateLegacy: false });
    const product = store.getProduct(Number(process.argv[2]));
    await sendFirstInquiry(store, { async send() {
      fs.writeFileSync(process.argv[3], 'fixture adapter accepted message');
      process.exit(77);
    } }, product);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.filename, String(product.id), receipt], { encoding: 'utf8' });
  assert.equal(result.status, 77, result.stderr);
  assert.equal(fs.readFileSync(receipt, 'utf8'), 'fixture adapter accepted message');
  f.reopen();
  const send = sentAdapter();
  const retry = await sendFirstInquiry(f.store, send, f.store.getProduct(product.id));
  assert.equal(retry.status, 'seller_contacted');
  assert.equal(send.sent.length, 0);
  assert.notEqual(f.store.listContacts()[0].send_status, 'success', '未知结果不得伪造成功');
});

test('Test 17: 京东买的，有发票 → A，渠道京东，订单截图未知', () => {
  const result = classifyReply('京东买的，有发票。');
  assert.equal(result.category, 'A');
  assert.equal(result.hasInvoice, true);
  assert.equal(result.purchaseChannel, '京东');
  assert.equal(result.hasOrder, null);
});

test('Test 18: 没发票，但是订单还在 → B，有订单记录', () => {
  const result = classifyReply('没发票，但是订单还在。');
  assert.equal(result.category, 'B');
  assert.equal(result.hasInvoice, false);
  assert.equal(result.hasOrder, true);
});

test('Test 19: 什么都没有了 → D，无凭证', () => {
  const result = classifyReply('什么都没有了。');
  assert.equal(result.category, 'D');
  assert.equal(result.productStatus, 'no_proof');
  assert.equal(result.hasOrder, false);
});

test('Test 20: 本地升级数据演练保留数据库和配置（不代表第二台机器验收）', async (t) => {
  const f = fixture(t);
  const product = f.store.upsertProduct(phone()).product;
  await sendFirstInquiry(f.store, sentAdapter(), product);
  f.store.setSetting('monitor', { keywords: ['小米 12S Pro'], schedule: ['07:00'] });
  f.store.addReply({ sellerId: product.seller_id, productId: product.id, text: '京东买的，有发票。', classification: classifyReply('京东买的，有发票。') });
  const backup = await f.store.backup({ prefix: 'pre-update-test', keep: 20 });
  assert.ok(fs.statSync(backup).size > 0);
  const before = {
    products: f.store.listProducts(), sellers: f.store.listSellers(), contacts: f.store.listContacts(),
    replies: f.store.listReplies(), setting: f.store.getSetting('monitor'),
  };
  f.reopen();
  assert.deepEqual({
    products: f.store.listProducts(), sellers: f.store.listSellers(), contacts: f.store.listContacts(),
    replies: f.store.listReplies(), setting: f.store.getSetting('monitor'),
  }, before);
  assert.equal(f.store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('并发防重: 两个连接同时为同一卖家询价只有一次适配器调用', async (t) => {
  const f = fixture(t);
  const p1 = f.store.upsertProduct(phone({ sellerId: 'concurrent-seller' })).product;
  const p2 = f.store.upsertProduct(phone({ sellerId: 'concurrent-seller' })).product;
  const other = new MonitorStore(f.filename, { migrateLegacy: false });
  t.after(() => other.close());
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const adapter = { async send() { calls++; await gate; return { success: true }; } };
  const first = sendFirstInquiry(f.store, adapter, p1);
  const second = await sendFirstInquiry(other, adapter, p2);
  assert.equal(second.status, 'seller_contacted');
  assert.equal(calls, 1);
  release();
  assert.equal((await first).status, 'contacted');
  assert.equal(f.store.listContacts().length, 1);
});

test('发送前二次检查: 已有成功 contact_history 即使缺少 guard 仍不允许发送', async (t) => {
  const { store } = fixture(t);
  const product = store.upsertProduct(phone()).product;
  await sendFirstInquiry(store, sentAdapter(), product);
  store.db.prepare('DELETE FROM contact_guards WHERE seller_id=?').run(product.seller_id);
  const send = sentAdapter();
  const outcome = await sendFirstInquiry(store, send, product);
  assert.equal(outcome.status, 'seller_contacted');
  assert.equal(send.sent.length, 0);
});

test('发送超时: 保留 uncertain 保护记录，不自动重试', async (t) => {
  const f = fixture(t);
  const product = f.store.upsertProduct(phone()).product;
  let calls = 0;
  const adapter = { async send() { calls++; throw new Error('fixture timeout after send'); } };
  assert.equal((await sendFirstInquiry(f.store, adapter, product)).status, 'uncertain');
  f.reopen();
  assert.equal((await sendFirstInquiry(f.store, adapter, product)).status, 'seller_contacted');
  assert.equal(calls, 1);
  assert.equal(f.store.listSellers()[0].contacted, 0);
});

test('同昵称不同 seller_id 保持独立，缺少 seller_id 不发送', async (t) => {
  const { store } = fixture(t);
  const send = sentAdapter();
  await runner(store, [phone({ sellerName: '重名' }), phone({ sellerName: '重名' }), phone({ sellerId: null })], send).run({ at, ai: false });
  assert.equal(send.sent.length, 2);
  assert.equal(store.listSellers().length, 2);
  assert.equal(store.listProducts().filter(p => p.status === 'pending_review').length, 1);
});

test('首次发布时间未知、活跃、擦亮、编辑、未来时间都必须待核实', async () => {
  for (const changes of [{ publishSource: undefined }, { publishSource: 'active' }, { publishSource: 'edited' },
    { publishSource: 'refresh' }, { publishTime: undefined }, { publishTime: 'invalid' },
    { publishTime: '2026-11-05T08:00:00+08:00' }]) {
    const item = phone(changes);
    assert.equal(publicationStatus(item, at).status, 'unverified', JSON.stringify(changes));
    assert.equal((await evaluateProduct(item, { detail: true, at, ai: false })).recommended, false);
  }
});

test('北京时间午夜边界不会按操作系统时区错误分类', () => {
  const midnight = new Date('2026-11-04T16:00:00Z');
  assert.equal(publicationStatus(phone({ publishTime: '2026-11-04T16:00:00Z' }), midnight).status, 'today');
  assert.equal(publicationStatus(phone({ publishTime: '2026-11-04T15:59:59Z' }), midnight).status, 'older');
  assert.deepEqual(todayBounds(midnight), { day: '2026-11-05', start: '2026-11-04T16:00:00.000Z', end: '2026-11-05T16:00:00.000Z' });
});

test('询价内容围绕凭证，已知京东和发票时不重复问来源或有无发票', () => {
  const text = makeInquiry(phone({ description: '京东购买，有发票。' }));
  assert.match(text, /京东的订单截图/);
  assert.match(text, /发票照片/);
  assert.match(text, /个人信息可以打码/);
  assert.doesNotMatch(text, /有没有原始购买发票|哪里买|便宜|砍价|女大学生/);
});

test('其他凭证、稍后提供、未答复、拒绝提供分别归为 C/E/F/G', () => {
  for (const [text, category] of [['有收据', 'C'], ['晚上回家帮你找', 'E'], ['手机还在', 'F'], ['不方便提供', 'G']]) {
    assert.equal(classifyReply(text).category, category, text);
  }
});

test('回复否定语义: 没有订单截图不能被识别为有订单', () => {
  const result = classifyReply('没有发票，也没有订单截图，什么都没有了。');
  assert.equal(result.category, 'D');
  assert.equal(result.hasInvoice, false);
  assert.equal(result.hasOrder, false);
});

test('回复中的发票、订单、订单截图、付款记录和待提供承诺分别判断', () => {
  for (const [text, category, invoice, order, shot, later] of [
    ['没发票，但是订单还在。', 'B', false, true, null, false],
    ['没有订单截图，但订单还能查。', 'B', null, true, false, false],
    ['没有订单截图。', 'F', null, null, false, false],
    ['有京东订单截图。', 'B', null, true, true, false],
    ['有付款记录', 'C', null, null, null, false],
    ['没发票和订单，但有付款记录。', 'C', false, false, null, false],
    ['京东买的，发票还有。晚上发。', 'A', true, null, null, true],
    ['订单还能查。截图我晚点找一下。', 'B', null, true, null, true],
    ['昨天晚上买的。', 'F', null, null, null, false],
    ['发票还有吗？我找找。', 'E', null, null, null, true],
  ]) {
    const c = classifyReply(text);
    assert.deepEqual([c.category,c.hasInvoice,c.hasOrder,c.hasOrderScreenshot,c.promisedLater],
      [category,invoice,order,shot,later], text);
  }
});

test('日报按商品分别统计订单与截图，后续待答不冲掉已知凭证，旧日报保留截点', async t => {
  const {store} = fixture(t);
  const p = store.upsertProduct(phone()).product;
  function reply(text, replyTime) {
    store.addReply({ sellerId:p.seller_id, productId:p.id, text, replyTime, classification:classifyReply(text) });
  }
  reply('有订单截图。', '2026-11-05T07:00:00+08:00');
  reply('有发票。', '2026-11-05T07:01:00+08:00');
  reply('晚上找一下。', '2026-11-05T07:02:00+08:00');
  assert.equal(store.getProduct(p.id).status, 'has_invoice');
  assert.equal(store.listReplies()[0].promised_later, 1);
  reply('没有订单截图，但订单还能查。', '2026-11-06T07:00:00+08:00');
  const {buildDailyReport, reportCsv, reportXlsx} = await import('../lib/reports.mjs');
  const report = buildDailyReport(store, {day:'2026-11-05'});
  assert.equal(report.summary.hasOrder, 1);
  assert.equal(report.summary.hasInvoice, 1);
  assert.equal(report.summary.hasOrderScreenshot, 1);
  const next = buildDailyReport(store, {day:'2026-11-06'});
  assert.equal(next.summary.hasOrder, 1);
  assert.equal(next.summary.hasOrderScreenshot, 0);
  assert.match(reportCsv(next), /"有订单截图","0"/);
  const {default: ExcelJS} = await import('exceljs');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await reportXlsx(next));
  assert.ok(workbook.worksheets[0].getSheetValues().some(row => row?.[1]==='有订单截图' && row[2]===0));
});

test('v3 数据库升级和旧快照恢复保留历史回复、未知截图和首次联系保护', async t => {
  const f = fixture(t);
  const p = f.store.upsertProduct(phone()).product;
  await sendFirstInquiry(f.store, sentAdapter(), p);
  const text = '订单还在。';
  f.store.addReply({sellerId:p.seller_id, productId:p.id, text, classification:classifyReply(text)});
  f.store.db.exec('ALTER TABLE replies DROP COLUMN has_order_screenshot; ALTER TABLE replies DROP COLUMN promised_later; PRAGMA user_version=3;');
  const backup = await f.store.backup({prefix:'v3'});
  f.reopen();
  const p2 = f.store.upsertProduct(phone()).product;
  await sendFirstInquiry(f.store, sentAdapter(), p2);
  assert.equal(f.store.db.prepare('PRAGMA user_version').get().user_version, 4);
  assert.equal(f.store.listReplies()[0].has_order, 1);
  assert.equal(f.store.listReplies()[0].has_order_screenshot, null);
  await f.store.restoreBackup(path.basename(backup));
  assert.equal(f.store.db.prepare('PRAGMA user_version').get().user_version, 4);
  assert.equal(f.store.listReplies()[0].reply_text, text);
  assert.equal(f.store.listReplies()[0].has_order_screenshot, null);
  for (const product of [p,p2]) assert.equal(f.store.contactState(product.seller_id), 'success');
});

test('读取同一回复两次不会产生重复记录', async (t) => {
  const { store } = fixture(t);
  const item = phone();
  const product = store.upsertProduct(item).product;
  await sendFirstInquiry(store, sentAdapter(), product);
  const adapter = new FixtureSearchAdapter({ replies: [{ id: 'reply-1', sellerId: item.sellerId,
    productId: item.id, text: '京东买的，有发票。', replyTime: at.toISOString() }] });
  const run = runner(store, [], null, { adapter });
  await run.run({ at, ai: false });
  await run.run({ at, ai: false });
  assert.equal(store.listReplies().length, 1);
  assert.equal(store.getProduct(product.id).status, 'has_invoice');
});

test('旧 JSON 迁移保留源文件、备份、产品去重及历史联系保护', (t) => {
  const { store, directory } = fixture(t);
  const item = phone();
  const legacy = [{ id: 'legacy-1', products: { raw: [item], fineFiltered: [item] },
    chatSessionsFull: [{ product: item, messages: [{ role: 'self', content: '你好' }] }] }];
  const filename = path.join(directory, 'tasks.json');
  const raw = JSON.stringify(legacy);
  fs.writeFileSync(filename, raw);
  assert.equal(store.migrateLegacyTasks(filename), 1);
  assert.equal(store.listProducts().length, 1);
  assert.equal(store.hasContactGuard(item.sellerId), true);
  assert.equal(store.listContacts()[0].send_status, 'uncertain');
  assert.equal(fs.readFileSync(filename, 'utf8'), raw);
  assert.equal(fs.readdirSync(directory).filter(name => name.startsWith('tasks.json.backup-')).length, 1);
  assert.equal(store.migrateLegacyTasks(filename), 0);
});

test('旧 JSON 格式损坏时迁移失败，源文件及已有数据库保持原样', (t) => {
  const { store, directory } = fixture(t);
  const before = store.upsertProduct(phone()).product;
  const filename = path.join(directory, 'tasks.json');
  const corrupt = '{ this is not valid JSON';
  fs.writeFileSync(filename, corrupt);
  assert.throws(() => store.migrateLegacyTasks(filename));
  assert.equal(fs.readFileSync(filename, 'utf8'), corrupt);
  assert.equal(store.getSetting('legacy_tasks_migrated', false), false);
  assert.deepEqual(store.listProducts(), [before]);
});

test('迁移事务中途失败时回滚所有新记录并保留旧文件', (t) => {
  const { store, directory } = fixture(t);
  const filename = path.join(directory, 'tasks.json');
  const raw = JSON.stringify([{ id: 'legacy-rollback', products: { raw: [phone(), phone()] } }]);
  fs.writeFileSync(filename, raw);
  const original = store._importLegacyProduct.bind(store);
  let calls = 0;
  store._importLegacyProduct = p => { if (++calls === 2) throw new Error('fixture migration fault'); original(p); };
  assert.throws(() => store.migrateLegacyTasks(filename), /fixture migration fault/);
  assert.equal(fs.readFileSync(filename, 'utf8'), raw);
  assert.equal(store.listProducts().length, 0);
  assert.equal(store.listSellers().length, 0);
  assert.equal(store.getSetting('legacy_tasks_migrated', false), false);
});

test('迁移备份写入失败时不能提交迁移成功标记或新增产品', (t) => {
  const { store, directory } = fixture(t);
  const filename = path.join(directory, 'tasks.json');
  const raw = JSON.stringify([{ id: 'backup-failure', products: { raw: [phone()] } }]);
  fs.writeFileSync(filename, raw);
  const originalCopy = fs.copyFileSync;
  const copyMock = mock.method(fs, 'copyFileSync', (source, destination, ...args) => {
    if (source === filename) throw new Error('fixture backup disk full');
    return originalCopy(source, destination, ...args);
  });
  try {
    assert.throws(() => store.migrateLegacyTasks(filename), /fixture backup disk full/);
    assert.equal(store.getSetting('legacy_tasks_migrated', false), false);
    assert.equal(store.listProducts().length, 0);
    assert.equal(fs.readFileSync(filename, 'utf8'), raw);
  } finally { copyMock.mock.restore(); }
});

test('拒绝损坏备份后活动数据库仍完整可读', async (t) => {
  const f = fixture(t);
  const product = f.store.upsertProduct(phone()).product;
  const backup = await f.store.backup({ prefix: 'restore-corrupt', keep: 20 });
  fs.writeFileSync(backup, 'fixture-invalid-database');
  await assert.rejects(() => f.store.restoreBackup(path.basename(backup)));
  assert.deepEqual(f.store.getProduct(product.id), product);
  assert.equal(f.store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('恢复有效备份前先备份现状，恢复后保持联系保护', async (t) => {
  const { store } = fixture(t);
  const product = store.upsertProduct(phone()).product;
  await sendFirstInquiry(store, sentAdapter(), product);
  const backup = await store.backup({ prefix: 'restore-good', keep: 20 });
  store.upsertProduct(phone());
  await store.restoreBackup(path.basename(backup));
  assert.equal(store.listProducts().length, 1);
  assert.equal(store.hasContactGuard(product.seller_id), true);
  assert.equal(store.listContacts()[0].send_status, 'success');
  assert.ok(store.listBackups().some(name => name.startsWith('pre-restore-')));
});

test('AI 输出不能将规则排除商品或不可靠发布时间放行', async () => {
  saveConfig({ apiKey: 'test-only-not-a-secret', baseUrl: 'http://127.0.0.1:1', model: 'fixture-model' });
  const fetchMock = mock.method(globalThis, 'fetch', async () => ({ ok: true,
    json: async () => ({ choices: [{ message: { content: JSON.stringify({ decision: 'pass', reason: 'fixture AI pass', confidence: 1 }) } }] }) }));
  try {
    const wrongModel = await evaluateProduct(phone({ title: '小米 12S Ultra', description: '自用手机出售' }), { detail: true, ai: true, at });
    assert.equal(wrongModel.decision, 'reject');
    assert.equal(wrongModel.recommended, false);
    const unknownTime = await evaluateProduct(phone({ publishSource: 'active' }), { detail: true, ai: true, at });
    assert.equal(unknownTime.recommended, false);
    assert.ok(fetchMock.mock.callCount() > 0);
  } finally {
    fetchMock.mock.restore();
    saveConfig({ apiKey: '', baseUrl: '', model: '' });
  }
});

test('Scheduler 默认早间三轮按北京时间执行且重复 tick 幂等', async (t) => {
  const { store } = fixture(t);
  const run = runner(store, []);
  const scheduler = new MonitorScheduler(store, run, { clock: () => new Date('2026-11-05T07:55:00+08:00') });
  for (let n = 0; n < 5; n++) await scheduler.tick();
  assert.deepEqual(store.listRuns().map(r => r.scheduled_time).sort(), [
    '2026-11-05T07:00:00+08:00', '2026-11-05T07:30:00+08:00', '2026-11-05T07:50:00+08:00',
  ]);
  assert.equal(scheduler.nextRun(), '2026-11-06T07:00:00+08:00');
});

test('Scheduler 支持后台配置的下午时间与暂停', async (t) => {
  const { store } = fixture(t);
  const run = runner(store, []);
  saveMonitorSettings(store, { schedule: ['14:00'] });
  const scheduler = new MonitorScheduler(store, run, { clock: () => new Date('2026-11-05T14:00:00+08:00') });
  await scheduler.tick();
  assert.equal(store.listRuns().length, 1);
  saveMonitorSettings(store, { paused: true, schedule: ['14:00', '14:30'] });
  assert.equal(scheduler.nextRun(), null);
  await scheduler.tick();
  assert.equal(store.listRuns().length, 1);
});

test('同一任务运行中第二次执行返回 already_running', async (t) => {
  const { store } = fixture(t);
  let resolveSearch;
  const adapter = new FixtureSearchAdapter();
  adapter.search = () => new Promise(resolve => { resolveSearch = resolve; });
  const run = runner(store, [], null, { adapter });
  const first = run.run({ at, ai: false });
  assert.equal((await run.run({ at, ai: false })).status, 'already_running');
  resolveSearch([]);
  await first;
  assert.equal(store.listRuns().length, 1);
});

test('平台未授权时 search/send 明确受限且不会触发真实访问', async () => {
  await assert.rejects(() => new UnverifiedPlatformAdapter().search('小米12S Pro'), /授权|验证/);
  const result = await new NoSendAdapter().send({});
  assert.equal(result.success, false);
  assert.equal(result.definiteFailure, true);
});

test('恢复早于首次联系的旧备份仍保留随后成功和结果不明的卖家保护', async (t) => {
  const f=fixture(t);
  const before=await f.store.backup({prefix:'before-contact',keep:7});
  const a=f.store.upsertProduct(phone()).product, b=f.store.upsertProduct(phone()).product;
  await sendFirstInquiry(f.store,sentAdapter(),a);
  await sendFirstInquiry(f.store,{send:async()=>{throw new Error('fixture timeout');}},b);
  await f.store.restoreBackup(path.basename(before));
  f.reopen();
  const attempt=sentAdapter();
  for(const entry of [a,b]) {
    const restored=f.store.getProductByPlatformId(entry.platform_product_id);
    assert.equal((await sendFirstInquiry(f.store,attempt,restored)).status,'seller_contacted');
  }
  assert.equal(attempt.sent.length,0);
  assert.equal(f.store.contactState(a.seller_id),'success');
  assert.equal(f.store.contactState(b.seller_id),'uncertain');
});

test('环境配置的模拟采集、询价和回复可直接运行，重复次数和符合数不随回复状态丢失',async t=>{
  const {store,directory}=fixture(t), item=phone(), file=path.join(directory,'fixtures.json');
  fs.writeFileSync(file,JSON.stringify({items:[item,item],replies:[{id:'reply',productId:item.id,sellerId:item.sellerId,text:'什么都没有了。'}]}));
  const previous=process.env.TEST_FIXTURE_PATH;
  process.env.TEST_FIXTURE_PATH=file;
  try {
    saveMonitorSettings(store,{keywords:['12spro']});
    const run=new MonitorRunner(store);
    assert.equal((await run.run({at,ai:false})).stats.contacted,1);
    assert.equal(store.listRuns()[0].duplicate_count,1);
    await run.run({at,ai:false});
    assert.equal(store.listRuns()[0].duplicate_count,2);
    assert.equal(store.listRuns({limit:1,offset:1})[0].duplicate_count,1);
    assert.equal(store.getProductByPlatformId(item.id).status,'no_proof');
    assert.match(store.listContacts()[0].send_result,/模拟/);
    assert.equal(store.listReplies().length,1);
    const {start,end}=todayBounds();
    const daily=store.dashboard(start,end);
    assert.equal(daily.duplicateProducts,3);
    assert.equal(daily.qualified,1);
    assert.equal(daily.noProof,1);
  } finally {if(previous===undefined)delete process.env.TEST_FIXTURE_PATH;else process.env.TEST_FIXTURE_PATH=previous;}
});

test('明确生产模式也不调用未获验证的发送适配器，不允许同库混用测试模式',async t=>{
  const f=fixture(t), p=f.store.upsertProduct(phone()).product;
  const adapter=sentAdapter(), old=process.env.PRODUCTION_MODE;
  delete process.env.TEST_MODE;process.env.PRODUCTION_MODE='true';
  try {
    assert.equal((await sendFirstInquiry(f.store,adapter,p)).status,'restricted');
    assert.equal(adapter.sent.length,0);
    assert.throws(()=>new MonitorStore(f.filename,{migrateLegacy:false}),/不同的数据目录/);
  } finally {process.env.TEST_MODE='true';if(old===undefined)delete process.env.PRODUCTION_MODE;else process.env.PRODUCTION_MODE=old;}
});

test('非首次发布时间不入库，已有首次发布时间不能被更新为今天',async t=>{
  const {store}=fixture(t), item=phone({publishSource:'activity'}), sender=sentAdapter();
  await runner(store,[item],sender).run({at,ai:false});
  assert.equal(store.getProductByPlatformId(item.id).publish_time,null);
  assert.equal(store.getProductByPlatformId(item.id).status,'pending_review');
  const old='2026-11-04T22:00:00+08:00';
  store.upsertProduct({...item,publishSource:'first_publish',publishTime:old},at);
  await runner(store,[{...item,publishSource:'first_publish'}],sender).run({at,ai:false});
  assert.equal(store.getProductByPlatformId(item.id).publish_time,new Date(old).toISOString());
  assert.equal(store.getProductByPlatformId(item.id).status,'rejected');
  assert.equal(sender.sent.length,0);
});

test('明确错误型号和带包邮等后缀的配件不进入询价，赠品不误杀整机',()=>{
  for(const title of ['小米12 自用手机出售','小米12S Pro手机壳全新包邮','适用于12S Pro的钢化膜三片装']){
    assert.equal(localRule(phone({title})).decision,'reject',title);
  }
  assert.equal(localRule(phone({title:'小米 12S Pro 自用手机，赠送手机壳'})).decision,'pass');
});

test('来自另一卖家的回复不能改变商品状态',async t=>{
  const {store}=fixture(t), a=phone(), b=phone();
  await runner(store,[a,b],sentAdapter()).run({at,ai:false});
  const adapter=new FixtureSearchAdapter({replies:[{id:'misrouted',sellerId:a.sellerId,productId:b.id,text:'京东买的，有发票。'}]});
  await runner(store,[],null,{adapter}).run({at,ai:false});
  assert.equal(store.listReplies().length,0);
  const pb=store.getProductByPlatformId(b.id);
  assert.equal(pb.status,'waiting_reply');
  assert.throws(()=>store.addReply({sellerId:a.sellerId,productId:pb.id,text:'有发票',classification:classifyReply('有发票')}),/不匹配/);
});

test('最近小时数只缩小北京时间当天，区间起点包含在内', async t => {
  const { store } = fixture(t);
  for (const hours of [0, 25, '2', -1]) assert.throws(() => saveMonitorSettings(store, {publishWithinHours: hours}));
  const tooEarly = phone({publishTime:'2026-11-05T05:29:59+08:00'});
  const onBoundary = phone({publishTime:'2026-11-05T05:30:00+08:00'});
  const unknown = phone({publishSource:'activity'});
  const monitor = runner(store, [tooEarly, onBoundary, unknown]);
  saveMonitorSettings(store, {publishWithinHours:2});
  await monitor.run({at,ai:false});
  assert.equal(store.getProductByPlatformId(tooEarly.id).status, 'rejected');
  assert.equal(store.getProductByPlatformId(onBoundary.id).status, 'pending_contact');
  assert.equal(store.getProductByPlatformId(unknown.id).status, 'pending_review');
  assert.equal(publicationStatus({publishSource:'first_publish',publishTime:'2026-02-30T03:00:00Z'}, at).status,'unverified');
});

test('跨日不重启的演示任务使用每轮自己的北京时间日期', async t => {
  const { store } = fixture(t);
  const monitor = new MonitorRunner(store);
  for (const date of ['2026-11-05','2026-11-06']) {
    const result = await monitor.run({at:new Date(date+'T07:00:00+08:00'),ai:false});
    assert.equal(result.stats.contacted,1);
    assert.equal(store.getProductByPlatformId('fixture-phone-'+date).status,'has_invoice');
  }
});

test('审计回归: 明确发送失败保留 pending_contact 与询价草稿，不覆写为 error', async t => {
  const { store } = fixture(t);
  const item = phone();
  const failAdapter = { send: async () => ({ success: false, definiteFailure: true, reason: '模拟明确失败' }) };
  const result = await runner(store, [item], failAdapter).run({ at, ai: false });
  assert.equal(result.status, 'error');
  const saved = store.getProductByPlatformId(item.id);
  assert.equal(saved.status, 'pending_contact');
  assert.ok(JSON.parse(saved.ai_result).inquiryDraft, '明确失败后仍须保留询价草稿');
});

test('审计回归: 仅个人闲置明确排除商家(false)，未知身份才待核实', async t => {
  const { store } = fixture(t);
  saveMonitorSettings(store, { keywords: ['小米 12S Pro'], personalSeller: true });
  const merchant = phone({ personalSeller: false });
  const unknown = phone({ personalSeller: undefined });
  const personal = phone({ personalSeller: true });
  const run = new MonitorRunner(store, { adapter: new FixtureSearchAdapter({ items: [merchant, unknown, personal] }) });
  await run.run({ at, ai: false });
  assert.equal(store.getProductByPlatformId(merchant.id).status, 'rejected');
  assert.equal(store.getProductByPlatformId(unknown.id).status, 'pending_review');
  assert.equal(store.getProductByPlatformId(personal.id).status, 'pending_contact');
});

test('审计回归: 筛选规则支持连写容量与常见赠品/护膜/换电池描述，且自定义词匹配详情不区分大小写', async t => {
  for (const title of [
    '小米12S Pro256G 自用原装手机',
    '小米12spro12+256 闲置自用',
    '小米 12S Pro 12+256 自用 送手机壳和钢化膜',
    '小米 12S Pro 自用 一直贴钢化膜戴手机壳',
    '小米 12S Pro 自用 刚换官方原装电池',
  ]) {
    assert.equal(localRule(phone({ title }), { detail: true }).decision, 'pass', title);
  }
  assert.equal(localRule(phone({ title: '小米12Pro256G 自用手机' })).decision, 'reject');

  const { store } = fixture(t);
  saveMonitorSettings(store, { keywords: ['12S Pro'], includeKeywords: ['jd'], excludeKeywords: ['碎屏'] });
  const good = phone({ description: '自用整机出售，JD官方购买。' });
  const broken = phone({ description: '自用整机出售，JD购买，轻微碎屏。' });
  const run = new MonitorRunner(store, { adapter: new FixtureSearchAdapter({ items: [good, broken] }) });
  await run.run({ at, ai: false });
  assert.equal(store.getProductByPlatformId(good.id).status, 'pending_contact');
  assert.equal(store.getProductByPlatformId(broken.id).status, 'rejected');
});

test('审计回归: 回复规则覆盖小米商城/苏宁/原装电子发票与局部拒绝，且非 F 结果不浪费 AI 调用', async () => {
  const { analyzeReply } = await import('../lib/reply.mjs');
  for (const [text, category, inv, ord, shot, channel] of [
    ['没有发票，只有小米商城订单', 'B', false, true, null, '小米商城'],
    ['发票丢了，有苏宁订单记录', 'B', false, true, null, '苏宁'],
    ['有原装电子发票', 'A', true, null, null, ''],
    ['不提供发票，但可以提供京东订单截图', 'B', null, true, true, '京东'],
    ['我有发票，但不提供', 'G', true, null, null, ''],
  ]) {
    const c = classifyReply(text);
    assert.deepEqual([c.category, c.hasInvoice, c.hasOrder, c.hasOrderScreenshot, c.purchaseChannel],
      [category, inv, ord, shot, channel], text);
  }
  saveConfig({ apiKey: 'test-only-not-a-secret', baseUrl: 'http://127.0.0.1:1', model: 'fixture-model' });
  const fetchMock = mock.method(globalThis, 'fetch', async () => { throw new Error('should not call AI for rule-matched reply'); });
  try {
    const res = await analyzeReply('京东买的，有发票。', { ai: true });
    assert.equal(res.category, 'A');
    assert.equal(fetchMock.mock.callCount(), 0);
  } finally {
    fetchMock.mock.restore();
    saveConfig({ apiKey: '', baseUrl: '', model: '' });
  }
});

test('审计回归: upsertProduct 不清空已有链接、非法回复时间不中断后续回复、日志支持 offset 分页', async t => {
  const { store, directory } = fixture(t);
  const item = phone({ url: 'https://www.goofish.com/item?id=keep-url' });
  const created = store.upsertProduct(item, at).product;
  store.upsertProduct({ id: item.id, title: '', url: '', sellerId: item.sellerId }, at);
  const updated = store.getProduct(created.id);
  assert.equal(updated.url, item.url);
  assert.equal(updated.title, item.title);

  await sendFirstInquiry(store, sentAdapter(), updated);
  const adapter = new FixtureSearchAdapter({
    replies: [
      { id: 'bad-time', sellerId: item.sellerId, productId: item.id, text: '有发票', replyTime: 'not-a-date' },
      { id: 'good-time', sellerId: item.sellerId, productId: item.id, text: '京东买的，有发票。', replyTime: at.toISOString() },
    ],
  });
  const res = await runner(store, [], null, { adapter }).run({ at, ai: false });
  assert.equal(res.stats.errors, 1);
  assert.equal(store.listReplies().length, 1);
  assert.equal(store.getProduct(created.id).status, 'has_invoice');

  const { createLogger } = await import('../lib/logging.mjs');
  const logger = createLogger(directory);
  for (let i = 1; i <= 5; i++) logger.log('INFO', `evt-${i}`, { i });
  assert.deepEqual(logger.read({ limit: 2, offset: 0 }).map(x => x.event), ['evt-5', 'evt-4']);
  assert.deepEqual(logger.read({ limit: 2, offset: 2 }).map(x => x.event), ['evt-3', 'evt-2']);
});

test('审计回归: 日报拒绝非法日历日期、历史排除数按截点统计、restoreBackup 清理残留 WAL 文件、setCurrentModel 失败不污染内存', async t => {
  const { store, filename } = fixture(t);
  const { buildDailyReport } = await import('../lib/reports.mjs');
  for (const bad of ['2026-02-31', '2026-99-99']) {
    assert.throws(() => buildDailyReport(store, { day: bad }), /日期无效/);
  }
  const p = store.upsertProduct(phone(), at).product;
  const day1Seen = new Date('2026-11-05T07:00:00+08:00').toISOString();
  const day1Reject = new Date('2026-11-05T07:05:00+08:00').toISOString();
  const day2Change = new Date('2026-11-06T07:05:00+08:00').toISOString();
  store.db.prepare('UPDATE products SET first_seen_time=?, updated_at=? WHERE id=?').run(day1Seen, day1Reject, p.id);
  store.db.prepare('DELETE FROM status_events WHERE product_id=?').run(p.id);
  store.db.prepare('INSERT INTO status_events(product_id,status,stamp) VALUES(?,?,?)').run(p.id, 'rejected', day1Reject);
  store.db.prepare("UPDATE products SET status='pending_contact', updated_at=? WHERE id=?").run(day2Change, p.id);
  assert.equal(buildDailyReport(store, { day: '2026-11-05' }).summary.rejected, 1);

  const backup = await store.backup({ prefix: 'wal-test', keep: 5 });
  fs.writeFileSync(`${filename}-wal`, 'stale-wal-garbage');
  await store.restoreBackup(path.basename(backup));
  assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');

  const { getCurrentModel, setCurrentModel } = await import('../lib/config.mjs');
  saveConfig({ model: 'valid-model' });
  assert.throws(() => setCurrentModel('x'.repeat(5000)));
  assert.equal(getCurrentModel(), 'valid-model');
  saveConfig({ model: '' });
});

test('二轮复查回归: 个人免责声明/原装配件/磁吸壳不误杀，跨品牌与数字前缀不误放行', () => {
  for (const title of [
    '小米 12S Pro 自用手机 已退出小米账号',
    '小米 12S Pro 自用 无账号锁 非租机 回收党勿扰',
    '小米 12S Pro 12+256 自用 原装屏幕',
    '小米 12S Pro 12+256 自用 原装电池',
    '小米 12S Pro 自用 换了新电池',
    '小米 12S Pro 自用 全套原装配件',
    '小米 12S Pro 自用 送磁吸手机壳',
  ]) {
    assert.equal(localRule(phone({ title }), { detail: true }).decision, 'pass', title);
  }
  assert.equal(localRule(phone({ title: '红米 Note 12S Pro 自用手机' }), { detail: true }).decision, 'reject');
  assert.notEqual(localRule(phone({ title: '512spro 自用手机' }), { detail: true }).decision, 'pass');
});

test('二轮复查回归: 回复局部拒绝/反悔/否定拒绝及“的”字渠道句式分类正确', () => {
  for (const [text, category, inv, ord, shot, channel] of [
    ['不提供发票，只有京东订单记录', 'B', null, true, null, '京东'],
    ['发票不方便提供，京东订单还在', 'B', null, true, null, '京东'],
    ['发票不给看，有京东订单截图', 'B', null, true, true, '京东'],
    ['之前说可以提供发票，现在不提供了', 'G', true, null, null, ''],
    ['本来可以提供订单截图，但不提供了', 'G', null, true, true, ''],
    ['不是不提供，我晚点找找', 'E', null, null, null, ''],
    ['有京东的发票', 'A', true, null, null, '京东'],
    ['有京东的订单', 'B', null, true, null, '京东'],
    ['有小米商城的订单记录', 'B', null, true, null, '小米商城'],
    ['有天猫发票', 'A', true, null, null, '天猫'],
    ['有拼多多发票', 'A', true, null, null, '拼多多'],
    ['有官网发票', 'A', true, null, null, ''],
    ['有线下门店发票', 'A', true, null, null, '线下门店'],
    ['天猫买的，有订单记录', 'B', null, true, null, '天猫'],
  ]) {
    const c = classifyReply(text);
    assert.deepEqual([c.category, c.hasInvoice, c.hasOrder, c.hasOrderScreenshot, c.purchaseChannel],
      [category, inv, ord, shot, channel], text);
  }
});

test('二轮复查回归: 详情空字段不覆写内存标题、明确不符早于待核实、错误日志保留原因、设置自动 trim', async t => {
  const { store, directory } = fixture(t);
  const { createLogger } = await import('../lib/logging.mjs');
  const savedSettings = saveMonitorSettings(store, {
    keywords: [' 小米 12S Pro '], includeKeywords: [' 京东 '], excludeKeywords: [' 碎屏 '], region: ' 北京 ', personalSeller: true, priceMax: 2000,
  });
  assert.deepEqual(savedSettings.keywords, ['小米 12S Pro']);
  assert.deepEqual(savedSettings.includeKeywords, ['京东']);
  assert.equal(savedSettings.region, '北京');

  const okItem = phone({ sellerLocation: '北京', personalSeller: true });
  const wrongRegion = phone({ sellerLocation: '上海', personalSeller: undefined });
  const overBudget = phone({ sellerLocation: '北京', personalSeller: undefined, price: 9999 });
  const errItem = phone({ sellerLocation: '北京', personalSeller: true });
  const logger = createLogger(directory);
  const adapter = {
    capabilities: { search: 'test', message: 'test', reply: 'test' },
    search: async () => [okItem, wrongRegion, overBudget, errItem],
    detail: async item => {
      if (item.id === okItem.id) return { title: '' };
      if (item.id === errItem.id) throw new Error('detail fetch exploded');
      return item;
    },
    readReplies: async () => [],
  };
  const run = new MonitorRunner(store, {
    adapter, messageAdapter: null,
    onEvent: evt => logger.log(evt.event.includes('error') ? 'ERROR' : 'INFO', evt.event, evt.data || {}),
  });
  await run.run({ at, ai: false });
  assert.equal(store.getProductByPlatformId(okItem.id).status, 'pending_contact');
  assert.equal(store.getProductByPlatformId(wrongRegion.id).status, 'rejected');
  assert.equal(store.getProductByPlatformId(overBudget.id).status, 'rejected');
  const errLogs = logger.read({ level: 'ERROR' }).filter(l => l.event === 'monitor:error');
  assert.ok(errLogs.some(l => l.details.error === 'detail fetch exploded'));
});

test('二轮复查回归: 后续 C 回复不降级 A 状态、restoreBackup 回填空 seller_id、addReply 统一去重类型、跨零点补跑窗口', async t => {
  const { store } = fixture(t);
  const item = phone({ sellerId: '12345' });
  const p = store.upsertProduct(item, at).product;
  await sendFirstInquiry(store, sentAdapter(), p);
  store.addReply({ sellerId: '12345', productId: p.id, text: '京东买的，有发票。', replyTime: '2026-11-05T07:00:00+08:00', classification: classifyReply('京东买的，有发票。') });
  store.addReply({ sellerId: 12345, productId: p.id, text: '京东买的，有发票。', replyTime: '2026-11-05T07:00:00+08:00', classification: classifyReply('京东买的，有发票。') });
  assert.equal(store.listReplies().length, 1);
  store.addReply({ sellerId: '12345', productId: p.id, text: '还有付款记录。', replyTime: '2026-11-05T07:05:00+08:00', classification: classifyReply('还有付款记录。') });
  assert.equal(store.getProduct(p.id).status, 'has_invoice');

  // Product had null seller_id when backup was taken, then got seller_id and was contacted.
  const pNull = store.upsertProduct({ ...phone(), sellerId: null }, at).product;
  const bak = await store.backup({ prefix: 'null-seller-bak', keep: 5 });
  const pFilled = store.upsertProduct({ id: pNull.platform_product_id, title: pNull.title, sellerId: 'filled-seller', sellerName: '补全卖家' }, at).product;
  await sendFirstInquiry(store, sentAdapter(), pFilled);
  await store.restoreBackup(path.basename(bak));
  const restored = store.getProductByPlatformId(pNull.platform_product_id);
  assert.equal(restored.seller_id, 'filled-seller');
  assert.equal(restored.status, 'waiting_reply');

  // Scheduler catches up a 23:45 schedule across midnight at 00:15 next day.
  saveMonitorSettings(store, { schedule: ['23:45'], paused: false, primaryNode: true });
  const scheduler = new MonitorScheduler(store, runner(store, []), { clock: () => new Date('2026-11-06T00:15:00+08:00') });
  await scheduler.tick();
  assert.ok(store.listRuns().some(r => r.scheduled_time === '2026-11-05T23:45:00+08:00'));
});

test('Linux 内网与 Tailscale 访问控制策略校验私网/MagicDNS 白名单并阻断公网与跨站 Origin', async () => {
  const { isPrivateOrTailscaleHost, createAccessPolicy } = await import('../lib/network.mjs');
  for (const h of ['127.0.0.1', 'localhost', '192.168.1.50', '10.0.0.15', '172.16.8.1', '100.64.0.12', '100.127.255.254', 'home-box.ts.net', 'nas.local', 'fd7a:115c:a1e0::1']) {
    assert.equal(isPrivateOrTailscaleHost(h), true, h);
  }
  for (const h of ['8.8.8.8', '100.63.0.1', '100.128.0.1', '172.32.0.1', 'evil.example', 'not-local.test', 'fake.ts.net.evil.com']) {
    assert.equal(isPrivateOrTailscaleHost(h), false, h);
  }
  const localOnly = createAccessPolicy({ listenHost: '127.0.0.1', port: 3000, allowPrivateNetwork: false });
  assert.equal(localOnly.isValidHost({ headers: { host: '127.0.0.1:3000' } }), true);
  assert.equal(localOnly.isValidHost({ headers: { host: '192.168.1.50:3000' } }), false);

  const lanPolicy = createAccessPolicy({ listenHost: '0.0.0.0', port: 3000, allowPrivateNetwork: true });
  assert.equal(lanPolicy.isValidHost({ headers: { host: '192.168.1.50:3000' } }), true);
  assert.equal(lanPolicy.isValidHost({ headers: { host: 'home-box.ts.net:3000' } }), true);
  assert.equal(lanPolicy.isValidHost({ headers: { host: 'not-local.test:3000' } }), false);
  assert.equal(lanPolicy.isValidOrigin({ headers: { host: '192.168.1.50:3000', origin: 'http://192.168.1.50:3000' } }), true);
  assert.equal(lanPolicy.isValidOrigin({ headers: { host: '192.168.1.50:3000', origin: 'http://192.168.1.50:8080' } }), false);
  assert.equal(lanPolicy.isValidOrigin({ headers: { host: '192.168.1.50:3000', origin: 'https://evil.example' } }), false);
});

test('飞书通知模块: Webhook SSRF 校验、签名算法、密钥隔离、事件开关、去重冷却与免打扰', async t => {
  const { createHmac } = await import('node:crypto');
  const { FeishuNotifier, validateFeishuWebhook, signFeishu, isQuietTime } = await import('../lib/notify.mjs');
  assert.equal(validateFeishuWebhook('https://open.feishu.cn/open-apis/bot/v2/hook/abc-123'), 'https://open.feishu.cn/open-apis/bot/v2/hook/abc-123');
  assert.equal(validateFeishuWebhook('https://open.larksuite.com/open-apis/bot/v2/hook/xyz'), 'https://open.larksuite.com/open-apis/bot/v2/hook/xyz');
  for (const bad of ['http://open.feishu.cn/open-apis/bot/v2/hook/abc', 'https://evil.example/open-apis/bot/v2/hook/abc', 'https://open.feishu.cn/other/path', 'https://open.feishu.cn/open-apis/bot/v2/hook/']) {
    assert.throws(() => validateFeishuWebhook(bad), /飞书 Webhook/, bad);
  }
  const signed = signFeishu('my-secret', 1700000000);
  const expected = createHmac('sha256', '1700000000\nmy-secret').update('').digest('base64');
  assert.deepEqual(signed, { timestamp: '1700000000', sign: expected });
  assert.equal(isQuietTime({ quietHoursEnabled: true, quietStart: '23:00', quietEnd: '06:50' }, new Date('2026-11-05T23:30:00+08:00')), true);
  assert.equal(isQuietTime({ quietHoursEnabled: true, quietStart: '23:00', quietEnd: '06:50' }, new Date('2026-11-05T07:00:00+08:00')), false);

  const { store, directory } = fixture(t);
  let nowTime = new Date('2026-11-05T07:30:00+08:00');
  const sentBodies = [];
  let nextResponse = { code: 0, msg: 'success' };
  const notifier = new FeishuNotifier(store, {
    dataDir: directory,
    clock: () => nowTime,
    fetchImpl: async (_url, opts) => {
      sentBodies.push(JSON.parse(opts.body));
      return new Response(JSON.stringify(nextResponse), { status: 200 });
    },
  });
  const hook = 'https://open.feishu.cn/open-apis/bot/v2/hook/secret-hook-9999';
  const saved = notifier.saveSettings({
    enabled: true,
    feishuWebhook: hook,
    feishuSecret: 'feishu-sign-secret',
    dashboardUrl: 'http://192.168.1.50:3000/',
    errorCooldownMinutes: 30,
    quietHoursEnabled: true,
    quietStart: '23:00',
    quietEnd: '06:50',
    events: { qualifiedProduct: true, proofReply: true, allReplies: false, taskError: true, dailySummary: false },
  });
  assert.equal(saved.hasWebhook, true);
  assert.equal(saved.hasSecret, true);
  assert.ok(!JSON.stringify(saved).includes('secret-hook-9999'));
  assert.ok(!JSON.stringify(store.getSetting('notify')).includes('secret-hook-9999'));
  assert.equal(saved.dashboardUrl, 'http://192.168.1.50:3000');

  // Test notification succeeds with valid signature.
  await notifier.sendTest();
  assert.equal(sentBodies.length, 1);
  assert.equal(sentBodies[0].msg_type, 'interactive');
  assert.ok(sentBodies[0].sign && sentBodies[0].timestamp);

  // Qualified product dedupes on repeated call.
  const prod = store.upsertProduct(phone(), nowTime).product;
  assert.equal((await notifier.notifyQualified(prod, '请问有发票吗？')).sent, true);
  assert.equal((await notifier.notifyQualified(prod, '请问有发票吗？')).skipped, 'deduped');

  // Proof reply (A) notifies, while F reply is skipped when allReplies=false.
  assert.equal((await notifier.notifyReply({ product: prod, replyId: 1, text: '有发票', classification: classifyReply('有发票') })).sent, true);
  assert.equal((await notifier.notifyReply({ product: prod, replyId: 2, text: '手机还在', classification: classifyReply('手机还在') })).skipped, 'event_disabled');

  // Error alert respects cooldown window.
  assert.equal((await notifier.notifyTaskError({ runId: 1, error: '网络超时', stats: { errors: 1 } })).sent, true);
  assert.equal((await notifier.notifyTaskError({ runId: 2, error: '网络超时', stats: { errors: 1 } })).skipped, 'deduped');
  nowTime = new Date('2026-11-05T08:05:00+08:00');
  assert.equal((await notifier.notifyTaskError({ runId: 3, error: '网络超时', stats: { errors: 1 } })).sent, true);

  // Quiet hours suppress automatic alerts but sendTest still works.
  nowTime = new Date('2026-11-05T23:30:00+08:00');
  assert.equal((await notifier.notifyTaskError({ runId: 4, error: '深夜错误', stats: { errors: 1 } })).skipped, 'quiet_hours');
  assert.equal((await notifier.sendTest()).ok, true);

  // Non-zero Feishu JSON code fails cleanly.
  nextResponse = { code: 19021, msg: 'sign match fail' };
  await assert.rejects(() => notifier.sendTest(), /19021/);

  // Clearing webhook and secret works cleanly.
  const cleared = notifier.saveSettings({ clearWebhook: true, clearSecret: true, enabled: false });
  assert.deepEqual([cleared.hasWebhook, cleared.hasSecret, cleared.enabled], [false, false, false]);
});
