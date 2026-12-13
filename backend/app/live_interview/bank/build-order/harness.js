/**
 * Build Order from Dependencies test harness (JavaScript).
 *
 * Semantics under test:
 * - every step runs after its dependencies
 * - the alphabetically smallest ready step is scheduled next (deterministic)
 * - a dependency that is never a step of its own is ignored
 * - a dependency cycle returns an empty list
 *
 * The candidate's file (solution.js) must export buildOrder (module.exports).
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
  "linear_chain", "alphabetical_tiebreak", "cycle_returns_empty",
  "diamond_dependencies", "stress_3k_edges",
];

const linear = [
  // "stdlib" is only ever a dependency, never a step: ignored per rule 3.
  { pairs: [["app", "lib"], ["lib", "core"], ["core", "stdlib"]], expected: ["core", "lib", "app"] },
  // "external" likewise: it blocks nothing.
  { pairs: [["app", "lib"], ["lib", "external"]], expected: ["lib", "app"] },
  { pairs: [], expected: [] },
];
const tiebreak = [
  // "ext" is only ever a dependency, never a step: ignored per rule 3.
  { pairs: [["b", "a"], ["c", "a"], ["a", "ext"]], expected: ["a", "b", "c"] },
  // "m" likewise: it blocks nothing, and the ready steps order alphabetically.
  { pairs: [["z", "m"], ["y", "m"]], expected: ["y", "z"] },
];
const cycle = [
  { pairs: [["a", "b"], ["b", "a"]], expected: [] },
  { pairs: [["x", "y"], ["y", "z"], ["z", "x"]], expected: [] },
  { pairs: [["a", "b"], ["b", "c"], ["c", "b"]], expected: [] },
];
const diamond = [
  // "foundation" is external; a, b, c, d are the scheduled steps.
  { pairs: [["d", "b"], ["d", "c"], ["b", "a"], ["c", "a"], ["a", "foundation"]], expected: ["a", "b", "c", "d"] },
];
const stress = { steps: 1500, edgesPerStep: 2, budgetMs: 400 };

const results = { passed: 0, failed: 0, cases: [] };

function finish() {
  writeFileSync(resultPath, stringify(results));
  hardExit(0);
}

let buildOrder;
try {
  buildOrder = require(solutionPath);
} catch (e) {
  for (const name of CASE_IDS) {
    results.failed += 1;
    results.cases.push({ name, passed: false, error: "solution.js does not export a usable buildOrder" });
  }
  finish();
}

function runCase({ pairs, expected }) {
  const got = buildOrder(pairs.map(([s, d]) => [String(s), String(d)])) || [];
  const gotJson = stringify([...got].map(String));
  const expectedJson = stringify(expected);
  if (gotJson !== expectedJson) return `buildOrder returned ${gotJson}, expected ${expectedJson}`;
  return "";
}

function runStress() {
  // Deterministic edge set: step-i depends on two earlier steps (or itself at i=0).
  const pairs = [];
  for (let i = 0; i < stress.steps; i++) {
    const step = `step-${String(i).padStart(5, "0")}`;
    for (let e = 0; e < stress.edgesPerStep; e++) {
      const dep = `step-${String((i * 2654435761 + e * 40503) % Math.max(1, i) >>> 0).padStart(5, "0")}`;
      pairs.push([step, dep]);
    }
  }
  const started = Date.now();
  buildOrder(pairs);
  return Date.now() - started;
}

const caseDefs = [
  ["linear_chain", () => linear.map(runCase).find(Boolean) || ""],
  ["alphabetical_tiebreak", () => tiebreak.map(runCase).find(Boolean) || ""],
  ["cycle_returns_empty", () => cycle.map(runCase).find(Boolean) || ""],
  ["diamond_dependencies", () => diamond.map(runCase).find(Boolean) || ""],
  ["stress_3k_edges", () => {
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
