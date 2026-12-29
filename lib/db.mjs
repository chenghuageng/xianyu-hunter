import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import { dataPath, projectDir } from './paths.mjs';
import { VERSION } from './version.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { publicationStatus } from './product-rules.mjs';

const SCHEMA_VERSION = 4;
const now = () => new Date().toISOString();

export class MonitorStore {
  constructor(filename = dataPath('database.sqlite'), { migrateLegacy = true } = {}) {
    if (process.env.TEST_MODE === 'true' && process.env.PRODUCTION_MODE === 'true') throw new Error('模拟与正式模式不能同时启用');
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    this.filename = filename;
    this.db = new DatabaseSync(filename);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
    const mode = process.env.TEST_MODE === 'true' ? 'test' : 'local';
    try {
      const previous = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get() && this.getSetting('dataset_mode');
      if (previous && previous !== mode) throw new Error('模拟与正式运行必须使用不同的数据目录');
      this._createSchema();
      if (!previous) this.setSetting('dataset_mode', mode);
    } catch (error) { this.db.close(); throw error; }
    if (migrateLegacy && mode !== 'test') {
      try { this.migrateLegacyTasks(); }
      catch (error) { this.migrationError = error.message; }
    }
  }

  _createSchema() {
    const priorVersion=this.db.prepare('PRAGMA user_version').get().user_version;
    if (priorVersion > SCHEMA_VERSION) throw new Error('数据库来自较新版本，请使用新版程序打开');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS application_versions (
        version TEXT PRIMARY KEY, install_time TEXT NOT NULL, migration_version INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sellers (
        seller_id TEXT PRIMARY KEY, seller_name TEXT NOT NULL DEFAULT '',
        first_seen_time TEXT NOT NULL, last_seen_time TEXT NOT NULL,
        contacted INTEGER NOT NULL DEFAULT 0, first_contact_time TEXT,
        last_contact_time TEXT, notes TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS products (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform_product_id TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '',
        price REAL, url TEXT NOT NULL DEFAULT '', image TEXT NOT NULL DEFAULT '',
        seller_id TEXT, seller_name TEXT NOT NULL DEFAULT '',
        publish_time TEXT, publish_confidence TEXT NOT NULL DEFAULT 'unverified',
        first_seen_time TEXT NOT NULL, last_seen_time TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'new', ai_result TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        FOREIGN KEY(seller_id) REFERENCES sellers(seller_id)
      );
      CREATE INDEX IF NOT EXISTS products_seller_idx ON products(seller_id);
      CREATE INDEX IF NOT EXISTS products_seen_idx ON products(first_seen_time);
      CREATE INDEX IF NOT EXISTS products_status_idx ON products(status);
      CREATE INDEX IF NOT EXISTS products_seller_updated_idx ON products(seller_id,updated_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS sellers_seen_idx ON sellers(last_seen_time DESC,seller_id);
      CREATE TABLE IF NOT EXISTS contact_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT, seller_id TEXT NOT NULL,
        product_id INTEGER, message TEXT NOT NULL DEFAULT '', send_time TEXT,
        send_status TEXT NOT NULL, send_result TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        FOREIGN KEY(seller_id) REFERENCES sellers(seller_id),
        FOREIGN KEY(product_id) REFERENCES products(id)
      );
      CREATE INDEX IF NOT EXISTS contacts_seller_idx ON contact_history(seller_id);
      CREATE UNIQUE INDEX IF NOT EXISTS one_successful_first_contact
        ON contact_history(seller_id) WHERE send_status = 'success';
      CREATE TABLE IF NOT EXISTS contact_guards (
        seller_id TEXT PRIMARY KEY, contact_id INTEGER NOT NULL, state TEXT NOT NULL,
        created_at TEXT NOT NULL, FOREIGN KEY(seller_id) REFERENCES sellers(seller_id)
      );
      CREATE TABLE IF NOT EXISTS replies (
        id INTEGER PRIMARY KEY AUTOINCREMENT, seller_id TEXT NOT NULL,
        product_id INTEGER, reply_text TEXT NOT NULL, reply_time TEXT NOT NULL,
        ai_classification TEXT NOT NULL, has_invoice INTEGER,
        has_order INTEGER, has_order_screenshot INTEGER, promised_later INTEGER,
        purchase_channel TEXT NOT NULL DEFAULT '',
        confidence REAL, created_at TEXT NOT NULL,
        FOREIGN KEY(seller_id) REFERENCES sellers(seller_id),
        FOREIGN KEY(product_id) REFERENCES products(id)
      );
      CREATE INDEX IF NOT EXISTS replies_product_time_idx ON replies(product_id,reply_time DESC,id DESC);
      CREATE INDEX IF NOT EXISTS replies_seller_time_idx ON replies(seller_id,reply_time DESC,id DESC);
      CREATE TABLE IF NOT EXISTS task_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, task_type TEXT NOT NULL,
        scheduled_time TEXT, start_time TEXT NOT NULL, end_time TEXT,
        status TEXT NOT NULL, found_count INTEGER NOT NULL DEFAULT 0,
        qualified_count INTEGER NOT NULL DEFAULT 0,
        skipped_count INTEGER NOT NULL DEFAULT 0,
        contacted_count INTEGER NOT NULL DEFAULT 0,
        error_count INTEGER NOT NULL DEFAULT 0,
        error_message TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS task_runs_start_idx ON task_runs(start_time);
      CREATE TABLE IF NOT EXISTS legacy_tasks (
        id TEXT PRIMARY KEY, snapshot TEXT NOT NULL, migrated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS reply_keys (key TEXT PRIMARY KEY, reply_id INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS task_locks (name TEXT PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS unfinished_products (
        platform_id TEXT PRIMARY KEY, payload TEXT NOT NULL, source TEXT NOT NULL, saved_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS status_events (
        id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id), status TEXT NOT NULL, stamp TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notification_events (
        event_key TEXT PRIMARY KEY, event_type TEXT NOT NULL, sent_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS status_events_product_idx ON status_events(product_id,id);
      CREATE TRIGGER IF NOT EXISTS status_on_insert AFTER INSERT ON products BEGIN
        INSERT INTO status_events(product_id,status,stamp) VALUES(new.id,new.status,new.updated_at);
      END;
      CREATE TRIGGER IF NOT EXISTS status_on_change AFTER UPDATE OF status ON products WHEN old.status <> new.status BEGIN
        INSERT INTO status_events(product_id,status,stamp) VALUES(new.id,new.status,new.updated_at);
      END;
    `);
    const columns = this.db.prepare('PRAGMA table_info(task_runs)').all().map(r => r.name);
    this.transaction(() => {
      const replyColumns = this.db.prepare('PRAGMA table_info(replies)').all().map(r => r.name);
      for (const field of ['has_order_screenshot','promised_later']) {
        if (!replyColumns.includes(field)) this.db.exec('ALTER TABLE replies ADD COLUMN '+field+' INTEGER');
      }
      for (const col of ['duplicate_count','historical_seller_skips']) {
        if (!columns.includes(col)) this.db.exec('ALTER TABLE task_runs ADD COLUMN '+col+' INTEGER NOT NULL DEFAULT 0');
      }
      const productColumns = this.db.prepare('PRAGMA table_info(products)').all().map(c => c.name);
      if (!productColumns.includes('qualified_at')) {
        this.db.exec(`ALTER TABLE products ADD COLUMN qualified_at TEXT;
          UPDATE products SET qualified_at=updated_at WHERE status IN ('qualified','pending_contact','waiting_reply','contacted','has_invoice','has_order','no_proof','seller_refused','seller_contacted') OR
          json_extract(CASE WHEN json_valid(ai_result) THEN ai_result ELSE '{}' END,'$.fine.recommended')=1;
          INSERT INTO status_events(product_id,status,stamp) SELECT id,status,updated_at FROM products p WHERE NOT EXISTS (SELECT 1 FROM status_events WHERE product_id=p.id)`);
      }
      if (!productColumns.includes('seller_location')) {
        this.db.exec("ALTER TABLE products ADD COLUMN seller_location TEXT NOT NULL DEFAULT ''");
      }
      if (!productColumns.includes('personal_seller')) {
        this.db.exec('ALTER TABLE products ADD COLUMN personal_seller INTEGER');
      }
      if(priorVersion < 3) this.db.exec(`UPDATE products SET publish_time=NULL,publish_confidence='unverified'
        WHERE publish_time IS NOT NULL AND (publish_confidence<>'verified' OR julianday(publish_time) IS NULL
        OR julianday(publish_time)>julianday('now') OR (publish_time NOT LIKE '%Z' AND publish_time NOT GLOB '*[+-][0-9][0-9]:[0-9][0-9]'))`);
      this.db.exec('PRAGMA user_version='+SCHEMA_VERSION);
      this.db.prepare('INSERT INTO application_versions VALUES (?, ?, ?) ON CONFLICT(version) DO UPDATE SET migration_version=excluded.migration_version')
      .run(VERSION, now(), SCHEMA_VERSION);
    });
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    return row ? JSON.parse(row.value) : fallback;
  }

  setSetting(key, value) {
    this.db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at')
      .run(key, JSON.stringify(value), now());
  }

  upsertProduct(item, at = new Date()) {
    const platformId = String(item.platform_product_id || item.id || '').trim();
    if (!platformId) throw new Error('商品缺少稳定 platform_product_id');
    const sellerId = item.seller_id || item.sellerId || null;
    const published = publicationStatus(item, at).status !== 'unverified'
      ? new Date(item.publishTime).toISOString() : null;
    const stamp = now();
    return this.transaction(() => {
      if (sellerId) {
        this.db.prepare(`INSERT INTO sellers(seller_id,seller_name,first_seen_time,last_seen_time)
          VALUES(?,?,?,?) ON CONFLICT(seller_id) DO UPDATE SET
          seller_name=CASE WHEN excluded.seller_name<>'' THEN excluded.seller_name ELSE sellers.seller_name END,
          last_seen_time=excluded.last_seen_time`)
          .run(String(sellerId), item.seller_name || item.sellerName || '', stamp, stamp);
      }
      const existing = this.getProductByPlatformId(platformId);
      if (existing?.seller_id && sellerId && existing.seller_id !== String(sellerId)) throw new Error('同一商品的卖家 ID 冲突，请核实来源');
      this.db.prepare(`INSERT INTO products(platform_product_id,title,description,price,url,image,seller_id,seller_name,
        seller_location,personal_seller,publish_time,publish_confidence,first_seen_time,last_seen_time,status,ai_result,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(platform_product_id) DO UPDATE SET
        title=CASE WHEN excluded.title<>'' THEN excluded.title ELSE products.title END,
        description=CASE WHEN excluded.description<>'' THEN excluded.description ELSE products.description END,
        price=COALESCE(excluded.price,products.price),
        url=CASE WHEN excluded.url<>'' THEN excluded.url ELSE products.url END,
        image=CASE WHEN excluded.image<>'' THEN excluded.image ELSE products.image END,
        seller_id=COALESCE(excluded.seller_id,products.seller_id),
        seller_name=CASE WHEN excluded.seller_name<>'' THEN excluded.seller_name ELSE products.seller_name END,
        seller_location=CASE WHEN excluded.seller_location<>'' THEN excluded.seller_location ELSE products.seller_location END,
        personal_seller=COALESCE(excluded.personal_seller,products.personal_seller),
        publish_time=CASE WHEN products.publish_time IS NULL OR julianday(excluded.publish_time)<julianday(products.publish_time)
          THEN excluded.publish_time ELSE products.publish_time END,
        publish_confidence=CASE WHEN excluded.publish_time IS NOT NULL THEN excluded.publish_confidence ELSE products.publish_confidence END,
        last_seen_time=excluded.last_seen_time,updated_at=excluded.updated_at`)
        .run(platformId, item.title || '', item.description || '', numericPrice(item.price), item.url || item.href || '',
          item.image || '', sellerId ? String(sellerId) : null, item.seller_name || item.sellerName || '',
          item.seller_location || item.sellerLocation || item.region || '',
          typeof item.personalSeller === 'boolean' ? Number(item.personalSeller) : (typeof item.personal_seller === 'number' ? item.personal_seller : null),
          published, published ? 'verified' : 'unverified',
          stamp, stamp, item.status || 'new', item.ai_result ? JSON.stringify(item.ai_result) : null, stamp, stamp);
      return { product: this.getProductByPlatformId(platformId), created: !existing };
    });
  }

  getProductByPlatformId(id) {
    return this.db.prepare('SELECT * FROM products WHERE platform_product_id=?').get(String(id));
  }

  getProduct(id) {
    return this.db.prepare('SELECT * FROM products WHERE id=?').get(id);
  }

  listProducts({ limit = 100, offset = 0, status, withSummary = false } = {}) {
    const page = `SELECT * FROM products ${status ? 'WHERE status=?' : ''}
      ORDER BY first_seen_time DESC,id DESC LIMIT ? OFFSET ?`;
    const query = withSummary ? `SELECT p.*,
      COALESCE(g.state,(SELECT send_status FROM contact_history WHERE seller_id=p.seller_id ORDER BY id DESC LIMIT 1)) AS contact_state,
      (SELECT has_invoice FROM replies WHERE product_id=p.id AND has_invoice IS NOT NULL ORDER BY julianday(reply_time) DESC,id DESC LIMIT 1) AS has_invoice,
      (SELECT has_order FROM replies WHERE product_id=p.id AND has_order IS NOT NULL ORDER BY julianday(reply_time) DESC,id DESC LIMIT 1) AS has_order,
      (SELECT has_order_screenshot FROM replies WHERE product_id=p.id AND has_order_screenshot IS NOT NULL ORDER BY julianday(reply_time) DESC,id DESC LIMIT 1) AS has_order_screenshot
      FROM (${page}) p LEFT JOIN contact_guards g ON g.seller_id=p.seller_id
      ORDER BY p.first_seen_time DESC,p.id DESC` : page;
    return this.db.prepare(query).all(...(status ? [status] : []),limit,offset);
  }

  listSellers({ limit = 100, offset = 0 } = {}) {
    return this.db.prepare(`SELECT s.*,
      (SELECT COUNT(*) FROM products WHERE seller_id=s.seller_id) AS product_count,
      (SELECT status FROM products WHERE seller_id=s.seller_id ORDER BY updated_at DESC,id DESC LIMIT 1) AS latest_product_status,
      (SELECT ai_classification FROM replies WHERE seller_id=s.seller_id AND ai_classification IN ('A','B','C','D')
        ORDER BY julianday(reply_time) DESC,id DESC LIMIT 1) AS latest_proof_category,
      COALESCE(g.state,(SELECT send_status FROM contact_history WHERE seller_id=s.seller_id ORDER BY id DESC LIMIT 1)) AS contact_state
      FROM (SELECT * FROM sellers ORDER BY last_seen_time DESC,seller_id LIMIT ? OFFSET ?) s
      LEFT JOIN contact_guards g ON g.seller_id=s.seller_id
      ORDER BY s.last_seen_time DESC,s.seller_id`).all(limit, offset);
  }

  setProductStatus(id, status, aiResult = undefined) {
    const stamp = now();
    const qualified = aiResult?.fine?.recommended === true || status === 'qualified' || status === 'pending_contact';
    this.db.prepare(`UPDATE products SET status=?, ai_result=COALESCE(?,ai_result),updated_at=?,qualified_at=COALESCE(qualified_at,?) WHERE id=?`)
      .run(status, aiResult === undefined ? null : JSON.stringify(aiResult), stamp, qualified ? stamp : null, id);
  }

  contactState(sellerId) {
    const value = String(sellerId);
    const row = this.db.prepare(`SELECT state FROM (
      SELECT send_status state FROM contact_history WHERE seller_id=? AND send_status IN ('success','reserved','uncertain')
      UNION ALL SELECT state FROM contact_guards WHERE seller_id=?
    ) ORDER BY (state='success') DESC LIMIT 1`).get(value,value);
    return row?.state ?? null;
  }

  hasContactGuard(sellerId) {
    return Boolean(this.contactState(sellerId));
  }

  registerHistoricalContacts(sellerIds) {
    if (this.migrationError) throw new Error('请先完成历史数据迁移');
    if (!Array.isArray(sellerIds) || !sellerIds.length || sellerIds.length > 500)
      throw new Error('每次可登记 1—500 个卖家 ID');
    const ids = sellerIds.map((value, index) => {
      const id = typeof value === 'string' ? value.trim() : '';
      if (!/^[A-Za-z0-9_-][A-Za-z0-9._=-]{0,255}$/.test(id))
        throw new Error(`第 ${index + 1} 个卖家 ID 无效，请填写完整的稳定 ID`);
      return id;
    });
    const registeredAt = now();
    return this.transaction(() => {
      let added = 0;
      const seller = this.db.prepare(`INSERT INTO sellers(seller_id,first_seen_time,last_seen_time,contacted)
        VALUES(?,?,?,1) ON CONFLICT(seller_id) DO UPDATE SET contacted=1`);
      const history = this.db.prepare(`INSERT INTO contact_history(seller_id,send_status,send_result,created_at)
        VALUES(?,'success','人工登记：用户确认此前已联系，实际联系时间未知',?)`);
      const guard = this.db.prepare("INSERT INTO contact_guards(seller_id,contact_id,state,created_at) VALUES(?,?,'success',?)");
      const closeDrafts = this.db.prepare(`UPDATE products SET status='seller_contacted',updated_at=?,
        ai_result=CASE WHEN json_valid(ai_result) THEN json_remove(ai_result,'$.inquiryDraft') ELSE ai_result END
        WHERE seller_id=? AND status='pending_contact'`);
      for (const id of new Set(ids)) {
        if (this.hasContactGuard(id)) continue;
        seller.run(id, registeredAt, registeredAt);
        const row = history.run(id, registeredAt);
        guard.run(id, row.lastInsertRowid, registeredAt);
        closeDrafts.run(registeredAt, id);
        added++;
      }
      return { added, skipped: ids.length - added };
    });
  }

  reserveContact(sellerId, productId, message) {
    if (this.migrationError) throw new Error('历史数据迁移未完成，请先修复迁移后再询价');
    if (!sellerId) throw new Error('缺少稳定 seller_id，不能首次询价');
    return this.transaction(() => {
      if (productId && this.getProduct(productId)?.seller_id !== String(sellerId)) throw new Error('商品和卖家 ID 不匹配');
      if (this.hasContactGuard(sellerId)) return null;
      const stamp = now();
      const result = this.db.prepare(`INSERT INTO contact_history(seller_id,product_id,message,send_status,created_at)
        VALUES(?,?,?,'reserved',?)`).run(String(sellerId), productId, message, stamp);
      const id = Number(result.lastInsertRowid);
      this.db.prepare('INSERT INTO contact_guards(seller_id,contact_id,state,created_at) VALUES(?,?,?,?)')
        .run(String(sellerId), id, 'reserved', stamp);
      if (productId) this.setProductStatus(productId, 'contacting');
      return id;
    });
  }

  completeContact(id, result = '') {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM contact_history WHERE id=?').get(id);
      if (!row || row.send_status !== 'reserved') throw new Error('联系占位状态无效');
      const stamp = now();
      this.db.prepare(`UPDATE contact_history SET send_status='success',send_time=?,send_result=? WHERE id=?`)
        .run(stamp, result, id);
      this.db.prepare(`UPDATE contact_guards SET state='success' WHERE seller_id=?`).run(row.seller_id);
      this.db.prepare(`UPDATE sellers SET contacted=1,first_contact_time=COALESCE(first_contact_time,?),last_contact_time=? WHERE seller_id=?`)
        .run(stamp, stamp, row.seller_id);
      if (row.product_id) this.setProductStatus(row.product_id, 'waiting_reply');
    });
  }

  failContact(id, result = '', { definite = false } = {}) {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM contact_history WHERE id=?').get(id);
      if (!row || row.send_status !== 'reserved') return;
      const state = definite ? 'failed' : 'uncertain';
      this.db.prepare('UPDATE contact_history SET send_status=?,send_result=? WHERE id=?').run(state, result, id);
      if (definite) this.db.prepare('DELETE FROM contact_guards WHERE seller_id=? AND contact_id=?').run(row.seller_id, id);
      else this.db.prepare(`UPDATE contact_guards SET state='uncertain' WHERE seller_id=?`).run(row.seller_id);
      if (row.product_id) this.setProductStatus(row.product_id, definite ? 'pending_contact' : 'pending_review');
    });
  }

  listContacts({ limit = 100, offset = 0 } = {}) {
    return this.db.prepare('SELECT * FROM contact_history ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?').all(limit, offset);
  }

  addReply({ sellerId, productId = null, text, replyTime = now(), classification, externalId = null }) {
    const sid = String(sellerId);
    const c = classification;
    const key = createHash('sha256').update(JSON.stringify(externalId
      ? [sid, String(externalId)] : [sid, productId, text, replyTime])).digest('hex');
    return this.transaction(() => {
    if(productId !== null && this.getProduct(productId)?.seller_id !== sid) throw new Error('回复商品和卖家 ID 不匹配');
    const existing = this.db.prepare('SELECT reply_id FROM reply_keys WHERE key=?').get(key);
    if (existing) return existing.reply_id;
    const result = this.db.prepare(`INSERT INTO replies(seller_id,product_id,reply_text,reply_time,ai_classification,
      has_invoice,has_order,has_order_screenshot,promised_later,purchase_channel,confidence,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(sid, productId, text, new Date(replyTime).toISOString(), c.category, boolOrNull(c.hasInvoice), boolOrNull(c.hasOrder),
        boolOrNull(c.hasOrderScreenshot), boolOrNull(c.promisedLater),
        c.purchaseChannel || '', c.confidence ?? null, now());
    const id = Number(result.lastInsertRowid);
    this.db.prepare('INSERT INTO reply_keys VALUES(?,?)').run(key, id);
    if (productId && c.productStatus && this.getProduct(productId)?.status !== 'closed') {
      const latest = this.db.prepare(`SELECT ai_classification FROM replies WHERE product_id=?
        ORDER BY julianday(reply_time) DESC,id DESC LIMIT 1`).get(productId);
      const lastFact = column => this.db.prepare(`SELECT ${column} AS value FROM replies WHERE product_id=?
        AND ${column} IS NOT NULL ORDER BY julianday(reply_time) DESC,id DESC LIMIT 1`).get(productId)?.value;
      let status = { G:'seller_refused', D:'no_proof' }[latest.ai_classification];
      if (!status) {
        status = lastFact('has_invoice') ? 'has_invoice'
          : lastFact('has_order') ? 'has_order'
          : latest.ai_classification === 'C' ? 'pending_review'
          : 'waiting_reply';
      }
      this.setProductStatus(productId, status);
    }
    return id;
    });
  }

  acquireTaskLock(name, owner) {
    return this.transaction(() => {
      const lock = this.db.prepare('SELECT * FROM task_locks WHERE name=?').get(name);
      if (lock) {
        try { process.kill(lock.pid, 0); return false; }
        catch (error) { if (error.code !== 'ESRCH') return false; }
        this.db.prepare('DELETE FROM task_locks WHERE name=?').run(name);
      }
      this.db.prepare('INSERT INTO task_locks VALUES(?,?,?)').run(name, owner, process.pid);
      this.db.prepare("UPDATE task_runs SET status='interrupted',end_time=?,error_message='上次进程中断，等待续跑' WHERE status='running'").run(now());
      return true;
    });
  }

  releaseTaskLock(name, owner) {
    this.db.prepare('DELETE FROM task_locks WHERE name=? AND owner=?').run(name, owner);
  }

  listReplies({ limit = 100, offset = 0 } = {}) {
    return this.db.prepare('SELECT * FROM replies ORDER BY reply_time DESC, id DESC LIMIT ? OFFSET ?').all(limit, offset);
  }

  startRun(type, scheduledTime = null) {
    return Number(this.db.prepare(`INSERT INTO task_runs(task_type,scheduled_time,start_time,status)
      VALUES(?,?,?,'running')`).run(type, scheduledTime, now()).lastInsertRowid);
  }

  finishRun(id, stats, error = '') {
    this.db.prepare(`UPDATE task_runs SET end_time=?,status=?,found_count=?,qualified_count=?,skipped_count=?,
      contacted_count=?,error_count=?,error_message=?,duplicate_count=?,historical_seller_skips=? WHERE id=?`)
      .run(now(), error || stats.errors ? 'error' : 'completed', stats.found || 0, stats.qualified || 0,
        stats.skipped || 0, stats.contacted || 0, stats.errors || 0, error, stats.duplicates || 0, stats.historicalSellerSkips || 0, id);
  }

  listRuns({ limit = 100, offset = 0 } = {}) {
    return this.db.prepare('SELECT * FROM task_runs ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset);
  }

  dashboard(dayStart, dayEnd) {
    const count = (sql, ...args) => Number(this.db.prepare(sql).get(...args).n);
    const states = Object.fromEntries(this.db.prepare(`SELECT status,COUNT(*) n FROM status_events WHERE id IN (
      SELECT MAX(id) FROM status_events WHERE stamp<? GROUP BY product_id
    ) GROUP BY status`).all(dayEnd).map(r=>[r.status,r.n]));
    // The latest explicit answer per product wins. Later replies with an unknown
    // field and other confirmed evidence do not clear that fact.
    const evidenceCount = column => count(`SELECT COUNT(*) n FROM (
      SELECT ${column} AS value, ROW_NUMBER() OVER (
        PARTITION BY product_id ORDER BY julianday(reply_time) DESC,id DESC
      ) AS seq FROM replies WHERE product_id IS NOT NULL AND ${column} IS NOT NULL
        AND julianday(reply_time)<julianday(?)
    ) WHERE seq=1 AND value=1`, dayEnd);
    return {
      found: count('SELECT COUNT(*) n FROM products WHERE first_seen_time>=? AND first_seen_time<?', dayStart, dayEnd),
      qualified: count("SELECT COUNT(*) n FROM products WHERE qualified_at>=? AND qualified_at<?", dayStart, dayEnd),
      rejected: count(`SELECT COUNT(*) n FROM products p JOIN status_events s ON s.product_id=p.id
        WHERE p.first_seen_time>=? AND p.first_seen_time<? AND s.id=(
          SELECT MAX(id) FROM status_events WHERE product_id=p.id AND stamp<?
        ) AND s.status='rejected'`, dayStart, dayEnd, dayEnd),
      contactedSellers: count("SELECT COUNT(*) n FROM contact_history WHERE send_status='success' AND COALESCE(send_time,created_at)<?",dayEnd),
      newContacts: count("SELECT COUNT(*) n FROM contact_history WHERE send_status='success' AND send_time>=? AND send_time<?", dayStart, dayEnd),
      waitingReply: states.waiting_reply || 0,
      hasInvoice: evidenceCount('has_invoice'),
      hasOrder: evidenceCount('has_order'),
      hasOrderScreenshot: evidenceCount('has_order_screenshot'),
      noProof: states.no_proof || 0,
      duplicateProducts: count("SELECT COALESCE(SUM(duplicate_count),0) n FROM task_runs WHERE start_time>=? AND start_time<?", dayStart,dayEnd),
      historicalSellerSkips: count("SELECT COALESCE(SUM(historical_seller_skips),0) n FROM task_runs WHERE start_time>=? AND start_time<?", dayStart,dayEnd),
      errors: count("SELECT COUNT(*) n FROM task_runs WHERE status='error' AND start_time>=? AND start_time<?", dayStart, dayEnd),
    };
  }

  async backup({ prefix = 'daily', keep = 7 } = {}) {
    const dir = dataPath('backups');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = now().replace(/[:.]/g, '-');
    if (!/^[\w-]+$/.test(prefix)) throw new Error('备份前缀无效');
    const filename = path.join(dir, `${prefix}-${stamp}-${randomUUID().slice(0, 8)}.sqlite`);
    await sqliteBackup(this.db, filename);
    const files = fs.readdirSync(dir).filter(n => n.startsWith(`${prefix}-`) && n.endsWith('.sqlite')).sort().reverse();
    for (const old of files.slice(keep)) fs.unlinkSync(path.join(dir, old));
    return filename;
  }

  listBackups() {
    const dir = dataPath('backups');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(n => /^[\w-]+\.sqlite$/.test(n)).sort().reverse();
  }

  async restoreBackup(name) {
    if (!this.listBackups().includes(name)) throw new Error('备份文件不存在');
    const source = dataPath('backups', name);
    const candidate = new DatabaseSync(source, { readOnly: true });
    try {
      if (candidate.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('备份校验失败');
      for (const table of ['products','sellers','contact_history','settings']) candidate.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get();
      const mode = candidate.prepare("SELECT value FROM settings WHERE key='dataset_mode'").get();
      if (mode && JSON.parse(mode.value) !== this.getSetting('dataset_mode')) throw new Error('不能跨模拟和正式数据目录恢复');
    } finally { candidate.close(); }
    // Restoring older business data must never erase evidence of a message already sent.
    const protections = this.db.prepare(`SELECT c.*,s.seller_name FROM contact_history c
      JOIN sellers s ON s.seller_id=c.seller_id WHERE send_status IN ('success','reserved','uncertain')
      ORDER BY CASE send_status WHEN 'success' THEN 0 ELSE 1 END`).all()
      .map(c => ({ contact: c, product: c.product_id ? this.getProduct(c.product_id) : null }));
    const previous = await this.backup({ prefix: 'pre-restore', keep: 20 });
    const currentMode=this.getSetting('dataset_mode');
    this.db.close();
    try {
      this._removeWalSidecars();
      fs.copyFileSync(source, this.filename);
      this.db = new DatabaseSync(this.filename);
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
      this._createSchema();
      this.transaction(() => {
        if (!this.getSetting('dataset_mode')) this.setSetting('dataset_mode',currentMode);
        // A snapshot may have been taken during a scan. Its PID is not a live lock on this restored file.
        this.db.exec("DELETE FROM task_locks; UPDATE task_runs SET status='interrupted' WHERE status='running'");
        for (const { contact: c, product: p } of protections) {
          const success = this.db.prepare("SELECT 1 FROM contact_history WHERE seller_id=? AND send_status='success'").get(c.seller_id);
          if (success || (c.send_status !== 'success' && this.hasContactGuard(c.seller_id))) continue;
          this.db.prepare('INSERT OR IGNORE INTO sellers(seller_id,seller_name,first_seen_time,last_seen_time) VALUES(?,?,?,?)')
            .run(c.seller_id,c.seller_name,c.created_at,now());
          let productId = null;
          if (p) {
            this._importLegacyProduct({id:p.platform_product_id,title:p.title,description:p.description,price:p.price,href:p.url,sellerId:p.seller_id,sellerName:p.seller_name});
            this.db.prepare(`UPDATE products SET seller_id=COALESCE(seller_id,?),
              seller_name=CASE WHEN seller_name='' THEN ? ELSE seller_name END WHERE platform_product_id=?`)
              .run(p.seller_id, p.seller_name || '', p.platform_product_id);
            productId = this.getProductByPlatformId(p.platform_product_id).id;
          }
          const inserted = this.db.prepare(`INSERT INTO contact_history(seller_id,product_id,message,send_time,send_status,send_result,created_at) VALUES(?,?,?,?,?,?,?)`)
            .run(c.seller_id,productId,c.message,c.send_time,c.send_status,c.send_result,c.created_at);
          this.db.prepare('INSERT OR REPLACE INTO contact_guards VALUES(?,?,?,?)').run(c.seller_id,Number(inserted.lastInsertRowid),c.send_status,c.created_at);
          if (c.send_status === 'success') {
            this.db.prepare('UPDATE sellers SET contacted=1,first_contact_time=COALESCE(first_contact_time,?),last_contact_time=? WHERE seller_id=?').run(c.send_time,c.send_time,c.seller_id);
            if (productId) this.setProductStatus(productId,'waiting_reply');
          }
        }
      });
    } catch (error) {
      if (this.db.isOpen) this.db.close();
      this._removeWalSidecars();
      fs.copyFileSync(previous, this.filename);
      this.db = new DatabaseSync(this.filename);
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
      throw error;
    }
  }

  _removeWalSidecars() {
    for (const suffix of ['-wal', '-shm']) {
      fs.rmSync(this.filename + suffix, { force: true });
    }
  }

  migrateLegacyTasks(filename = path.join(projectDir, 'data', 'tasks.json')) {
    if (!fs.existsSync(filename) || this.getSetting('legacy_tasks_migrated', false)) return 0;
    const raw = fs.readFileSync(filename, 'utf8');
    const tasks = JSON.parse(raw);
    if (!Array.isArray(tasks)) throw new Error('旧 tasks.json 格式不正确');
    const backupName = `${filename}.backup-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}`;
    fs.copyFileSync(filename, backupName);
    let count = 0;
    this.transaction(() => {
      for (const task of tasks) {
        this.db.prepare('INSERT OR IGNORE INTO legacy_tasks(id,snapshot,migrated_at) VALUES(?,?,?)')
          .run(String(task.id), JSON.stringify(task), now());
        const all = new Map();
        for (const group of ['raw', 'coarseFiltered', 'fineFiltered']) {
          for (const p of task.products?.[group] || []) if (p.id) all.set(String(p.id), { ...all.get(String(p.id)), ...p });
        }
        for (const p of all.values()) {
          // upsertProduct has its own transaction, so use direct migration helper here.
          this._importLegacyProduct(p);
          count++;
        }
        for (const session of [...(task.chatSessionsFull || []), ...(task.chatSessions || [])]) {
          const product = session.product || all.get(String(session.id));
          const sellerId = product?.sellerId;
          if (!sellerId || !(session.messages || []).some(m => m.role === 'self')) continue;
          this._importLegacyProduct(product);
          this._importUncertainContact(String(sellerId), String(product.id), '旧聊天记录显示可能已发消息，需人工核实');
        }
      }
      this.setSetting('legacy_tasks_migrated', true);
    });
    return count;
  }

  _importLegacyProduct(p) {
    const stamp = now();
    const sellerId = p.sellerId ? String(p.sellerId) : null;
    if (sellerId) this.db.prepare(`INSERT OR IGNORE INTO sellers(seller_id,seller_name,first_seen_time,last_seen_time)
      VALUES(?,?,?,?)`).run(sellerId, p.sellerName || '', stamp, stamp);
    this.db.prepare(`INSERT OR IGNORE INTO products(platform_product_id,title,description,price,url,image,seller_id,
      seller_name,first_seen_time,last_seen_time,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(String(p.id), p.title || '', p.description || '', numericPrice(p.price), p.href || '', p.image || '',
        sellerId, p.sellerName || '', stamp, stamp, 'pending_review', stamp, stamp);
  }

  _importUncertainContact(sellerId, productPlatformId, reason) {
    if (this.hasContactGuard(sellerId)) return;
    const product = this.getProductByPlatformId(productPlatformId);
    const stamp = now();
    const result = this.db.prepare(`INSERT INTO contact_history(seller_id,product_id,message,send_status,send_result,created_at)
      VALUES(?,?,'','uncertain',?,?)`).run(sellerId, product?.id || null, reason, stamp);
    this.db.prepare(`INSERT INTO contact_guards(seller_id,contact_id,state,created_at)
      VALUES(?,?,'uncertain',?)`).run(sellerId, Number(result.lastInsertRowid), stamp);
  }

  close() { this.db.close(); }
}

function numericPrice(value) {
  if (value === null || value === undefined) return null;
  const match = String(value).replaceAll(',', '').match(/\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : null;
}

function boolOrNull(value) {
  return value === null || value === undefined ? null : Number(Boolean(value));
}
