import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

test('Windows 配置使用当前用户 DPAPI；重启可读而磁盘和 UI 不含测试密钥', {skip:process.platform!=='win32'}, async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'xianyu-key-test-'));
  t.after(()=>{if(path.dirname(dir)===os.tmpdir()&&path.basename(dir).startsWith('xianyu-key-test-'))fs.rmSync(dir,{recursive:true,force:true});});
  process.env.XIANYU_MONITOR_DATA_DIR=dir;process.env.TEST_MODE='true';
  const {saveConfig,getSafeConfig}=await import('../lib/config.mjs');
  const key='fixture-only-secret-key';
  saveConfig({provider:'custom',model:'fixture',baseUrl:'http://127.0.0.1:1',apiKey:key});
  const saved=fs.readFileSync(path.join(dir,'config.json'),'utf8');
  assert.ok(JSON.parse(saved).protectedApiKey);assert.ok(!saved.includes(key));assert.ok(!JSON.stringify(getSafeConfig()).includes(key));
  const script=`import {getApiKey} from ${JSON.stringify(new URL('../lib/config.mjs',import.meta.url).href)};process.exit(getApiKey()===process.env.FIXTURE_EXPECTED?0:1)`;
  const child=spawnSync(process.execPath,['--input-type=module','-e',script],{env:{...process.env,FIXTURE_EXPECTED:key},windowsHide:true});
  assert.equal(child.status,0);
  saveConfig({apiKey:'123'});assert.ok(!getSafeConfig().apiKey.includes('123'));
});
