import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { dataPath, projectDir } from './paths.mjs';
import { protectKey, unprotectKey } from './secret.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.dirname(dataPath('config.json'));
const CONFIG_FILE = dataPath('config.json');
const LEGACY_CONFIG_FILE = path.join(projectDir, 'data', 'config.json');

export const PROVIDERS = [
  {
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    models: [
      { id: 'minimax/minimax-m2.5', name: 'Minimax M2.5' },
      { id: 'google/gemini-2.5-flash-preview', name: 'Gemini 2.5 Flash' },
      { id: 'google/gemini-2.5-pro-preview', name: 'Gemini 2.5 Pro' },
      { id: 'deepseek/deepseek-chat-v3-0324', name: 'DeepSeek V3' },
      { id: 'deepseek/deepseek-r1', name: 'DeepSeek R1' },
      { id: 'qwen/qwen-2.5-72b-instruct', name: 'Qwen 2.5 72B' },
      { id: 'openai/gpt-4o-mini', name: 'GPT-4o Mini' },
      { id: 'openai/gpt-4o', name: 'GPT-4o' },
      { id: 'anthropic/claude-3.5-sonnet', name: 'Claude 3.5 Sonnet' },
    ],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    models: [
      { id: 'gpt-4o-mini', name: 'GPT-4o Mini' },
      { id: 'gpt-4o', name: 'GPT-4o' },
      { id: 'gpt-4.1-mini', name: 'GPT-4.1 Mini' },
      { id: 'gpt-4.1', name: 'GPT-4.1' },
      { id: 'o3-mini', name: 'o3-mini' },
    ],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    models: [
      { id: 'deepseek-chat', name: 'DeepSeek V3' },
      { id: 'deepseek-reasoner', name: 'DeepSeek R1' },
    ],
  },
  {
    id: 'qwen',
    name: '通义千问 (Qwen)',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: [
      { id: 'qwen-plus', name: 'Qwen Plus' },
      { id: 'qwen-turbo', name: 'Qwen Turbo' },
      { id: 'qwen-max', name: 'Qwen Max' },
      { id: 'qwen-long', name: 'Qwen Long' },
    ],
  },
  {
    id: 'siliconflow',
    name: 'SiliconFlow (硅基流动)',
    baseUrl: 'https://api.siliconflow.cn/v1',
    models: [
      { id: 'deepseek-ai/DeepSeek-V3', name: 'DeepSeek V3' },
      { id: 'deepseek-ai/DeepSeek-R1', name: 'DeepSeek R1' },
      { id: 'Qwen/Qwen2.5-72B-Instruct', name: 'Qwen 2.5 72B' },
      { id: 'THUDM/glm-4-9b-chat', name: 'GLM-4 9B' },
    ],
  },
  {
    id: 'zhipu',
    name: '智谱 AI (GLM)',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    models: [
      { id: 'glm-4-flash', name: 'GLM-4 Flash' },
      { id: 'glm-4-plus', name: 'GLM-4 Plus' },
      { id: 'glm-4', name: 'GLM-4' },
    ],
  },
  {
    id: 'moonshot',
    name: 'Moonshot (Kimi)',
    baseUrl: 'https://api.moonshot.cn/v1',
    models: [
      { id: 'moonshot-v1-8k', name: 'Moonshot V1 8K' },
      { id: 'moonshot-v1-32k', name: 'Moonshot V1 32K' },
      { id: 'moonshot-v1-128k', name: 'Moonshot V1 128K' },
    ],
  },
  {
    id: 'groq',
    name: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    models: [
      { id: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70B' },
      { id: 'gemma2-9b-it', name: 'Gemma 2 9B' },
      { id: 'mixtral-8x7b-32768', name: 'Mixtral 8x7B' },
    ],
  },
  {
    id: 'custom',
    name: '自定义 (OpenAI 兼容)',
    baseUrl: '',
    models: [],
  },
];

const DEFAULT_CONFIG = {
  provider: '',
  apiKey: '',
  baseUrl: '',
  model: '',
  customModels: [],
};

let _config = null;
let lockedKey = false;
function persist(config) {
  const disk = { ...config };
  if (process.platform === 'win32' && disk.apiKey) {
    disk.protectedApiKey = protectKey(disk.apiKey);
    delete disk.apiKey;
  }
  fs.mkdirSync(DATA_DIR, { recursive:true });
  const temp = CONFIG_FILE + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(disk,null,2), {encoding:'utf8',mode:0o600});
  fs.renameSync(temp,CONFIG_FILE);
}

export function loadConfig() {
  if (_config) return _config;
  try {
    const source = fs.existsSync(CONFIG_FILE) ? CONFIG_FILE : (process.env.TEST_MODE !== 'true' ? LEGACY_CONFIG_FILE : '');
    if (source && fs.existsSync(source)) {
      const {protectedApiKey, ...values} = JSON.parse(fs.readFileSync(source,'utf8'));
      _config = { ...DEFAULT_CONFIG, ...values };
      if (protectedApiKey) _config.apiKey = unprotectKey(protectedApiKey);
      if (source !== CONFIG_FILE || (process.platform === 'win32' && values.apiKey)) persist(_config);
    } else {
      _config = { ...DEFAULT_CONFIG };
    }
  } catch {
    lockedKey = true;
    _config = { ...DEFAULT_CONFIG };
  }
  return _config;
}

export function saveConfig(newConfig) {
  const next = { ...DEFAULT_CONFIG, ...loadConfig(), ...newConfig };
  if (lockedKey && !newConfig.apiKey) throw new Error('旧配置无法解密或读取，已保留原文件；请重新输入密钥后保存');
  for (const key of ['provider','apiKey','baseUrl','model']) {
    if (typeof next[key] !== 'string' || next[key].length > 4096) throw new Error('AI 配置格式不正确');
  }
  if (next.baseUrl) {
    let u;
    try { u = new URL(next.baseUrl); } catch { throw new Error('API 地址无效'); }
    if (u.username || u.password || u.search || u.hash || !['https:','http:'].includes(u.protocol)) throw new Error('API 地址无效');
    if (u.protocol !== 'https:' && !['127.0.0.1','localhost','[::1]'].includes(u.hostname)) throw new Error('远程 AI API 必须使用 HTTPS');
    next.baseUrl = next.baseUrl.replace(/\/$/, '');
  }
  if (!Array.isArray(next.customModels) || !next.customModels.every(m => typeof m === 'string' || (m && typeof m.id === 'string' && typeof m.name === 'string'))) throw new Error('自定义模型列表无效');
  persist(next);
  lockedKey = false;
  _config = next;
  return _config;
}

export function getConfig() {
  const cfg = { ...loadConfig() };
  if (!cfg.apiKey && process.env.XIANYU_AI_API_KEY) cfg.apiKey = process.env.XIANYU_AI_API_KEY;
  if (!cfg.baseUrl && process.env.XIANYU_AI_BASE_URL) cfg.baseUrl = process.env.XIANYU_AI_BASE_URL.replace(/\/$/, '');
  if (!cfg.model && process.env.XIANYU_AI_MODEL) cfg.model = process.env.XIANYU_AI_MODEL;
  if (!cfg.provider && process.env.XIANYU_AI_PROVIDER) cfg.provider = process.env.XIANYU_AI_PROVIDER;
  return cfg;
}

export function isConfigured() {
  const cfg = getConfig();
  return !!(cfg.apiKey && cfg.baseUrl && cfg.model);
}

export function getApiKey() {
  return getConfig().apiKey || '';
}

export function getBaseUrl() {
  return getConfig().baseUrl || '';
}

export function getCurrentModel() {
  return getConfig().model || '';
}

export function setCurrentModel(modelId) {
  saveConfig({ model: modelId });
  console.log(`🤖 AI 模型已切换为: ${modelId}`);
  return true;
}

export function getAvailableModels() {
  const cfg = loadConfig();
  const provider = PROVIDERS.find(p => p.id === cfg.provider);
  const presetModels = provider?.models || [];
  const customModels = (cfg.customModels || []).map(m =>
    typeof m === 'string' ? { id: m, name: m } : m
  );
  return [...presetModels, ...customModels];
}

export function getSafeConfig() {
  const fileCfg = loadConfig();
  const cfg = getConfig();
  const keySource = fileCfg.apiKey ? 'file' : (process.env.XIANYU_AI_API_KEY ? 'env' : 'none');
  return {
    provider: cfg.provider,
    apiKey: cfg.apiKey ? '****' + (cfg.apiKey.length > 4 ? cfg.apiKey.slice(-4) : '') : '',
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    customModels: cfg.customModels || [],
    hasKey: !!cfg.apiKey,
    keySource,
  };
}
