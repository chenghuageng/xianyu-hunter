import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataName = process.env.TEST_MODE === 'true' ? 'XianyuMonitor-Test' : 'XianyuMonitor';
const dataDir = process.env.XIANYU_MONITOR_DATA_DIR
  || (process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(root, 'data'), dataName)
    : path.join(process.env.XDG_DATA_HOME || path.join(process.env.HOME || root, '.local', 'share'), dataName));
const browserDir = fs.existsSync(path.join(root, 'browsers')) ? path.join(root, 'browsers') : path.join(dataDir, 'browsers');
const result = spawnSync(process.execPath, [path.join(root, 'node_modules', 'playwright', 'cli.js'), 'install', 'chromium'], {
  env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browserDir }, stdio: 'inherit', windowsHide: true,
});
process.exitCode = result.status ?? 1;
