// Tokenize-before-index primitive. The existing PII scanner finds raw PII in a
// chunk and currently BLOCKS those chunks from being indexed. With a vault in
// the loop, we tokenize matches instead — the chunk text gets rewritten with
// opaque tokens in place of raw PII, and the rewritten chunk is what flows
// into a vector store only after operator review. Heuristic matching can miss
// sensitive data, and this module does not persist or erase the original text.

import { findSensitiveSpans, scanChunk, type PiiHit } from './pii-scanner';
import type { ParsedVaultTarget } from '../vault/decision-card';
import type { SkyyflowVault } from '../vault/types';

export interface VaultedSubstitution {
  /** Pattern name from the PII scanner — 'email', 'us-phone', 'ssn-us', etc. */
  patternName: string;
  /** Token issued by the vault for this PII value. Persists alongside the chunk. */
  token: string;
  /** Decision Card field name this substitution was authorized under. */
  field: string;
}

export interface VaultChunkResult {
  chunkId: string;
  /** Candidate text after detected, authorized PII is tokenized; null when blocked. Requires review before indexing. */
  vaultedText: string | null;
  /** Per-substitution preview data. Persistence and audit controls are not implemented here. */
  substitutions: VaultedSubstitution[];
  /** PII patterns that fired but no field in the Decision Card matched — these still block. */
  unauthorizedHits: PiiHit[];
  /** True when any recognized sensitive value remains and the chunk must not be indexed. */
  shouldBlock: boolean;
}

/** Maps PII scanner pattern names to the canonical Decision Card field names. */
const PATTERN_TO_FIELD: Record<string, string> = {
  email: 'email',
  'us-phone': 'phone',
  'ssn-us': 'ssn',
  'credit-card': 'credit_card',
  iban: 'iban',
  // The next three are credentials, not PII — they should still block, never
  // tokenize. Listed here for completeness; they intentionally do not map.
  // 'private-key-block', 'api-key-prefix', 'aws-access-key', 'jwt-token'
};

function fieldsAuthorized(target: ParsedVaultTarget): Set<string> {
  return new Set(target.fieldsAuthorized);
}

export async function vaultChunk(
  chunkId: string,
  text: string,
  target: ParsedVaultTarget,
  vault: SkyyflowVault
): Promise<VaultChunkResult> {
  const { normalized, spans: detected } = findSensitiveSpans(text);
  const allowed = fieldsAuthorized(target);
  const blocked = (unauthorizedHits: PiiHit[]): VaultChunkResult => ({
    chunkId, vaultedText: null, substitutions: [], unauthorizedHits, shouldBlock: true,
  });
  // Require every detected field grant before combining compact numeric
  // components into one email substitution. Preserve all other overlaps.
  const denied = detected.filter(({ hit }) => !allowed.has(PATTERN_TO_FIELD[hit.patternName]));
  if (denied.length) return blocked(denied.map(({ hit }) => hit));
  const emails = detected.filter(({ hit }) => hit.patternName === 'email');
  const spans = detected.filter(({ hit, start, end }) =>
    !((hit.patternName === 'ssn-us' || hit.patternName === 'us-phone') &&
      /^\d{9,11}$/.test(normalized.slice(start, end)) &&
      emails.some(email => email.start <= start && email.end >= end)));
  const unauthorized = spans.filter(({ start }, i) => i > 0 && start < spans[i - 1].end);
  if (unauthorized.length) return blocked(unauthorized.map(({ hit }) => hit));
  if (!spans.length) {
    return { chunkId, vaultedText: text, substitutions: [], unauthorizedHits: [], shouldBlock: false };
  }

  const requests = spans.map(({ hit, start, end }) => ({
    field: PATTERN_TO_FIELD[hit.patternName], value: normalized.slice(start, end),
  }));
  const tokens = await vault.tokenize(requests);
  if (!Array.isArray(tokens) || tokens.length !== requests.length) {
    throw new Error('Vault returned a different number of tokens than requested.');
  }
  const substitutions: VaultedSubstitution[] = [];
  let cursor = 0;
  let candidate = '';
  for (const [i, { start, end, hit }] of spans.entries()) {
    const { token, field } = tokens[i];
    if (field !== requests[i].field || typeof token !== 'string' || !token.trim() || token.length > 512) {
      throw new Error('Vault returned an invalid token response.');
    }
    const tokenHits = scanChunk(chunkId, token).hits;
    if (tokenHits.length) return blocked(tokenHits);
    candidate += normalized.slice(cursor, start) + token;
    cursor = end;
    substitutions.push({ patternName: hit.patternName, token, field });
  }
  candidate += normalized.slice(cursor);
  const residual = scanChunk(chunkId, candidate);
  if (residual.hits.length) return blocked(residual.hits);
  return { chunkId, vaultedText: candidate, substitutions, unauthorizedHits: [], shouldBlock: false };
}
