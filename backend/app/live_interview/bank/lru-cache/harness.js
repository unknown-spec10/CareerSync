/**
 * LRU Cache test harness (JavaScript).
 *
 * Semantics under test:
 * - get refreshes recency; put on an existing key updates + refreshes (not a new insert)
 * - put of a NEW key at capacity evicts the least recently used
 * - get on a missing key returns -1 without changing order
 * - O(1) amortized for both operations
 *
 * The candidate's file (solution.js) must export the LRUCache class.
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
  "basic_eviction", "update_refreshes", "get_refreshes", "capacity_one", "stress_20k_ops",
];

// step: ["new", capacity] | ["put", key, value] | ["get", key, expected]
const basicEviction = [
  ["new", 2],
  ["put", 1, 1], ["put", 2, 2],
  ["get", 1, 1],
  ["put", 3, 3],
  ["get", 2, -1], ["get", 3, 3], ["get", 1, 1],
];

const updateRefreshes = [
  ["new", 2],
  ["put", 1, 1], ["put", 2, 2],
  ["put", 1, 10], // update refreshes key 1
  ["put", 3, 3],  // evicts key 2, not key 1
  ["get", 1, 10], ["get", 2, -1],
];

const getRefreshes = [
  ["new", 2],
  ["put", 1, 1], ["put", 2, 2],
  ["get", 1, 1],  // key 1 becomes most recent
  ["put", 3, 3],  // evicts key 2
  ["get", 2, -1], ["get", 1, 1],
];

const capacityOne = [
  ["new", 1],
  ["put", 1, 1], ["put", 2, 2],
  ["get", 1, -1], ["get", 2, 2],
];

const stress = { keys: 500, capacity: 100, ops: 20000, budgetMs: 400 };

const results = { passed: 0, failed: 0, cases: [] };

function finish() {
  writeFileSync(resultPath, stringify(results));
  hardExit(0);
}

let LRUCache;
try {
  LRUCache = require(solutionPath);
} catch (e) {
  for (const name of CASE_IDS) {
    results.failed += 1;
    results.cases.push({ name, passed: false, error: "solution.js does not export a usable LRUCache" });
  }
  finish();
}

function runScript(script) {
  let cache = null;
  for (const step of script) {
    if (step[0] === "new") cache = new LRUCache(step[1]);
    else if (step[0] === "put") cache.put(step[1], step[2]);
    else {
      const got = cache.get(step[1]);
      if (got !== step[2]) return `get(${step[1]}) returned ${got}, expected ${step[2]}`;
    }
  }
  return "";
}

function runStress() {
  const cache = new LRUCache(stress.capacity);
  const started = Date.now();
  for (let i = 0; i < stress.ops; i++) {
    const key = (i * 37) % stress.keys;
    if (i % 3 === 0) cache.get(key);
    else cache.put(key, i);
  }
  return Date.now() - started;
}

const caseDefs = [
  ["basic_eviction", () => runScript(basicEviction)],
  ["update_refreshes", () => runScript(updateRefreshes)],
  ["get_refreshes", () => runScript(getRefreshes)],
  ["capacity_one", () => runScript(capacityOne)],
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
