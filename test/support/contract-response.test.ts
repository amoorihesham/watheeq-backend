import { describe, expect, it } from 'vitest';
import { assertMatchesContract } from './contract-response.ts';

const problemJson = { 'content-type': 'application/problem+json; charset=utf-8' };
const validProblem = {
  type: 'about:blank',
  title: 'Unprocessable Entity',
  status: 422,
  detail: null,
  code: 'validation_failed',
  errors: [{ field: 'email', code: 'invalid_format' }],
};
function respond(body: unknown, statusCode = 422, headers: Record<string, unknown> = problemJson) {
  return { statusCode, headers, body: JSON.stringify(body) };
}

describe('assertMatchesContract', () => {
  it('accepts a response that matches its operation exactly', () => {
    expect(() => assertMatchesContract('signup', respond(validProblem))).not.toThrow();
    expect(() =>
      assertMatchesContract('signup', { statusCode: 202, headers: {}, body: '' }),
    ).not.toThrow();
  });

  it('fails on a missing key, even one whose value would be null', () => {
    const { detail: _detail, ...withoutDetail } = validProblem;

    expect(() => assertMatchesContract('signup', respond(withoutDetail))).toThrow(
      /must have required property 'detail'/,
    );
  });

  it('fails on an extra key, at the top and nested', () => {
    const top = { ...validProblem, message: 'Invalid email' };
    const nested = { ...validProblem, errors: [{ field: 'email', code: 'required', hint: 'x' }] };

    expect(() => assertMatchesContract('signup', respond(top))).toThrow(
      /"additionalProperty":"message"/,
    );
    expect(() => assertMatchesContract('signup', respond(nested))).toThrow(
      /\/errors\/0 must NOT have additional properties.*"hint"/,
    );
  });

  it('fails on a field code outside the contract list', () => {
    const invented = { ...validProblem, errors: [{ field: 'email', code: 'email_taken' }] };

    expect(() => assertMatchesContract('signup', respond(invented))).toThrow(/allowedValues/);
  });

  it('fails on a status or media type the operation does not declare', () => {
    expect(() => assertMatchesContract('signup', respond(validProblem, 404))).toThrow(
      'signup: status 404 is not in the contract',
    );
    expect(() =>
      assertMatchesContract('signup', respond(validProblem, 422, { 'content-type': 'text/plain' })),
    ).toThrow(/content-type "text\/plain"/);
    expect(() =>
      assertMatchesContract('signup', { statusCode: 202, headers: {}, body: '{}' }),
    ).toThrow('expected no body');
  });

  it('checks responses that merge allOf parts, such as RequestDetail', () => {
    // A RequestDetail missing everything but one key from each allOf part names keys from both parts.
    const res = respond({ id: '01933b6e-0000-7000-8000-00000000a001', definitionVersion: 1 }, 200, {
      'content-type': 'application/json',
    });

    expect(() => assertMatchesContract('getRequest', res)).toThrow(
      /required property 'reference'[\s\S]*required property 'allowedActions'/,
    );
  });
});
