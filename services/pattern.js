// Tracr — Pattern Fingerprinting (Security Memory)
//
// Converts a raw finding into a stable, repo-wide fingerprint so the same
// *kind* of dangerous line can be recognised across PRs, files and time.
//
// Normalization is deliberately aggressive: string literal values and numbers
// are replaced with placeholders, so `password = "admin123"` and
// `password = "hunter2"` are treated as the same recurring pattern. That is
// the difference between "another hardcoded password" and "this team keeps
// committing hardcoded passwords".

import crypto from "crypto";

/**
 * Normalize a code snippet into a comparable pattern.
 *
 * - strips line and block comments
 * - replaces string/template literal *contents* with placeholders
 * - replaces numeric literals with placeholders
 * - collapses whitespace and lowercases
 *
 * @param {string} text
 * @returns {string}
 */
export function normalizeSnippet(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/\/\/[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/`(?:[^`\\]|\\.)*`/g, "<str>")
    .replace(/"(?:[^"\\]|\\.)*"/g, "<str>")
    .replace(/'(?:[^'\\]|\\.)*'/g, "<str>")
    .replace(/\b\d+(?:\.\d+)?\b/g, "<num>")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Build a stable fingerprint for a finding.
 *
 * The hash is scoped by rule so two different vulnerability classes never
 * collide, even if their snippets normalize identically.
 *
 * @param {string} ruleId
 * @param {string} matchedText
 * @returns {{ patternHash: string, normalizedSnippet: string }}
 */
export function patternHash(ruleId, matchedText) {
  const normalizedSnippet = normalizeSnippet(matchedText);
  const patternHash = crypto
    .createHash("sha256")
    .update(`${ruleId}::${normalizedSnippet}`)
    .digest("hex");

  return { patternHash, normalizedSnippet };
}
