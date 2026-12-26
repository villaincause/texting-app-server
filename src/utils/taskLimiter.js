// start queued work only when a worker slot is available
export function createTaskLimiter(concurrency, maxPending = Infinity) {
  const pending = [];
  let active = 0;

  // starts queued tasks as slots become available
  function drain() {
    while (active < concurrency && pending.length) {
      const { task, resolve, reject } = pending.shift();
      active++;
      Promise.resolve()
        .then(task)
        .then(resolve, reject)
        .finally(() => {
          active--;
          drain();
        });
    }
  }

  return (task) =>
    new Promise((resolve, reject) => {
      if (active >= concurrency && pending.length >= maxPending) {
        reject(new Error("Background job queue is full."));
        return;
      }
      pending.push({ task, resolve, reject });
      drain();
    });
}
