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

describe('the operator contract', () => {
  const operator = loadContract('operator');

  it('loads contracts/operator.yaml, apart from the tenant contract', () => {
    expect(operator.operationIds).toContain('operatorLogin');
    expect(operator.operationIds).not.toContain('login');
    expect(contract.operationIds).not.toContain('operatorLogin');
  });

  it('reads the same marks: sign-in is public, the operator list needs a session, and an operation is planned only when marked', () => {
    expect(operator.operation('operatorLogin').public).toBe(true);
    expect(operator.operation('listOperators').public).toBe(false);
    expect(operator.operation('listOperators').planned).toBe(false);

    const doc = parse(
      readFileSync(new URL('../../../contracts/operator.yaml', import.meta.url), 'utf8'),
    );
    doc.paths['/operators'].get['x-status'] = 'planned';
    const marked = contractFrom(doc);

    expect(marked.operation('listOperators').planned).toBe(true);
    expect(marked.operation('inviteOperator').planned).toBe(false);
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

describe('x-status', () => {
  it('marks an operation planned only when it says `x-status: planned`', () => {
    const doc = document();
    doc.paths['/auth/login'].post['x-status'] = 'planned';

    const marked = contractFrom(doc);

    expect(marked.operation('login').planned).toBe(true);
    expect(marked.operation('logout').planned).toBe(false);
  });

  it('refuses any other value, so a typo cannot quietly mark an operation built', () => {
    const doc = document();
    doc.paths['/auth/login'].post['x-status'] = 'live';

    expect(() => contractFrom(doc)).toThrow(
      'login has x-status "live"; the only value is "planned"',
    );
  });
});

describe('x-when-read-only', () => {
  it('marks the operations that answer in a suspended or read-only tenant, and no other', () => {
    expect(
      contract.operationIds.filter((id) => contract.operation(id).allowedWhenReadOnly),
    ).toEqual([
      'verifyEmail',
      'resendVerification',
      'login',
      'logout',
      'requestPasswordReset',
      'confirmPasswordReset',
    ]);
  });

  it('refuses any other value, so a typo cannot quietly leave an operation refused or allowed', () => {
    const doc = document();
    doc.paths['/auth/login'].post['x-when-read-only'] = 'yes';

    expect(() => contractFrom(doc)).toThrow(
      'login has x-when-read-only "yes"; the only value is "allowed"',
    );
  });
});
