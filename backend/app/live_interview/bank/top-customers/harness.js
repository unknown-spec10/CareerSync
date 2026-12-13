/**
 * Top Customers by Revenue test harness (JavaScript).
 *
 * Semantics under test:
 * - total per customer = sum(quantity * unit price) over their rows
 * - an order for an item with no price row is dropped; a customer seen only
 *   in dropped rows never appears
 * - sort by total descending, ties alphabetically; k caps the list
 *
 * The candidate's file (solution.js) must export topCustomers (module.exports).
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
const CASE_IDS = ["basic_join", "ties_alpha", "unknown_items_dropped", "empty_input"];

const basic = {
  orders: [["ann", "apple", 2], ["bob", "apple", 1], ["ann", "pear", 1]],
  prices: { apple: 10, pear: 5 },
  k: 2,
  expected: [["ann", 25], ["bob", 10]],
};
const ties = {
  orders: [["b", "x", 1], ["a", "x", 1]],
  prices: { x: 5 },
  k: 2,
  expected: [["a", 5], ["b", 5]],
};
const unknown = {
  orders: [["ann", "apple", 1], ["ann", "ghost", 3], ["zed", "ghost", 9]],
  prices: { apple: 7 },
  k: 5,
  expected: [["ann", 7]], // zed appears only in dropped rows
};
const empty = { orders: [], prices: {}, k: 3, expected: [] };

const results = { passed: 0, failed: 0, cases: [] };

function finish() {
  writeFileSync(resultPath, stringify(results));
  hardExit(0);
}

let topCustomers;
try {
  topCustomers = require(solutionPath);
} catch (e) {
  for (const name of CASE_IDS) {
    results.failed += 1;
    results.cases.push({ name, passed: false, error: "solution.js does not export a usable topCustomers" });
  }
  finish();
}

function runCase({ orders, prices, k, expected }) {
  const got = topCustomers(orders.map((o) => [...o]), { ...prices }, k);
  if (!Array.isArray(got)) return `topCustomers returned ${got}, expected an array of [customer, total] pairs`;
  const normalized = got.map((pair) => {
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    return [String(pair[0]), Number(pair[1])];
  });
  if (normalized.some((pair) => pair === null || Number.isNaN(pair[1]))) {
    return `topCustomers returned ${stringify(got)}, expected [customer, total] pairs`;
  }
  const gotJson = stringify(normalized);
  const expectedJson = stringify(expected);
  if (gotJson !== expectedJson) return `topCustomers returned ${gotJson}, expected ${expectedJson}`;
  return "";
}

const caseDefs = [
  ["basic_join", () => {
    let error = runCase(basic);
    if (error) return error;
    // k larger than the customer count returns all of them.
    return runCase({ ...basic, k: 5 });
  }],
  ["ties_alpha", () => runCase(ties)],
  ["unknown_items_dropped", () => runCase(unknown)],
  ["empty_input", () => runCase(empty)],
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
