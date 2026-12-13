/**
 * LRU Cache with TTL Eviction test harness (JavaScript).
 *
 * Semantics under test:
 * - at most capacity entries; new-key insert at capacity evicts the least
 *   recently used (an expired entry is never recent)
 * - expired at query time (now - put_now >= ttl) is a miss, never a refresh
 * - put on an existing key updates value+ttl and refreshes recency, never evicts
 *
 * The candidate's file (solution.js) must export TTLCache (module.exports).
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
  "basic_ttl_miss", "lru_evicts_least_recent", "expired_frees_slot",
  "put_refreshes_ttl_and_recency", "capacity_one", "stress_20k_ops",
];
const STRESS_BUDGET_MS = 400;

const results = { passed: 0, failed: 0, cases: [] };

function finish() {
  writeFileSync(resultPath, stringify(results));
  hardExit(0);
}

let TTLCache;
try {
  TTLCache = require(solutionPath);
} catch (e) {
  for (const name of CASE_IDS) {
    results.failed += 1;
    results.cases.push({ name, passed: false, error: "solution.js does not export a usable TTLCache" });
  }
  finish();
}

function runBasic() {
  const cache = new TTLCache(3);
  cache.put("a", "A", 10, 0);
  if (cache.get("a", 5) !== "A") return "get('a', 5) should be a live hit";
  if (cache.get("a", 10) !== "") return "get('a', 10) should be a miss: age 10 >= ttl 10";
  if (cache.get("a", 15) !== "") return "an expired entry must not resurrect";
  return "";
}

function runLru() {
  const cache = new TTLCache(2);
  cache.put("a", "A", 100, 0);
  cache.put("b", "B", 100, 1);
  if (cache.get("a", 2) !== "A") return "get('a', 2) should hit and refresh recency";
  cache.put("c", "C", 100, 3); // at capacity: 'b' is the least recent
  for (const [key, expected] of [["b", ""], ["a", "A"], ["c", "C"]]) {
    const got = cache.get(key, 4);
    if (got !== expected) return `get('${key}', 4) returned ${stringify(got)}, expected ${stringify(expected)}`;
  }
  return "";
}

function runExpiredFrees() {
  const cache = new TTLCache(1);
  cache.put("a", "A", 5, 0);
  cache.put("b", "B", 100, 10); // 'a' expired: its slot must be reusable
  if (cache.get("b", 11) !== "B") return "the expired entry's slot was not reused";
  if (cache.get("a", 11) !== "") return "the expired entry must be gone";
  return "";
}

function runPutRefreshes() {
  const cache = new TTLCache(2);
  cache.put("a", "A1", 10, 0);
  cache.put("a", "A2", 20, 5); // existing key: update + refresh, no eviction
  if (cache.get("a", 24) !== "A2") return "the later put's ttl must apply (age 19 < 20)";
  if (cache.get("a", 25) !== "") return "age 20 >= ttl 20 must be a miss";
  return "";
}

function runCapacityOne() {
  const cache = new TTLCache(1);
  cache.put("a", "A", 100, 0);
  cache.put("b", "B", 100, 1); // 'a' evicted
  if (cache.get("a", 2) !== "") return "capacity-one eviction did not remove the older key";
  if (cache.get("b", 2) !== "B") return "capacity-one eviction did not keep the newer key";
  return "";
}

function runStress() {
  // 200 keys cycling through a 50-slot cache: every round evicts, and the
  // 20k put/get pairs stay O(1) for a ring/ordered-map design.
  const cache = new TTLCache(50);
  const started = Date.now();
  for (let round = 0; round < 10; round++) {
    const now = round;
    for (let i = 0; i < 200; i++) {
      const key = `key-${i}`;
      cache.put(key, "v", 5, now);
      cache.get(key, now);
    }
  }
  return Date.now() - started;
}

const caseDefs = [
  ["basic_ttl_miss", runBasic],
  ["lru_evicts_least_recent", runLru],
  ["expired_frees_slot", runExpiredFrees],
  ["put_refreshes_ttl_and_recency", runPutRefreshes],
  ["capacity_one", runCapacityOne],
  ["stress_20k_ops", () => {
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
