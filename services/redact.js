// Tracr — Secret redaction
//
// Masks credential values before they are stored, logged, posted to GitHub or
// sent to the AI provider. Best-effort pattern matching: it covers named
// credentials, well-known token formats, URL passwords and private keys, but
// cannot recognise every possible secret.
//
// Replacements never add or remove lines, so finding line numbers stay valid,
// and quotes are kept so redacted source still parses.

export const REDACTED = "[REDACTED]";

const SECRET_NAME =
  "(?:pass(?:word|wd|phrase)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)";

// password = "x" | "password": "x" | token: string = "x" | env.TOKEN || "x"
const NAMED_LITERAL = new RegExp(
  `(${SECRET_NAME}[\\w$-]{0,40}["'\`]?\\]?\\s*` +
    `(?::\\s*[\\w<>|\\[\\] ]{1,40}=(?!=)|:=|=>|[:=!]={0,2}|\\|\\||\\?\\?)\\s*[bru]{0,2})` +
    `(["'\`])((?:\\\\.|(?!\\2)[^\\\\\\n])+)\\2`,
  "gi"
);

// Unquoted values (DB_PASSWORD=x, password: x) only make sense in config files;
// in code the same shape is usually a variable or a type.
const CONFIG_FILE =
  /(?:^|\/)(?:\.env[^/]*|dockerfile[^/]*|[^/]+\.(?:env|ya?ml|properties|ini|toml|conf|cfg))$/i;
const UNQUOTED_CONFIG = new RegExp(
  `(${SECRET_NAME}[\\w.-]{0,40}[ \\t]*[:=][ \\t]*)([^\\s"'\`#][^\\n]*)`,
  "gi"
);

const PRIVATE_KEY_BLOCK =
  /(-----BEGIN [A-Z ]*PRIVATE KEY-----)([\w+/=\s\\:,.-]*?)(-----END [A-Z ]*PRIVATE KEY-----)/g;

const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@"'`]*:)([^\s/@"'`]+)(@)/gi;

const KNOWN_TOKENS = [
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, // AWS access key id
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[\w-]{16,}/g, // GitLab
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/g, // Stripe
  /\bsk-[\w-]{16,}/g, // OpenAI / Anthropic
  /\bAIza[\w-]{30,}/g, // Google
  /\bxox[abeprs]-[\w-]{10,}/g, // Slack
  /\bnpm_[A-Za-z0-9]{30,}/g,
  /\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]*/g, // JWT
];

// Long unbroken quoted values containing letters and digits.
const OPAQUE_LITERAL = /(["'`])([A-Za-z0-9+/_=-]{32,})((?:\\n)?)\1/g;

function redactValue(value) {
  // SQL such as `password = '" + pw + "'`: the "value" is really code, and
  // hiding it would hide the injection from the explanation.
  if (/^["'`]/.test(value)) return value;
  // Query placeholders are not secrets.
  if (/^(?:%s|\?|:\w+|\{\w*\}|\$\d+)$/.test(value)) return value;
  // Keep ${...} expressions, mask the literal text around them.
  return value
    .split(/(\$\{[^}]*\})/)
    .map((part) => (part === "" || part.startsWith("${") ? part : REDACTED))
    .join("");
}

/**
 * Mask secrets in source code or any other text.
 *
 * @param {string|null|undefined} text
 * @param {string} [filename] - enables unquoted matching for config files
 */
export function redactSecrets(text, filename = "") {
  if (typeof text !== "string" || text === "") return text;

  let out = text
    .replace(
      PRIVATE_KEY_BLOCK,
      (_, begin, body, end) => begin + body.replace(/[^\s]+/g, REDACTED) + end
    )
    .replace(
      NAMED_LITERAL,
      (_, prefix, quote, value) => prefix + quote + redactValue(value) + quote
    )
    .replace(URL_PASSWORD, (match, before, password, at) =>
      password.startsWith("${") ? match : before + REDACTED + at
    );

  for (const pattern of KNOWN_TOKENS) out = out.replace(pattern, REDACTED);

  out = out.replace(OPAQUE_LITERAL, (match, quote, value, newline) =>
    /\d/.test(value) && /[a-z]/i.test(value)
      ? quote + REDACTED + newline + quote
      : match
  );

  if (CONFIG_FILE.test(filename)) {
    out = out.replace(UNQUOTED_CONFIG, (_, prefix) => prefix + REDACTED);
  }

  return out;
}

/** Return a copy of a finding whose matched text is safe to store and share. */
export function redactFinding(finding) {
  // These rules match `name = "value"`, so everything after the first quote is
  // the secret, even when the match was cut short by a quote inside it.
  const matchedText = finding.ruleId?.startsWith("hardcoded-")
    ? finding.matchedText.replace(/(["'`])[\s\S]*$/, `$1${REDACTED}$1`)
    : redactSecrets(finding.matchedText, finding.file);

  return { ...finding, matchedText };
}
