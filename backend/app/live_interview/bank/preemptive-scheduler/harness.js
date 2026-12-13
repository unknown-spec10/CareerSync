/**
 * Preemptive Priority Scheduler Timeline test harness (JavaScript).
 *
 * Semantics under test:
 * - highest priority among arrived, unfinished tasks runs each unit
 * - ties break by earlier start, then alphabetically smaller id
 * - consecutive units by the same task merge into one output segment
 * - idle gaps emit nothing
 *
 * The candidate's file (solution.js) must export timeline (module.exports).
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
  "single_task_segment", "priority_preempts", "tie_earlier_then_alpha",
  "idle_gap_skipped", "stress_2k_units",
];
const STRESS_BUDGET_MS = 400;

const results = { passed: 0, failed: 0, cases: [] };

function finish() {
  writeFileSync(resultPath, stringify(results));
  hardExit(0);
}

let timeline;
try {
  timeline = require(solutionPath);
} catch (e) {
  for (const name of CASE_IDS) {
    results.failed += 1;
    results.cases.push({ name, passed: false, error: "solution.js does not export a usable timeline" });
  }
  finish();
}

const t = (id, start, duration, priority) => ({ id, start, duration, priority });

function norm(got) {
  return (got || []).map(([i, u]) => [String(i), Number(u)]);
}

function runCase(tasks, expected) {
  const gotJson = stringify(norm(timeline(tasks.map((x) => ({ ...x })))));
  const expectedJson = stringify(expected);
  if (gotJson !== expectedJson) return `timeline returned ${gotJson}, expected ${expectedJson}`;
  return "";
}

function runSingle() {
  return runCase([t("a", 0, 4, 1)], [["a", 4]]);
}

function runPreempt() {
  return runCase([t("a", 0, 5, 1), t("b", 2, 2, 2)], [["a", 2], ["b", 2], ["a", 3]]);
}

function runTies() {
  let error = runCase(
    // 'b' arrived earlier: it keeps the CPU despite the alphabet.
    [t("b", 0, 2, 1), t("a", 3, 2, 1)],
    [["b", 2], ["a", 2]]
  );
  if (error) return error;
  // Same start, same priority: alphabetically smaller id first.
  return runCase([t("d", 0, 1, 1), t("c", 0, 1, 1)], [["c", 1], ["d", 1]]);
}

function runIdle() {
  return runCase([t("a", 5, 2, 1)], [["a", 2]]);
}

function runStress() {
  const tasks = [];
  for (let i = 0; i < 300; i++) {
    tasks.push(t(
      `t-${String(i).padStart(3, "0")}`,
      (i * 7919) % 1000,
      (i * 31) % 10 + 1,
      (i * 104729) % 50
    ));
  }
  const started = Date.now();
  timeline(tasks);
  return Date.now() - started;
}

const caseDefs = [
  ["single_task_segment", runSingle],
  ["priority_preempts", runPreempt],
  ["tie_earlier_then_alpha", runTies],
  ["idle_gap_skipped", runIdle],
  ["stress_2k_units", () => {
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
