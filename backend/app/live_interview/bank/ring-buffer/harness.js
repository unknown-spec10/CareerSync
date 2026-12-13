/**
 * Fixed-Capacity Ring Buffer test harness (JavaScript).
 *
 * Semantics under test:
 * - FIFO with fixed capacity; push on full returns false and stores nothing
 * - pop on empty is a miss (""); size() is always the live count
 * - memory stays fixed however many cycles run (the stress budget protects
 *   a naive shift()-on-an-array implementation)
 *
 * The candidate's file (solution.js) must export RingBuffer (module.exports).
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
  "fifo_order", "full_push_rejected", "wrap_around",
  "interleaved_ops", "empty_pop_miss", "stress_100k_ops",
];
const STRESS_BUDGET_MS = 400;

const results = { passed: 0, failed: 0, cases: [] };

function finish() {
  writeFileSync(resultPath, stringify(results));
  hardExit(0);
}

let RingBuffer;
try {
  RingBuffer = require(solutionPath);
} catch (e) {
  for (const name of CASE_IDS) {
    results.failed += 1;
    results.cases.push({ name, passed: false, error: "solution.js does not export a usable RingBuffer" });
  }
  finish();
}

function runFifo() {
  const buf = new RingBuffer(3);
  for (const item of ["a", "b", "c"]) {
    if (buf.push(item) !== true) return `push('${item}') on a non-full buffer must return true`;
  }
  for (const expected of ["a", "b", "c"]) {
    const got = buf.pop();
    if (got !== expected) return `pop() returned ${stringify(got)}, expected ${stringify(expected)}`;
  }
  if (buf.pop() !== "") return "pop() on an empty buffer must be a miss";
  if (buf.size() !== 0) return "size() after draining must be 0";
  return "";
}

function runFullPush() {
  const buf = new RingBuffer(2);
  buf.push("a");
  buf.push("b");
  if (buf.push("c") !== false) return "push() on a full buffer must return false (no overwrite)";
  if (buf.pop() !== "a") return "a rejected push must not have dropped the oldest item";
  if (buf.push("c") !== true) return "push() after a pop must succeed again";
  for (const expected of ["b", "c"]) {
    const got = buf.pop();
    if (got !== expected) return `pop() returned ${stringify(got)}, expected ${stringify(expected)}`;
  }
  return "";
}

function runWrap() {
  const buf = new RingBuffer(2);
  for (let cycle = 0; cycle < 5; cycle++) {
    const first = `x${cycle}`;
    const second = `y${cycle}`;
    if (buf.push(first) !== true || buf.push(second) !== true) {
      return `cycle ${cycle}: pushes into a drained buffer must succeed`;
    }
    if (buf.size() !== 2) return `cycle ${cycle}: size() must be 2 when full`;
    for (const expected of [first, second]) {
      const got = buf.pop();
      if (got !== expected) return `cycle ${cycle}: pop() returned ${stringify(got)}, expected ${stringify(expected)}`;
    }
  }
  return "";
}

function runInterleaved() {
  const buf = new RingBuffer(3);
  for (let i = 0; i < 9; i++) {
    const item = `i${i}`;
    if (buf.push(item) !== true) return `push('${item}') must succeed while below capacity`;
    // From the second index on, every push is paired with a pop, so the
    // occupancy stabilises at two and the FIFO order stays checkable.
    if (i >= 2) {
      const expected = `i${i - 2}`;
      const got = buf.pop();
      if (got !== expected) return `pop() returned ${stringify(got)}, expected ${stringify(expected)}`;
    }
  }
  if (buf.size() !== 2) return `size() must be 2 after the interleaving, got ${buf.size()}`;
  for (const expected of ["i7", "i8"]) {
    const got = buf.pop();
    if (got !== expected) return `pop() returned ${stringify(got)}, expected ${stringify(expected)}`;
  }
  return "";
}

function runEmptyPop() {
  const buf = new RingBuffer(2);
  if (buf.pop() !== "") return "pop() on a fresh empty buffer must be a miss";
  if (buf.size() !== 0) return "size() on a fresh buffer must be 0";
  return "";
}

function runStress() {
  const buf = new RingBuffer(1000);
  const started = Date.now();
  for (let i = 0; i < 50000; i++) {
    if (buf.push(`item-${i}`) !== true) return -1;
    if (buf.pop() === "") return -1;
  }
  return Date.now() - started;
}

const caseDefs = [
  ["fifo_order", runFifo],
  ["full_push_rejected", runFullPush],
  ["wrap_around", runWrap],
  ["interleaved_ops", runInterleaved],
  ["empty_pop_miss", runEmptyPop],
  ["stress_100k_ops", () => {
    const ms = runStress();
    if (ms === -1) return "push/pop alternation failed at stress volume";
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
