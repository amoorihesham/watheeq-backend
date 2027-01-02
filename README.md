# Watheeq

Watheeq gives a company's legal department one front door.

In many companies, requests for legal help arrive by email, WhatsApp, and phone calls.
Some get lost, some wait too long, and nobody can see the full picture.
With Watheeq, staff submit every request in one place, and the legal team assigns it, works on it, and finishes it before a deadline.

It is built Arabic-first, for small and mid-size legal teams in Saudi Arabia.

This repository is the **backend**: it stores the data, applies the rules, and sends the emails.
The web pages people see live in a separate repository, `watheeq-front`.

## Who uses it

| Person | What they do |
|---|---|
| **Requester** | Works anywhere in the company and needs legal help. |
| **General Counsel** | Leads the legal department. Decides which requests to accept and who works on them. |
| **Handler** | A member of the legal team who does the work. |
| **Section manager** | Leads one part of the legal team and approves its work. |
| **Company admins** | Manage people and settings. Their admin role does not let them read requests. |
| **Operator** | Works for Watheeq, not for the customer. Creates and manages customer companies. |

In the code, a customer company is called a **tenant**.
Each tenant's data is kept apart from every other tenant's.

## The life of a request

Sara works in sales and needs a contract reviewed.

1. **Sara submits a request.** It waits for the General Counsel to look at it.
2. **The General Counsel accepts it** and gives it to Omar, a handler. The deadline clock starts.
3. **Omar works on it**, moving it from one stage to the next.
4. **Omar asks Sara a question.** The clock pauses, because the legal team is now waiting for her. It starts again when she answers.
5. **The work is approved**, and Omar closes the request. Sara gets an email.

If the work runs late, Watheeq alerts Omar first, then the people above him.
The clock counts only the company's working hours, so weekends and holidays do not use up the time.

Most of the code exists to make this story work correctly.

## How the parts connect

```mermaid
flowchart TD
    web["Web pages<br/>(watheeq-front)"] --> api["Watheeq backend<br/>(this repository)"]
    api --> db[("Database<br/>requests, people, settings")]
    api --> files[("File storage<br/>attached documents")]
    api --> mail["Email<br/>invitations and alerts"]
```

The backend does two jobs:

- **It answers the web pages.** When Omar clicks a button, the page asks the backend to do the work.
- **It checks the time.** Every minute it looks for late requests and sends the emails that are waiting.

### What happens when someone clicks a button

When the General Counsel accepts Sara's request, the work passes through four kinds of code:

| Step | Part | Its job | In this example |
|---|---|---|---|
| 1 | `routes` | Receives the call and sends back the reply | "Someone wants to accept this request" |
| 2 | `commands` | Carries out one action from start to finish | Accept the request and give it to Omar |
| 3 | `core` | Holds the rules and answers yes or no | "Is this person allowed to accept it?" |
| 4 | `queries` | Reads from and writes to the database | Save the new handler |

The command is in charge: it asks `core` about the rules and uses `queries` to reach the database.

## The folders

```
watheeq-api/
  src/          the application code
  contracts/    the agreement with the web pages: every call and its reply
  migrations/   the changes that build the database, in order
  test/         tests that cover several features together
  docs/         the product, the design, and the reasons behind decisions
  compose/      settings for the local database and file storage
```

Inside `src/`, each feature has its own folder:

| Folder | What it covers |
|---|---|
| `requests/` | The life of a request, from submitting to closing. The heart of the product. |
| `attachments/` | Files added to requests |
| `notifications/` | Alerts inside the app, and emails |
| `oversight/` | The overview of open, late, and paused work |
| `auth/` | Sign-up, sign-in, and passwords |
| `users/` | People and their roles |
| `legal-team/` | The sections of the legal team |
| `organization/` | The company's settings, working calendar, and account |
| `privacy/` | Requests to delete a person's data |
| `audit/` | The record of who changed what |
| `operators/` | Accounts and sign-in for Watheeq's own staff |

The other folders support all the features:

| Folder | What it covers |
|---|---|
| `core/` | Rules that several features share, such as how the deadline clock counts |
| `platform/` | Connections to the database, file storage, and email |
| `sweep/` | The check that runs every minute |
| `scripts/` | Commands you run by hand, such as filling in demo data |

Most feature folders look the same inside: `routes.ts`, `commands/`, `core/`, and `queries.ts`.
Once you know one feature, you can find your way around the others.

### One action, file by file

Let's follow step 2 of Sara's story: the General Counsel accepts her request and gives it to Omar.
These are the files inside `requests/` that take part:

```
requests/
  routes.ts                 1. receives the call
  commands/
    accept-request.ts       2. runs the whole action
  visibility.ts             3. finds the request, if this person may see it
  core/
    policies.ts             4. says whether this person may accept it
  handler-eligibility.ts    5. says whether Omar may be given the work
  queries.ts                6. saves the result
  request-detail.ts         7. builds the reply
```

1. **The call arrives.**
   The General Counsel picks Omar and clicks Accept.
   [routes.ts](src/requests/routes.ts) receives two facts, which request and which handler, and passes them to the command.
   It makes no decisions itself.
2. **The command takes over.**
   [accept-request.ts](src/requests/commands/accept-request.ts) runs the steps below in order.
   If any check fails, it stops and nothing is saved.
3. **Find Sara's request.**
   [visibility.ts](src/requests/visibility.ts) looks for it among the requests this person may see.
   For anyone else, the answer is "not found", so they never learn that it exists.
   The command also holds the request until it finishes, so two people cannot accept it at the same moment.
4. **Check the person.**
   The request must still be waiting for a decision, and [policies.ts](src/requests/core/policies.ts) must agree that this person may accept it.
   Omar cannot accept Sara's request himself; only the General Counsel can.
5. **Check Omar.**
   [handler-eligibility.ts](src/requests/handler-eligibility.ts) makes sure Omar is an active member of the legal team, and that he is not the one who asked for the help.
   Nobody handles their own request.
6. **Save it.**
   [queries.ts](src/requests/queries.ts) writes the result: Omar is the handler, the request is open, and the deadline clock has started.
7. **Reply.**
   [request-detail.ts](src/requests/request-detail.ts) reads the updated request, and the page shows it with Omar's name on it.

Before it finishes, the command also asks four other features for help:

| Feature | What it does here |
|---|---|
| `organization/` | Says how much time the company allows for this type of request and its priority |
| `legal-team/` | Says which section of the legal team the request now belongs to, if any |
| `audit/` | Records who accepted the request, and when |
| `notifications/` | Alerts Omar in the app, and prepares an email to Sara |

All of this is saved together or not at all.
Omar can never be given a request while its record is missing.
Sara's email leaves a little later, when the every-minute check in `sweep/` sends it.

The other steps of the story work the same way, each with its own file in `requests/commands/`:

| In the story | File |
|---|---|
| Sara submits a request | [create-request.ts](src/requests/commands/create-request.ts) |
| The General Counsel accepts it | [accept-request.ts](src/requests/commands/accept-request.ts) |
| Omar moves it to the next stage | [move-request-stage.ts](src/requests/commands/move-request-stage.ts) |
| Omar asks a question, and Sara answers | [post-message.ts](src/requests/commands/post-message.ts) |
| The work is approved | [approve-request.ts](src/requests/commands/approve-request.ts) |
| Omar closes the request | [close-request.ts](src/requests/commands/close-request.ts) |

## Run it on your computer

You need [Node.js](https://nodejs.org) 26, [pnpm](https://pnpm.io) 12, and [Docker](https://www.docker.com).

```bash
pnpm install
cp .env.example .env
pnpm infra:up
pnpm db:migrate
pnpm seed:demo
pnpm dev
```

In order, these install the packages, create your local settings, start the database, file storage, and a test mailbox, build the tables, add a demo company, and start the backend.

- `pnpm seed:demo` prints the demo accounts and their password.
- The backend runs at `http://localhost:3000`. Open <http://localhost:3000/api/me>: an "unauthenticated" reply means it is working and you are not signed in.
- No real email is sent. Read every message at <http://localhost:58025>.

Before you share a change, run `pnpm check`.
It looks for mistakes in the code and runs all the tests.

## Where to read next

| I want to... | Read |
|---|---|
| Understand the problem and the idea | [docs/IDEA.md](docs/IDEA.md) |
| Know exactly what the product must do | [docs/prd.md](docs/prd.md) |
| See how the system is designed | [docs/design.md](docs/design.md) |
| Write code here | [docs/codebase.md](docs/codebase.md) |
| Know why something was decided | [docs/decisions/](docs/decisions/) |
| See what is built and what comes next | [docs/roadmap.md](docs/roadmap.md) |
| Work with the web pages' repository | [docs/cross-repo.md](docs/cross-repo.md) |

## Licence

Proprietary, all rights reserved.
