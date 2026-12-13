const queueLimit = 6;
const recentLimit = 256;
const queueLifetime = 2 * 60_000;
const workerLifetime = 11 * 60_000;
const resultLifetime = 2 * 60_000;
const recentLifetime = 30 * 60_000;
const configFields = ["pythonPath", "asrModel", "mimoAsrKeyFile", "sshConfigPath", "douyinSshConfigPath", "biliMode", "tempRoot"];

export function createAutomaticWatch(watchVideo, { now = Date.now, runInBackground = work => work() } = {}) {
  const jobs = new Map();
  const recent = new Map();
  let running = false;
  let closed = false;

  function remove(job) {
    if (jobs.get(job.key) !== job) return;
    jobs.delete(job.key);
    clearTimeout(job.timer);
    if (job.state === "running") job.controller.abort();
    job.resolve(undefined);
  }

  function expireAfter(job, duration) {
    clearTimeout(job.timer);
    job.expires = now() + duration;
    job.timer = setTimeout(() => remove(job), duration);
    job.timer.unref();
  }

  function prune() {
    const timestamp = now();
    for (const job of jobs.values()) {
      if (job.expires <= timestamp) remove(job);
    }
    for (const [key, { expires }] of recent) {
      if (expires > timestamp) break;
      recent.delete(key);
    }
  }

  function pump() {
    if (running || closed) return;
    prune();
    const job = [...jobs.values()].find(item => item.state === "queued");
    if (!job) return;

    running = true;
    job.state = "running";
    expireAfter(job, workerLifetime);
    // Dispatch the worker after the ingress hook returns.
    const refused = () => {
      running = false;
      remove(job);
    };
    try {
      void Promise.resolve(runInBackground(() => run(job))).catch(refused);
    } catch {
      refused();
    }
  }

  async function run(job) {
    try {
      await Promise.resolve();
      if (job.controller.signal.aborted) return;
      const result = await watchVideo(job.source, job.options, job.config, job.controller.signal);
      if (jobs.get(job.key) !== job) return;
      job.state = "ready";
      if (result?.details?.status === "busy" || result === undefined) {
        remove(job);
      } else {
        job.resolve(result);
        if (job.claimed) remove(job);
        else expireAfter(job, resultLifetime);
      }
    } catch {
      // The regular tool path can still inspect the message if prefetch was rejected.
      remove(job);
    } finally {
      running = false;
      pump();
    }
  }

  function prepare(targets, config = {}, { allowReread = false } = {}) {
    if (closed) return;
    prune();
    for (const { key, source, options = {} } of targets) {
      const prior = recent.get(key);
      if (jobs.has(key) || (prior && (!allowReread || prior.reread))) continue;
      if (jobs.size >= queueLimit) {
        const oldestResult = [...jobs.values()].find(job => job.state === "ready");
        if (!oldestResult) break;
        remove(oldestResult);
      }
      if (prior) prior.reread = true;
      else {
        if (recent.size >= recentLimit) recent.delete(recent.keys().next().value);
        recent.set(key, { expires: now() + recentLifetime, reread: false });
      }
      let resolve;
      const promise = new Promise(done => { resolve = done; });
      const job = { key, source: { ...source }, options, config: { ...config }, state: "queued",
        controller: new AbortController(), promise, resolve, claimed: false };
      jobs.set(key, job);
      expireAfter(job, queueLifetime);
    }
    pump();
  }

  function status(target) {
    prune();
    return jobs.get(target?.key)?.state;
  }

  function take(target, options = {}, config = {}, signal, { cancelOnAbort = false } = {}) {
    if (!target || options.start !== undefined || options.end !== undefined || options.frames !== undefined) return;
    prune();
    const job = jobs.get(target.key);
    if (!job || job.claimed || job.source.kind !== target.source.kind || job.source.value !== target.source.value ||
        configFields.some(field => config[field] !== job.config[field])) return;
    job.claimed = true;
    if (job.state === "ready") remove(job);
    if (!signal) return job.promise;
    return new Promise(resolve => {
      const cancelled = () => {
        if (cancelOnAbort) remove(job);
        resolve(undefined);
      };
      signal.addEventListener("abort", cancelled, { once: true });
      if (signal.aborted) cancelled();
      void job.promise.then(result => {
        signal.removeEventListener("abort", cancelled);
        resolve(result);
      });
    });
  }

  function close() {
    closed = true;
    for (const job of jobs.values()) remove(job);
    recent.clear();
  }

  return { prepare, take, status, close };
}
