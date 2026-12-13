/**
 * Merge Intervals test harness (JavaScript).
 *
 * Semantics under test:
 * - overlapping and touching intervals merge ([1,3]+[3,5] -> [1,5])
 * - contained intervals disappear; output is sorted with no overlaps
 * - empty input returns empty
 *
 * The candidate's file (solution.js) must export `merge(intervals)`.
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
const CASE_IDS = [
  "overlapping_pair", "touching_merges", "unsorted_input", "contained_dropped",
  "empty_input", "single_point", "stress_5k_intervals",
];

const cases = [
  ["overlapping_pair", [[[1, 3], [2, 6]], [[1, 6]]]],
  ["touching_merges", [[[1, 3], [3, 5]], [[1, 5]]]],
  ["unsorted_input", [[[5, 7], [1, 3], [2, 6], [8, 10]], [[1, 7], [8, 10]]]],
  ["contained_dropped", [[[1, 10], [2, 3], [4, 5]], [[1, 10]]]],
  ["empty_input", [[], []]],
  ["single_point", [[[7, 7]], [[7, 7]]]],
];

const stress = { count: 5000, budgetMs: 400 };

const results = { passed: 0, failed: 0, cases: [] };

function finish() {
  writeFileSync(resultPath, stringify(results));
  hardExit(0);
}

let merge;
try {
  merge = require(solutionPath);
} catch (e) {
  for (const name of CASE_IDS) {
    results.failed += 1;
    results.cases.push({ name, passed: false, error: "solution.js does not export a usable merge" });
  }
  finish();
}

const norm = (x) => JSON.stringify(x.map((iv) => [...iv]).sort((a, b) => a[0] - b[0] || a[1] - b[1]));

function referenceMerge(intervals) {
  const out = [];
  for (const [s, e] of [...intervals].sort((a, b) => a[0] - b[0])) {
    if (out.length && s <= out[out.length - 1][1]) {
      out[out.length - 1][1] = Math.max(out[out.length - 1][1], e);
    } else {
      out.push([s, e]);
    }
  }
  return out;
}

for (const [name, [given, expected]] of cases) {
  let error = "";
  try {
    const got = merge(given.map((iv) => [...iv]));
    if (norm(got) !== norm(expected)) error = `merge returned ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`;
  } catch (e) {
    error = String(e && e.message ? e.message : e);
  }
  const ok = error === "";
  results[ok ? "passed" : "failed"] += 1;
  results.cases.push({ name, passed: ok, error });
}

{ // stress: 5k deterministic intervals, reference-checked, 400ms budget
  let error = "";
  try {
    const intervals = [];
    let s = 0;
    for (let i = 0; i < stress.count; i++) {
      s = (i * 2654435761) % 100000;
      intervals.push([s, s + (i % 300)]);
    }
    const started = Date.now();
    const got = merge(intervals);
    const ms = Date.now() - started;
    if (norm(got) !== norm(referenceMerge(intervals))) error = "stress output differs from the reference merge";
    else if (ms > stress.budgetMs) error = `${ms}ms exceeds the ${stress.budgetMs}ms budget`;
  } catch (e) {
    error = String(e && e.message ? e.message : e);
  }
  const ok = error === "";
  results[ok ? "passed" : "failed"] += 1;
  results.cases.push({ name: "stress_5k_intervals", passed: ok, error });
}

finish();
