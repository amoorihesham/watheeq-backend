import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { loadContract } from '../platform/contract/contract.ts';
import { inputValidatorOptions } from '../platform/contract/register-operation.ts';
import { parseOperatorInput } from './operator-input.ts';

describe('parseOperatorInput', () => {
  it('lowercases the email and keeps the name', () => {
    expect(parseOperatorInput({ email: 'Amr@Watheeq.SA', name: 'Amr' })).toEqual({
      ok: true,
      email: 'amr@watheeq.sa',
      name: 'Amr',
    });
  });

  it('agrees with the validation Fastify applies to the contract schema', async () => {
    const operation = loadContract('operator').operation('inviteOperator');
    const app = Fastify({ ajv: inputValidatorOptions });
    app.post('/', { schema: { body: operation.input.body } }, async () => ({}));
    const emails = [
      'a@b.sa',
      'a@b',
      'a b@c.sa',
      '@c.sa',
      'a@c..sa',
      `${'x'.repeat(250)}@b.sa`,
      'ø@b.sa',
    ];
    const names = ['Amr', '', 'A\nB', 'x'.repeat(201), 'مها', 'a\u202eb'];
    for (const email of emails) {
      for (const name of names) {
        const response = await app.inject({
          method: 'POST',
          url: '/',
          payload: { email, name, role: 'owner' },
        });
        expect(parseOperatorInput({ email, name }).ok, `${email} / ${name}`).toBe(
          response.statusCode === 200,
        );
      }
    }
    await app.close();
  });
});
