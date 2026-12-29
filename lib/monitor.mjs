import { adapterFromEnvironment } from './adapters.mjs';
import { evaluateProduct, publicationStatus, shanghaiDate } from './product-rules.mjs';
import { makeInquiry, sendFirstInquiry } from './inquiry.mjs';
import { analyzeReply } from './reply.mjs';
import { randomUUID } from 'node:crypto';

export const DEFAULT_MONITOR_SETTINGS = {
  keywords: ['小米 12S Pro', '小米12S Pro', '小米12spro', '12S Pro', '12spro', 'Xiaomi 12S Pro'],
  priceMin: null, priceMax: null, publishWithinHours: null, region: '', personalSeller: false,
  includeKeywords: [], excludeKeywords: [], maxPages: 3, maxProducts: 100,
  schedule: ['07:00', '07:30', '07:50'], paused: false, primaryNode: process.env.TEST_MODE === 'true',
};

export function getMonitorSettings(store) {
  return { ...DEFAULT_MONITOR_SETTINGS, ...store.getSetting('monitor', {}) };
}

export function saveMonitorSettings(store, value) {
  const settings = { ...getMonitorSettings(store), ...value };
  if (!Array.isArray(settings.keywords) || !settings.keywords.every(x => typeof x === 'string' && x.trim())) {
    throw new Error('关键词必须是非空字符串数组');
  }
  settings.keywords = settings.keywords.map(x => x.trim());
  if (!Array.isArray(settings.schedule) || !settings.schedule.every(x => /^([01]\d|2[0-3]):[0-5]\d$/.test(x))) {
    throw new Error('调度时间格式必须为 HH:mm');
  }
  settings.schedule = [...new Set(settings.schedule)].sort();
  for (const key of ['maxPages', 'maxProducts']) {
    if (!Number.isInteger(settings[key]) || settings[key] < 1 || settings[key] > 1000) throw new Error(`${key} 超出范围`);
  }
  for (const key of ['includeKeywords','excludeKeywords']) {
    if (!Array.isArray(settings[key]) || !settings[key].every(x => typeof x === 'string' && x.trim())) throw new Error(`${key} 必须是字符串数组`);
    settings[key] = settings[key].map(x => x.trim());
  }
  for (const key of ['priceMin','priceMax']) {
    if (settings[key] !== null && (!Number.isFinite(settings[key]) || settings[key] < 0)) throw new Error('价格范围无效');
  }
  if (settings.priceMin !== null && settings.priceMax !== null && settings.priceMin > settings.priceMax) throw new Error('最低价格不能高于最高价格');
  if (settings.publishWithinHours !== null && (!Number.isInteger(settings.publishWithinHours) || settings.publishWithinHours < 1 || settings.publishWithinHours > 24)) {
    throw new Error('首次发布时间范围应为 1—24 个整小时，留空表示北京时间当天');
  }
  if (typeof settings.region !== 'string' || typeof settings.paused !== 'boolean' || typeof settings.personalSeller !== 'boolean' || typeof settings.primaryNode !== 'boolean') throw new Error('设置类型无效');
  settings.region = settings.region.trim();
  store.setSetting('monitor', settings);
  return settings;
}

export class MonitorRunner {
  constructor(store, { adapter = adapterFromEnvironment(), messageAdapter = adapter.messageAdapter ?? null, replyAdapter = adapter.replyAdapter ?? adapter, onEvent = () => {} } = {}) {
    this.store = store;
    this.adapter = adapter;
    this.messageAdapter = messageAdapter;
    this.replyAdapter = replyAdapter;
    this.onEvent = onEvent;
    this.running = false;
  }

  async run({ scheduledTime = null, at = new Date(), ai = true } = {}) {
    if (!getMonitorSettings(this.store).primaryNode) return {status:'inactive_node',stats:{found:0,qualified:0,skipped:0,contacted:0,errors:0}};
    if (this.running) return { status: 'already_running' };
    const owner = randomUUID();
    if (!this.store.acquireTaskLock('monitor', owner)) return { status: 'already_running' };
    this.running = true;
    const settings = getMonitorSettings(this.store);
    const stats = { found: 0, qualified: 0, skipped: 0, contacted: 0, errors: 0, duplicates:0, historicalSellerSkips:0 };
    let runId;
    let error = '';
    try {
      runId = this.store.startRun('monitor', scheduledTime);
      this.onEvent({ event: 'monitor:started', data: { runId, scheduledTime } });
      const seen = new Set();
      const sellerDrafts = new Set();
      const source = process.env.TEST_MODE === 'true' ? 'test' : 'local';
      const stage = this.store.db.prepare(`INSERT INTO unfinished_products(platform_id,payload,source,saved_at) VALUES(?,?,?,?)
        ON CONFLICT(platform_id) DO UPDATE SET payload=excluded.payload,source=excluded.source,saved_at=excluded.saved_at`);
      const finish = this.store.db.prepare('DELETE FROM unfinished_products WHERE platform_id=? AND source=?');
      const processOne = async (id,raw) => {
        seen.add(id);
        stats.found++;
        try {
          await this.processProduct(raw,{settings,at,ai,stats,sellerDrafts});
          const saved = this.store.getProductByPlatformId(id);
          this.onEvent({event:'monitor:product',data:{runId,productId:id,status:saved.status}});
          finish.run(id,source);
        } catch (e) {
          stats.errors++;
          error ||= e.message;
          const saved = this.store.getProductByPlatformId(id);
          if (!e.preserveStatus && saved && !(saved.seller_id && this.store.hasContactGuard(saved.seller_id))) {
            let prev = {};
            try { prev = JSON.parse(saved.ai_result || '{}') || {}; } catch {}
            this.store.setProductStatus(saved.id, 'error', { ...prev, reason: e.message });
          }
          this.onEvent({event:'monitor:error',data:{runId,productId:id,error:e.message}});
        }
      };
      if (this.adapter.capabilities?.search !== 'unverified') {
        for (const work of this.store.db.prepare('SELECT * FROM unfinished_products WHERE source=? ORDER BY saved_at,platform_id LIMIT ?').all(source,settings.maxProducts)) {
          await processOne(work.platform_id,JSON.parse(work.payload));
        }
      }
      for (const keyword of settings.keywords) {
        if (seen.size >= settings.maxProducts) break;
        const results = await this.adapter.search(keyword, settings, at);
        this.onEvent({ event: 'monitor:search', data: { runId, keyword, count: results.length } });
        const batch = new Map();
        for (const raw of results) {
          const id = String(raw.platform_product_id || raw.id || '').trim();
          if (!id) continue;
          if (seen.has(id) || batch.has(id)) { stats.duplicates++; continue; }
          if (seen.size + batch.size >= settings.maxProducts) break;
          if (this.store.getProductByPlatformId(id)) stats.duplicates++;
          batch.set(id,raw);
        }
        this.store.transaction(() => {
          for (const [id,raw] of batch) stage.run(id,JSON.stringify(raw),source,at.toISOString());
        });
        for (const [id,raw] of batch) await processOne(id,raw);
      }
      const replies = await this.replyAdapter.readReplies(at);
      for (const reply of replies) {
        try {
          const product = reply.productId ? this.store.getProductByPlatformId(reply.productId) : null;
          if (!reply.sellerId || !reply.text || this.store.contactState(reply.sellerId) !== 'success') continue;
          if (reply.productId && (!product || product.seller_id !== String(reply.sellerId))) continue;
          if (!reply.id && !reply.externalId && !reply.replyTime) continue;
          const replyDate = reply.replyTime ? new Date(reply.replyTime) : at;
          if (!Number.isFinite(replyDate.getTime())) throw new Error('回复时间格式无效');
          const classification = await analyzeReply(reply.text, { ai });
          const replyId = this.store.addReply({ sellerId: reply.sellerId, productId: product?.id || null, text: reply.text,
            replyTime: replyDate.toISOString(), externalId: reply.id || reply.externalId, classification });
          this.onEvent({ event: 'monitor:reply', data: { runId, replyId, productId: product?.id || null, sellerId: String(reply.sellerId), text: reply.text, classification } });
        } catch (e) {
          stats.errors++;
          error ||= e.message;
          this.onEvent({ event: 'monitor:error', data: { runId, productId: reply?.productId || null, error: e.message } });
        }
      }
    } catch (e) {
      error = e.message;
      stats.errors++;
    } finally {
      try { if (runId) this.store.finishRun(runId, stats, error); }
      finally { this.running = false; this.store.releaseTaskLock('monitor', owner); }
      this.onEvent({ event: 'monitor:finished', data: { runId, stats, error } });
    }
    return { status: error || stats.errors ? 'error' : 'completed', runId, stats, error };
  }

  async processProduct(raw, { settings, at, ai, stats, sellerDrafts }) {
    const initial = this.store.upsertProduct(raw,at);
    const productId = initial.product.id;
    if (!initial.created && !['new','error','pending_review','pending_contact'].includes(initial.product.status)) {
      stats.skipped++;
      return;
    }
    if (settings.priceMin !== null && initial.product.price !== null && initial.product.price < settings.priceMin
      || settings.priceMax !== null && initial.product.price !== null && initial.product.price > settings.priceMax) {
      this.store.setProductStatus(productId, 'rejected', { reason: '价格超出范围' });
      stats.skipped++;
      return;
    }
    const titleLower = (raw.title || '').toLowerCase();
    if (settings.excludeKeywords.some(word => titleLower.includes(word.toLowerCase()))) {
      this.store.setProductStatus(productId, 'rejected', { reason: '自定义包含/排除关键词' });
      stats.skipped++;
      return;
    }
    const coarse = await evaluateProduct(raw, { detail: false, at, ai });
    this.onEvent({event:'monitor:filter',data:{productId,stage:'coarse',source:coarse.source,decision:coarse.decision}});
    if (coarse.decision === 'reject') {
      this.store.setProductStatus(productId, 'rejected', { coarse });
      stats.skipped++;
      return;
    }
    const detail = await this.adapter.detail(raw);
    const cleanDetail = Object.fromEntries(Object.entries(detail || {}).filter(([, v]) => v !== '' && v !== null && v !== undefined));
    const enriched = { ...raw, ...cleanDetail };
    const saved = this.store.upsertProduct(enriched,at).product;
    enriched.title ||= saved.title;
    enriched.description ||= saved.description;
    enriched.url ||= saved.url;
    // An item's original publication cannot move forward with each edit or bump.
    enriched.publishTime = saved.publish_time;
    enriched.publishSource = saved.publish_confidence === 'verified' ? 'first_publish' : undefined;
    const fullTextLower = `${enriched.title || ''} ${enriched.description || ''}`.toLowerCase();
    if (settings.excludeKeywords.some(word => fullTextLower.includes(word.toLowerCase()))
      || settings.includeKeywords.length && !settings.includeKeywords.some(word => fullTextLower.includes(word.toLowerCase()))) {
      this.store.setProductStatus(productId, 'rejected', { coarse, reason: '自定义包含/排除关键词' });
      stats.skipped++;
      return;
    }
    if (settings.personalSeller && enriched.personalSeller === false) {
      this.store.setProductStatus(productId, 'rejected', { coarse, reason: '非个人闲置' });
      stats.skipped++;
      return;
    }
    const location = enriched.sellerLocation || enriched.region || saved.seller_location || '';
    if (settings.region && location && !location.includes(settings.region)) {
      this.store.setProductStatus(productId, 'rejected', {coarse,reason:'地区不符合'}); stats.skipped++; return;
    }
    if (saved.price !== null && ((settings.priceMin !== null && saved.price < settings.priceMin) ||
        (settings.priceMax !== null && saved.price > settings.priceMax))) {
      this.store.setProductStatus(productId, 'rejected', {coarse, reason:'详情价格超出范围'});
      stats.skipped++;
      return;
    }
    let criteriaReason = '';
    if (settings.region && !location) criteriaReason = '地区待核实';
    if (settings.personalSeller && enriched.personalSeller !== true) criteriaReason = '个人闲置身份待核实';
    if ((settings.priceMin !== null || settings.priceMax !== null) && saved.price === null) criteriaReason = '价格待核实';
    if (criteriaReason) {
      this.store.setProductStatus(productId, 'pending_review', {coarse,reason:criteriaReason}); stats.skipped++; return;
    }
    const fine = await evaluateProduct(enriched, { detail: true, at, ai });
    this.onEvent({event:'monitor:filter',data:{productId,stage:'fine',source:fine.source,decision:fine.decision}});
    const published = publicationStatus(enriched, at);
    if (fine.decision === 'reject' || published.status === 'older') {
      this.store.setProductStatus(productId, 'rejected', { coarse, fine });
      stats.skipped++;
      return;
    }
    if (published.status === 'today' && settings.publishWithinHours != null &&
        at.getTime() - Date.parse(saved.publish_time) > settings.publishWithinHours * 3_600_000) {
      this.store.setProductStatus(productId, 'rejected', {coarse, fine, reason:'首次发布时间超出设置的最近小时数'});
      stats.skipped++;
      return;
    }
    if (!fine.recommended) {
      this.store.setProductStatus(productId, 'pending_review', { coarse, fine });
      stats.skipped++;
      return;
    }
    stats.qualified++;
    const product = this.store.getProduct(productId);
    const sellerId = product.seller_id;
    const contactState = this.store.contactState(sellerId);
    if (contactState) {
      if (contactState === 'success') stats.historicalSellerSkips = (stats.historicalSellerSkips || 0) + 1;
      this.store.setProductStatus(productId, contactState === 'success' ? 'seller_contacted' : 'pending_review', { coarse, fine, contactState });
      stats.skipped++;
      return;
    }
    const otherDraft = this.store.db.prepare("SELECT 1 FROM products WHERE seller_id=? AND status='pending_contact' AND id<>? LIMIT 1").get(sellerId, productId);
    if (sellerDrafts.has(sellerId) || otherDraft) {
      this.store.setProductStatus(productId, 'pending_review', { coarse, fine, reason: '同一卖家已有待询价商品' });
      stats.skipped++;
      return;
    }
    sellerDrafts.add(sellerId);
    const inquiryDraft = makeInquiry(product);
    this.store.setProductStatus(productId, 'pending_contact', { coarse, fine, inquiryDraft });
    this.onEvent({ event: 'monitor:qualified', data: { productId, platformProductId: product.platform_product_id, inquiryDraft } });
    if (this.messageAdapter && process.env.TEST_MODE === 'true') {
      const outcome = await sendFirstInquiry(this.store, this.messageAdapter, product);
      if (outcome.status === 'contacted') stats.contacted++;
      else if (['uncertain','failed'].includes(outcome.status)) {
        const err = new Error('首次询价未确认成功：'+outcome.status);
        err.preserveStatus = true;
        throw err;
      }
    }
  }
}

export function todayBounds(at = new Date()) {
  const day = shanghaiDate(at);
  const start = new Date(`${day}T00:00:00+08:00`);
  return { start: start.toISOString(), end: new Date(start.getTime() + 86_400_000).toISOString(), day };
}
