import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { genId } from './utils.mjs';
import { dataPath, projectDir } from './paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.dirname(dataPath('tasks.json'));
const TASKS_FILE = dataPath('tasks.json');
const LEGACY_TASKS_FILE = path.join(projectDir, 'data', 'tasks.json');


export class TaskManager {
  constructor(broadcast) {
    this.tasks = new Map();
    this.broadcast = broadcast;
    this._loadFromDisk();
  }

  _buildTaskConfig(config) {
    return {
      queries: config.queries || [],
      priceMin: config.priceMin ?? null,
      priceMax: config.priceMax ?? null,
      region: config.region || '',
      personalSeller: config.personalSeller || false,
      customRequirements: config.customRequirements || '',
      chatStrategy: config.chatStrategy || '',
      persona: config.persona || '',
      coarsePrompt: config.coarsePrompt || '',
      finePrompt: config.finePrompt || '',
      maxPages: config.maxPages || 3,
    };
  }

  createTask(config) {
    const id = genId();
    const task = {
      id,
      name: config.name || `任务-${id}`,
      config: this._buildTaskConfig(config),
      stage: 'pending',
      running: false,
      stopped: false,
      products: { raw: [], coarseFiltered: [], fineFiltered: [] },
      chatSessions: [],
      chatSessionsFull: [],
      logs: [],
      createdAt: Date.now(),
    };

    this.tasks.set(id, task);
    this._persistToDisk();
    this._emit(id, 'task:created', this._serialize(task));
    return task;
  }

  duplicateTask(sourceId) {
    const source = this.tasks.get(sourceId);
    if (!source) return null;

    const id = genId();
    const task = {
      id,
      name: `${source.name} (副本)`,
      config: { ...source.config },
      stage: 'pending',
      running: false,
      stopped: false,
      products: { raw: [], coarseFiltered: [], fineFiltered: [] },
      chatSessions: [],
      chatSessionsFull: [],
      logs: [],
      createdAt: Date.now(),
    };

    this.tasks.set(id, task);
    this._persistToDisk();
    this._emit(id, 'task:created', this._serialize(task));
    return task;
  }

  async startTask() {
    throw new Error('旧任务仅供归档查看，请使用监测中心');
  }

  stopTask(id) {
    const task = this.tasks.get(id);
    if (!task) return;
    task.stopped = true;
    task.stage = 'stopping';
    this._persistToDisk();
    this._emit(id, 'task:stopping', { id });
  }

  deleteTask(id) {
    const task = this.tasks.get(id);
    if (task) {
      task.stopped = true;
      this.tasks.delete(id);
      this._persistToDisk();
    }
  }

  getTask(id) {
    const task = this.tasks.get(id);
    return task ? this._serialize(task) : null;
  }

  getAllTasks() {
    return [...this.tasks.values()].map(t => this._serialize(t));
  }

  _serialize(task) {
    return {
      id: task.id,
      name: task.name,
      config: task.config,
      stage: task.stage,
      running: task.running,
      stopped: task.stopped,
      products: {
        rawCount: task.products.raw.length,
        coarseCount: task.products.coarseFiltered.length,
        fineCount: task.products.fineFiltered.length,
        raw: task.products.raw.slice(0, 100),
        coarseFiltered: task.products.coarseFiltered.slice(0, 50),
        fineFiltered: task.products.fineFiltered,
      },
      chatSessions: task.chatSessions || [],
      logs: task.logs.slice(-200),
      createdAt: task.createdAt,
    };
  }

  _serializeFull(task) {
    return {
      id: task.id,
      name: task.name,
      config: task.config,
      stage: task.stage,
      products: {
        raw: task.products.raw,
        coarseFiltered: task.products.coarseFiltered,
        fineFiltered: task.products.fineFiltered,
      },
      chatSessions: task.chatSessions || [],
      chatSessionsFull: task.chatSessionsFull || [],
      logs: task.logs.slice(-500),
      createdAt: task.createdAt,
    };
  }

  _persistToDisk() {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const data = [...this.tasks.values()].map(t => this._serializeFull(t));
      fs.writeFileSync(TASKS_FILE, JSON.stringify(data, null, 2), 'utf-8');
    } catch (err) {
      console.error('持久化任务失败:', err.message);
    }
  }

  _loadFromDisk() {
    try {
      if (!fs.existsSync(TASKS_FILE) && fs.existsSync(LEGACY_TASKS_FILE)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.copyFileSync(LEGACY_TASKS_FILE, TASKS_FILE);
      }
      if (!fs.existsSync(TASKS_FILE)) return;
      const raw = fs.readFileSync(TASKS_FILE, 'utf-8');
      const data = JSON.parse(raw);
      for (const t of data) {
        let chatSessionsFull = t.chatSessionsFull || [];

        if (chatSessionsFull.length === 0 && (t.chatSessions || []).length > 0) {
          const fineMap = new Map((t.products?.fineFiltered || []).map(p => [p.id, p]));
          chatSessionsFull = t.chatSessions.map(s => {
            const product = fineMap.get(s.id) || {
              id: s.id,
              title: s.productTitle || '',
              price: s.productPrice || '',
              description: s.productDescription || '',
              sellerName: s.sellerName || '',
              chatUrl: '',
            };
            const messages = (s.messages || []).map(m => ({
              ...m,
              fingerprint: `${m.role}:${m.content?.trim()}`,
            }));
            const chatHistory = messages.map(m => ({
              role: m.role === 'self' ? 'assistant' : 'user',
              content: m.content,
            }));
            return {
              id: s.id,
              product,
              chatContext: null,
              status: s.status || 'waiting',
              goalReason: s.goalReason || '',
              messages,
              chatHistory,
              lastChecked: s.lastChecked || Date.now(),
              backoffLevel: 0,
            };
          });
          console.log(`  🔄 任务 ${t.id}: 从旧格式迁移了 ${chatSessionsFull.length} 个聊天会话`);
        }

        const task = {
          id: t.id,
          name: t.name,
          config: t.config,
          stage: (t.stage === 'completed' || t.stage === 'stopped') ? t.stage : 'stopped',
          running: false,
          stopped: true,
          products: {
            raw: t.products?.raw || [],
            coarseFiltered: t.products?.coarseFiltered || [],
            fineFiltered: t.products?.fineFiltered || [],
          },
          chatSessions: t.chatSessions || [],
          chatSessionsFull,
          logs: t.logs || [],
          createdAt: t.createdAt || Date.now(),
        };
        this.tasks.set(task.id, task);
      }
      console.log(`📂 从磁盘恢复了 ${data.length} 个任务`);
    } catch (err) {
      console.error('加载持久化任务失败:', err.message);
    }
  }

  _emit(taskId, event, data) {
    this.broadcast({ event, taskId, data });
  }

  _emitStage(task) {
    this._emit(task.id, 'task:stage', { id: task.id, stage: task.stage });
  }

  _emitProducts(task) {
    this._emit(task.id, 'task:products', {
      id: task.id,
      rawCount: task.products.raw.length,
      coarseCount: task.products.coarseFiltered.length,
      fineCount: task.products.fineFiltered.length,
    });
  }
}
