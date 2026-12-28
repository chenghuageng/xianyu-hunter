export function makeInquiry(product) {
  const description = `${product.title || ''} ${product.description || ''}`;
  const channel = ['京东', '淘宝', '小米商城', '苏宁', '线下门店'].find(name => description.includes(name));
  const noInvoice = /(?:没有|没|无)发票|发票(?:没了|丢了|找不到)/.test(description);
  const invoiceMentioned = !noInvoice && /(?:发票还?在|有发票|带发票|可提供发票)/.test(description);
  const lines = ['你好，请问这台小米 12S Pro 还在吗？'];
  if (invoiceMentioned) lines.push('请问方便提供一下原始购买发票照片吗？个人信息可以打码。');
  else if (!noInvoice) lines.push('请问这台手机有没有原始购买发票？');
  if (channel) lines.push(`请问${channel}的订单截图还在吗？个人信息可以打码。`);
  else lines.push('如果没有发票，是否还有淘宝、京东、小米商城或其他渠道的订单截图？');
  lines.push('如果方便，可以提供购买凭证吗？谢谢！');
  return lines.join('\n');
}

export async function sendFirstInquiry(store, adapter, product) {
  if (process.env.TEST_MODE !== 'true' || process.env.PRODUCTION_MODE === 'true') return {status:'restricted',reason:'尚无经验证的真实平台发送适配器'};
  const sellerId = product.seller_id || product.sellerId;
  if (!sellerId) return { status: 'pending_review', reason: '缺少稳定 seller_id' };
  const message = makeInquiry(product);
  const reservation = store.reserveContact(sellerId, product.id, message);
  if (!reservation) return { status: 'seller_contacted', reason: '卖家已有成功或待核实的联系记录' };
  try {
    const result = await adapter.send({ product, message, sellerId });
    if (result?.success === true) {
      store.completeContact(reservation, result.reference || '适配器确认成功');
      return { status: 'contacted', contactId: reservation };
    }
    store.failContact(reservation, result?.reason || '发送结果未确认', { definite: result?.definiteFailure === true });
    return { status: result?.definiteFailure ? 'failed' : 'uncertain', contactId: reservation };
  } catch (error) {
    store.failContact(reservation, error.message);
    return { status: 'uncertain', contactId: reservation, reason: error.message };
  }
}
