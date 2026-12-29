import fs from 'node:fs';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { protectKey, unprotectKey } from './secret.mjs';
import { redact } from './logging.mjs';

export const DEFAULT_NOTIFY_SETTINGS = {
  enabled: false,
  events: {
    qualifiedProduct: true,
    proofReply: true,
    allReplies: false,
    taskError: true,
    dailySummary: false,
  },
  errorCooldownMinutes: 30,
  quietHoursEnabled: false,
  quietStart: '23:00',
  quietEnd: '06:50',
  dashboardUrl: '',
};

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const REPLY_LABELS = {
  A: 'A · 有原始发票',
  B: 'B · 有官方订单',
  C: 'C · 有其他凭证',
  D: 'D · 无凭证',
  E: 'E · 稍后提供',
  F: 'F · 未明确回答',
  G: 'G · 拒绝提供',
};

export function validateFeishuWebhook(url) {
  if (typeof url !== 'string' || !url.trim() || url.length > 2048) {
    throw new Error('飞书 Webhook 地址格式无效');
  }
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new Error('飞书 Webhook 地址格式无效');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('飞书 Webhook 必须为纯净的 HTTPS 地址');
  }
  if (!['open.feishu.cn', 'open.larksuite.com'].includes(parsed.hostname)) {
    throw new Error('飞书 Webhook 域名仅支持 open.feishu.cn 或 open.larksuite.com');
  }
  if (!parsed.pathname.startsWith('/open-apis/bot/v2/hook/') || parsed.pathname.length <= '/open-apis/bot/v2/hook/'.length) {
    throw new Error('飞书 Webhook 路径必须以 /open-apis/bot/v2/hook/ 开头');
  }
  return parsed.href;
}

export function validateDashboardUrl(url) {
  if (url === '' || url === null || url === undefined) return '';
  if (typeof url !== 'string' || url.length > 1024) throw new Error('控制台地址格式无效');
  const trimmed = url.trim();
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('控制台地址格式无效');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('控制台地址仅支持 HTTP(S) 且不能包含凭据');
  }
  return parsed.href.replace(/\/$/, '');
}

export function signFeishu(secret, timestampSec = Math.floor(Date.now() / 1000)) {
  const timestamp = String(timestampSec);
  const stringToSign = `${timestamp}\n${secret}`;
  const sign = createHmac('sha256', stringToSign).update('').digest('base64');
  return { timestamp, sign };
}

export function isQuietTime(settings, at = new Date()) {
  if (!settings?.quietHoursEnabled) return false;
  const start = settings.quietStart;
  const end = settings.quietEnd;
  if (!TIME_PATTERN.test(start || '') || !TIME_PATTERN.test(end || '') || start === end) return false;
  const nowText = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(at);
  return start < end ? (nowText >= start && nowText < end) : (nowText >= start || nowText < end);
}

function maskWebhook(url) {
  if (!url) return '';
  try {
    const u = new URL(url);
    const token = u.pathname.split('/').pop() || '';
    const suffix = token.length > 4 ? token.slice(-4) : '';
    return `${u.origin}/open-apis/bot/v2/hook/****${suffix}`;
  } catch {
    return '****';
  }
}

function safeMarkdown(text, maxLen = 400) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .slice(0, maxLen)
    .trim();
}

function safeHttpLink(url) {
  if (!url) return '';
  try {
    const u = new URL(url);
    return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password ? u.href : '';
  } catch {
    return '';
  }
}

function shanghaiStamp(value = new Date()) {
  return new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

function buildCard({ title, template = 'blue', lines = [], linkUrl = '', linkLabel = '', dashboardUrl = '' }) {
  const elements = [
    { tag: 'markdown', content: lines.filter(Boolean).join('\n') },
  ];
  const links = [];
  if (safeHttpLink(linkUrl)) links.push(`[${linkLabel || '查看商品'}](${safeHttpLink(linkUrl)})`);
  if (safeHttpLink(dashboardUrl)) links.push(`[打开监测后台](${safeHttpLink(dashboardUrl)})`);
  if (links.length) {
    elements.push({ tag: 'hr' });
    elements.push({ tag: 'markdown', content: links.join('  |  ') });
  }
  return {
    config: { wide_screen_mode: true },
    header: {
      template,
      title: { tag: 'plain_text', content: safeMarkdown(title, 120) },
    },
    elements,
  };
}

export class FeishuNotifier {
  constructor(store, { dataDir, logger = null, fetchImpl = fetch, clock = () => new Date() } = {}) {
    this.store = store;
    this.dataDir = dataDir;
    this.secretFile = path.join(dataDir, 'notify.secret.json');
    this.logger = logger;
    this.fetchImpl = fetchImpl;
    this.clock = clock;
    this._cachedSecrets = null;
    this._lockedSecrets = false;
  }

  _loadFileSecrets() {
    if (this._cachedSecrets) return this._cachedSecrets;
    try {
      if (fs.existsSync(this.secretFile)) {
        const raw = JSON.parse(fs.readFileSync(this.secretFile, 'utf8'));
        const webhook = raw.protectedWebhook ? unprotectKey(raw.protectedWebhook) : (raw.webhook || '');
        const secret = raw.protectedSecret ? unprotectKey(raw.protectedSecret) : (raw.secret || '');
        this._cachedSecrets = { webhook, secret };
        if (process.platform === 'win32' && (raw.webhook || raw.secret)) {
          this._persistFileSecrets(this._cachedSecrets);
        }
      } else {
        this._cachedSecrets = { webhook: '', secret: '' };
      }
    } catch {
      this._lockedSecrets = true;
      this._cachedSecrets = { webhook: '', secret: '' };
    }
    return this._cachedSecrets;
  }

  _persistFileSecrets({ webhook = '', secret = '' }) {
    const disk = {};
    if (webhook) {
      if (process.platform === 'win32') disk.protectedWebhook = protectKey(webhook);
      else disk.webhook = webhook;
    }
    if (secret) {
      if (process.platform === 'win32') disk.protectedSecret = protectKey(secret);
      else disk.secret = secret;
    }
    fs.mkdirSync(this.dataDir, { recursive: true });
    const temp = `${this.secretFile}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(disk, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temp, this.secretFile);
    this._lockedSecrets = false;
    this._cachedSecrets = { webhook, secret };
  }

  _resolvedSecrets() {
    const file = this._loadFileSecrets();
    const webhook = file.webhook || process.env.XIANYU_FEISHU_WEBHOOK || '';
    const secret = file.secret || process.env.XIANYU_FEISHU_SECRET || '';
    return {
      webhook,
      secret,
      webhookSource: file.webhook ? 'file' : (process.env.XIANYU_FEISHU_WEBHOOK ? 'env' : 'none'),
      secretSource: file.secret ? 'file' : (process.env.XIANYU_FEISHU_SECRET ? 'env' : 'none'),
    };
  }

  getSecrets() {
    const { webhook, secret } = this._resolvedSecrets();
    return [webhook, secret].filter(Boolean);
  }

  getSettings() {
    const stored = this.store.getSetting('notify', {}) || {};
    return {
      ...DEFAULT_NOTIFY_SETTINGS,
      ...stored,
      events: { ...DEFAULT_NOTIFY_SETTINGS.events, ...(stored.events || {}) },
    };
  }

  getSafeSettings() {
    const settings = this.getSettings();
    const { webhook, secret, webhookSource, secretSource } = this._resolvedSecrets();
    return {
      ...settings,
      hasWebhook: Boolean(webhook),
      webhookMasked: maskWebhook(webhook),
      webhookSource,
      hasSecret: Boolean(secret),
      secretSource,
    };
  }

  saveSettings(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('通知设置格式无效');
    }
    const current = this.getSettings();
    const fileSecrets = this._loadFileSecrets();
    const next = {
      enabled: input.enabled !== undefined ? input.enabled : current.enabled,
      events: { ...current.events, ...(input.events && typeof input.events === 'object' ? input.events : {}) },
      errorCooldownMinutes: input.errorCooldownMinutes !== undefined ? input.errorCooldownMinutes : current.errorCooldownMinutes,
      quietHoursEnabled: input.quietHoursEnabled !== undefined ? input.quietHoursEnabled : current.quietHoursEnabled,
      quietStart: input.quietStart !== undefined ? input.quietStart : current.quietStart,
      quietEnd: input.quietEnd !== undefined ? input.quietEnd : current.quietEnd,
      dashboardUrl: input.dashboardUrl !== undefined ? validateDashboardUrl(input.dashboardUrl) : current.dashboardUrl,
    };
    if (typeof next.enabled !== 'boolean' || typeof next.quietHoursEnabled !== 'boolean') {
      throw new Error('通知开关类型无效');
    }
    for (const key of Object.keys(DEFAULT_NOTIFY_SETTINGS.events)) {
      if (typeof next.events[key] !== 'boolean') throw new Error(`通知事件开关 ${key} 类型无效`);
    }
    if (!Number.isInteger(next.errorCooldownMinutes) || next.errorCooldownMinutes < 1 || next.errorCooldownMinutes > 1440) {
      throw new Error('异常告警冷却时间应为 1—1440 分钟');
    }
    if (!TIME_PATTERN.test(next.quietStart) || !TIME_PATTERN.test(next.quietEnd)) {
      throw new Error('免打扰时间格式必须为 HH:mm');
    }

    let nextWebhook = fileSecrets.webhook;
    let nextSecret = fileSecrets.secret;
    let secretTouched = false;
    if (input.clearWebhook === true) {
      nextWebhook = '';
      secretTouched = true;
    } else if (typeof input.feishuWebhook === 'string' && input.feishuWebhook.trim()) {
      nextWebhook = validateFeishuWebhook(input.feishuWebhook);
      secretTouched = true;
    }
    if (input.clearSecret === true) {
      nextSecret = '';
      secretTouched = true;
    } else if (typeof input.feishuSecret === 'string' && input.feishuSecret.trim()) {
      if (input.feishuSecret.length > 512) throw new Error('飞书签名密钥过长');
      nextSecret = input.feishuSecret.trim();
      secretTouched = true;
    }

    if (secretTouched) {
      if (this._lockedSecrets && !nextWebhook && input.clearWebhook !== true) {
        throw new Error('旧飞书凭据无法解密，请重新输入 Webhook 或点击清除后保存');
      }
      this._persistFileSecrets({ webhook: nextWebhook, secret: nextSecret });
    }

    this.store.setSetting('notify', next);
    return this.getSafeSettings();
  }

  _wasNotified(eventKey, cooldownMs = null) {
    const row = this.store.db.prepare('SELECT sent_at FROM notification_events WHERE event_key=?').get(eventKey);
    if (!row) return false;
    if (cooldownMs === null) return true;
    const elapsed = this.clock().getTime() - Date.parse(row.sent_at);
    return Number.isFinite(elapsed) && elapsed < cooldownMs;
  }

  _markNotified(eventKey, eventType) {
    this.store.db.prepare(`INSERT INTO notification_events(event_key, event_type, sent_at) VALUES(?,?,?)
      ON CONFLICT(event_key) DO UPDATE SET event_type=excluded.event_type, sent_at=excluded.sent_at`)
      .run(eventKey, eventType, this.clock().toISOString());
  }

  async sendCard(card, { bypassQuiet = false } = {}) {
    const settings = this.getSettings();
    const { webhook, secret } = this._resolvedSecrets();
    if (!webhook) throw new Error('请先配置飞书机器人 Webhook 地址');
    validateFeishuWebhook(webhook);
    if (!bypassQuiet && isQuietTime(settings, this.clock())) {
      return { sent: false, skipped: 'quiet_hours' };
    }
    const payload = { msg_type: 'interactive', card };
    if (secret) {
      const { timestamp, sign } = signFeishu(secret, Math.floor(this.clock().getTime() / 1000));
      payload.timestamp = timestamp;
      payload.sign = sign;
    }
    const response = await this.fetchImpl(webhook, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch {}
    const apiCode = body?.code ?? body?.StatusCode ?? 0;
    if (!response.ok || apiCode !== 0) {
      const msg = body?.msg || body?.StatusMessage || `HTTP ${response.status}`;
      throw new Error(redact(`飞书推送失败（code ${apiCode}）：${msg}`, this.getSecrets()));
    }
    return { sent: true };
  }

  async sendTest() {
    const settings = this.getSettings();
    const card = buildCard({
      title: '闲鱼监测助手 · 飞书通知测试成功',
      template: 'green',
      lines: [
        `**时间（北京时间）**：${shanghaiStamp(this.clock())}`,
        '**状态**：Webhook 与签名校验正常，已可在网页设置页按需开关各类提醒。',
      ],
      dashboardUrl: settings.dashboardUrl,
    });
    await this.sendCard(card, { bypassQuiet: true });
    this.logger?.log('INFO', 'notify:test', { ok: true });
    return { ok: true };
  }

  async _deliver({ eventKey, eventType, cooldownMs = null, card }) {
    const settings = this.getSettings();
    const { webhook } = this._resolvedSecrets();
    if (!settings.enabled || !webhook) return { sent: false, skipped: 'disabled' };
    if (isQuietTime(settings, this.clock())) return { sent: false, skipped: 'quiet_hours' };
    if (this._wasNotified(eventKey, cooldownMs)) return { sent: false, skipped: 'deduped' };
    try {
      const result = await this.sendCard(card);
      if (result.sent) {
        this._markNotified(eventKey, eventType);
        this.logger?.log('INFO', 'notify:sent', { eventType });
      }
      return result;
    } catch (error) {
      this.logger?.log('WARNING', 'notify:failed', { eventType, error: error.message });
      return { sent: false, error: error.message };
    }
  }

  async notifyQualified(product, inquiryDraft = '') {
    const settings = this.getSettings();
    if (!settings.events.qualifiedProduct || !product?.platform_product_id) return { sent: false, skipped: 'event_disabled' };
    const priceText = product.price !== null && product.price !== undefined ? `¥${product.price}` : '待核实';
    const publishText = product.publish_confidence === 'verified' && product.publish_time
      ? shanghaiStamp(product.publish_time) : '待核实';
    const lines = [
      `**商品**：${safeMarkdown(product.title || product.platform_product_id, 120)}`,
      `**价格**：${priceText}  |  **首次发布**：${publishText}`,
      `**卖家**：${safeMarkdown(product.seller_name || '未知', 60)}（\`${safeMarkdown(product.seller_id || '待核实', 60)}\`）`,
    ];
    if (product.seller_location) lines.push(`**地区**：${safeMarkdown(product.seller_location, 40)}`);
    if (inquiryDraft) {
      lines.push('', '**建议询价草稿（可直接复制）**：', safeMarkdown(inquiryDraft, 500));
    }
    const card = buildCard({
      title: `发现符合条件的小米 12S Pro（${priceText}）`,
      template: 'blue',
      lines,
      linkUrl: product.url,
      linkLabel: '查看商品链接',
      dashboardUrl: settings.dashboardUrl,
    });
    return this._deliver({
      eventKey: `qualified:${product.platform_product_id}`,
      eventType: 'qualified_product',
      card,
    });
  }

  async notifyReply({ product, replyId, text, classification }) {
    const settings = this.getSettings();
    const cat = classification?.category || 'F';
    const isProof = cat === 'A' || cat === 'B';
    if (!(settings.events.allReplies || (settings.events.proofReply && isProof))) {
      return { sent: false, skipped: 'event_disabled' };
    }
    const template = isProof ? 'green' : (cat === 'C' || cat === 'E' ? 'orange' : 'grey');
    const lines = [
      `**分类**：${REPLY_LABELS[cat] || cat}`,
      classification?.purchaseChannel ? `**渠道**：${safeMarkdown(classification.purchaseChannel, 40)}` : '',
      `**商品**：${safeMarkdown(product?.title || product?.platform_product_id || '未知商品', 120)}`,
      `**卖家 ID**：\`${safeMarkdown(product?.seller_id || '未知', 60)}\``,
      `**卖家回复**：${safeMarkdown(text, 400)}`,
    ];
    const card = buildCard({
      title: `卖家回复提醒 · ${REPLY_LABELS[cat] || cat}`,
      template,
      lines,
      linkUrl: product?.url,
      linkLabel: '查看商品链接',
      dashboardUrl: settings.dashboardUrl,
    });
    return this._deliver({
      eventKey: `reply:${replyId}`,
      eventType: 'reply',
      card,
    });
  }

  async notifyTaskError({ runId, error, stats = {} }) {
    const settings = this.getSettings();
    if (!settings.events.taskError) return { sent: false, skipped: 'event_disabled' };
    const reason = safeMarkdown(error || `任务出现 ${stats.errors || 1} 项错误`, 300);
    const keyPart = reason.slice(0, 80);
    const card = buildCard({
      title: '闲鱼监测任务异常告警',
      template: 'red',
      lines: [
        `**时间（北京时间）**：${shanghaiStamp(this.clock())}`,
        runId ? `**任务 ID**：#${runId}` : '',
        `**异常说明**：${reason}`,
        `**本轮统计**：发现 ${stats.found || 0} / 符合 ${stats.qualified || 0} / 跳过 ${stats.skipped || 0} / 错误 ${stats.errors || 0}`,
      ],
      dashboardUrl: settings.dashboardUrl,
    });
    return this._deliver({
      eventKey: `error:${keyPart}`,
      eventType: 'task_error',
      cooldownMs: settings.errorCooldownMinutes * 60_000,
      card,
    });
  }

  async notifyDailySummary({ report, runId }) {
    const settings = this.getSettings();
    if (!settings.events.dailySummary || !report?.summary) return { sent: false, skipped: 'event_disabled' };
    const s = report.summary;
    const card = buildCard({
      title: `闲鱼监测日报汇总 · ${report.day}`,
      template: 'turquoise',
      lines: [
        `**今日发现**：${s.found}  |  **符合要求**：${s.qualified}  |  **已排除**：${s.rejected}`,
        `**等待回复**：${s.waitingReply}  |  **有发票**：${s.hasInvoice}  |  **有订单**：${s.hasOrder}  |  **有订单截图**：${s.hasOrderScreenshot}`,
        `**累计已联系卖家**：${s.contactedSellers}  |  **今日新联系**：${s.newContacts}  |  **异常任务**：${s.errors}`,
      ],
      dashboardUrl: settings.dashboardUrl,
    });
    return this._deliver({
      eventKey: `daily:${report.day}:${runId || 'manual'}`,
      eventType: 'daily_summary',
      card,
    });
  }
}
