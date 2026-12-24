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

  const link = 'https://ops.example/tenants/01933b6e-0000-7000-8000-000000000001';

  // The whole message by hand: nothing but the link varies, so no tenant, person, or date.
  it('states the daily retries and the 35 days in the failure alert, in both languages', () => {
    expect(renderOperatorEmail('tenant_deletion_failed', link, 0)).toEqual({
      subject: 'A tenant deletion failed - Watheeq operators / فشل حذف بيانات عميل - مشغّلو وثيق',
      text: `The deletion of a tenant's data did not finish. Watheeq retries once a day for 5 days, and promises the customer deletion within 35 days of the end date. Open the tenant:\n${link}\n\n----\n\nلم يكتمل حذف بيانات أحد العملاء. تعيد وثيق المحاولة مرة كل يوم لمدة 5 أيام، وقد وعدنا العميل بالحذف خلال 35 يومًا من تاريخ الانتهاء. افتح صفحة العميل:\n${link}`,
    });
  });

  it('is urgent about a stopped deletion in both languages, with the link and no count of runs', () => {
    expect(renderOperatorEmail('tenant_deletion_stopped', link, 0)).toEqual({
      subject:
        'URGENT: a tenant deletion has stopped - Watheeq operators / عاجل: توقف حذف بيانات عميل - مشغّلو وثيق',
      text: `The deletion of a tenant's data keeps failing, and the automatic retries have stopped. The deadline promised to the customer, 35 days after the end date, has come. Someone must act now. Open the tenant:\n${link}\n\n----\n\nيتكرر فشل حذف بيانات أحد العملاء، وقد توقفت إعادة المحاولة التلقائية. حلّ الموعد الذي وعدنا به العميل، وهو 35 يومًا بعد تاريخ الانتهاء. يلزم التدخل الآن. افتح صفحة العميل:\n${link}`,
    });
  });
});
