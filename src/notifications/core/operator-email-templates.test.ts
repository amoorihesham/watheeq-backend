import { describe, expect, it } from 'vitest';
import { OPERATOR_LINK_LIFETIME_MS } from '../../operators/core/link-lifetime.ts';
import { renderOperatorEmail } from './operator-email-templates.ts';

describe('renderOperatorEmail', () => {
  it('states the invite link lifetime it is given, in both languages', () => {
    const { text } = renderOperatorEmail(
      'operator_invited',
      'https://x/enrol',
      OPERATOR_LINK_LIFETIME_MS.enrol,
    );
    expect(OPERATOR_LINK_LIFETIME_MS.enrol).toBe(7 * 24 * 3_600_000);
    expect(text).toContain('expires in 7 days');
    expect(text).toContain('بعد 7 أيام');
  });

  it('states the relink link lifetime it is given, in both languages', () => {
    const { text } = renderOperatorEmail(
      'operator_relink',
      'https://x/relink',
      OPERATOR_LINK_LIFETIME_MS.relink,
    );
    expect(text).toContain('expires in 24 hours');
    expect(text).toContain('بعد 24 ساعة');
  });

  it('follows the lifetime, so a changed constant changes the text', () => {
    const { text } = renderOperatorEmail('operator_relink', 'https://x', 2 * 24 * 3_600_000);
    expect(text).toContain('expires in 2 days');
    expect(text).toContain('يومان');
  });
});
