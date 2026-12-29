// ==========================================
// Tracr — Backfill planner test suite
//
// Tests the pure PR-selection logic used to seed Security Memory. No GitHub
// credentials or database required.
//
// Run with: node test/backfill.test.js
// ==========================================

import {
  selectBackfillCandidates,
  DEFAULT_MAX_PRS,
  MAX_PRS_LIMIT,
} from "../services/backfillPlan.js";

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ❌ ${name}`);
    console.log(`     → ${err.message}`);
    failed++;
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message || "Assertion failed");
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected "${expected}", got "${actual}"`);
  }
}

function pr(number, mergedAt) {
  return { number, merged_at: mergedAt };
}

// ==========================================
// SUITE 1: candidate selection
// ==========================================

console.log("\n══════════════════════════════════════════");
console.log("  Suite 1: candidate selection");
console.log("══════════════════════════════════════════");

const mixed = [
  pr(1, "2025-01-01T00:00:00Z"),
  pr(2, null), // closed but never merged
  pr(3, "2025-03-01T00:00:00Z"),
  pr(4, "2025-02-01T00:00:00Z"),
  { number: 5, merged_at: undefined },
];

test("Filters out unmerged PRs", () => {
  const out = selectBackfillCandidates(mixed, 10);
  assert(!out.some((p) => p.number === 2), "unmerged PR 2 should be excluded");
  assert(!out.some((p) => p.number === 5), "missing merged_at should be excluded");
});

test("Picks the most recent merged PRs", () => {
  const out = selectBackfillCandidates(mixed, 2);
  const numbers = out.map((p) => p.number).join(",");
  assertEqual(numbers, "4,3", "should keep the two most recent merges");
});

test("Returns selected PRs oldest-first", () => {
  const out = selectBackfillCandidates(mixed, 3);
  const numbers = out.map((p) => p.number);
  assertEqual(numbers.join(","), "1,4,3", "should replay oldest → newest");
});

test("Respects maxPrs", () => {
  const out = selectBackfillCandidates(mixed, 1);
  assertEqual(out.length, 1, "length");
  assertEqual(out[0].number, 3, "should keep the most recent merge");
});

test("Handles empty and undefined input", () => {
  assertEqual(selectBackfillCandidates().length, 0, "undefined input");
  assertEqual(selectBackfillCandidates([]).length, 0, "empty input");
  assertEqual(selectBackfillCandidates(null).length, 0, "null input");
});

test("Does not mutate the input array", () => {
  const input = [
    pr(1, "2025-01-01T00:00:00Z"),
    pr(2, "2025-02-01T00:00:00Z"),
  ];
  const before = input.map((p) => p.number).join(",");
  selectBackfillCandidates(input, 10);
  const after = input.map((p) => p.number).join(",");
  assertEqual(after, before, "input order should be unchanged");
});

// ==========================================
// SUITE 2: bounds
// ==========================================

console.log("\n══════════════════════════════════════════");
console.log("  Suite 2: bounds");
console.log("══════════════════════════════════════════");

test("Clamps maxPrs to the hard limit", () => {
  const many = Array.from({ length: 150 }, (_, i) =>
    pr(i + 1, `2025-${String((i % 12) + 1).padStart(2, "0")}-01T00:00:00Z`)
  );
  const out = selectBackfillCandidates(many, 500);
  assertEqual(out.length, MAX_PRS_LIMIT, "should clamp to MAX_PRS_LIMIT");
});

test("Falls back to the default for invalid maxPrs", () => {
  const many = Array.from({ length: 30 }, (_, i) =>
    pr(i + 1, new Date(2025, 0, i + 1).toISOString())
  );
  const out = selectBackfillCandidates(many, "not-a-number");
  assertEqual(out.length, DEFAULT_MAX_PRS, "should use DEFAULT_MAX_PRS");
});

test("Treats zero and negative maxPrs as default", () => {
  const many = Array.from({ length: 30 }, (_, i) =>
    pr(i + 1, new Date(2025, 0, i + 1).toISOString())
  );
  assertEqual(
    selectBackfillCandidates(many, 0).length,
    DEFAULT_MAX_PRS,
    "zero should fall back"
  );
  assertEqual(
    selectBackfillCandidates(many, -10).length,
    DEFAULT_MAX_PRS,
    "negative should fall back"
  );
});

// ==========================================
// RESULTS
// ==========================================

console.log("\n══════════════════════════════════════════");
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log("══════════════════════════════════════════\n");

if (failed > 0) {
  console.log("❌ Some tests failed. Fix issues before committing.\n");
  process.exit(1);
} else {
  console.log("✅ All tests passed! Safe to commit.\n");
  process.exit(0);
}
