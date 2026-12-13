// timeline(tasks) -> execution segments [id, units] for a single
// preemptive CPU. Each task: {id, start, duration, priority} (higher
// priority wins; ties break by earlier start, then smaller id).
// Consecutive units by the same task merge into one segment; idle gaps
// emit nothing.
function timeline(tasks) {
  // your code here
  return [];
}

module.exports = timeline;
