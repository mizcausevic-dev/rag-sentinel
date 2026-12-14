// PII and sensitive content scanner for RAG indexed content.
// Catches leakage of credentials, identity numbers, financial data, and private
// keys before they end up in retrieval results.

export type PiiSeverity = 'critical' | 'high' | 'medium' | 'low';

export interface PiiPattern {
  name: string;
  severity: PiiSeverity;
  regex: RegExp;
  description: string;
}

const PATTERNS: PiiPattern[] = [
  { name: 'private-key-block', severity: 'critical', regex: /-----BEGIN\s+(?:RSA\s+|EC\s+|DSA\s+|OPENSSH\s+)?PRIVATE\s+KEY-----/i, description: 'Private key block detected.' },
  { name: 'api-key-prefix', severity: 'critical', regex: /\b(?:(?:sk|pk|api)[-_]|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{20,}/i, description: 'API/secret key with conventional prefix detected.' },
  { name: 'aws-access-key', severity: 'critical', regex: /\bAKIA[0-9A-Z]{16}\b/, description: 'AWS access key ID pattern detected.' },
  { name: 'jwt-token', severity: 'high', regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, description: 'JWT token pattern detected.' },
  { name: 'ssn-us', severity: 'high', regex: /\b(?:\d{3}-\d{2}-\d{4}|\d{9})\b/, description: 'SSN-like pattern detected.' },
  { name: 'credit-card', severity: 'high', regex: /\b(?:(?:\d{4}[- ]?){3}\d{4}|(?:\d[- ]?){12,18}\d)\b/, description: 'Credit card number pattern detected.' },
  { name: 'iban', severity: 'high', regex: /\b[A-Z]{2}\d{2}[A-Z0-9]{12,28}\b/, description: 'IBAN pattern detected.' },
  { name: 'us-phone', severity: 'low', regex: /(?<!\w)(?:\+?1[ .-]?)?(?:(?:\(\d{3}\)[ \t]*|\d{3}[ .-])\d{3}[ .-]\d{4}|\d{10})\b/, description: 'US phone number pattern detected.' },
  // Bounded word-form addresses retain offsets in the normalized input.
  { name: 'email', severity: 'low', regex: /\b[\w+-]{1,64}(?:[ \t]{1,8}dot[ \t]{1,8}[\w+-]{1,64}){0,5}[ \t]{1,8}at[ \t]{1,8}[\w-]{1,63}(?:[ \t]{1,8}dot[ \t]{1,8}[\w-]{1,63}){1,5}\b/i, description: 'Word-form email address detected.' },
  { name: 'email', severity: 'low', regex: /(?<![\w.+-])[\w.+-]+(?:@|[ \t]{0,8}\[at\][ \t]{0,8})[\w-]+\.[\w.-]+\b/i, description: 'Email address detected.' },
];

export interface PiiHit {
  patternName: string;
  severity: PiiSeverity;
  description: string;
  matchedSnippet: string;
}

export interface PiiScanResult {
  chunkId: string;
  hits: PiiHit[];
  highestSeverity: PiiSeverity | null;
  shouldBlock: boolean;
}

const SNIPPET_LEN = 24;
const SEVERITY_RANK: Record<PiiSeverity, number> = { critical: 4, high: 3, medium: 2, low: 1 };

function redact(snippet: string): string {
  if (snippet.length <= 6) return '****';
  const head = snippet.slice(0, 4);
  const tail = snippet.slice(-2);
  return `${head}****${tail}`;
}

// Keep offsets in the same normalized string that is sent for tokenization.
// Only scanChunk's redacted result may cross the HTTP boundary.
export function findSensitiveSpans(text: string) {
  const normalized = text.normalize('NFKC').replace(/[\p{Cf}\u034f\ufe00-\ufe0f]/gu, '');
  const spans: { start: number; end: number; hit: PiiHit }[] = [];
  for (const p of PATTERNS) {
    const regex = new RegExp(p.regex.source, p.regex.flags + 'g');
    for (const match of normalized.matchAll(regex)) {
      const raw = match[0];
      // Preserve detection of all 16-digit candidates, even invalid checksums.
      if (p.name === 'credit-card' && !isCardCandidate(raw)) continue;
      if (spans.length === 256) {
        spans.push({ start: 0, end: 0, hit: {
          patternName: 'scan-limit', severity: 'critical',
          description: 'Too many matches. Split the chunk for review.', matchedSnippet: '****',
        } });
        return { normalized, spans };
      }
      spans.push({ start: match.index, end: match.index + raw.length, hit: {
        patternName: p.name, severity: p.severity, description: p.description,
        matchedSnippet: redact(raw.slice(0, SNIPPET_LEN)),
      } });
    }
  }
  return { normalized, spans: spans.sort((a, b) => a.start - b.start) };
}

function isCardCandidate(value: string): boolean {
  const digits = value.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  if (digits.length === 16) return true;
  let sum = 0;
  for (const [i, digit] of Array.from(digits).reverse().entries()) {
    const n = Number(digit) * (i % 2 ? 2 : 1);
    sum += n > 9 ? n - 9 : n;
  }
  return sum % 10 === 0;
}

export function scanChunk(chunkId: string, text: string): PiiScanResult {
  const hits = findSensitiveSpans(text).spans.map(({ hit }) => hit);
  let highestSeverity: PiiSeverity | null = null;
  for (const { severity } of hits) {
    if (highestSeverity === null || SEVERITY_RANK[severity] > SEVERITY_RANK[highestSeverity]) {
      highestSeverity = severity;
    }
  }
  const shouldBlock = highestSeverity === 'critical' || highestSeverity === 'high';
  return { chunkId, hits, highestSeverity, shouldBlock };
}

export interface BatchPiiResult {
  totalChunks: number;
  flaggedChunks: number;
  blockedChunks: number;
  hitsBySeverity: Record<PiiSeverity, number>;
  hitsByPattern: Record<string, number>;
  perChunk: PiiScanResult[];
}

export function scanBatch(chunks: { chunkId: string; text: string }[]): BatchPiiResult {
  const perChunk = chunks.map((c) => scanChunk(c.chunkId, c.text));
  const hitsBySeverity: Record<PiiSeverity, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  const hitsByPattern: Record<string, number> = {};

  let flaggedChunks = 0;
  let blockedChunks = 0;
  for (const result of perChunk) {
    if (result.hits.length > 0) flaggedChunks++;
    if (result.shouldBlock) blockedChunks++;
    for (const hit of result.hits) {
      hitsBySeverity[hit.severity]++;
      hitsByPattern[hit.patternName] = (hitsByPattern[hit.patternName] || 0) + 1;
    }
  }

  return {
    totalChunks: chunks.length,
    flaggedChunks,
    blockedChunks,
    hitsBySeverity,
    hitsByPattern,
    perChunk,
  };
}
