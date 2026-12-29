import fs from 'node:fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { dataPath, projectDir } from './paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const USER_DATA_DIR = dataPath('browser-data');

let _context = null;
let _launching = null;

export async function getBrowserContext({manual = false} = {}) {
  if (!manual || process.env.TEST_MODE === 'true') throw new Error('平台自动化能力未验证；测试模式不会打开真实平台');
  if (_context) return _context;
  if (_launching) return _launching;
  process.env.PLAYWRIGHT_BROWSERS_PATH ||= fs.existsSync(path.join(projectDir,'browsers')) ? path.join(projectDir,'browsers') : dataPath('browsers');
  const {chromium} = await import('playwright');
  const args = ['--no-first-run'];
  if (process.platform === 'linux') args.push('--disable-dev-shm-usage');
  _launching = chromium.launchPersistentContext(USER_DATA_DIR, {
    headless: false,
    viewport: { width: 1366, height: 900 },
    locale: 'zh-CN',
    args,
  });

  try { _context = await _launching; } finally { _launching = null; }

  _context.on('close', () => { _context = null; });
  return _context;
}

export async function newPage() {
  const ctx = await getBrowserContext();
  return ctx.newPage();
}

export async function closeBrowser() {
  if (_context) {
    await _context.close().catch(() => {});
    _context = null;
  }
}
