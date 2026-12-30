# Watheeq - Operator Side Requirements

Companion to [prd.md](prd.md), which covers everything inside a tenant.
Status: agreed 2026-12-15.

## 1. Summary
Watheeq staff (operators) run every customer account from signing to deletion, through their own sign-in, separate from any tenant.
They create tenants, follow setup, support customers, produce the per-day seat numbers that billing needs, and end, export, and delete tenants.
They never read a customer's legal work, and every operator action leaves a record no one can edit.

## 2. Users and their jobs

| User | Who they are | Their job on the operator side |
|---|---|---|
| Operator | A Watheeq staff member with an operator account. Never a user of any tenant. | Run customer accounts within the powers of their operator role. |
| Owner operator | An operator with the Owner role. | Everything, including operator accounts, ending subscriptions, and recovering a tenant's Tenant-Admin. |
| Support operator | An operator with the Support role. | Answer customers: find people, check a tenant's health, resend invites, retry failed emails. |
| Billing operator | An operator with the Billing role. | Keep contract records, read seat reports, suspend and resume tenants over payment. |
| Watheeq accountant | Uses the seat report, not the operator side itself. | Issue invoices in an accounting tool that meets ZATCA's e-invoicing rules. |
| Customer contact | The person named in the contract record, usually the GC. | Receive renewal notices, the export, and the deletion certificate. |

Operator roles are fixed in this version (decision D6).
One operator holds exactly one role.

## 3. User journeys

### O1. Operator access
1. An Owner operator creates an account for a new operator and gives it a role; the very first Owner is created by a script.
2. The new operator sets a password and links an authenticator app.
3. Every sign-in asks for the password and a code from the app.
4. An operator who loses their phone asks an Owner to reset their second factor.
5. When an operator leaves, an Owner deactivates their account and their access ends at once.

### O2. Onboard a customer
1. The customer signs; an operator records the contract: plan, start date, prices, committed seats for an annual plan, and customer contacts.
2. The operator creates the tenant with its name and the customer's Tenant-Admin, and optionally its first email domain.
3. The Tenant-Admin receives an invite; the operator can resend it or correct the address while it is unaccepted.
4. The operator follows setup until the tenant is ready (one email domain and one GC, FR-1.10 in prd.md).

### O3. Bill a customer
1. Every day, the system counts who held a seat in each tenant.
2. After each month, the operator opens the seat report: seat-days, committed seats, overage, and the amount for each tenant.
3. The accountant copies the amounts into the invoicing tool.
4. Before an annual contract ends, the operator is alerted, renews it, or lets it end.

### O4. Support a customer
1. A person reports "I can't log in"; the operator finds them by email and sees their tenant, status, and whether they are locked out or unverified.
2. A GC reports a problem; the operator checks the tenant's health card and, if needed, asks for a screen-share.
3. The operator sees emails that failed to send and sends them again.
4. A tenant's only Tenant-Admin has left; on a signed request from the customer's GC, the operator invites a new Tenant-Admin.

### O5. Suspend and resume
1. The customer has not paid; an operator suspends the tenant.
2. The tenant becomes read-only, and its days are not billed.
3. When the customer pays, the operator resumes the tenant and everything works again.

### O6. End a customer
1. The customer does not renew; an operator sets the end date.
2. From the end date, which is day 1, the tenant is read-only for 30 days, and its export is available from the first day.
3. On day 31 the system deletes the tenant; a failed run is retried once a day, at most 5 times.
4. The customer contact receives a deletion certificate.

## 4. Functional requirements

### 4.1 Rules that apply everywhere

**FR-O0.1.** The system must keep operator accounts separate from tenant accounts: no operator is a user of any tenant, and no tenant user can sign in as an operator.
*Check:* an operator's email and password are refused by tenant sign-in, and a tenant user's are refused by operator sign-in.

**FR-O0.2.** The system must never show an operator the content of a request: subject, description, messages, internal notes, attachments, or file names (decision D2).
*Check:* no operator response contains any of these, for any tenant.

**FR-O0.3.** The system must record every operator action, including every look-up of a person, with the operator, the time, the tenant, and the action.
*Check:* each action in this document appears in the operator record of changes.

**FR-O0.4.** The system must also record, in the tenant's own record of changes, every operator action that changes the tenant: creation, a Tenant-Admin invite, suspension, resumption, end, and cancelling an end.
*Check:* the tenant's GC sees each such action in the tenant's record of changes, shown as done by Watheeq.

**FR-O0.5.** The system must refuse every operator action that the operator's role does not allow, per the table in FR-O1.6.
*Check:* each action is refused for every role the table does not grant it to.

### 4.2 O1. Operator access

**FR-O1.1.** The system must let an Owner create an operator account with an email and a role, and must create the first Owner only through a script run on the server.
*Check:* a new account receives an invite; no sign-up path exists.

**FR-O1.2.** The system must require a password and a code from an authenticator app at every operator sign-in.
*Check:* a correct password without a valid code is refused.

**FR-O1.3.** The system must let an Owner reset another operator's second factor, after which that operator links a new one only through an emailed link, valid 24 hours, that also asks for their password.
*Check:* the old app's codes are refused after the reset, and the password alone opens no session.

**FR-O1.4.** The system must let an Owner deactivate an operator, ending their sessions at once.
*Check:* the deactivated operator's next action is refused.

**FR-O1.5.** The system must refuse to deactivate the last active Owner, or to change their role.
*Check:* both are refused while only one active Owner exists.

**FR-O1.6.** The system must grant operator roles these powers:

| Action | Owner | Support | Billing |
|---|---|---|---|
| Manage operator accounts and roles | yes | no | no |
| Create a tenant, resend or correct the first invite | yes | yes | no |
| Read tenants, setup progress, health cards | yes | yes | yes |
| Find a person by email | yes | yes | no |
| Read and retry failed emails | yes | yes | no |
| Invite a new Tenant-Admin (recovery) | yes | no | no |
| Manage contract records, read seat reports | yes | no | yes |
| Suspend and resume a tenant | yes | no | yes |
| Set or cancel an end date | yes | no | no |
| Read the operator record of changes | yes | no | no |

*Check:* each cell is covered by a test, as an allowed or refused action.

### 4.3 O2. Onboard a customer

**FR-O2.1.** The system must let an operator create a tenant with its name and the email of its first Tenant-Admin, starting it with the default calendar (FR-1.2) and the default deadlines (FR-1.4).
*Check:* a new tenant shows exactly those defaults and has one invited Tenant-Admin.

**FR-O2.2.** The system must let the operator add the tenant's first email domain while creating it, applying the same refusals as FR-1.1, including public email providers.
*Check:* `gmail.com` is refused; `acme.sa` is registered and visible to the tenant's IT-Admin.

**FR-O2.3.** The system must let an operator resend the first Tenant-Admin invite, or change its address, until it is accepted.
*Check:* after a change, the old link fails and the new address receives a working one.

**FR-O2.4.** The system must show each tenant's state: setting up, ready, suspended, read-only after end, or deleted, with the days since creation for a tenant still setting up.
*Check:* a tenant without a GC shows as setting up with its age; adding a GC and a domain shows it as ready.

**FR-O2.5.** The system must let an operator change a tenant's name.
*Check:* the tenant's users see the new name.

### 4.4 O3. Bill a customer

**FR-O3.1.** The system must keep a contract record per tenant: plan (monthly or annual), start date, seat price for the plan, committed seats for an annual plan, and one or more customer contacts.
*Check:* a tenant cannot leave the setting-up state without a contract record.

**FR-O3.2.** The system must count a user as one seat on a day when, at any moment of that day in Riyadh time, their account is active and they hold any role other than requester and Tenant-Admin, however many roles they hold.
*Check:* a requester who is also a handler is one seat; a requester and Tenant-Admin with no other role is none; an IT-Admin is one; a handler deactivated on 10 March is a seat through 10 March and not on 11 March.

**FR-O3.3.** The system must count no seats for a day the tenant spends suspended or read-only after its end.
*Check:* a tenant suspended for 5 days shows 0 seat-days on those days.

**FR-O3.4.** The system must price a monthly plan per day: each seat-day costs the monthly seat price divided by the number of days in that calendar month.
*Check:* 6 seats all of March and 2 more from 20 March, at 300 SAR a month, give 2,032.26 SAR.

**FR-O3.5.** The system must price an annual plan as committed seats times the annual seat price for the contract year, paid in full at its start, plus, for every day with more seats than committed, each extra seat at the annual seat price divided by the number of days in that contract year, on that calendar month's report (decision D10).
*Check:* 6 committed seats at 3,000 SAR, with 8 seats from 20 March to 30 June 2027, give 18,000 SAR at the start and 1,693.15 SAR of overage across March to June; a month with 4 seats gives 0.

**FR-O3.6.** The system must produce, for each closed calendar month and each tenant, a seat report with seat-days per day, committed seats, overage seat-days, and the amount, in SAR to two decimals.
*Check:* the report for March is available on 1 April and matches FR-O3.4 or FR-O3.5 to the halala.

**FR-O3.7.** The system must alert operators 60 and 30 days before an annual contract year ends, and let an operator renew it for another year with new prices and committed seats.
*Check:* both alerts fire once; after renewal, the next year's report uses the new values.

**FR-O3.8.** The system must keep a tenant's past seat reports unchanged when its contract record changes.
*Check:* a price changed in May does not change the March report.

### 4.5 O4. Support a customer

**FR-O4.1.** The system must let an operator find a person by their exact email, across all tenants, and show their tenant, roles, status, whether the email is verified, and whether login is locked and until when.
*Check:* a locked-out handler shows the lock's end time; a partial email finds nobody.

**FR-O4.2.** The system must show a health card per tenant: users by role and status, request counts by state (open, overdue, paused, closed), the time of the last sign-in by any user, and the number of failed emails.
*Check:* the card's counts equal those of the tenant's GC oversight view, and the card contains no request content.

**FR-O4.3.** The system must list a tenant's emails that failed after every retry, with their kind, recipient, and time, and let an operator send one again.
*Check:* a retried email is delivered, and the retry is in the operator record of changes.

**FR-O4.4.** The system must let an Owner invite a new Tenant-Admin into a tenant, only with the reference of a written request from the tenant's GC (decision D7).
*Check:* the invite is refused without a reference; the reference appears in both records of changes; the operator cannot grant any other role.

### 4.6 O5. Suspend and resume

**FR-O5.1.** The system must let an operator suspend a tenant, after which its users can sign in, read, and download, but every action that creates or changes something is refused with a message that the account is suspended.
*Check:* a requester can open their request but cannot submit a new one.

**FR-O5.2.** The system must send no escalation alerts and no emails, other than account emails such as password reset, for a tenant that is suspended or read-only after its end.
*Check:* a request crossing 70% during a suspension alerts no one.

**FR-O5.3.** The system must let an operator resume a suspended tenant, after which everything works as before.
*Check:* the requester from FR-O5.1 can submit again.

### 4.7 O6. End a customer

**FR-O6.1.** The system must let an Owner set a tenant's end date, today or later, and cancel it before deletion starts.
When an end is cancelled, the system must delete its stored export at once.
If the file store fails, the cancel still succeeds, and the system retries until the file is gone.
*Check:* a cancelled end returns the tenant to ready, with nothing lost; after a cancel, no export file of that end is left.

**FR-O6.2.** The system must make the tenant read-only, as in FR-O5.1, for exactly 30 days, counting the end date as day 1 (decision D4b).
*Check:* on day 30 users can still read; on day 31 nobody can sign in.

**FR-O6.3.** The system must let the GC download the tenant's complete export, with every request, thread, attachment, and the record of changes (FR-8.12b), from the first read-only day through day 30, the last one.
*Check:* the export of a seeded tenant contains every request with its full history.

**FR-O6.4.** The system must notify the customer contacts on the end date that the export is ready and when deletion will happen, and again 7 days before deletion.
*Check:* both emails are sent once and contain no request content (NFR-2 of prd.md).

**FR-O6.5.** The system must delete every piece of the tenant's live data, including stored files and records of changes, from day 31 without an operator step, retry a failed run once a day at most 5 times, on days 32 to 36, and alert every Owner within 1 hour of the first failed run.
When the fifth retry fails, the system must stop retrying and send every Owner an urgent email.
*Check:* after the run, no row and no file of the tenant exists beyond what FR-O6.6 keeps; a forced failure alerts every Owner within 1 hour; a run that keeps failing is retried 5 times, then stops and sends the urgent email.

**FR-O6.6.** The system must keep, after deletion, only the tenant's contract record, its seat reports, the operator record of changes with the tenant's name and domain, and the record of each deletion attempt, with no tenant content in any of them.
The system must issue the customer contacts a deletion certificate stating the deletion date and the date the last backup holding the tenant expires, at most 25 days later (decision D11).
*Check:* the certificate's dates match the deletion run and the backup schedule.

## 5. Non-functional requirements

**NFR-O1. Operator sign-in protection.**
Every operator sign-in needs a second factor, and operator sessions end sooner when idle than tenant sessions.
*Reason:* one operator account reaches every customer, so one stolen password must never be enough.
*Check:* the exact idle limit is set in design; tests confirm a session past it is refused.

**NFR-O2. No legal content for Watheeq.**
No operator path may read request content (FR-O0.2).
*Reason:* buyers' IT security review asks who at the vendor can read their legal matters, and "no one" is the answer that passes.
*Check:* an automated test walks every operator operation against a seeded tenant and finds no request content in any response.

**NFR-O3. Tamper-proof operator record.**
No operator, of any role, can change or delete an entry in the operator record of changes.
*Reason:* when a customer asks what Watheeq did in their account, the record is the answer, and it must hold even against our own staff.
*Check:* every attempt to change or remove an entry is refused.

**NFR-O4. Deletion is never late.**
A tenant's live data is gone within 35 days of its end date, so by the end of day 36, where the end date is day 1.
Backups holding it expire within 25 days after that, so within 60 days of the end date at the latest (decision D11).
*Reason:* both dates are in the customer contract and in what PDPL expects of Watheeq as processor.
*Check:* a test with a pinned clock deletes on day 31, retries on days 32 to 36, alerts on the first failure, and stops with an urgent email when the fifth retry fails; the backup schedule keeps no backup longer than 25 days.

**NFR-O5. Billing numbers are exact.**
Seat-days are exact to the day and amounts exact to the halala, with rounding only on the final amount of each line.
*Reason:* every disputed invoice costs more trust than its amount.
*Check:* a fixed test set of monthly and annual cases, including a leap year and same-day removal and re-adding, produces the expected amounts.

**NFR-O5a. Residency.**
Operator data, contract records, and seat reports follow NFR-1 of prd.md.
*Reason:* they hold customer contacts and user emails, which are personal data under PDPL.
*Check:* the infrastructure inventory lists only Saudi locations.

## 6. Out of scope / Later

| Item | Revisit trigger or note |
|---|---|
| Custom operator roles built from the operator permission map | Built together with tenant custom roles (prd.md Later list), decision D6. |
| Emergency read access to request content, approved by the customer | When screen-share support cannot keep up during the pilot (decision D2). |
| Enforcing seat limits inside the product | When a customer goes over their seats and won't pay for them. |
| Trials and self-signup | When sales asks for it; brings back DNS proof of domain ownership. |
| Invoices inside Watheeq, or sending amounts to the accounting tool automatically | At about 50 tenants, through the accounting tool, never ZATCA directly (decision D8). |
| Changing an annual commitment during the contract year | When a customer asks to raise it mid-year. |
| Switching a tenant between monthly and annual plans | When a monthly customer asks to move to annual. |
| Announcement or maintenance banner to all tenants | Before the first planned downtime. |
| Breach response: list the tenants and people an incident touched | Written as a runbook first; built when the runbook proves slow. |
| Editing the public email provider list without a release | When it changes more than twice a year. |
| Monitoring the system itself (background loop, email queue, errors) | Belongs to the deployment phase, not the operator side. |

## 7. Open questions

- **When the operator side comes relative to the first deployment, and where its screens live.**
  Parked for the roadmap and system design.

## 8. Glossary

| Term | Meaning here |
|---|---|
| Operator | A Watheeq staff member who runs customer accounts; never a tenant user. |
| Operator role | Owner, Support, or Billing; fixes what an operator may do. |
| Operator record of changes | The tamper-proof history of every operator action. |
| Contract record | A tenant's plan, prices, committed seats, dates, and customer contacts. |
| Monthly plan | Seats are charged per day for exactly the days they are held, each month. |
| Annual plan | A committed number of seats paid at the start of each contract year, plus overage. |
| Contract year | Twelve months from an annual plan's start date or last renewal. |
| Seat | A user who, on a given day, is active and holds any role other than requester and Tenant-Admin. |
| Seat-day | One seat held on one day; the unit every bill is computed from. |
| Minimum commitment | The committed seats of an annual plan, paid whether used or not. |
| Overage | Seat-days above the minimum commitment, charged per day. |
| Suspension | A read-only, unbilled state over an unpaid invoice; it can be resumed. |
| Read-only window | The 30 days, starting on the end date, when users can read and download but not change anything. |
| Deletion certificate | The notice to the customer stating when their data was deleted and when the last backup holding it expires. |
| ZATCA | The Saudi Zakat, Tax and Customs Authority, whose e-invoicing rules apply to Watheeq's invoices. |
| Halala | One hundredth of a Saudi riyal. |

## 9. Decisions taken while writing this document

- D2 (2026-12-15): operators see metadata only, never request content; support happens by screen-share.
- D3 (2026-12-15): operator accounts are separate from tenant accounts, with a second factor at every sign-in and no sign-up; the first operator is created by a script.
- D4 (2026-12-15): after the end date the tenant is read-only and its days are not billed.
- D4b (2026-12-15): read-only for exactly 30 days, where the end date is day 1; deletion is due from day 31, and a failed run is retried once a day, at most 5 times.
  Amended 2026-12-24 at the owner's decision: the window grew from 28 to 30 days, and the single retry became 5 daily retries.
- D6 (2026-12-15): fixed operator roles now; custom operator roles are built together with tenant custom roles.
- D7 (2026-12-15): on a signed request from the customer's GC, an operator can invite a new Tenant-Admin, and nothing else inside a tenant.
- D8 (2026-12-15): Watheeq produces seat numbers and amounts; invoices are issued in an accounting tool that meets ZATCA's rules. Seats are charged per day for the days they exist.
- D8a (2026-12-15): only requester and Tenant-Admin are free; any user holding another role is one seat a day.
- D8b (2026-12-15): a removed seat is charged through the day it was removed.
- D8c (2026-12-15): both monthly and annual plans are supported.
- D10 (2026-12-15): an annual plan has a minimum commitment paid at the start; seats above it are charged per day at the annual day price; unused committed seats are not refunded.
- Q9 (2026-12-15): (c), the system keeps every tenant's calendar two Hijri years ahead; this is tenant-side and goes into prd.md.
  Amended 2026-12-30 at the owner's decision: Ramadan and the Eids are now yearly entries that repeat by the Hijri calendar (prd.md FR-1.11), so no year is added ahead.
- D11 (2026-12-15): the deletion promise changes: live data is deleted within 35 days of the end, and backups holding it expire within 25 days after that; the deletion certificate states both dates.
  FR-8.12c in prd.md follows.
  Amended 2026-12-24 at the owner's decision: the limit for live data moved from 30 to 35 days.
- Defaults (2026-12-15), accepted as drafted: the three fixed roles and their table (FR-O1.6); the last Owner cannot be removed (FR-O1.5); an invited user is not a seat until active (FR-O3.2); the GC downloads the export (FR-O6.3); no alerts or emails in suspended or read-only tenants (FR-O5.2); no ready tenant without a contract record (FR-O3.1); an end can be cancelled before deletion (FR-O6.1); tenant-changing operator actions appear in the tenant's record as Watheeq (FR-O0.4).
- Q1 and Q5: open, parked for the roadmap and system design.
