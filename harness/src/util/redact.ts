const MASK = '[REDACTED]'

// Each pattern needs a prefix that only a credential carries, so hashes, UUIDs and ordinary words pass through.
const PATTERNS: RegExp[] = [
  // A whole PEM block; when its END line is missing (the text was cut), the key material that follows the header.
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]{0,16000}?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|[A-Za-z0-9+\/=\s:,\\-]*)/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bhf_[A-Za-z0-9]{30,}/g,
  /\bsk-ant-[A-Za-z0-9_-]{20,}/g,
  /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/g,
  /\bsk-[A-Za-z0-9]{32,}/g,
  /(?<![A-Z0-9])AKIA[A-Z0-9]{16}(?![A-Z0-9])/g,
  /\bxox[a-z]-[A-Za-z0-9-]{10,}/g,
]

export function redactSecrets(text: string): string {
  let out = text
  for (const pattern of PATTERNS) out = out.replace(pattern, MASK)
  return out
}
