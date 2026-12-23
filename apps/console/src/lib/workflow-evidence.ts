// Reject the whole handoff rather than forwarding a misleading redacted
// fragment. Workers still must never put secrets in reports.
const credential =
  /(?:\b(?:github_pat_|gh[pousr]_|xox[baprs]-|sk-(?:proj-)?)[a-z0-9_-]{6,}|\bbearer\s+[\w+./=-]{6,}|-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\b(?:password|api[_-]?key|access[_-]?token)\b["']?\s*[:=]\s*["']?[^\s"']{6,})/iu;
export function safeEvidence(text: string) {
  return !credential.test(text);
}
