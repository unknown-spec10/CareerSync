/**
 * Pub/Sub Event Bus test harness (JavaScript).
 *
 * Semantics under test:
 * - handlers run in subscription order; emit returns how many were invoked
 * - a throwing handler does not stop later handlers and emit itself never throws
 * - unsubscribe is idempotent and stops future invocations
 * - once() removes its handler after the first invocation
 *
 * The candidate's file (solution.js) must export EventBus (module.exports).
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
  "ordered_delivery", "error_isolation", "unsubscribe_stops_calls",
  "once_auto_removes", "unknown_event_zero",
];

const results = { passed: 0, failed: 0, cases: [] };

function finish() {
  writeFileSync(resultPath, stringify(results));
  hardExit(0);
}

let EventBus;
try {
  EventBus = require(solutionPath);
} catch (e) {
  for (const name of CASE_IDS) {
    results.failed += 1;
    results.cases.push({ name, passed: false, error: "solution.js does not export a usable EventBus" });
  }
  finish();
}

function runOrdered() {
  const bus = new EventBus();
  const calls = [];
  bus.subscribe("tick", () => calls.push("h1"));
  bus.subscribe("tick", () => calls.push("h2"));
  const count = bus.emit("tick", { n: 1 });
  if (stringify(calls) !== stringify(["h1", "h2"])) return `handlers ran in order ${stringify(calls)}, expected ["h1","h2"]`;
  if (count !== 2) return `emit returned ${count}, expected 2`;
  return "";
}

function runErrorIsolation() {
  const bus = new EventBus();
  const calls = [];
  bus.subscribe("tick", () => { throw new Error("handler exploded"); });
  bus.subscribe("tick", () => calls.push("after"));
  const count = bus.emit("tick", null); // must not throw
  if (!calls.includes("after")) return "the handler after the throwing one was never invoked";
  if (count !== 2) return `emit returned ${count}, expected 2 (the throwing handler still counts)`;
  return "";
}

function runUnsubscribe() {
  const bus = new EventBus();
  const calls = [];
  const off = bus.subscribe("tick", () => calls.push("h"));
  off();
  off(); // idempotent
  const count = bus.emit("tick", null);
  if (calls.length) return "an unsubscribed handler was still invoked";
  if (count !== 0) return `emit returned ${count}, expected 0`;
  return "";
}

function runOnce() {
  const bus = new EventBus();
  const calls = [];
  bus.once("tick", () => calls.push("once"));
  bus.subscribe("tick", () => calls.push("always"));
  bus.emit("tick", null);
  bus.emit("tick", null);
  const expected = stringify(["once", "always", "always"]);
  if (stringify(calls) !== expected) return `calls were ${stringify(calls)}, expected ${expected}`;
  const second = bus.emit("tick", null);
  if (second !== 1) return `third emit returned ${second}, expected 1 after once() removed its handler`;
  return "";
}

function runUnknown() {
  const bus = new EventBus();
  const count = bus.emit("nobody-subscribed", null);
  if (count !== 0) return `emit returned ${count}, expected 0 for an unknown event`;
  return "";
}

const caseDefs = [
  ["ordered_delivery", runOrdered],
  ["error_isolation", runErrorIsolation],
  ["unsubscribe_stops_calls", runUnsubscribe],
  ["once_auto_removes", runOnce],
  ["unknown_event_zero", runUnknown],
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
