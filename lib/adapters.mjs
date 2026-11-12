import fs from 'node:fs';

export class FixtureSearchAdapter {
  constructor(fixture = {}) {
    this.fixtureAt = typeof fixture === 'function' ? fixture : () => fixture;
    this.replyAdapter = new FixtureReplyAdapter(this.fixtureAt);
    this.capabilities = { search: 'test', message: 'test', reply: 'test' };
  }
  async search(query, settings = {}, at) {
    return (this.fixtureAt(at).items || []).filter(item => (!item.query || item.query === query) && (item.page || 1) <= (settings.maxPages || Infinity));
  }
  async detail(item) { return item; }
  async readReplies(at) { return this.replyAdapter.readReplies(at); }
}

export class FixtureReplyAdapter {
  constructor(fixtureAt) { this.fixtureAt = fixtureAt; }
  async readReplies(at) { return this.fixtureAt(at).replies || []; }
}

// This adapter has no platform client or network calls. A receipt only identifies a simulation.
export class FixtureMessageAdapter {
  async send({ product }) {
    return { success: true, reference: '模拟发送（未访问闲鱼）：' + product.platform_product_id };
  }
}

function exampleFixture(at = new Date()) {
  const day = new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit'}).format(at);
  const phone = {id:'fixture-phone-'+day,title:'小米 12S Pro 自用整机', description:'京东买的，闲置出售。', price:1200, sellerId:'fixture-seller-'+day,
    sellerName:'模拟卖家',publishSource:'first_publish',publishTime:day+'T00:00:00+08:00'};
  return {items:[phone,{...phone,id:'fixture-case-'+day,title:'小米 12S Pro 手机壳'}, {...phone,id:'fixture-review-'+day,publishSource:'activity'}],
    replies:[{id:'fixture-reply-'+day,productId:phone.id,sellerId:phone.sellerId,text:'京东买的，有发票。'}]};
}

export class UnverifiedPlatformAdapter {
  constructor() {
    this.capabilities = { search: 'unverified', message: 'restricted', reply: 'unverified' };
  }
  async search() {
    throw new Error('真实闲鱼搜索接入尚未获得授权与验证；已跳过平台操作');
  }
  async detail() { throw new Error('真实闲鱼详情接入尚未验证'); }
  async readReplies() { return []; }
}

export class NoSendAdapter {
  async send() {
    return { success: false, definiteFailure: true, reason: '平台自动发送能力未授权；请人工发送草稿' };
  }
}

export function adapterFromEnvironment() {
  if (process.env.TEST_MODE === 'true' && process.env.PRODUCTION_MODE === 'true') throw new Error('模拟与正式模式不能同时启用');
  if (process.env.TEST_MODE === 'true') {
    const fixturePath = process.env.TEST_FIXTURE_PATH;
    const fixture = fixturePath ? JSON.parse(fs.readFileSync(fixturePath, 'utf8')) : exampleFixture;
    if (fixturePath && (!Array.isArray(fixture.items ?? []) || !Array.isArray(fixture.replies ?? []))) throw new Error('模拟数据格式不正确');
    const adapter = new FixtureSearchAdapter(fixture);
    adapter.messageAdapter = new FixtureMessageAdapter();
    return adapter;
  }
  return new UnverifiedPlatformAdapter();
}
