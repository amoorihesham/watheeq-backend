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

### One action, step by step

Let's follow step 2 of Sara's story: the General Counsel picks Omar and clicks Accept.
Each box below is one step, and the names inside it are the functions that run, in order.

```mermaid
flowchart TD
    subgraph s1["1. Receive the call"]
        direction LR
        a1["actorOf"] --> a2["acceptRequest"]
    end
    subgraph s2["2. Find Sara's request"]
        direction LR
        b1["findVisibleRequestForUpdate"] --> b2["visibleRequests"]
    end
    subgraph s3["3. Check the person"]
        direction LR
        c1["findManagerOfStamp"] --> c2["canAccept"]
    end
    subgraph s4["4. Check Omar"]
        direction LR
        d1["isEligibleHandler"] --> d2["findAssignableUser"]
    end
    subgraph s5["5. Work out the details"]
        direction LR
        e1["slaMinutesFor"] --> e2["findSectionStampFor"]
    end
    subgraph s6["6. Save everything together"]
        direction LR
        f1["updateAcceptedRequest"] --> f2["recordAuditEvent"] --> f3["notifyUser"] --> f4["queueEmail"]
    end
    subgraph s7["7. Reply"]
        direction LR
        g1["getRequestDetail"]
    end
    stop(["Stop and say why.<br/>Nothing is saved."])

    s1 --> s2 --> s3 --> s4 --> s5 --> s6 --> s7
    s2 -. "not found" .-> stop
    s3 -. "not allowed" .-> stop
    s4 -. "wrong person" .-> stop
```

**Step 1. Receive the call.**
This is the route, the door of the feature.
It learns who is calling and what they want, then hands over. It decides nothing itself.

| Function | Its role |
|---|---|
| `actorOf` | Says who is signed in and what they may do. Here, the General Counsel. |
| `acceptRequest` | The command. It runs steps 2 to 6 from start to finish. |

**Step 2. Find Sara's request.**
A person who may not see the request gets "not found", so they never learn that it exists.

| Function | Its role |
|---|---|
| `findVisibleRequestForUpdate` | Fetches the request and holds it, so two people cannot accept it at the same moment. |
| `visibleRequests` | Used by the function above. Limits the search to the requests this person may see. |

**Step 3. Check the person.**
The command first makes sure the request is still waiting for a decision.
Then it gathers the facts and asks the rule.

| Function | Its role |
|---|---|
| `findManagerOfStamp` | Finds the manager of the request's section, if it has one. This is one of the facts handed to every rule. |
| `canAccept` | The rule. Answers yes or no: may this person accept this request? Sara can see her own request, but she would get a no. |

**Step 4. Check Omar.**
The person is allowed to accept, but is Omar a valid choice?

| Function | Its role |
|---|---|
| `isEligibleHandler` | Answers yes or no: may Omar do this work? It says no if he is the one who asked for the help. |
| `findAssignableUser` | Used by the function above. Checks that Omar's account is active and that his role lets him work on requests. |

**Step 5. Work out the details.**
Every check has passed. Two facts are still needed before saving.

| Function | Its role |
|---|---|
| `slaMinutesFor` | Says how much working time the company allows for this type of request and its priority. |
| `findSectionStampFor` | Says which section of the legal team the request now belongs to, based on Omar's section. |

**Step 6. Save everything together.**
These four are saved as one: either all of them happen or none do.
So Omar can never be given a request with no record of who gave it to him.

| Function | Its role |
|---|---|
| `updateAcceptedRequest` | Makes Omar the handler, opens the request, and starts the deadline clock. |
| `recordAuditEvent` | Writes down who accepted the request, and when. |
| `notifyUser` | Tells Omar, inside the app, that he has new work. |
| `queueEmail` | Puts an email to Sara in the waiting list. The every-minute check sends it. |

**Step 7. Reply.**
The command is done, and the route takes over again.

| Function | Its role |
|---|---|
| `getRequestDetail` | Reads the updated request and builds the reply, so the page can show Omar's name on it. |

The other steps of the story follow the same pattern: receive, find, check, save, reply.
Each one has its own command:

| In the story | Command |
|---|---|
| Sara submits a request | `createRequest` |
| Omar moves it to the next stage | `moveRequestStage` |
| Omar asks a question, and Sara answers | `postMessage` |
| The work is approved | `approveRequest` |
| Omar closes the request | `closeRequest` |

To read any of these functions, search the code for its name.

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
