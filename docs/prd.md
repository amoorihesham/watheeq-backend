# Watheeq - Product Requirements

## 1. Summary
Watheeq is an Arabic-first legal front door for in-house legal departments of 3 to 10 lawyers in mid-size Saudi companies.
Internal staff submit requests by service type, the General Counsel triages and assigns them, and handlers move them through fixed stages against a working-time deadline that pauses while legal waits and escalates when it runs late.
Success means one department runs every request through Watheeq for a month, and the time from submission to acceptance drops from days to hours.

## 2. Users and their jobs

| User | Who they are | Their job in Watheeq |
|---|---|---|
| Requester | Internal staff from sales, HR, procurement, finance. Free, not a paid seat. | Get legal help without chasing anyone, and see where their request is. |
| Handler | Counsel or paralegal. Paid seat. | Receive assigned work, move it through stages, ask the requester for what is missing. |
| Section manager | A handler who leads a section of the legal team. | Approve the section's work and act when the section's requests breach. |
| GC (General Counsel, Head of Legal) | The buyer, accountable for all legal work. Exactly one active per tenant. | Triage and assign every request, set deadlines, see open, late, and overloaded work. |
| IT-Admin | Usually from the company's IT team. | Keep the organization's settings right: email domains, working calendar, leavers. Never sees request content. |
| Tenant-Admin | The company's owner of the account. | Keep the account running: appoint the GC and IT-Admin, manage every role. Never sees request content by permission. |
| Outgoing GC | The previous GC during a handover. | Brief the new GC for one month with read-only access. |

One person can hold several roles.
In a small department the GC is often also the Tenant-Admin and a handler.

## 3. User journeys

### J1. Tenant setup
1. Watheeq creates the tenant with the customer's Tenant-Admin as the first user.
2. The Tenant-Admin appoints the GC and, if wanted, an IT-Admin.
3. The IT-Admin registers the company's email domains, adjusts the working calendar from its defaults, and picks the holidays the company keeps.
4. The GC adds handlers, optionally creates sections with managers, and adjusts SLA and notice-time defaults.
5. The tenant is ready to receive requests once it has one email domain and one GC.

### J2. Requester joins and submits
1. The requester signs up with their work email on a registered domain.
2. They verify the email and set a password.
3. They pick a service type, a priority, and fill in the minimum data.
4. They submit and receive a reference number.
5. They follow the request's stage and handler from their request list.

### J3. Legal logs a request on behalf of someone
1. A request arrives by email, WhatsApp, a call, or the internal correspondence system.
2. A handler or the GC logs it for the requester, with the channel it came through.
3. If the requester has no account, one is prepared for their email and they are invited.
4. The request enters triage like any other.

### J4. Triage and assignment
1. A submitted request appears in the GC's triage queue, with urgent ones standing out.
2. The GC accepts it, edits it, or rejects it with a reason.
3. Accepting means assigning a handler in the same action.
4. The SLA clock starts from the confirmed priority.
5. The requester is told by email that the request was accepted or rejected.

### J5. Working the request
1. The handler moves the request through its stages.
2. When legal needs something from the requester, the handler asks and the clock pauses until the requester answers.
3. For litigation, the handler marks waits on the court and the clock pauses.
4. The work goes through Approval.
5. The request is closed as completed or withdrawn.

### J6. SLA escalation
1. At 70% of the SLA, the handler is alerted.
2. At breach, the section manager is alerted.
3. One working day after breach, the GC is alerted.
4. Triage has its own two alerts to the GC.

### J7. GC oversight
1. The GC opens the oversight view.
2. They see waiting, open, at-risk, overdue, and paused work, workload per handler, and time to accept.
3. They act: reassign, follow up, or rebalance.

### J8. Account lifecycle
1. A user who forgot their password resets it by email.
2. When someone leaves, the IT-Admin deactivates them and their access ends immediately.
3. Open work of a deactivated handler moves to the GC.
4. When the GC changes, the new GC takes over and the outgoing GC hands over for one month.
5. When a person asks for their data to be deleted, the GC handles the request.
6. When the subscription ends, the tenant can read and download its data for 30 days, including a full export, and its data is deleted within 35 days of the end date (operator side: [operator-prd.md](operator-prd.md), journey O6).

## 4. Functional requirements

Each requirement is written as "the system must", followed by its acceptance check.

### 4.1 Roles and permissions (all journeys)

**FR-R1.** The system must provide these fixed roles: requester, handler, section manager, GC, IT-Admin, Tenant-Admin, and outgoing GC.
*Check:* each role exists, and no tenant can create, rename, or change a role.

**FR-R2.** The system must define each role as a documented set of system-defined permissions, and must check permissions, never role names.
*Check:* the permission set of every role is documented, and every protected action is refused for a user lacking its permission.

**FR-R3.** The system must let one user hold several roles at once.
*Check:* a user holding GC, Tenant-Admin, and handler can perform the actions of all three.

**FR-R4.** The system must give the IT-Admin only these powers: manage email domains, manage the working calendar, invite requester exceptions, deactivate and reactivate users.
*Check:* an IT-Admin is refused every other action, including opening any request.

**FR-R5.** The system must give the Tenant-Admin every management permission, including appointing the GC, IT-Admin, and Tenant-Admin, and no permission to read request content.
*Check:* a Tenant-Admin who holds no other role is refused when opening any request.

**FR-R6.** The system must let the GC manage the legal team: add and remove handlers and section managers, create and change sections.
*Check:* the GC can perform each action, and a handler or requester cannot.

**FR-R7.** The system must notify the GC whenever anyone other than the GC grants a handler or section manager role.
*Check:* a Tenant-Admin granting themselves the handler role triggers an in-app and email notification to the GC.

**FR-R8.** The system must keep exactly one active GC per tenant.
*Check:* appointing a new GC replaces the current one, and no action leaves the tenant with zero or two active GCs.

**FR-R9.** The system must let a user read request content only as its requester, as a legal user allowed by the visibility rules below, or as the GC.
*Check:* a user with no such link to a request is refused when opening it.

**FR-R10.** The system must let a handler see only the requests currently assigned to them.
*Check:* a handler is refused when opening a request assigned to someone else, including one they logged on someone's behalf.

**FR-R10a.** The system must let a section manager see the requests whose section, set when the request was accepted or last reassigned, is the section the manager leads, other than investigations, in addition to their own assigned requests.
*Check:* a section manager can open a contract_review stored with their section, and is refused for one stored with another section.
*Check:* a request stays with the section it was stored with when its handler moves to another section.

**FR-R11.** The system must make each investigation visible only to its requester, its currently assigned handler, the GC, and the outgoing GC during a handover.
*Check:* a section manager, an unassigned handler, an IT-Admin, and a Tenant-Admin are each refused when opening an investigation, and its existence does not appear in any count or list they can see.

**FR-R12.** The system must record every role grant, role removal, and setting change with who made it and when.
*Check:* each such change appears in the record of changes with actor and time.

### 4.2 J1. Tenant setup

**FR-1.1.** The system must let the IT-Admin register one or more email domains for the tenant.
*Check:* after registering `acme.sa`, an address on `acme.sa` can sign up and an address on another domain cannot.

**FR-1.2.** The system must start every tenant with this working calendar, editable by the IT-Admin:
- time zone Asia/Riyadh,
- work week Sunday to Thursday, weekend Friday and Saturday,
- working hours 08:00 to 17:00,
- no holidays and no Ramadan hours; the known ones are offered as suggestions (FR-1.13).

*Check:* a new tenant shows exactly these values, its list of holidays and seasonal hours is empty, and the IT-Admin can change each value.

**FR-1.3.** The system must let the IT-Admin add, change, and remove holidays and seasonal hours, Ramadan included, each with an Arabic and an English name, a first date, a length in days, and whether it happens once or every year.
*Check:* moving Eid by one day shifts the affected deadlines accordingly; a company holiday on 20 February 2027 added as yearly moves a deadline that crosses 20 February 2028, a Sunday, and the same one added as once does not.

**FR-1.4.** The system must start every tenant with these deadlines per service type, editable by the GC:

| Service type | SLA normal (working days) | SLA urgent (working days) | Notice time normal (working hours) | Notice time urgent (working hours) |
|---|---|---|---|---|
| contract_review | 5 | 2 | 8 | 2 |
| draft_contract | 7 | 3 | 8 | 2 |
| legal_opinion | 10 | 4 | 8 | 2 |
| investigation | 20 | 10 | 8 | 2 |
| litigation_case | 15 | 5 | 8 | 2 |

*Check:* a new tenant shows exactly these values, and only the GC can change them.

**FR-1.5.** The system must apply a changed SLA duration only to requests accepted after the change, and a changed notice time only to requests submitted after the change.
*Check:* shortening contract_review from 5 to 3 days leaves an already accepted request's deadline unchanged.

**FR-1.6.** The system must apply calendar changes to every running clock.
*Check:* adding a holiday next week moves the deadline of every open request that crosses it.

**FR-1.7.** The system must count working time so that reduced working hours never shorten the real working time a handler gets before a deadline.
*Check:* a request whose SLA runs through Ramadan gets the same number of working hours as one outside Ramadan, counted against the Ramadan hours.

**FR-1.8.** The system must let the GC create sections, each with its handlers and at most one manager, and must let a tenant have no sections; a section whose manager has left stays without one until the GC names a new manager.
*Check:* a tenant with no sections can receive, assign, and escalate requests.

**FR-1.9.** The system must let a handler belong to at most one section.
*Check:* adding a handler to a second section is refused.

**FR-1.10.** The system must consider a tenant ready to receive requests once it has at least one email domain and an active GC.
*Check:* with these two in place and nothing else configured, a requester can sign up and submit.

**FR-1.11.** The system must work out the expected Umm al-Qura dates of Ramadan, Eid al-Fitr, and Eid al-Adha for every year, without anyone adding a year, and must let the IT-Admin change one year without changing the others.
*Check:* a tenant created in 1448 that picked Eid al-Fitr shows the Eid al-Fitr of 1450 on 14 February 2029; moving it by one day leaves the Eid of 1451 on 4 February 2030.

**FR-1.12.** The system must count seasonal hours on the same work days, where a holiday wins over Ramadan hours, Ramadan hours win over other seasonal hours, and no two other seasons share a day.
*Check:* with summer hours of 07:00 to 14:00 from 1 July, a request accepted at 14:00 on Wednesday 30 June 2027 with one working day (9 hours) is due at 13:00 on Thursday 1 July.

**FR-1.13.** The system must offer the IT-Admin every known holiday and Ramadan that the tenant's calendar does not have as a suggestion with its next expected date, all of them for a new tenant, and must count each one only once it is picked.
*Check:* a new tenant is offered Ramadan, both Eids, Founding Day, and National Day, and no deadline counts one before it is picked; after Eid al-Adha is removed it is offered as a suggestion and moves no deadline; picking it brings back its date in every year from the next one on.

**FR-1.14.** The system must remind the IT-Admin 7 days before the expected first day of Ramadan, Eid al-Fitr, and Eid al-Adha to check it against the official announcement.
*Check:* 7 days before 9 March 2027 the IT-Admin is notified once, and a tenant that removed Eid al-Fitr is not.

**FR-1.15.** The system must let a company close for as long as it wants, once or every year, and its request pages must keep working.
*Check:* with a one-time holiday for all of 2028, the request lists open, and a request accepted at 10:00 on Thursday 30 December 2027 with three working days is due at 10:00 on Wednesday 3 January 2029; a yearly holiday of 365 days is accepted too, and the lists still open.

**FR-1.16.** The system must refuse working hours and seasonal hours shorter than one hour.
*Check:* hours of 08:00 to 08:59 are refused with an error on the hours, for the normal week and for Ramadan, and 08:00 to 09:00 are accepted.

### 4.3 J2. Requester joins and submits

**FR-2.1.** The system must let anyone with an address on a registered domain sign up as a requester.
*Check:* sign-up succeeds for `name@acme.sa` and is refused for `name@gmail.com` with a message to contact legal or IT.

**FR-2.2.** The system must let the IT-Admin invite a requester whose address is outside the registered domains.
*Check:* an invited contractor on another domain can complete sign-up.

**FR-2.2a.** The system must let anyone who may invite a person send that person's invitation again while the person is still invited (not accepted, signed up, or deactivated), with a new link that works for 7 days and replaces the earlier one, and must record who sent it.
*Check:* on day 9 the IT-Admin sends a contractor's invitation again; the new link completes sign-up, and the earlier link is refused.

**FR-2.3.** The system must require email verification before a new account can log in, and must let the user resend the verification email.
*Check:* an unverified account cannot log in, and a resend delivers a new working link.

**FR-2.4.** The system must let a requester log in with their email and password.
*Check:* correct credentials log in, wrong ones are refused.

**FR-2.5.** The system must offer requesters every service type except investigation.
*Check:* investigation does not appear in the requester's list of service types.

**FR-2.6.** The system must require a service type, a subject, and a description to submit, and must require at least one attachment for contract_review only.
*Check:* submission is refused when any required field is missing, and a contract_review without an attachment is refused.

**FR-2.7.** The system must let the requester choose normal or urgent priority, and must require a reason when urgent is chosen.
*Check:* an urgent request without a reason is refused.

**FR-2.8.** The system must give each submitted request a unique reference number shown to the requester.
*Check:* every submission returns a reference that no other request in the tenant shares.

**FR-2.9.** The system must show requesters all their requests with the current stage and, once assigned, the handler's name, and must not show them the deadline.
*Check:* the requester sees stage and handler for each request and sees no deadline.

**FR-2.10.** The system must let a requester withdraw their own request at any time before it is closed.
*Check:* a withdrawn request is closed with the outcome withdrawn.

### 4.4 J3. Legal logs a request on behalf of someone

**FR-3.1.** The system must let any handler or the GC log a request on behalf of a requester, with the same data as a requester submission.
*Check:* a handler can log a contract_review for a requester, and it appears in that requester's list.

**FR-3.2.** The system must require the channel the request came through: email, WhatsApp, call, or internal correspondence system.
*Check:* logging without a channel is refused.

**FR-3.3.** The system must let only the GC log an investigation.
*Check:* a handler trying to log an investigation is refused.

**FR-3.4.** The system must, when the requester has no account, prepare an inactive requester account for their email, provided the email is on a registered domain or is an IT-Admin exception.
*Check:* logging for a new address on `acme.sa` succeeds, and when that person signs up with the same address, the request is already in their list.

**FR-3.5.** The system must email the requester that legal logged a request for them, with its reference and a link.
*Check:* the email arrives and contains the reference and link only.

**FR-3.6.** The system must start the notice clock when the request is logged.
*Check:* a logged request's notice time counts from the logging time.

**FR-3.7.** The system must let the GC accept and assign a request in the same step as logging it.
*Check:* a GC-logged request can be created directly in the Assigned stage.

### 4.5 J4. Triage and assignment

**FR-4.1.** The system must place every submitted or logged request in the GC's triage queue, with urgent requests visibly marked.
*Check:* a new urgent request appears in the queue and is distinguishable from normal ones.

**FR-4.2.** The system must let only the GC accept, edit, or reject a request in triage.
*Check:* a handler or section manager is refused each of these actions.

**FR-4.3.** The system must let the GC, while triaging, change the service type, priority, subject, and description, and must keep the requester's original values on record.
*Check:* after the GC downgrades urgent to normal, the record shows both the requested and the confirmed priority.

**FR-4.4.** The system must require a reason to reject a request, show the reason to the requester, and keep the rejected request in the requester's list.
*Check:* a rejection without a reason is refused, and the requester sees the rejected request with its reason.

**FR-4.5.** The system must require assigning a handler as part of accepting a request.
*Check:* acceptance without a handler is refused, and no request is ever accepted without a handler.

**FR-4.6.** The system must start the SLA clock at acceptance, with the duration for the confirmed priority.
*Check:* a request confirmed as urgent gets the urgent duration, counted from the acceptance time.

**FR-4.7.** The system must count notice time in working hours from submission or logging until acceptance or rejection, with no pause, using the priority the requester asked for.
*Check:* an urgent request submitted at 10:00 on Sunday reaches its notice deadline at 12:00 the same day.

**FR-4.8.** The system must let the GC assign a request to any handler, including themselves.
*Check:* the GC can assign to self.

**FR-4.9.** The system must let the GC reassign a request at any time, without restarting or changing its SLA clock, and must record the change.
*Check:* after reassignment, the deadline is unchanged and the record shows both handlers.

**FR-4.10.** The system must, on reassignment, remove the previous handler's access to the request.
*Check:* the previous handler is refused when opening the request after reassignment.

**FR-4.11.** The system must alert the assigned handler in-app, and email the requester when their request is accepted or rejected.
The email names only the request's reference and the event (NFR-2); the handler's name is on the request page behind its link, since who handles a request is itself sensitive when an email is forwarded (phase 2, D2).
*Check:* each event produces exactly these notifications.

**FR-4.12.** The system must show the stages of each service type exactly as follows, plus a final Rejected state:
- contract_review: New, Assigned, In review, Negotiation, Approval, Closed.
- draft_contract: New, Assigned, Drafting, Requester review, Approval, Closed.
- legal_opinion: New, Assigned, Research, Drafting, Approval, Closed.
- investigation: New, Assigned, Fact gathering, Analysis, Report, Approval, Closed.
- litigation_case: New, Assigned, Case preparation, Filed, Hearings, Judgment, Appeal (optional), Enforcement, Closed.

*Check:* each service type shows exactly these stages in this order, with New meaning waiting for triage and Assigned meaning accepted and owned.

### 4.6 J5. Working the request

**FR-5.1.** The system must let the assigned handler move a request forward one stage at a time, skipping only the optional Appeal stage.
*Check:* moving from In review straight to Approval is refused, and moving from Judgment to Enforcement is allowed.

**FR-5.2.** The system must let the assigned handler move a request back to any earlier stage except New.
*Check:* a draft_contract in Approval can return to Drafting, and cannot return to New.

**FR-5.3.** The system must record every stage move with who made it and when.
*Check:* the record shows each move with actor and time.

**FR-5.4.** The system must pause the SLA clock only when the handler sends the requester a question, and must email the requester that a question is waiting.
*Check:* pausing without a question is impossible, and the requester receives the email.

**FR-5.5.** The system must let the requester answer inside the request, and must resume the clock automatically when they answer.
*Check:* the clock resumes at the moment of the answer with no action by the handler.

**FR-5.6.** The system must keep a request paused on the requester for as long as no answer arrives, and show it as waiting on requester.
*Check:* an unanswered request stays paused and appears under waiting on requester in the oversight view.

**FR-5.7.** The system must let the handler of a litigation_case pause the clock as waiting on court, with the next hearing date, and resume it manually.
*Check:* the pause is available only on litigation_case, requires a hearing date, and stays until the handler resumes it.

**FR-5.8.** The system must provide each request with a thread between the requester and legal, and with internal notes that the requester never sees.
*Check:* the requester sees thread messages and sees no internal note.

**FR-5.9.** The system must let the manager of the section stored on a request approve or send back the request in Approval, or the GC when the request has no stored section or that section has no manager, and must let the GC always approve.
*Check:* the right approver can approve, and a send-back returns the request to the previous stage.

**FR-5.10.** The system must let only the GC approve an investigation.
*Check:* a section manager cannot approve an investigation in their section.

**FR-5.11.** The system must refuse self-approval, except by the GC, and must record GC self-approval.
*Check:* a section manager approving their own request is refused, and a GC self-approval appears in the record.

**FR-5.12.** The system must close a request with an outcome of completed or withdrawn, and must email the requester when it is closed.
*Check:* every closed request has one of the two outcomes, and the requester receives the email.

**FR-5.13.** The system must exclude withdrawn requests from SLA performance figures while still counting them.
*Check:* a withdrawn overdue request does not raise the overdue rate, and appears in the withdrawn count.

### 4.7 J6. SLA escalation

**FR-6.1.** The system must alert the assigned handler in-app at 70% of the SLA.
*Check:* the alert fires when 70% of the unpaused working time has elapsed.

**FR-6.2.** The system must alert the manager of the section stored on the request (set when it was accepted or last reassigned) in-app and by email at breach, and go straight to the GC when there is no such section or it has no manager (an investigation, a handler with no section, a section without a manager).
*Check:* a breach in a tenant without sections alerts the GC.

**FR-6.3.** The system must alert the GC in-app and by email one working day after breach.
*Check:* the alert fires one working day after the deadline if the request is still open.

**FR-6.4.** The system must count only unpaused working time toward the 70% and breach thresholds.
*Check:* a request paused at 69% produces no alert until the clock runs again and crosses 70%.

**FR-6.5.** The system must fire each level once per request.
*Check:* a request that stays overdue does not repeat any alert.

**FR-6.6.** The system must not reset levels on reassignment, and must alert a new handler immediately, once, if the request is already past 70%.
*Check:* reassigning a request at 80% alerts the new handler once and does not refire passed levels.

**FR-6.7.** The system must skip any level that would alert a person about their own breach, sending it to the next level instead.
*Check:* when the handler is the section manager, the breach alert goes to the GC.

**FR-6.8.** The system must send investigation breach alerts to the GC instead of the section manager.
*Check:* an investigation breach never alerts a section manager.

**FR-6.9.** The system must alert the GC in-app at 70% of the notice time, and in-app and by email at notice-time breach.
*Check:* both triage alerts fire at their thresholds.

**FR-6.10.** The system must count time spent in Approval toward the SLA.
*Check:* a request waiting in Approval keeps consuming SLA time.

### 4.8 J7. GC oversight

**FR-7.1.** The system must show the GC, for the whole tenant:
- waiting for triage, with each request's notice-time status,
- open (accepted and not closed, including paused),
- at risk (open and past 70% of the SLA),
- overdue (open and past the SLA),
- paused, split into waiting on requester and waiting on court, with how long each has been paused,
- workload per handler: open requests by priority, with at-risk and overdue counts,
- median time from submission to acceptance, over time.

*Check:* each figure matches a manual count of the same requests.

**FR-7.2.** The system must show each section manager the same view limited to the requests stored with their section (set when each was accepted or last reassigned, so a handler moving to another section moves none of them), excluding investigations from every list and count.
*Check:* a section manager's view never includes or counts an investigation.

**FR-7.3.** The system must report the share of logged-on-behalf requests coming from requesters who already have an active account.
*Check:* the figure matches a manual count over the chosen period.

### 4.9 J8. Account lifecycle

**FR-8.1.** The system must let a user reset a forgotten password through a single-use emailed link that expires after 60 minutes.
*Check:* the link works once, and fails after use or after 60 minutes.

**FR-8.2.** The system must give the same response to a reset request whether or not the email has an account.
Accepted risk (phase 2 retro): the status, body, headers, and hourly limit are identical, but a registered address costs two extra database writes, so its reply can be a few milliseconds slower; that is below network noise, and the limit of 3 calls per email per hour caps how many samples anyone can take.
*Check:* the response is identical for a registered and an unregistered address.

**FR-8.3.** The system must end all other sessions of a user when their password is reset.
*Check:* a session open on another device is logged out after the reset.

**FR-8.4.** The system must let the IT-Admin and the Tenant-Admin deactivate a user, with immediate effect on all their sessions.
*Check:* a deactivated user's open session is refused on its next action, and they can neither log in nor reset their password.

**FR-8.5.** The system must refuse to deactivate the active GC or the last Tenant-Admin.
*Check:* both attempts are refused with a message to appoint a replacement first.

**FR-8.6.** The system must let the IT-Admin and the Tenant-Admin reactivate a user, and must record it.
A user cleared at deactivation because they never finished sign-up cannot be reactivated; the address may come back as a new account by a new invitation, by a request logged for it, or by signing up again on a registered domain.
*Check:* a reactivated user can log in, and the record shows who reactivated them.

**FR-8.7.** The system must move a deactivated handler's open requests to the GC as temporary owner, keep their SLA running, and alert the GC in-app and by email to reassign them.
*Check:* after deactivation, every open request of that handler is owned by the GC and the GC is alerted.

**FR-8.8.** The system must keep a departed requester's requests open, and let the GC change the requester on record to another employee, recording the change and emailing the new requester.
*Check:* after the change, the new requester sees the request and the record shows both requesters.

**FR-8.9.** The system must, when a new GC is appointed, give them the GC role at once and make the previous GC the outgoing GC with read-only access to all requests for one month, changing nothing except as requester on requests she filed.
*Check:* triage, approvals, and escalations go to the new GC from appointment, and the outgoing GC can read everything but change nothing except as requester on requests she filed.

**FR-8.10.** The system must end the outgoing GC's access automatically after one month, and let the Tenant-Admin end it earlier.
*Check:* access ends on the date, or when the Tenant-Admin ends it.

**FR-8.11.** The system must notify the current GC when a new GC is appointed.
*Check:* the replaced GC receives an in-app and email notification.

**FR-8.12.** The system must never delete a request automatically while the tenant is a customer, whatever the subscription plan.
*Check:* a request closed long ago still exists on every plan.

**FR-8.12a.** The system must let the GC delete a closed request, and must record the deletion with who did it and when, without keeping the deleted content.
*Check:* the deleted request no longer exists, and the record shows the deletion event only.

**FR-8.12b.** The system must provide the tenant, when its subscription ends, with a complete export of its requests, threads, attachments, and record of changes, downloadable by the GC during the 30-day read-only window (FR-O6.2 and FR-O6.3 in operator-prd.md).
*Check:* the export contains every request of the tenant with its full history.

**FR-8.12c.** The system must delete all of a tenant's live data within 35 days after its subscription ends, and every backup holding it must expire within 25 days after that deletion (operator-prd.md decision D11).
*Check:* 35 days after the end date, no live data of the tenant exists; 25 days after the deletion, no backup holds it.

**FR-8.13.** The system must let the GC carry out a person's deletion request by replacing their personal data (name, email, and their own text) with "deleted user" everywhere, including the record of changes, while keeping the requests as company records.
Scope: the person's name, email, and password; the text of the messages they wrote; and the names of the files they attached to messages are removed.
A request's subject and description, and the attached files, stay as company records, and a name someone else wrote in their own text stays too.
The person must not be an active user: an admin deactivates them first.
A second path clears the same data: an IT-Admin or Tenant-Admin deactivating a user who never finished sign-up, with no erasure decision.
*Check:* after deletion, no trace of the person's name or email remains, and their requests still exist.

**FR-8.14.** The system must let the GC refuse a deletion request when the person's data is part of an open investigation or litigation, with a recorded reason.
*Check:* a refusal without a reason is refused.

**FR-8.15.** The system must record that a deletion was carried out or refused, without keeping the deleted data.
*Check:* the record shows the event, its date, and the GC, and contains none of the deleted data.

**FR-8.16.** The system must let each user choose the time zone their times are shown in, starting at Asia/Riyadh; deadlines are still computed in the company's calendar time zone.
*Check:* a user who picks Asia/Dubai sees the same deadline shown one hour later than a colleague in Asia/Riyadh, and the deadline itself does not move.

## 5. Non-functional requirements

**NFR-1. Data residency.**
All data, including backups and attachments, must be stored and processed in Saudi Arabia.
*Reason:* PDPL limits transferring personal data outside the Kingdom, and it is the first question buyers ask.
*Check:* the infrastructure inventory lists only Saudi locations, including backups.

**NFR-2. No request content in emails.**
Every email must contain only the reference, the event, and a link.
*Reason:* email travels through providers that may be abroad and gets forwarded, so legal content in email leaves our control.
*Check:* no email template contains a subject, description, other party name, or attachment.

**NFR-3. Tenant isolation.**
No user must ever see or change another tenant's data.
*Reason:* one system holds many companies' legal secrets, and one leak between tenants ends the business.
*Check:* automated tests confirm that every access attempt using another tenant's identifiers is refused.

**NFR-4. Tamper-proof record of changes.**
No tenant role must be able to edit or delete entries in the record of changes, except the personal-data replacement of FR-8.13.
*Reason:* legal records can become evidence, and SLA disputes are settled by the record.
*Check:* every attempt to change or remove an entry is refused.

**NFR-5. Arabic-first.**
Arabic with right-to-left layout must be the default, with English selectable per user.
*Reason:* Saudi legal work is done in Arabic, and requesters write in either language.
*Check:* every screen and email exists in both languages with no untranslated text, and Arabic is right-to-left.

**NFR-6. Two calendars.**
The person must be able to choose Hijri (Umm al-Qura) or Gregorian in one place, and every date the app displays must then show in that calendar.
*Reason:* Saudi legal and official work uses both calendars, and one at a time is easier to read.
*Check:* switching the calendar changes every date the app displays, and Hijri dates agree with the Umm al-Qura calendar.

**NFR-7. Exact deadlines.**
SLA and notice-time calculations must be exact to the minute against the working calendar.
*Reason:* the GC judges the team by these numbers, and one wrong deadline costs trust in all of them.
*Check:* a fixed test set covering weekends, Eid, Ramadan hours, pauses, and a holiday added mid-request produces the expected deadlines to the minute.

**NFR-8. Timely alerts.**
Alerts must fire within 5 minutes of their threshold.
*Reason:* a late escalation is a missed escalation.
*Check:* measured delay between threshold and alert stays under 5 minutes.

**NFR-9. Fast account emails.**
Verification and reset emails must arrive within 2 minutes.
*Reason:* with password login, a slow reset email is what sends requesters back to WhatsApp.
*Check:* measured delivery to major corporate mail providers stays under 2 minutes.

**NFR-10. Speed.**
95% of page loads must complete in under 2 seconds at pilot scale of 10 handlers and 500 requesters.
*Reason:* requesters use the front door only if it is quicker than a WhatsApp message.
*Check:* a load test at pilot scale meets the target.

**NFR-11. Availability and recovery.**
The service must be available 99.5% of working hours, lose at most 1 hour of data after a failure, and be restored within 4 working hours.
*Reason:* a request lost to a failure is a request that goes back to email.
*Check:* the monthly uptime report meets the target, and a quarterly restore test meets both limits.

**NFR-12. Login protection.**
The system must enforce a minimum password length, limit failed login attempts, and expire idle sessions.
*Reason:* these are standard items in the IT security review every purchase must pass.
*Check:* exact values are set in design, and tests confirm each limit is enforced.

**NFR-13. Stages can become configurable later.**
Service types and their stages must be defined so that per-tenant stages can be added later without rewriting stored requests.
*Reason:* configurable stages are a planned paid tier, and a rewrite of stored legal records is expensive and risky.
*Check:* a design review confirms stored requests reference their stages in a way that survives a change to a type's stage list.

## 6. Out of scope / Later

| Item | Revisit trigger or note |
|---|---|
| SSO through each tenant's own identity provider (SAML or OIDC) | Revisit together with the login decision below. |
| Passwordless login for requesters | Revisit if, in the last two weeks of the pilot, more than 25% of requests from requesters with active accounts are logged on their behalf. |
| Company-wide org structure synced from the HR system or directory, with requester-side approvals | |
| Employee complaint service type | Needs the legal-HR split settled first. |
| Requesters opening investigations themselves | Revisit when the legal-HR split is settled. |
| Tenant-defined roles composed from system permissions, optionally scoped to a section | Positions (GC, section manager, assigned handler) stay system-defined, and no role overrides need-to-know. |
| Routing requests to sections by service type, and triage by section managers | When planned, add optimistic concurrency (a request version and `expectedVersion` on edit and reassign, issue #41), since a section manager would be a second writer beside the GC. |
| Triage delegation to a deputy | Revisit when triage breaches happen during GC absence; it brings optimistic concurrency with it (issue #41), since a deputy would be a second writer beside the GC. |
| Configurable stages per service type | Paid tier, controlled by each tenant. |
| Several collaborators on one request | |
| Automatic reminders to requesters who have not answered | |
| Time spent per stage, to show where delays happen | |
| Workload weighted by service type | |
| Type-specific submission fields (counterparty, contract value, court) | |
| Najiz integration | Expected by customers, not required for the first version. |
| Large companies and government entities (NCA controls, Etimad tenders, local content) | |
| Contract repository, hearing calendar, outside counsel spend | |
| Handlers reusing past closed work (precedents) beyond their own assignments | Handlers see only assigned requests, so reuse needs its own visibility rule. |
| Egypt market | |

## 7. Open questions
- Will password friction push requesters back to email? This is answered by the trigger in the Later list, measured during the pilot.

## 8. Glossary

| Term | Meaning here |
|---|---|
| Tenant | One customer company and everything it owns in Watheeq. |
| Legal front door | The single official place where all requests to legal enter. |
| Requester | An employee who asks legal for help. |
| Handler | A legal team member who does the work on a request. |
| Section | An optional group inside the legal team, with at most one manager; it may be without one until the GC names one. |
| GC (General Counsel) | The head of the legal department, the buyer, and the one triager. |
| Outgoing GC | The previous GC during the one-month handover, with read-only access. |
| IT-Admin | The role that manages organization-wide settings and never sees request content. |
| Tenant-Admin | The role that owns the account and manages every role, without reading request content. |
| Service type | The kind of legal work, which fixes the stages and deadlines. |
| Stage | One step in a service type's fixed sequence. |
| Triage | The GC's decision to accept, edit, or reject a submitted request. |
| Notice time | The deadline, in working hours, for triaging a request. |
| SLA | The deadline, in working days, for completing an accepted request, counting only time legal controls. |
| Working time | Time inside the tenant's working calendar: work days, working hours, minus holidays. |
| Pause | A stop of the SLA clock while legal waits on the requester or the court. |
| Escalation | Alerts to people further up as a request approaches or passes its deadline. |
| Priority | Normal or urgent; asked for by the requester, confirmed by the GC. |
| Logged on behalf | A request entered by legal for a requester who asked through another channel. |
| Channel | How a logged request originally arrived: email, WhatsApp, call, or internal correspondence. |
| Need-to-know | The rule that investigations are visible only to the people who must see them. |
| Record of changes | The tamper-proof history of who did what and when. |
| PDPL | Saudi Arabia's Personal Data Protection Law. |
| Controller | The party that decides why personal data exists; here, the tenant company. |
| Processor | The party that stores and processes personal data on the controller's behalf; here, Watheeq. |
| Umm al-Qura | The official Saudi Hijri calendar. |
| Najiz | The Saudi Ministry of Justice platform for court cases. |
| Identity provider (IdP) | The system that holds a company's staff accounts, used for single sign-on. |
