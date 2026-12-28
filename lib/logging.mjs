import fs from 'node:fs';
import path from 'node:path';

export function redact(value, secrets = []) {
  let text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of secrets.filter(s => typeof s === 'string' && s.length > 3)) text = text.split(secret).join('[REDACTED]');
  return text.replace(/((?:api[_-]?key|authorization|cookie|session[_-]?(?:id|token)?|password|密码)\s*[=:]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b1[3-9]\d{9}\b/g, '[PHONE]')
    .replace(/\b\d{17}[\dXx]\b/g, '[ID]');
}

export function createLogger(dataDir, { secrets = () => [] } = {}) {
  const dir = path.join(dataDir, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  return {
    log(level, event, details = {}) {
      if (!['INFO','WARNING','ERROR','DEBUG'].includes(level)) level = 'INFO';
      const clean = {};
      for (const [key, value] of Object.entries(details)) {
        if (/api.?key|token|secret|authorization|cookie|session|password|message|text|description|title|content/i.test(key)) continue;
        if (typeof value === 'object' && value!==null) {
          // Counts only; never copy nested API payloads or message bodies into a log.
          if (key === 'stats') clean.stats=Object.fromEntries(Object.entries(value).filter(([,v])=>Number.isFinite(v)));
        } else clean[key] = typeof value === 'string' ? redact(value, secrets()).slice(0, 500) : value;
      }
      const time = new Date().toISOString();
      const day = new Intl.DateTimeFormat('en-CA', { timeZone:'Asia/Shanghai', year:'numeric',month:'2-digit',day:'2-digit' }).format(new Date());
      fs.appendFileSync(path.join(dir, `${day}.jsonl`), `${JSON.stringify({time,level,event:redact(event,secrets()).slice(0,200),details:clean})}\n`);
    },
    read({ limit = 100, offset = 0, level } = {}) {
      const result=[];
      let skipped=0;
      for (const name of fs.readdirSync(dir).filter(n=>/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort().reverse()) {
        const file = path.join(dir,name);
        const size=fs.statSync(file).size;
        const fd=fs.openSync(file,'r');
        const bytes=Buffer.alloc(Math.min(size,1024*1024));
        try { fs.readSync(fd,bytes,0,bytes.length,Math.max(0,size-bytes.length)); }
        finally { fs.closeSync(fd); }
        for(const line of bytes.toString('utf8').split('\n').reverse()) {
          try {
            const item=JSON.parse(line);
            if(!level||item.level===level) {
              if(skipped<offset) { skipped++; continue; }
              result.push(item);
            }
          }catch{}
          if(result.length>=limit)return result;
        }
      }
      return result;
    },
  };
}
