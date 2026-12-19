// Event-driven O(N log N) preemptive priority scheduler timeline.
class TaskHeap {
  constructor() {
    this.data = [];
  }
  get size() {
    return this.data.length;
  }
  _better(a, b) {
    if (a.priority !== b.priority) return a.priority > b.priority;
    if (a.start !== b.start) return a.start < b.start;
    return a.id < b.id;
  }
  push(task) {
    const a = this.data;
    a.push(task);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this._better(a[i], a[p])) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.data;
    const top = a[0];
    const last = a.pop();
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      while (true) {
        const l = i * 2 + 1;
        const r = l + 1;
        let best = i;
        if (l < a.length && this._better(a[l], a[best])) best = l;
        if (r < a.length && this._better(a[r], a[best])) best = r;
        if (best === i) break;
        [a[i], a[best]] = [a[best], a[i]];
        i = best;
      }
    }
    return top;
  }
}

function timeline(tasks) {
  if (!tasks || tasks.length === 0) return [];
  const ordered = tasks
    .map((t) => ({ id: t.id, start: t.start, remaining: t.duration, priority: t.priority }))
    .sort((a, b) => a.start - b.start);

  const ready = new TaskHeap();
  const segments = [];
  let idx = 0;
  let now = 0;

  while (idx < ordered.length || ready.size > 0) {
    if (ready.size === 0) {
      now = Math.max(now, ordered[idx].start);
    }
    while (idx < ordered.length && ordered[idx].start <= now) {
      ready.push(ordered[idx]);
      idx += 1;
    }

    const current = ready.pop();
    const run = idx < ordered.length
      ? Math.min(current.remaining, ordered[idx].start - now)
      : current.remaining;

    if (segments.length > 0 && segments[segments.length - 1][0] === current.id) {
      segments[segments.length - 1][1] += run;
    } else {
      segments.push([current.id, run]);
    }

    now += run;
    current.remaining -= run;
    if (current.remaining > 0) {
      ready.push(current);
    }
  }

  return segments;
}

module.exports = timeline;
