#!/usr/bin/env node
// Tracr — mask secrets saved by versions that predate redaction.
//
//   npm run redact-db              report how many rows would change
//   npm run redact-db -- --apply   rewrite them (cannot be undone)

import db from "../database/db.js";
import { redactFinding, redactSecrets } from "../services/redact.js";

const apply = process.argv.includes("--apply");

// Overwrite old content on disk rather than just unlinking it.
if (apply) db.pragma("secure_delete = ON");

function update(table, row, changes) {
  const changed = Object.keys(changes).filter((c) => changes[c] !== row[c]);
  if (changed.length === 0) return 0;
  if (apply) {
    db.prepare(
      `UPDATE ${table} SET ${changed.map((c) => `${c} = @${c}`).join(", ")} WHERE id = @id`
    ).run({ ...changes, id: row.id });
  }
  return 1;
}

const counts = { findings: 0, code_blocks: 0, finding_history: 0 };

db.transaction(() => {
  for (const row of db.prepare("SELECT * FROM findings").all()) {
    counts.findings += update("findings", row, {
      matched_text: redactFinding({
        ruleId: row.rule_id,
        file: row.file,
        matchedText: row.matched_text ?? "",
      }).matchedText || row.matched_text,
      ai_explanation: redactSecrets(row.ai_explanation),
      ai_why_risky: redactSecrets(row.ai_why_risky),
      ai_fix: redactSecrets(row.ai_fix),
    });
  }
  for (const row of db.prepare("SELECT * FROM code_blocks").all()) {
    counts.code_blocks += update("code_blocks", row, {
      code_snippet: redactSecrets(row.code_snippet, row.file_path ?? ""),
    });
  }
  for (const row of db.prepare("SELECT * FROM finding_history").all()) {
    counts.finding_history += update("finding_history", row, {
      normalized_snippet: redactSecrets(row.normalized_snippet),
    });
  }
})();

if (apply) {
  db.exec("VACUUM");
  db.pragma("wal_checkpoint(TRUNCATE)");
}

console.log(apply ? "Rows redacted:" : "Rows that would be redacted (dry run):", counts);
