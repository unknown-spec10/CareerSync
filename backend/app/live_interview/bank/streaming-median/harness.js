/**
 * Running Median of a Stream test harness (JavaScript).
 *
 * Semantics under test:
 * - median() is the middle value (odd count) or the mean of the two middle
 *   values (even count), reflecting all observations so far
 * - duplicates and negatives count like any other value
 *
 * The candidate's file (solution.js) must export MedianStream (module.exports).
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
  "odd_median", "even_median", "running_median",
  "duplicates_and_negatives", "stress_20k_observes",
];
const EPS = 1e-9;
const STRESS_BUDGET_MS = 400;

const results = { passed: 0, failed: 0, cases: [] };

function finish() {
  writeFileSync(resultPath, stringify(results));
  hardExit(0);
}

let MedianStream;
try {
  MedianStream = require(solutionPath);
} catch (e) {
  for (const name of CASE_IDS) {
    results.failed += 1;
    results.cases.push({ name, passed: false, error: "solution.js does not export a usable MedianStream" });
  }
  finish();
}

function check(got, expected) {
  const value = Number(got);
  if (Number.isNaN(value)) return `median() returned ${stringify(got)}, expected a number`;
  if (Math.abs(value - expected) > EPS) return `median() returned ${value}, expected ${expected}`;
  return "";
}

function runOdd() {
  const stream = new MedianStream();
  for (const v of [5, 1, 3]) stream.observe(v);
  return check(stream.median(), 3.0);
}

function runEven() {
  const stream = new MedianStream();
  for (const v of [1, 2, 3, 4]) stream.observe(v);
  return check(stream.median(), 2.5);
}

function runRunning() {
  const stream = new MedianStream();
  for (const [v, expected] of [[2, 2.0], [10, 6.0], [1, 2.0], [8, 5.0]]) {
    stream.observe(v);
    const error = check(stream.median(), expected);
    if (error) return error;
  }
  return "";
}

function runDuplicates() {
  const stream = new MedianStream();
  for (const v of [-5, -5, 7, 7]) stream.observe(v);
  return check(stream.median(), 1.0);
}

function runStress() {
  const stream = new MedianStream();
  let state = 123456789;
  const started = Date.now();
  for (let i = 0; i < 20000; i++) {
    state = (1103515245 * state + 12345) % 2 ** 31;
    stream.observe((state % 20001) - 10000);
    if (i % 1000 === 999) stream.median();
  }
  return Date.now() - started;
}

const caseDefs = [
  ["odd_median", runOdd],
  ["even_median", runEven],
  ["running_median", runRunning],
  ["duplicates_and_negatives", runDuplicates],
  ["stress_20k_observes", () => {
    const ms = runStress();
    return ms > STRESS_BUDGET_MS ? `${ms}ms exceeds the ${STRESS_BUDGET_MS}ms budget` : "";
  }],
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
