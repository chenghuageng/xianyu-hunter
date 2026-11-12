import { getApiKey, getBaseUrl, getCurrentModel, isConfigured } from './config.mjs';

export { getCurrentModel, setCurrentModel, getAvailableModels } from './config.mjs';

export async function chatCompletion(messages, { temperature = 0.7, maxTokens = 1024, timeoutMs = 45000 } = {}) {
  if (!isConfigured()) {
    throw new Error('AI 未配置：请先在控制台「设置」中配置 API 密钥和模型');
  }

  const apiKey = getApiKey();
  const baseUrl = getBaseUrl();
  const model = getCurrentModel();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages,
        temperature,
        max_tokens: maxTokens,
      }),
    });

    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`AI API HTTP ${res.status}`);
    }

    const data = await res.json();
    const content = data.choices?.[0]?.message?.content ?? '';
    if (!content) {
      console.warn('[AI] 模型未返回文字');
    }
    return content;
  } finally {
    clearTimeout(timer);
  }
}

export const DEFAULT_COARSE_PROMPT = `你是一个二手商品标题初筛助手。你只看标题，判断该商品是否与用户需求存在【明确冲突】。
判定规则：
- 只有标题内容和用户需求直接矛盾时才排除（例如：用户要笔记本，标题明确是手机壳/配件/维修/求购/租赁等完全不同的东西）
- 标题中没有提及的细节（成色、电池、价格、地区等）绝对不能作为排除理由
- 任何拿不准的情况一律保留，宁可多留不能误删`;

export const DEFAULT_FINE_PROMPT = `你是一个二手商品细筛助手。根据用户需求和商品详情页信息，判断该商品是否值得进一步沟通。
判定规则：
- 只有当商品信息与用户需求存在【明确冲突】时才不通过（例如：用户要求电池90%以上，详情明确写了电池80%）
- 商品描述中未提及的信息不算冲突，可以通过后续聊天了解
- 价格偏高不算冲突（可以砍价），只有远超合理范围才排除
- 拿不准的一律通过，宁可多聊不能错过`;

export async function judgeByTitle(titles, requirements, customPromptHead, emitLog) {
  const head = (customPromptHead && customPromptHead.trim()) ? customPromptHead.trim() : DEFAULT_COARSE_PROMPT;
  const prompt = `${head}

用户需求：${requirements}

商品列表（JSON数组）：
${JSON.stringify(titles.map((t, i) => ({ index: i, title: t })))}

请返回纯JSON数组，包含所有【没有明确冲突】的商品index（即应该保留的）。
只有标题和需求直接矛盾才排除，其余全部保留。
示例：[0, 1, 2, 3, 5, 7]
只输出JSON数组，不要有任何其他文字。`;

  if (emitLog) emitLog(`    [AI请求·粗筛] 需求="${requirements.slice(0, 60)}..." ${titles.length}个标题`);
  const reply = await chatCompletion([{ role: 'user', content: prompt }], { temperature: 0.1 });
  if (emitLog) emitLog(`    [AI返回·粗筛] ${reply.slice(0, 200)}`);

  if (!reply || !reply.trim()) {
    if (emitLog) emitLog(`    ⚠️ AI返回为空，保留本批全部`);
    return titles.map((_, i) => i);
  }

  try {
    const cleaned = reply.replace(/```json?\n?/g, '').replace(/```/g, '').trim();
    return JSON.parse(cleaned);
  } catch {
    const matches = reply.match(/\d+/g);
    return matches ? matches.map(Number) : titles.map((_, i) => i);
  }
}

export async function judgeByDetail(product, requirements, customPromptHead, emitLog) {
  const head = (customPromptHead && customPromptHead.trim()) ? customPromptHead.trim() : DEFAULT_FINE_PROMPT;
  const prompt = `${head}

用户需求：${requirements}

商品信息：
- 标题：${product.title}
- 价格：${product.price}
- 描述：${product.description}
- 卖家：${product.sellerName}（${product.sellerLocation}）
- 卖家好评率：${product.sellerRating || '未知'}
- 想要人数：${product.wantCount || '未知'}

请返回JSON格式：{"pass": true/false, "reason": "简短理由"}
判定标准：只有商品信息与需求存在明确冲突时pass为false，拿不准则pass为true。
不要输出任何额外文字。`;

  if (emitLog) emitLog(`    [AI请求·细筛] "${product.title.slice(0, 30)}..." 需求="${requirements.slice(0, 50)}..."`);
  const reply = await chatCompletion([{ role: 'user', content: prompt }], { temperature: 0.1 });
  if (emitLog) emitLog(`    [AI返回·细筛] ${reply.slice(0, 200)}`);
  try {
    const cleaned = reply.replace(/```json?\n?/g, '').replace(/```/g, '').trim();
    return JSON.parse(cleaned);
  } catch {
    return { pass: false, reason: '解析失败' };
  }
}
