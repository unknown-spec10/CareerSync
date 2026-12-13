/**
 * Bracket Sequence Validation test harness (JavaScript).
 *
 * Semantics under test:
 * - only (), [], {} matter; every other character is ignored
 * - same-type closing, properly nested
 *
 * The candidate's file (solution.js) must export isBalanced (module.exports).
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
const CASE_IDS = ["mixed_nested", "wrong_closing_order", "unmatched_brackets", "ignores_other_chars"];

const mixedNested = [
  ["{[()()]}", true],
  ["a(b[c]d)e", true],
];
const wrongOrder = [
  ["([)]", false],
  ["{[}]", false],
  ["{(})", false],
];
const unmatched = [
  [")", false],
  ["(((", false],
  ["}", false],
  ["([{]}", false],
];
const ignoresOther = [
  ["no brackets here", true],
  ["", true],
  ["()[]{}", true],
  ["x)y(", false],
];

const results = { passed: 0, failed: 0, cases: [] };

function finish() {
  writeFileSync(resultPath, stringify(results));
  hardExit(0);
}

let isBalanced;
try {
  isBalanced = require(solutionPath);
} catch (e) {
  for (const name of CASE_IDS) {
    results.failed += 1;
    results.cases.push({ name, passed: false, error: "solution.js does not export a usable isBalanced" });
  }
  finish();
}

function runCalls(calls) {
  for (const [text, expected] of calls) {
    const got = !!isBalanced(text);
    if (got !== expected) return `isBalanced(${stringify(text)}) returned ${got}, expected ${expected}`;
  }
  return "";
}

const caseDefs = [
  ["mixed_nested", () => runCalls(mixedNested)],
  ["wrong_closing_order", () => runCalls(wrongOrder)],
  ["unmatched_brackets", () => runCalls(unmatched)],
  ["ignores_other_chars", () => runCalls(ignoresOther)],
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
