// Merge overlapping/touching [start, end] intervals; sorted output.
function merge(intervals) {
  if (!intervals || intervals.length === 0) return [];
  const ordered = intervals
    .map(([s, e]) => [s, e])
    .sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  const merged = [ordered[0]];
  for (let i = 1; i < ordered.length; i += 1) {
    const [start, end] = ordered[i];
    const last = merged[merged.length - 1];
    if (start <= last[1]) {
      if (end > last[1]) last[1] = end;
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

module.exports = merge;
