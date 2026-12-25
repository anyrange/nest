// What looks like a credential, taken out of a text that is kept or told: an agent's stderr
// (`Stderr.ts`), and what a span holds of a message (`Tracing.ts`).

/** A known token's shape, or the value of a field named for one. */
const SECRETS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
  [
    /\b([A-Za-z0-9_-]*(?:api[_-]?key|token|secret|password|passwd|credential|authorization|cookie)[A-Za-z0-9_-]*)(["']?\s*[:=]\s*["']?)[^\s"',;]+/gi,
    "$1$2[redacted]",
  ],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, "[redacted]"],
  [/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}/g, "[redacted]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{8,}/g, "[redacted]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, "[redacted]"],
  // A long run of letters and digits mixed (base64, hex) is a key more often than words are.
  [/\b(?=[A-Za-z0-9_+-]*\d)(?=[A-Za-z0-9_+-]*[A-Za-z])[A-Za-z0-9_+-]{32,}={0,2}/g, "[redacted]"],
];

/** The text with `[redacted]` in place of what looks like a credential. */
export const redact = (text: string): string => {
  let clean = text;
  for (const [pattern, replacement] of SECRETS) {
    clean = clean.replaceAll(pattern, replacement);
  }
  return clean;
};
