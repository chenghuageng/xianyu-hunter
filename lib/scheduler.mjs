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
    const prevDay = todayBounds(new Date(at.getTime() - 86_400_000)).day;
    const nowText = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false }).format(at);
    const candidates = [prevDay, day].flatMap(d => settings.schedule.map(time => ({ d, time, iso: `${d}T${time}:00+08:00` })));
    const due = candidates.filter(({ d, time, iso }) => {
      const elapsed = at.getTime() - new Date(iso).getTime();
      const morningAllowed = d === day && nowText < '08:00';
      return elapsed >= 0 && elapsed < 60 * 60 * 1000 && (time < '07:00' || time >= '08:00' || morningAllowed);
    });
    const pending = due.find(({ iso }) => !this.store.db.prepare("SELECT 1 FROM task_runs WHERE scheduled_time=? AND status IN ('completed','error')").get(iso));
    if (!pending) return;
    this.ticking = true;
    try {
      await this.runner.run({ scheduledTime: pending.iso, at });
    } finally {
      this.ticking = false;
    }
  }
}
