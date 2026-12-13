/**
 * Rate Limiter test harness (JavaScript).
 *
 * Semantics under test:
 * - at most 5 admitted requests per client in any 60-second sliding window (t-60, t]
 * - rejected requests are NOT stored: they never reset or extend the window
 *
 * The candidate's file (solution.js) must export RateLimiter (module.exports).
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
const CASE_IDS = ["basic_burst", "sliding_eviction", "rejects_not_stored", "stress_20k_ops"];

const burst = [];
for (let t = 1; t <= 5; t++) burst.push(["a", t, true]);
burst.push(["a", 6, false]);

const sliding = [
  ["a", 0, true], ["a", 10, true], ["a", 20, true], ["a", 30, true], ["a", 40, true],
  ["a", 50, false], // 5 admitted inside the window
  ["a", 60.5, true], // the request at t=0 has slid out
  ["a", 61, false], // 5 admitted again
];

const rejectsNotStored = [];
for (let t = 1; t <= 5; t++) rejectsNotStored.push(["b", t, true]);
rejectsNotStored.push(["b", 6, false], ["b", 7, false], ["b", 8, false]);
rejectsNotStored.push(["b", 61, true], ["b", 62, true], ["b", 62.5, false]);

const stress = { clients: 2000, per: 10, budgetMs: 400 };

const results = { passed: 0, failed: 0, cases: [] };

function finish() {
  writeFileSync(resultPath, stringify(results));
  hardExit(0);
}

let RateLimiter;
try {
  RateLimiter = require(solutionPath);
} catch (e) {
  for (const name of CASE_IDS) {
    results.failed += 1;
    results.cases.push({ name, passed: false, error: "solution.js does not export a usable RateLimiter" });
  }
  finish();
}

function runCalls(calls) {
  const rl = new RateLimiter();
  for (const [client, ts, expected] of calls) {
    const got = !!rl.allow(client, ts);
    if (got !== expected) return `allow('${client}', ${ts}) returned ${got}, expected ${expected}`;
  }
  return "";
}

function runStress() {
  const rl = new RateLimiter();
  const started = Date.now();
  for (let c = 0; c < stress.clients; c++) {
    const cid = `client-${c}`;
    for (let i = 0; i < stress.per; i++) rl.allow(cid, i * 3);
  }
  return Date.now() - started;
}

const caseDefs = [
  ["basic_burst", () => runCalls(burst)],
  ["sliding_eviction", () => runCalls(sliding)],
  ["rejects_not_stored", () => runCalls(rejectsNotStored)],
  ["stress_20k_ops", () => {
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
