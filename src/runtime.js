// Bounded concurrency across sellers, strict ordering within a seller.
export class TenantExecutor {
  constructor({ concurrency = 4, capacity = 200 } = {}) {
    this.concurrency = concurrency;
    this.capacity = capacity;
    this.pending = [];
    this.active = new Set();
    this.waiters = [];
  }
  submit(tenant, work) {
    if (this.pending.length >= this.capacity)
      throw Error("Worker capacity reached");
    const result = new Promise((resolve, reject) =>
      this.pending.push({ tenant, work, resolve, reject }),
    );
    this.pump();
    return result;
  }
  pump() {
    while (this.active.size < this.concurrency) {
      const index = this.pending.findIndex(
        (job) => !this.active.has(job.tenant),
      );
      if (index < 0) break;
      const job = this.pending.splice(index, 1)[0];
      this.active.add(job.tenant);
      Promise.resolve()
        .then(job.work)
        .then(job.resolve, job.reject)
        .finally(() => {
          this.active.delete(job.tenant);
          this.pump();
        });
    }
    if (!this.active.size && !this.pending.length)
      for (const resolve of this.waiters.splice(0)) resolve();
  }
  drain() {
    return !this.active.size && !this.pending.length
      ? Promise.resolve()
      : new Promise((resolve) => this.waiters.push(resolve));
  }
}
// Independent clocks: a stalled task does not prevent the other services running.
export class Supervisor {
  constructor(onError = () => {}) {
    this.tasks = new Map();
    this.onError = onError;
    this.stopped = false;
  }
  add(name, interval, work, { timeoutMs = 600000 } = {}) {
    const task = { timer: null, running: Promise.resolve(), started: 0, finished: 0, stalled: false };
    this.tasks.set(name, task);
    const run = () => {
      if (this.stopped) return;
      task.started = Date.now(); task.stalled = false;
      const deadline = setTimeout(() => {
        task.stalled = true;
        this.onError(name, Object.assign(new Error('Service deadline exceeded'), {code:'SERVICE_STALLED'}));
      }, timeoutMs);
      task.running = Promise.resolve()
        .then(work)
        .catch((error) => this.onError(name, error))
        .finally(() => {
          clearTimeout(deadline); task.finished = Date.now(); task.stalled = false;
          if (!this.stopped) task.timer = setTimeout(run, interval);
        });
    };
    run();
  }
  snapshot() { return Object.fromEntries([...this.tasks].map(([name,t])=>[name,{started:t.started,finished:t.finished,stalled:t.stalled}])); }
  async stop() {
    this.stopped = true;
    for (const task of this.tasks.values()) clearTimeout(task.timer);
    await Promise.allSettled(
      [...this.tasks.values()].map((task) => task.running),
    );
  }
}

