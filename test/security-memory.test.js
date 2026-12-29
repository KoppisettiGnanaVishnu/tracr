// ==========================================
// Tracr — Security Memory test suite
//
// Tests the pure pieces of provenance + recurrence:
//   - snippet normalization / pattern fingerprinting
//   - AI-assistance detection
//   - Security Memory rendering in comments
//
// Run with: node test/security-memory.test.js
// ==========================================

import { normalizeSnippet, patternHash } from "../services/pattern.js";
import { detectAiAssist, formatOriginLabel } from "../services/provenance.js";
import {
  formatInlineComment,
  formatSummaryComment,
} from "../services/commentFormatter.js";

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

// ==========================================
// SUITE 1: pattern normalization
// ==========================================

console.log("\n══════════════════════════════════════════");
console.log("  Suite 1: pattern normalization");
console.log("══════════════════════════════════════════");

test("Normalizes string literal values", () => {
  const a = normalizeSnippet('const password = "admin123";');
  const b = normalizeSnippet('const password = "hunter2";');
  assertEqual(a, b, "different secrets should share a pattern");
});

test("Normalizes single-quoted and template literals", () => {
  const a = normalizeSnippet("const key = 'sk-abc123';");
  const b = normalizeSnippet("const key = `sk-xyz789`;");
  assertEqual(a, b, "quote style should not affect the pattern");
});

test("Normalizes numeric literals", () => {
  const a = normalizeSnippet("const timeout = 1000;");
  const b = normalizeSnippet("const timeout = 5000;");
  assertEqual(a, b, "numbers should normalize to <num>");
});

test("Strips line and block comments", () => {
  const a = normalizeSnippet('const q = "SELECT * FROM t" + id; // dangerous');
  const b = normalizeSnippet('const q = "SELECT * FROM t" + id;');
  assertEqual(a, b, "comments should be ignored");
});

test("Collapses whitespace", () => {
  const a = normalizeSnippet("const   password   =   'x';");
  const b = normalizeSnippet("const password = 'x';");
  assertEqual(a, b, "whitespace should collapse");
});

test("Keeps different vulnerability shapes distinct", () => {
  const a = normalizeSnippet("eval(userInput)");
  const b = normalizeSnippet("md5(password)");
  assert(a !== b, "different code shapes must not collide");
});

// ==========================================
// SUITE 2: pattern hashing
// ==========================================

console.log("\n══════════════════════════════════════════");
console.log("  Suite 2: pattern hashing");
console.log("══════════════════════════════════════════");

test("Produces a stable hash", () => {
  const a = patternHash("sql-injection", 'const q = "SELECT * FROM u WHERE id=" + id;');
  const b = patternHash("sql-injection", 'const q = "SELECT * FROM u WHERE id=" + id;');
  assertEqual(a.patternHash, b.patternHash, "same input should hash identically");
});

test("Same pattern with different secret hashes identically", () => {
  const a = patternHash("hardcoded-password", 'password = "admin123"');
  const b = patternHash("hardcoded-password", 'password = "hunter2"');
  assertEqual(a.patternHash, b.patternHash, "values should not change the pattern hash");
});

test("Different rules never collide", () => {
  const a = patternHash("sql-injection", "eval(x)");
  const b = patternHash("eval-usage", "eval(x)");
  assert(a.patternHash !== b.patternHash, "rule scope must be part of the hash");
});

test("Hash is a 64-char sha256 hex digest", () => {
  const { patternHash: hash } = patternHash("eval-usage", "eval(x)");
  assert(/^[a-f0-9]{64}$/.test(hash), `unexpected hash: ${hash}`);
});

// ==========================================
// SUITE 3: AI-assistance detection
// ==========================================

console.log("\n══════════════════════════════════════════");
console.log("  Suite 3: AI-assistance detection");
console.log("══════════════════════════════════════════");

test("Detects Copilot co-author trailer", () => {
  const result = detectAiAssist("feat: add login\n\nCo-authored-by: Copilot <copilot@github.com>");
  assert(result.aiAssisted, "should detect Copilot");
  assertEqual(result.aiSource, "GitHub Copilot", "source");
});

test("Detects Cursor co-author trailer", () => {
  const result = detectAiAssist("fix: thing\n\nCo-authored-by: Cursor <cursor@example.com>");
  assert(result.aiAssisted, "should detect Cursor");
  assertEqual(result.aiSource, "Cursor", "source");
});

test("Detects Assisted-by trailer with an agent", () => {
  const result = detectAiAssist("Assisted-by: Claude Code");
  assert(result.aiAssisted, "should detect assisted-by");
  assertEqual(result.aiSource, "Unknown AI agent", "source");
});

test("Does not flag ordinary human commits", () => {
  const result = detectAiAssist("fix: correct typo in README");
  assertEqual(result.aiAssisted, false, "aiAssisted");
  assertEqual(result.aiSource, null, "aiSource");
});

test("formatOriginLabel summarizes origin", () => {
  const label = formatOriginLabel({
    prNumber: 42,
    author: "alice",
    authoredAt: "2026-01-15T10:00:00Z",
  });
  assert(label.includes("PR #42"), "should include PR");
  assert(label.includes("@alice"), "should include author");
  assert(label.includes("2026-01-15"), "should include date");
});

// ==========================================
// SUITE 4: Security Memory rendering
// ==========================================

console.log("\n══════════════════════════════════════════");
console.log("  Suite 4: Security Memory rendering");
console.log("══════════════════════════════════════════");

const baseFinding = {
  ruleId: "sql-injection",
  file: "db.js",
  line: 24,
  matchedText: 'const q = "SELECT * FROM users WHERE id=" + id;',
  severity: "HIGH",
  icon: "🔴",
  title: "Possible SQL Injection",
  message: "SQL injection is dangerous.",
  confidence: 0.8,
  cwe: "CWE-89",
  aiExplanation: null,
  aiFix: null,
};

test("Inline comment renders recurring-issue section", () => {
  const comment = formatInlineComment({
    ...baseFinding,
    recurrence: {
      isRecurrence: true,
      timesSeenBefore: 2,
      reintroducedCount: 1,
      firstSeenAt: "2025-11-01T00:00:00Z",
      firstPrNumber: 7,
      firstAuthor: "bob",
      lastPrNumber: 42,
      lastAuthor: "alice",
    },
  });

  assert(comment.includes("Recurring issue"), "should include recurrence header");
  assert(comment.includes("**2** times before"), "should include prior count");
  assert(comment.includes("PR #42"), "should include last PR");
  assert(comment.includes("reintroduction #2"), "should include reintroduction number");
  assert(comment.includes("PR #7"), "should include first PR");
});

test("Inline comment omits recurrence section when not recurring", () => {
  const comment = formatInlineComment({
    ...baseFinding,
    recurrence: { isRecurrence: false, timesSeenBefore: 0 },
  });
  assert(!comment.includes("Recurring issue"), "should not show recurrence");
});

test("Inline comment renders provenance", () => {
  const comment = formatInlineComment({
    ...baseFinding,
    origin: {
      prNumber: 99,
      author: "carol",
      commitSha: "abcdef1234567890",
      aiAssisted: true,
      aiSource: "GitHub Copilot",
    },
  });

  assert(comment.includes("**Origin:**"), "should include origin label");
  assert(comment.includes("PR #99"), "should include PR number");
  assert(comment.includes("@carol"), "should include author");
  assert(comment.includes("abcdef1"), "should include short commit sha");
  assert(comment.includes("GitHub Copilot"), "should include AI source");
});

test("Summary renders Security Memory metrics", () => {
  const summary = formatSummaryComment({
    repository: "org/repo",
    pullRequest: 10,
    filesScanned: 2,
    findings: [baseFinding],
    riskLevel: "HIGH",
    trustScoreResult: {
      score: 85,
      grade: "B",
      breakdown: {
        penalty: 15,
        high_count: 1,
        medium_count: 0,
        low_count: 0,
        info_count: 0,
        spread_penalty: 0,
      },
    },
    recurrenceSummary: {
      totalPatterns: 12,
      recurringPatterns: 3,
      recurrenceRate: 25,
      totalReintroductions: 4,
    },
  });

  assert(summary.includes("Security Memory"), "should include memory section");
  assert(summary.includes("**12**"), "should include tracked patterns");
  assert(summary.includes("**25%**"), "should include recurrence rate");
  assert(summary.includes("**4**"), "should include reintroductions");
});

test("Summary omits Security Memory block when there is no history", () => {
  const summary = formatSummaryComment({
    repository: "org/repo",
    pullRequest: 11,
    filesScanned: 1,
    findings: [],
    riskLevel: "LOW",
    trustScoreResult: { score: 100, grade: "A", breakdown: null },
    recurrenceSummary: {
      totalPatterns: 0,
      recurringPatterns: 0,
      recurrenceRate: 0,
      totalReintroductions: 0,
    },
  });
  assert(!summary.includes("Security Memory"), "should omit memory section");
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
