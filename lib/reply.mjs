import { chatCompletion } from './ai.mjs';
import { isConfigured } from './config.mjs';

const channels = ['京东', '淘宝', '天猫', '小米商城', '苏宁', '拼多多', '线下门店'];
const statuses = {
  A: 'has_invoice', B: 'has_order', C: 'pending_review', D: 'no_proof',
  E: 'waiting_reply', F: 'waiting_reply', G: 'seller_refused',
};

// Match the noun together with its qualifier. A bare mention, question or promise
// to look for evidence does not establish possession.
const channelNames = '京东|淘宝|天猫|小米商城|苏宁|拼多多|线下门店|官网';
function evidencePatterns(noun) {
  return {
    absent: new RegExp(`(?:没有|没留|没找到|找不到|无|丢了|没)(?:任何|留存|原始|原装|正规|官方|电子|纸质|${channelNames})?(?:的)?${noun}|${noun}(?:都|也|已经|早就|已)?(?:没了|丢了|丢失|遗失|找不到|找不着|没有|不在了|没留|查不到)`),
    present: new RegExp(`(?:有|保留了?|保存了?|找到(?:了)?|能提供|可以提供|可提供|附上)${noun}|${noun}(?:也|都)?(?:还有|还在|在的|在手|在呢|在$|有的|有$|还能查|能查|可以查|可以提供|还留着|找到了|已发|发给你了)`),
  };
}
const invoice = evidencePatterns(`(?:(?:原装|正规|官方|原始|电子|纸质|${channelNames})(?:的)?)*发票`);
const order = evidencePatterns(`(?:(?:${channelNames}|官方)(?:的)?)?(?:订单(?:记录)?|购买记录)`);
const orderScreenshotNoun = new RegExp(`(?:${channelNames}|官方)?(?:的)?(?:订单|下单记录)(?:的|记录的?)?(?:截图|截屏)`, 'g');
const screenshot = evidencePatterns('凭证截图');
const otherProof = evidencePatterns('(?:付款记录|支付记录|收据|保修卡|购买凭证|转账记录)');
const negatedRefusal = /(?:并非|不是|并不是)(?:不提供|不给(?:看|发)|拒绝提供|不方便提供)/g;
const refusalPattern = /不提供|不给(?:看|发)|拒绝提供|不方便提供/;
const invoiceOnlyRefusal = /^[^订截凭]*发票[^订截凭]*$/;

function readEvidence(clause, patterns) {
  if (patterns.absent.test(clause)) return false;
  if (patterns.present.test(clause)) return true;
  return null;
}

export function classifyReply(text) {
  const value = String(text || '').normalize('NFKC');
  const purchaseChannel = channels.find(channel => value.includes(channel)) || '';
  const promisedLater = /(?:稍后|晚点|回头|明天|晚上|回家后?)[^。?!，,]{0,12}(?:提供|发|给|找|查|拍|传|看)|找找|找一下|再发/.test(value);
  let hasInvoice = null, hasOrder = null, hasOrderScreenshot = null, hasOtherProof = null;
  let noProof = false, blanketRefused = false, refusedInvoiceOnly = false;
  for (const part of value.replace(/([?？])/g, '$1。').split(/[。!,，；;\n]|但是?|不过/)) {
    if (/[?？]|有没有|是否|不确定|不记得|可能|应该有/.test(part)) continue;
    const clause = part.trim().replace(negatedRefusal, '').replace(orderScreenshotNoun, '凭证截图')
      .replace(/(没(?:有)?|无)发票(?:和|及|、)订单/g, '$1发票$1订单')
      .replace(/发票(?:和|及|、)订单都(没了|没有)/g, '发票$1订单$1');
    if (refusalPattern.test(clause)) {
      if (invoiceOnlyRefusal.test(clause) && !blanketRefused) refusedInvoiceOnly = true;
      else blanketRefused = true;
      continue;
    }
    if (/什么都没|啥都没|(?:凭证|证明)都没了|没有(?:任何)?(?:购买)?凭证(?!截图)|无凭证(?!截图)/.test(clause)) {
      hasInvoice = hasOrder = hasOrderScreenshot = hasOtherProof = false;
      noProof = true;
    }
    const inv = readEvidence(clause, invoice);
    hasInvoice = inv ?? hasInvoice;
    const shot = readEvidence(clause, screenshot);
    hasOrderScreenshot = shot ?? hasOrderScreenshot;
    const ord = readEvidence(clause, order) ?? (shot === true ? true : null);
    hasOrder = ord ?? hasOrder;
    const other = readEvidence(clause, otherProof);
    hasOtherProof = other ?? hasOtherProof;
  }
  let category = 'F';
  if (blanketRefused) category = 'G';
  else if (hasInvoice === true && !refusedInvoiceOnly) category = 'A';
  else if (hasOrder === true) category = 'B';
  else if (hasOtherProof === true) category = 'C';
  else if (refusedInvoiceOnly) category = 'G';
  else if (promisedLater) category = 'E';
  else if (noProof || (hasInvoice === false && hasOrder === false)) category = 'D';

  return { category, hasInvoice, hasOrder, hasOrderScreenshot, promisedLater,
    purchaseChannel, confidence: category === 'F' ? 0.3 : 0.8, productStatus: statuses[category] };
}

export async function analyzeReply(text, { ai = true } = {}) {
  const rules = classifyReply(text);
  if (!ai || !isConfigured() || rules.category !== 'F') return rules;
  try {
    const prompt = `分析卖家对手机购买凭证的回复。A有发票，B有订单记录，C其他凭证（如付款记录），D无凭证，E稍后提供，F未明确回答，G拒绝提供。分别判断订单记录和订单截图，未明确提及截图为null；稍后寻找不代表已确认。只返回JSON：{"category":"A-G","hasInvoice":true|false|null,"hasOrder":true|false|null,"hasOrderScreenshot":true|false|null,"promisedLater":true|false,"purchaseChannel":"","confidence":0.0}。卖家回复：${JSON.stringify(text)}`;
    const raw = await chatCompletion([{ role: 'user', content: prompt }], { temperature: 0.1, maxTokens: 220 });
    const parsed = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, ''));
    if (!Object.hasOwn(statuses, parsed.category) || typeof parsed.category !== 'string'
      || typeof parsed.promisedLater !== 'boolean' || typeof parsed.purchaseChannel !== 'string'
      || !Number.isFinite(parsed.confidence) || parsed.confidence < 0 || parsed.confidence > 1) return rules;
    const fields = ['hasInvoice', 'hasOrder', 'hasOrderScreenshot'];
    if (!fields.every(k => [true, false, null].includes(parsed[k]))) return rules;
    const facts = Object.fromEntries(fields.map(k => [k, rules[k] ?? parsed[k]]));
    if (facts.hasOrderScreenshot === true && facts.hasOrder === false) return rules;
    if (facts.hasOrderScreenshot === true) facts.hasOrder = true;
    if ((parsed.category === 'A' && facts.hasInvoice !== true) || (parsed.category === 'B' && facts.hasOrder !== true)
      || (parsed.category === 'D' && fields.some(k => facts[k] === true))) return rules;
    return { category: parsed.category, ...facts, promisedLater: rules.promisedLater || parsed.promisedLater,
      purchaseChannel: rules.purchaseChannel || parsed.purchaseChannel, confidence: parsed.confidence,
      productStatus: statuses[parsed.category] };
  } catch {
    return rules;
  }
}
