import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.env.XIANYU_MONITOR_DATA_DIR || path.join(process.env.LOCALAPPDATA || root, 'XianyuMonitor');
const browserDir = fs.existsSync(path.join(root, 'browsers')) ? path.join(root, 'browsers') : path.join(dataDir, 'browsers');
const result = spawnSync(process.execPath, [path.join(root, 'node_modules', 'playwright', 'cli.js'), 'install', 'chromium'], {
  env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browserDir }, stdio: 'inherit', windowsHide: true,
});
process.exitCode = result.status ?? 1;
