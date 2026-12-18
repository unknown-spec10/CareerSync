// buildOrder(pairs) -> deterministic topological order for [step, depends_on] pairs.
class MinHeap {
  constructor() {
    this.data = [];
  }
  get size() {
    return this.data.length;
  }
  push(val) {
    const a = this.data;
    a.push(val);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p] <= a[i]) break;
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
        let smallest = i;
        if (l < a.length && a[l] < a[smallest]) smallest = l;
        if (r < a.length && a[r] < a[smallest]) smallest = r;
        if (smallest === i) break;
        [a[i], a[smallest]] = [a[smallest], a[i]];
        i = smallest;
      }
    }
    return top;
  }
}

function buildOrder(pairs) {
  if (!pairs || pairs.length === 0) return [];
  const steps = new Set();
  for (const [step] of pairs) steps.add(step);

  const inDegree = new Map();
  const dependents = new Map();
  for (const step of steps) {
    inDegree.set(step, 0);
    dependents.set(step, new Set());
  }

  for (const [step, dep] of pairs) {
    if (steps.has(dep) && !dependents.get(dep).has(step)) {
      dependents.get(dep).add(step);
      inDegree.set(step, inDegree.get(step) + 1);
    }
  }

  const ready = new MinHeap();
  for (const [step, deg] of inDegree.entries()) {
    if (deg === 0) ready.push(step);
  }

  const order = [];
  while (ready.size > 0) {
    const current = ready.pop();
    order.push(current);
    for (const next of dependents.get(current)) {
      const deg = inDegree.get(next) - 1;
      inDegree.set(next, deg);
      if (deg === 0) ready.push(next);
    }
  }

  return order.length === steps.size ? order : [];
}

module.exports = buildOrder;
