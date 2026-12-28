import { getMonitorSettings, todayBounds } from './monitor.mjs';

export class MonitorScheduler {
  constructor(store, runner, { intervalMs = 30_000, clock = () => new Date() } = {}) {
    this.store = store;
    this.runner = runner;
    this.intervalMs = intervalMs;
    this.clock = clock;
    this.timer = null;
    this.ticking = false;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick().catch(console.error), this.intervalMs);
    this.timer.unref?.();
    this.tick().catch(console.error);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  nextRun(at = this.clock()) {
    const settings = getMonitorSettings(this.store);
    if (settings.paused || !settings.primaryNode || !settings.schedule.length) return null;
    const { day } = todayBounds(at);
    const nowText = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false }).format(at);
    const time = settings.schedule.find(t => t > nowText) || settings.schedule[0];
    const nextDay = time > nowText ? day : todayBounds(new Date(at.getTime() + 86_400_000)).day;
    return `${nextDay}T${time}:00+08:00`;
  }

  async tick() {
    if (this.ticking || this.runner.running) return;
    const settings = getMonitorSettings(this.store);
    if (settings.paused || !settings.primaryNode) return;
    const at = this.clock();
    const { day } = todayBounds(at);
    const nowText = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false }).format(at);
    const due = settings.schedule.filter(time => {
      const elapsed = at.getTime() - new Date(`${day}T${time}:00+08:00`).getTime();
      return elapsed >= 0 && elapsed < 60 * 60 * 1000 && (time < '07:00' || time >= '08:00' || nowText < '08:00');
    });
    const pending = due.find(time => !this.store.db.prepare("SELECT 1 FROM task_runs WHERE scheduled_time=? AND status IN ('completed','error')").get(`${day}T${time}:00+08:00`));
    if (!pending) return;
    this.ticking = true;
    try {
      await this.runner.run({ scheduledTime: `${day}T${pending}:00+08:00`, at });
    } finally {
      this.ticking = false;
    }
  }
}
