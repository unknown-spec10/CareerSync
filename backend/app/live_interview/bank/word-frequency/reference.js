// topWords(lines, n) -> the n most frequent words as [word, count]
// pairs, ties broken alphabetically.
function topWords(lines, n) {
  if (!lines || n <= 0) return [];
  const counts = new Map();
  for (const line of lines) {
    const matches = String(line).toLowerCase().match(/[a-z0-9]+/g);
    if (!matches) continue;
    for (const word of matches) {
      counts.set(word, (counts.get(word) || 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
    .slice(0, n);
}

module.exports = topWords;
