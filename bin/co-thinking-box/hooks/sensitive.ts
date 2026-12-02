// Secrets a kept passage must not carry into Engram's history. Pure, so Node can test it.
// It catches secrets with a known shape or a label; it cannot catch a bare password,
// a token with no known prefix, or one split across lines or encoded.

const SHAPES: [string, RegExp][] = [
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['an AWS key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['a GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ['an Anthropic key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['an API key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/],
  ['a Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}|hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,}/],
  ['a Google key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['a Stripe key', /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/],
  ['a token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['a token', /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/],
  ['a password in a link', /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i],
  // A labelled value: api_key = …, token: …, password=…, with letters and digits and no spaces.
  ['a secret', /\b(?:api[_-]?key|secret|token|password|passwd|pwd|access[_-]?key|client[_-]?secret|auth)\b["']?\s*[:=]\s*["']?(?=[^\s"']*\d)(?=[^\s"']*[A-Za-z])[^\s"']{12,}/i],
]

// What kind of secret the text seems to hold, or undefined.
export function secretIn(text: string): string | undefined {
  for (const [kind, shape] of SHAPES) if (shape.test(text)) return kind
  return undefined
}

// The text with every secret replaced, for context the person did not select.
export function withoutSecrets(text: string): string {
  let out = text
  for (const [, shape] of SHAPES) out = out.replace(new RegExp(shape.source, shape.flags.includes('g') ? shape.flags : `${shape.flags}g`), '[secret removed]')
  return out
}
