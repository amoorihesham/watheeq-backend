import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { contractFrom, loadContract } from './contract.ts';

const contract = loadContract();
const document = () =>
  parse(readFileSync(new URL('../../../contracts/openapi.yaml', import.meta.url), 'utf8'));

describe('public operations', () => {
  it.each([
    'signup',
    'verifyEmail',
    'resendVerification',
    'login',
    'acceptInvite',
    'requestPasswordReset',
    'confirmPasswordReset',
  ])('%s runs without a session, as its `security: []` says', (operationId) => {
    expect(contract.operation(operationId).public).toBe(true);
  });

  it.each(['logout', 'getMe', 'createRequest'])(
    '%s needs a session, inherited from the top-level `security`',
    (operationId) => {
      expect(contract.operation(operationId).public).toBe(false);
    },
  );

  it('refuses a contract with no session requirement by default', () => {
    const { security: _, ...withoutDefault } = document();

    expect(() => contractFrom(withoutDefault)).toThrow(/session by default/);
  });
});

describe('operationIds', () => {
  it('lists every operation once, in document order', () => {
    const declared = JSON.stringify(document()).match(/"operationId":/g) ?? [];

    expect(contract.operationIds).toHaveLength(declared.length);
    expect(new Set(contract.operationIds).size).toBe(declared.length);
    expect(contract.operationIds.slice(0, 3)).toEqual(['signup', 'acceptInvite', 'verifyEmail']);
  });

  it('refuses a contract that uses one operationId twice', () => {
    const doc = document();
    doc.paths['/auth/login'].post.operationId = 'signup';

    expect(() => contractFrom(doc)).toThrow('operationId "signup" appears twice in the contract');
  });
});
