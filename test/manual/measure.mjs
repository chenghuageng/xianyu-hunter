// Developer check: exercise real HTTP handlers against a disposable 50,000-product database.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'xianyu-perf-'));
process.env.XIANYU_MONITOR_DATA_DIR=dir;
process.env.TEST_MODE='true';
const {MonitorStore}=await import('../../lib/db.mjs');
let child, exited;
try {
  const store=new MonitorStore(undefined,{migrateLegacy:false});
  try {
    const stamp=new Date().toISOString();
    const seller=store.db.prepare('INSERT INTO sellers(seller_id,first_seen_time,last_seen_time) VALUES(?,?,?)');
    const product=store.db.prepare('INSERT INTO products(platform_product_id,seller_id,title,first_seen_time,last_seen_time,created_at,updated_at) VALUES(?,?,?,?,?,?,?)');
    store.transaction(()=>{
      for(let n=0;n<20000;n++)seller.run(String(n),stamp,stamp);
      for(let n=0;n<50000;n++)product.run(String(n),String(n%20000),'性能测试商品',stamp,stamp,stamp,stamp);
    });
  } finally {store.close();}
  const listener=net.createServer();listener.listen(0,'127.0.0.1');await once(listener,'listening');
  const port=listener.address().port;await new Promise(resolve=>listener.close(resolve));
  const base='http://127.0.0.1:'+port;
  const start=performance.now();
  child=spawn(process.execPath,['server.mjs'],{cwd:new URL('../../',import.meta.url),windowsHide:true,stdio:'ignore',env:{...process.env,PORT:String(port),XIANYU_MONITOR_UPDATE_BOOT:'1'}});
  exited=once(child,'exit');
  let healthy=false;
  for(let i=0;i<100;i++){
    if(child.exitCode!==null)throw Error('service exited');
    try{healthy=(await (await fetch(base+'/api/health')).json()).ok;}catch{}
    if(healthy)break;await delay(100);
  }
  if(!healthy)throw Error('service did not become healthy');
  const startupMs=Math.round(performance.now()-start);
  const results={};
  for(const uri of ['/api/monitor/dashboard','/api/monitor/products?limit=50','/api/monitor/sellers?limit=50']){
    const values=[];
    for(let i=0;i<20;i++){
      const t=performance.now();const res=await fetch(base+uri);if(!res.ok)throw Error(uri+': '+res.status);
      await res.json();values.push(performance.now()-t);
    }
    values.sort((a,b)=>a-b);results[uri]=Math.round(values[18]);
  }
  console.log(JSON.stringify({node:process.version,products:50000,sellers:20000,samples:20,startupMs,p95Ms:results}));
} finally {
  if(child&&child.exitCode===null){child.kill();await exited;}
  if(path.dirname(dir)===os.tmpdir()&&path.basename(dir).startsWith('xianyu-perf-'))fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
}
