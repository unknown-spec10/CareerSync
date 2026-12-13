/**
 * Top Words in Text test harness (JavaScript).
 *
 * Semantics under test:
 * - words are maximal alphanumeric runs of the LOWERCASED text
 * - counts accumulate across all lines
 * - sort by count descending, ties alphabetical (word ascending)
 *
 * The candidate's file (solution.js) must export topWords (module.exports).
 * Structured results go to a random path in CADENCE_RESULT_PATH — never stdout.
 * The env var is scrubbed before requiring candidate code and the process exits
 * hard after writing, so no timer or exit hook can overwrite the result.
 */

const fs = require("fs");
const path = require("path");

const resultPath = process.env.CADENCE_RESULT_PATH;
delete process.env.CADENCE_RESULT_PATH;
if (!resultPath) throw new Error("CADENCE_RESULT_PATH is required");
const writeFileSync = fs.writeFileSync.bind(fs);
const stringify = JSON.stringify;
const hardExit = process.exit.bind(process);

const harnessDir = path.dirname(process.argv[1] || ".");
const solutionPath = path.join(harnessDir, "solution.js");
const CASE_IDS = ["basic_counts", "ties_alpha_order", "normalization", "empty_input"];

const basic = { lines: ["The cat and the dog", "the cat"], n: 2, expected: [["the", 3], ["cat", 2]] };
const ties = { lines: ["b a b a c"], n: 3, expected: [["a", 2], ["b", 2], ["c", 1]] };
const normalization = {
  lines: ["Hello, HELLO! hello?", "World."],
  n: 5,
  expected: [["hello", 3], ["world", 1]],
};
const empty = { lines: [], n: 3, expected: [] };

const results = { passed: 0, failed: 0, cases: [] };

function finish() {
  writeFileSync(resultPath, stringify(results));
  hardExit(0);
}

let topWords;
try {
  topWords = require(solutionPath);
} catch (e) {
  for (const name of CASE_IDS) {
    results.failed += 1;
    results.cases.push({ name, passed: false, error: "solution.js does not export a usable topWords" });
  }
  finish();
}

function runCase({ lines, n, expected }) {
  const got = topWords(lines.slice(), n);
  if (!Array.isArray(got)) return `topWords returned ${got}, expected an array of [word, count] pairs`;
  const normalized = got.map((pair) => {
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    return [String(pair[0]), Number(pair[1])];
  });
  if (normalized.some((pair) => pair === null || Number.isNaN(pair[1]))) {
    return `topWords returned ${stringify(got)}, expected [word, count] pairs`;
  }
  const gotJson = stringify(normalized);
  const expectedJson = stringify(expected);
  if (gotJson !== expectedJson) return `topWords returned ${gotJson}, expected ${expectedJson}`;
  return "";
}

const caseDefs = [
  ["basic_counts", () => runCase(basic)],
  ["ties_alpha_order", () => runCase(ties)],
  ["normalization", () => runCase(normalization)],
  ["empty_input", () => runCase(empty)],
];

for (const [name, run] of caseDefs) {
  let error = "";
  try {
    error = run();
  } catch (e) {
    error = String(e && e.message ? e.message : e);
  }
  const ok = error === "";
  results[ok ? "passed" : "failed"] += 1;
  results.cases.push({ name, passed: ok, error });
}

finish();
