/**
 * Top-K Items in a Stream test harness (JavaScript).
 *
 * Semantics under test:
 * - top() returns the k most frequent items, most frequent first
 * - ties break alphabetically; fewer than k distinct items returns all
 *
 * The candidate's file (solution.js) must export TopK (module.exports).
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
const CASE_IDS = ["basic_ranking", "ties_alpha", "late_comer_rises", "growing_counts", "stress_20k_observes"];

const basic = { k: 2, observes: ["a", "a", "b", "c"], expected: ["a", "b"] };
const ties = { k: 3, observes: ["b", "a", "c"], expected: ["a", "b", "c"] };
const lateComer = { k: 1, observes: ["a", "b", "b"], expected: ["b"] };
const growing = { k: 2, observes: ["a", "b", "b", "c", "c", "c"], expected: ["c", "b"] };
const stress = { items: 2000, per: 10, k: 100, budgetMs: 400 };

const results = { passed: 0, failed: 0, cases: [] };

function finish() {
  writeFileSync(resultPath, stringify(results));
  hardExit(0);
}

let TopK;
try {
  TopK = require(solutionPath);
} catch (e) {
  for (const name of CASE_IDS) {
    results.failed += 1;
    results.cases.push({ name, passed: false, error: "solution.js does not export a usable TopK" });
  }
  finish();
}

function runCase({ k, observes, expected }) {
  const topk = new TopK(k);
  for (const item of observes) topk.observe(item);
  const got = topk.top() || [];
  const gotJson = stringify([...got].map(String));
  const expectedJson = stringify(expected);
  if (gotJson !== expectedJson) return `top() returned ${gotJson}, expected ${expectedJson}`;
  return "";
}

function runStress() {
  const topk = new TopK(stress.k);
  const started = Date.now();
  for (let i = 0; i < stress.items; i++) {
    const item = `item-${i}`;
    for (let j = 0; j < stress.per; j++) topk.observe(item);
  }
  const ms = Date.now() - started;
  topk.top(); // one final query: a per-observe re-rank is what blows the budget
  return ms;
}

const caseDefs = [
  ["basic_ranking", () => runCase(basic)],
  ["ties_alpha", () => runCase(ties)],
  ["late_comer_rises", () => runCase(lateComer)],
  ["growing_counts", () => runCase(growing)],
  ["stress_20k_observes", () => {
    const ms = runStress();
    return ms > stress.budgetMs ? `${ms}ms exceeds the ${stress.budgetMs}ms budget` : "";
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
