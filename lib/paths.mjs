import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const projectDir = path.dirname(fileURLToPath(new URL('../server.mjs', import.meta.url)));
const dataName = process.env.TEST_MODE === 'true' ? 'XianyuMonitor-Test' : 'XianyuMonitor';
export const dataDir = process.env.XIANYU_MONITOR_DATA_DIR
  || (process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(projectDir, 'data'), dataName)
    : path.join(process.env.XDG_DATA_HOME || path.join(process.env.HOME || projectDir, '.local', 'share'), dataName));

export function ensureDataDir() {
  fs.mkdirSync(dataDir, { recursive: true });
  return dataDir;
}

export function dataPath(...parts) {
  return path.join(dataDir, ...parts);
}
