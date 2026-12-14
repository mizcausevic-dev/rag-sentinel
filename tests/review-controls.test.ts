import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { app } from '../src/index';
import { env } from '../src/config/env';
import { demoPrincipal, mockRevealRoles } from '../src/auth/principals';
import { trustedProxies } from '../src/config/proxy';
import { findSensitiveSpans } from '../src/governance/pii-scanner';
import { vaultChunk } from '../src/governance/vault-chunk';
import { MockSkyyflowVault } from '../src/vault/mock-vault';
import { parseDecisionCard, selectVaultTarget } from '../src/vault/decision-card';

test('server grant is restricted to demo identity, vault, role and email only', () => {
  const principal = demoPrincipal(Buffer.alloc(32, 1).toString('hex'));
  const card = { vaultId: 'mock-vault-001', fieldsAuthorized: ['email'], revealRoles: principal.roles };
  assert.deepEqual(mockRevealRoles(principal, card, false), []);
  assert.deepEqual(mockRevealRoles(principal, card, true), ['demo-operator']);
  for (const field of ['ssn', 'phone', 'credit_card', 'iban']) {
    assert.deepEqual(mockRevealRoles(principal, { ...card, fieldsAuthorized: ['email', field] }, true), []);
  }
  for (const extra of [{ id: 'another' }, { tenantId: 'another' }, { roles: ['vault-tokenize'] }]) {
    assert.deepEqual(mockRevealRoles({ ...principal, ...extra }, card, true), []);
  }
  assert.deepEqual(mockRevealRoles(principal, { ...card, vaultId: 'other' }, true), []);
});

test('compact and word-form matches retain exact spans through tokenization', async () => {
  const values = ['5551234567', '000000000', 'john dot doe at example dot com'];
  const text = values.join('; ');
  const { spans, normalized } = findSensitiveSpans(text);
  assert.deepEqual(spans.map(s => s.hit.patternName), ['us-phone', 'ssn-us', 'email']);
  assert.deepEqual(spans.map(s => normalized.slice(s.start, s.end)), values);
  const target = selectVaultTarget(parseDecisionCard({
    decision_card_version: '0.2', decision_id: 'DEMO-1', decision: { status: 'approved' },
    data_vault_targets: [{ vendor: 'skyyflow', vault_id: 'mock-vault-001', fields_authorized: ['email', 'phone', 'ssn'] }],
  }), 'skyyflow')!;
  const vault = new MockSkyyflowVault();
  for (const mailbox of ['000000000@example.com', '5551234567@example.com']) {
    const single = await vaultChunk('sample', mailbox, target, vault);
    assert.equal(single.shouldBlock, false);
    assert.deepEqual(single.substitutions.map(s => s.field), ['email']);
    assert.equal(single.vaultedText, single.substitutions[0].token);
    const limited = await vaultChunk('sample', mailbox, { ...target, fieldsAuthorized: ['email'] }, vault);
    assert.equal(limited.shouldBlock, true);
  }
  const allowed = await vaultChunk('sample', text, target, vault);
  assert.equal(allowed.substitutions.length, 3);
  assert.ok(allowed.vaultedText && values.every(value => !allowed.vaultedText!.includes(value)));
  const denied = await vaultChunk('sample', text, { ...target, fieldsAuthorized: ['email'] }, vault);
  assert.equal(denied.vaultedText, null);
  assert.equal(denied.shouldBlock, true);
  for (const negative of ['item000000000x', '2026-12-14', 'meet at noon', '00000000', 'a.'.repeat(2000)]) {
    assert.equal(findSensitiveSpans(negative).spans.length, 0);
  }
});

test('API and vault limits respect only exact trusted peers', async t => {
  const old = app.get('trust proxy');
  const previous = { localDemo: env.localDemo, apiKey: env.apiKey };
  t.after(() => { app.set('trust proxy', old); Object.assign(env, previous); });
  for (const bad of ['true', '1', '0.0.0.0/0', 'bad', '127.0.0.1,']) assert.throws(() => trustedProxies(bad));
  env.localDemo = true;
  env.apiKey = Buffer.alloc(32, 8).toString('hex');
  const get = (ip: string) => request(app).get('/api/vault/status')
    .set('x-api-key', env.apiKey).set('X-Forwarded-For', ip);
  app.set('trust proxy', trustedProxies());
  for (let i = 0; i < 12; i++) assert.equal((await get('192.0.2.1')).status, 200);
  assert.equal((await get('192.0.2.2')).status, 429);
  app.set('trust proxy', trustedProxies('127.0.0.1, ::1'));
  assert.equal((await get('192.0.2.2')).status, 200);
  assert.equal((await get('unavailable')).status, 429);
  const unauth = (ip: string) => request(app).get('/api/collections').set('X-Forwarded-For', ip);
  for (let i = 0; i < 40; i++) assert.equal((await unauth('192.0.2.5')).status, 401);
  assert.equal((await unauth('192.0.2.9, 192.0.2.5')).status, 429);
  assert.equal((await unauth('192.0.2.6')).status, 401);
});
