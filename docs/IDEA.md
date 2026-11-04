# Watheeq - Idea

## Problem
In-house legal departments have no formal front door, so requests arrive by email, WhatsApp, calls, and sometimes the internal correspondence system.
Requests sit unassigned or unnoticed for too long.
Each request belongs to a service type with known stages, but nothing enforces or tracks those stages, so the General Counsel cannot see what is pending, what is late, or who is overloaded.

## Who it is for, and what they do today
Small-to-mid legal departments (about 3 to 10 lawyers) in mid-size companies in Saudi Arabia.
The buyer is the General Counsel; the daily users are the handlers (counsels, paralegals); the requesters are internal staff from sales, HR, procurement, and finance.
Today they run on email, WhatsApp, Excel, and in some companies the internal correspondence system.
An in-house lawyer confirmed this problem matches their daily work.

## Proposed solution
An Arabic-first legal front door where requesters log in and submit requests by service type, and the legal team receives, assigns, and moves them through fixed stages with a deadline per type.
The General Counsel gets a live view of open work, overdue work, and workload per handler.

## Smallest version worth building
- Requesters log in with email and password (with a forgot-password flow, detailed in the PRD) and submit only the minimum data needed to open a request; legal asks for more later.
- Legal inbox where every new request is visible and unassigned ones stand out; the GC assigns a handler.
- Five built-in service types with fixed stages (proposed below): contract_review, draft_contract, legal_opinion, investigation, litigation_case.
- SLA per service type, with the duration set by the GC, counted in working time from the tenant's working calendar.
- The tenant admin defines the working calendar (weekend days, holidays) and sections inside the legal team, each with a manager and handlers; requesters are a flat list.
- The SLA clock pauses while legal waits on the requester, and while a litigation case waits on the court.
- SLA escalation in three levels: at 70% the handler gets an in-app alert; at breach the section manager is alerted; one working day after breach the GC is alerted.
- A legal team with no sections skips level 2 and escalates straight to the GC.
- GC view: open, overdue, and workload per handler.
- Legal can log a request on behalf of someone when it arrives another way.
- Investigation requests are visible only to the requester, the assigned handler, and the GC (need to know).
- All data is stored in Saudi Arabia from day one, and the product follows PDPL.
- Proof it works: one department runs every request through it for a month, and time until assigned drops from days to hours.

## Stages (agreed)
- contract_review: New, Assigned, In review, Negotiation, Approval, Closed.
- draft_contract: New, Assigned, Drafting, Requester review, Approval, Closed.
- legal_opinion: New, Assigned, Research, Drafting, Approval, Closed.
- investigation: New, Assigned, Fact gathering, Analysis, Report, Approval, Closed.
- litigation_case: New, Assigned, Case preparation, Filed, Hearings, Judgment, Appeal (optional), Enforcement, Closed; the handler records court steps by hand.

## Later list
- SSO login with company accounts (Microsoft).
- Whole-company org structure synced from the HR system or Microsoft directory, enabling requester-side approvals.
- Employee complaint service type (one employee against another): needs confidential visibility, and the split between legal and HR must be settled first.
- Najiz integration (expected by customers, not required for the first version).
- Large companies and government entities (NCA controls, Etimad tenders, local content).
- Configurable stages per service type (workflow engine) as a paid add-on tier, controlled by each tenant.
- Egypt market.
- Contract repository, hearing calendar, outside counsel spend.
- Requirements note: define service types so their stages can become configurable later without a rewrite.

## Domain notes
- Legal is a cost center in a company: value is speed, visibility, and control of risk and outside counsel spend, not revenue.
- A matter is any unit of legal work; triage happens once (what, how urgent, who), and workflow covers its whole life.
- Letting the GC set SLA durations and calendars is configuration; letting them redesign stages is a workflow engine.
- An escalation matrix says who is told, at what point, at each level; each level lets the person below fix things first.
- An SLA measures only time legal controls; waiting on the requester or the court pauses the clock.
- Saudi legal work is Arabic, uses Hijri and Gregorian dates, runs court cases through Najiz, and falls under PDPL data rules.
- Price per handler seat, negotiated per customer, paid from the GC budget; requesters are free.
- A purchase also needs procurement, finance, and IT security approval.
- Search terms: "legal front door", "legal operations CLOC core competencies", "SLA escalation matrix".

## Open questions
- Will requesters who rarely log in manage passwords, or will forgotten passwords push them back to email?

## Size
M: the core is small, but Arabic-first right-to-left UI, Hijri dates, working calendars, Saudi data residency, and painless requester submission are real work.

## Decision
Continue to requirements.
