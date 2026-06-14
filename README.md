# Antipode

![Antipode — Gain Architectural Control](assets/antipode.jpeg)

**Gain Architectural Control.** The world your service thinks is real.

A small Node server that plays every external system MyService calls — **Directory**, **Accounts**,
**Balances**, **Holds**, **Fees**, **Labels** — on one port, and *remembers what
happened*. It replaces the canned WireMock mappings that used to sit here.

It also drives the systems that call **MyService**: `POST /__admin/simulate/claims` publishes a
generated claim document through Scan intake, Queue intake or Partner feed, and
`POST /__admin/simulate/deposit` puts money on an account and announces it on Balances's
movement feed — each over its real transport. See
[Simulating inbound documents](#simulating-inbound-documents) and
[Simulating account operations](#simulating-account-operations).

All of it has a **console** at <http://localhost:8090/>, if you would rather click
than curl.

## Why not WireMock

**First, what WireMock actually does**, because two things are commonly said against it that are not
true and a comparison resting on them falls over on contact with anyone who knows the tool. It has an
admin API: you `POST /__admin/mappings` and the stub is live, `DELETE` and it is gone, and
`POST /__admin/mappings/reset` reloads the files from disk — **no restart, for any of it**. And it is
not limited to canned answers: **Scenarios** are a genuine state machine (`requiredScenarioState` →
`newScenarioState`), so *"the first call returns 202 and the second 409"* is native. Fixed and random
delays, dribbled responses and connection resets are built in too, so fault injection is not a
difference either.

**The difference is not stateful versus stateless. It is *derived* state versus *enumerated* state.**

A scenario makes you author every state's response *and* the transitions between them: the balance
before the hold, the balance after the hold, and the edge joining them. Antipode holds a world and
computes the response from it — `POST /api/holds` subtracts from `balances.json`, and the next balance
call *calculates* its answer. Nobody wrote "the reduced balance response" down. You state the rule
once and every consequence follows from it.

That distinction bites in two places, and they are the two the codebase this was built for turns on.

**Values that did not exist when the mapping was written.** Almost every hard decision in that
codebase is about what happens when it calls a system **twice** — bounded retries on an ambiguous
outcome made safe by an `Idempotency-Key`, a freeze attempt staged before the call and resumed by a
reconciler that cannot know whether the first one landed, a payout reconciler resending a transfer
under the payout's own key. The key is minted at runtime, milliseconds ago. Antipode stores it against
a reference *it* minted and hands that same reference back on replay, for any key at all. A mapping
cannot match a key nobody knew about, or return a reference nobody wrote down; reach for the state
extension to fix that and you are writing code anyway, inside somebody else's framework. So *"the
retry was recognised"* and *"we just did it again"* stay indistinguishable — the one question those
designs exist to answer.

**Combinatorics.** Freeze 300 € of a 1250 € account, a 500 € deposit lands, release 100 €, freeze
again against the new gap. Every step's correct answer is arithmetic over the steps before it. With
enumerated stubs you author each reachable state, and the set is not bounded. With a fixed balance you
do not even reach step two: the next read says 1250 € forever, so no local run can show a second
freeze finding less money than the first.

**Authoring is the same point in different clothes: you edit the world, not the answers.**
`vim data/balances.json`, drop a balance to `100.00`, mark an account `CLOSED` — that is editing a
*fact*, and every endpoint that reads it now agrees. Editing one mapping edits one *answer*, and its
neighbours know nothing about it.

**What this costs, stated plainly.** Antipode is bespoke code — `services/balances.mjs` is JavaScript
somebody maintains, where a mapping is declarative JSON any engineer can add without reading the
source. WireMock also brings record-and-playback against a real backend, a verification API for
asserting what was called, proxying, gRPC and GraphQL, and a large community; none of that is here.
*"We wrote our own mock server"* is a sentence that has aged badly in plenty of codebases, and it is
only worth saying when the world is the thing being tested.

**Which is why they are not competitors, and the codebase this came from still runs both.** Its
adapter tests use WireMock in-process, one instance per test, because there you want to pin one exact
interaction and assert that it happened. Antipode is the world you *explore*: one process, several systems
that agree with each other, state that survives a restart, and a clock you can wind backwards.

| | WireMock | Antipode |
|---|---|---|
| unit of authorship | a response | a system's rules |
| what a test asserts | this exact call happened | the world ended up in this state |
| scope | one test, isolated | one world, shared across a session |
| state | scenario transitions you enumerate | a store you mutate and query |
| cost | mappings anyone can write | code somebody maintains |

## Running

`docker compose up` starts it on **http://localhost:8090** (the `antipode` service), the same port
the WireMock instance used — so `application-local.yaml` is unchanged. Run the app with the `local`
profile to point every real adapter at it:

```bash
./gradlew bootRun --args='--spring.profiles.active=local'
```

Then open <http://localhost:8090/> for **the console** — every endpoint below as a form, with the
options in dropdowns and the response beside them. It opens on a **live map**: MyService in the
middle, the channels that call it on the left, the six systems it calls on the right, each with a
lamp. Every call travels its wire as it happens, at the speed it actually took, so a slow system is
something you watch rather than read — and it travels **in both directions**, because a document
pushed through Scan intake is traffic too: the core counts `in` and `out` separately, and `reset counts`
zeroes them. **A burst is one dot, not a hail of them**: more than five calls down the same wire in
the same tick arrive as a single larger dot carrying `×43`, because forty-three identical dots is
not forty-three things happening, it is one thing happening forty-three times, and it reads as a
glitch to anyone watching. Five and under stay separate and unlabelled — a few dots trailing down a
wire *is* what a few calls look like, each keeping its own flight time, which is its own latency. The numbers beside the cards come from the server's own counters rather than
from counting rows, so `count=100` says `×100` — the log holds the last 500 calls, and a hundred
documents plus everything the app does about them rolls straight past that. **Clicking a system fans out the calls we make on it**, each on
its own wire to the right: what it is, who in the app makes it, how many times and what the last one
answered — click one for that call in full, idempotency key included. The power button breaks a
call, or the whole system if you press the one on its card; the clock makes it slow; `down` and
`slow` in the bar decide *how* (a `504` behaves nothing like the `422` the app accepts as an answer,
and 3s versus 8s straddles its own read timeout). Clicking again brings it back — worth doing while
traffic is flowing, because the call you just broke visibly dies short of the node. `Esc` closes the
system again. **A channel carries the same two buttons**: the sliders open **what it sends**, the
triangle **sends it**. The panel is the form for that channel, beside its card — the three axes, the
count, the overrides, the agent's own steps for a manual upload, or the deposit's type and amount for
the Balances feed — and `save` keeps it and closes; the triangle is what delivers, down that card's own
transport, with whatever was last saved (on a fresh page, the defaults that reach a decided
claim). It is not a copy of the form in the cards below, it is that form, moved up onto the map
and put back when the panel closes, so the dozen options a simulated document has are stated once
rather than twice. **The form is shared; the answers are not** — each card keeps its own set, and the
card down the page keeps the set it had before the form came up, so turning Queue intake up to 1000
documents leaves Scan intake at one. What it configures is the **document**; the card you press is the
**transport** — which is why the panel does not ask for the channel (the card said) or the market
(the channel says, except on a manual upload, where an agent chooses).

**The last card in that lane is `Custom call`** — dashed, because it is the one card with no shape of
its own: any method, any path **on MyService**, with the query, headers and body you type. Its second
line is not a description but the call itself. What it does *not* have is a different destination —
every card in this lane ends at the core, because everything in this lane is something arriving at
the app, and it is [`POST /__admin/call`](#calling-the-app--post-__admincall) that makes it, so the
beam, the count and the log row are the same kind of fact as Scan intake's. It is the escape hatch: every
other form here is one delivery this console already knows how to make, and this is for the ones it
does not model, or for the ones you want to make *wrong* on purpose — a submit carrying a body no
real client would send, the same `Idempotency-Key` twice, a task started by somebody who never took
it. The path field offers every path the app publishes, read from the app's own `/v3/api-docs`.
Whatever the app calls in answer lights the right-hand side on its own, which is the whole picture in
one press. Below that, the id fields offer the
customers and accounts that exist, URLs in a response are clickable, and `⌘/Ctrl+Enter` fires the
form you are in. It is `console.html`, served from disk on each request, so editing it needs no
restart.

**The world starts empty and persists.** There is no seeded cast: `POST /__admin/reset` leaves a
world with nobody in it, and you build the one you want ([Building a world](#building-a-world)).
`data/` is kept across restarts, so the container no longer invents a fresh set of strangers on every
boot — which used to leave every case in the app's database pointing at customers who no longer
existed.

Standalone, without Docker (Node 18+, no `npm install` — there are no dependencies):

```bash
cd antipode && node server.mjs                  # or: ANTIPODE_PORT=8091 node server.mjs
```

| Variable | Default | |
|---|---|---|
| `ANTIPODE_PORT` | `8090` | |
| `ANTIPODE_DATA_DIR` | `./data` | where live state is written |
| `ANTIPODE_RABBIT_URL` | `http://rabbitmq:15672` | use `http://localhost:15672` outside Docker |
| `ANTIPODE_RABBIT_USER` / `ANTIPODE_RABBIT_PASS` | `myuser` / `secret` | matches `compose.yaml` |
| `ANTIPODE_KAFKA_BROKER` | `kafka:9092` | simulation only; `localhost:9092` outside Docker |
| `ANTIPODE_APP_URL` | `http://host.docker.internal:8080` | where Scan intake posts, and where `POST /__admin/call` calls |
| `ANTIPODE_S3_CONNECT` | `host.docker.internal:9000` in compose | where to reach the object storage the app's presigned URLs name; unset, the URL's own host |
| `ANTIPODE_QUEUE_INTAKE_TOPIC` / `ANTIPODE_FRENCH_QUEUE` / `ANTIPODE_ACCOUNT_OPERATIONS_TOPIC` | the `application.yaml` defaults | simulation only |

## Layout

```
server.mjs          routing, fault injection, admin API
simulate.mjs        the other direction: publishing documents and deposits *into* the app
customers.mjs       building the world: customers, their accounts, their labels
console.html        the admin API with buttons on it, served at /
rewind.sql          the time machine's statements, shared by rewind.sh and POST /__admin/rewind
services/           one module per external system: its endpoints and its rules
lib/                store, HTTP, the request log, money, AMQP publishing, Kafka producer, PDF rendering
seed/               committed starting state, one file per system
data/               live state — gitignored, created from seed/, safe to delete
```

`data/*.json` is re-read whenever it changes on disk, so **editing a file takes effect on the next
request** — no restart, no admin call. Broken JSON is logged and the last good state keeps serving.

## What each system does

### Directory — `POST /api/customers/search`

Real matching against the roster in `directory.json`, using the adapter's own rule: last name + DOB, or
last name + city + zip when the document has no DOB (a tracked decision); a first name narrows further, and so does
the case's own market. None / one / several ⇒ `NoMatch` / `Match` / `MultipleMatches`.

The roster starts **empty**, and everyone in it got there because something asked for them — a
`POST /__admin/customers`, or a simulated document that had nobody to name. Ids are minted at that
moment and are random: there is no fixed cast to memorise, and nothing pre-baked to be surprised by.
See [Building a world](#building-a-world).

- **Anna + Bernd Schmidt** share a last name and DOB — search without a first name for
  `MULTIPLE_MATCHES`. `POST /api/customers/search` itself doesn't collapse this the way the app's
  `findCustomer` does — it always returns every match, details included; the app's `search` port
  (Round 21) is what an agent's manual customer search calls to browse them.
- **`legalEntity` narrows like every other field.** A case is only ever linked to a customer of its
  own market, so the app sends `legalEntity` with the automatic match *and* filters the answer on it
  again — a `GERMANY` customer is simply not a candidate for a French claim, and a roster entry with
  no entity at all is a candidate for nobody. The **agent-facing search sends no entity**, on purpose:
  it is the screen an agent reaches *because* automation refused, and it shows each candidate's
  `legalEntity` so they can see why and link them anyway if that is the right call. Point a
  `partner-feed` document at a German customer to watch it: `NO_MATCH`, escalated for an agent.
- **`lastName: "Nomatch"`** always misses (`neverMatchLastNames`).
- **`mode: "strict"`** (default, Round 21) makes an unrecognized name a genuine `NoMatch` — the
  document dead-ends into manual review, same as the real bank's search would. Resolve it by hand:
  an agent calls the app's customer search (looser than this endpoint's own match rule — a bare last
  name is enough) and passes the id it found straight into `POST /documents/{id}/submit`. Set
  `"mode": "auto-register"` for the old convenience — unknown names get added to the roster with a
  stable derived id and returned as a match, so any name typed into Swagger flows through to a
  claim on its own (and resolves to the *same* customer next time) — but then
  `NoMatch`/`MultipleMatches` can no longer be driven by just inventing a name.

### Accounts — `GET /api/customers/{customerId}/accounts`

A customer we have not seen gets accounts invented from `accountTemplates`, written down, and
registered with Balances at their opening balances. Ids are derived from the customer id, so they are
identical on every later call. That is the **fallback** — it covers customers nobody set up (the ones
simulate invents for the label and namesake scenarios); for a customer you care about, say what you
want instead: [Building a world](#building-a-world).

Nothing is seeded, so every account is one somebody asked for. A customer created with no accounts
hard-rejects on eligibility; one with a `CLOSED` or `BLOCKED` account has it dropped from the draining
order by `AccountsBalancesAccountFunds` — both a click away in the console, or an edit in `accounts.json`.

### Balances — `POST /api/accounts/balances`, `POST /api/payments`

Accounts are `{ balance, held }` and report `balance - held`. Holds adds to `held` and gives it
back on release.

Payments honour `Idempotency-Key`: a resent key returns the original `paymentReference` and bumps
`attempts` instead of transferring again. `MovementClient`'s KDoc flags that as an *assumed,
unverified* contract — locally it is at least exercised now.

Amounts come back as JSON numbers with two decimals (`1250.00`, not `1250`): the app parses them into
`BigDecimal`, and `Money` equality is scale-sensitive.

### Holds — `POST /api/holds`, `POST /api/holds/{ref}/release`

- **Replayed `Idempotency-Key` ⇒ the original `holdReference`, no second hold.** This is what
  `AcquireReservationUseCase`'s resumed attempt is betting on.
- **Insufficient funds ⇒ 422** with a plain-text reason (in the adapter's
  `BUSINESS_REJECTION_STATUSES`), so the use case takes the `ReservationRejected` branch and abandons the
  staged attempt. Drop a balance in `balances.json` to trigger it. `rejectWhenInsufficientFunds: false`
  turns the check off.
- Releases are **not** deduplicated — matching the adapter, which mints a fresh key per release.
  Partial releases supported; `remaining` is what is still held.

### Fees — `POST /api/fees` (+ RabbitMQ callbacks)

The one system whose answer does not come back in the response: 202 means *queued*, and the outcome
arrives later on RabbitMQ for `BillingNotificationListener`. So the mock does both halves — after
`autoChargeAfterMs` (default 10s) it publishes the `CHARGED` notification and the fee's
`PENDING → REQUESTED → CHARGED` lifecycle completes locally. Set `autoChargeAfterMs` to `null` to
drive it by hand.

Publishing goes through RabbitMQ's HTTP management API, so there is no AMQP client to depend on. The
queue is declared by the app, so a notification published while the app is down is dropped by the
broker — the log says so (`routed: false`) rather than pretending.

### Labels — `GET /api/customers/{customerId}/labels`

Compliance labels, the list both of Claims' compliance ports read in the eligibility decision:
`RESTRICTED_FLAG` escalates the claim to review, `INACTIVE` hard-rejects it, anything else is ignored. A
customer with no entry answers `{"labels":[]}` with a **200, never a 404** — the app's adapter fails
closed on any non-2xx, because reading "not found" as "screens clean" would be the silent-negative
defect the real integration exists to prevent.

The seed is empty on purpose, so the roster screens clean and `scenario=complete` still reaches a
decided claim. To hit a compliance stop: use the `aml-flagged` / `deceased` simulation
scenarios below, or hand-edit `data/labels.json` — `{"labels":{"<customerId>":["RESTRICTED_FLAG"]}}` —
which applies to the next request.

## Building a world

The world starts with nobody in it. Four systems have an opinion about a customer — Directory says they
exist, Accounts says what they hold, Balances says what is in it, Labels says what compliance thinks —
and until now the only ways to get one were a random regeneration on every container start, or
Accounts's auto-provisioning fallback inventing four accounts behind your back. One call writes to
all four:

```bash
# a customer with the standard four accounts at template balances
curl -X POST localhost:8090/__admin/customers -H 'Content-Type: application/json' \
  -d '{"firstName":"Nadia","lastName":"Berger","dateOfBirth":"1982-05-06","city":"Berlin","zipCode":"10115"}'

# or say exactly what they hold — and what compliance thinks of them
curl -X POST localhost:8090/__admin/customers -H 'Content-Type: application/json' \
  -d '{"lastName":"Steinbach","dateOfBirth":"1970-02-14","city":"Berlin","zipCode":"10115",
       "accounts":[{"category":"MAIN","balance":"100.00"},
                   {"category":"SAVINGS","balance":"50000.00","status":"BLOCKED"}],
       "labels":"RESTRICTED_FLAG"}'
```

| | |
|---|---|
| `GET /__admin/customers` | everyone, joined across the four systems — the read model the console's id pickers use |
| `GET /__admin/customers/{id}` | one of them |
| `POST /__admin/customers` | create. **Every field is optional** — an empty body invents a whole, matchable person; `accounts` defaults to the templates, `[]` gives none |
| `POST /__admin/customers/{id}/accounts` | add one (or an array), with the exact `category`, `status` and `balance` |
| `GET /__admin/account-defaults` | what an account opens at when that `balance` is omitted — the category's `accountTemplates` amount, or Balances's `defaultBalance` for a category no template covers. Configuration, not contents: it is what a *new* account would hold, which is why it is not in the listing above |
| `POST /__admin/customers/{id}/labels` | `{"labels":["RESTRICTED_FLAG"]}`, or `[]` to clear |

**`legalEntity` (default `GERMANY`) decides which market's documents can reach them**, and is written
into Directory's roster as well as Accounts's record — one customer, one entity, whichever system you
ask. Create a `FRANCE` customer before simulating a `partner-feed` document, or the claim will
register and then dead-end on `NO_MATCH`:

```bash
curl -X POST localhost:8090/__admin/customers -H 'Content-Type: application/json' \
  -d '{"lastName":"Moreau","dateOfBirth":"1984-11-23","city":"Lyon","zipCode":"69002","legalEntity":"FRANCE"}'
```

**Why it is worth the trouble: every number downstream becomes one you chose.** A customer holding
exactly `100.00`, sent a claim for `5000.00`, produces a hold of exactly `100.00` — then a `60.00`
deposit produces a second hold of exactly `60.00`. Nothing to subtract from a random opening balance
to check the arithmetic.

The account fields are the eligibility and draining branches, spelled out: a `BLOCKED` account
escalates the decision (`ACCOUNT_BLOCKED`), `CLOSED` drops out of the draining order, no open account
at all is a hard reject, and `category` is the §7 draining order itself. `labels` reaches compliance
— the same two the app reads, `RESTRICTED_FLAG` and `INACTIVE`.

Anything you leave out is invented, from the same pool of names and addresses a generated document
draws on (`lib/people.mjs`), so `POST /__admin/customers` with no body at all is a whole customer:
named, matchable on both rules (a tracked decision), with the standard accounts. Say only what you need to be able
to recognise later — usually a last name, because that is what a document's `overrides` will name.
A field set explicitly to `null` stays null, which is how to build the unmatchable cases on purpose.

**A simulated document creates its own customer when the roster is empty**, through this same call —
otherwise every run against a fresh world would name somebody who exists nowhere and dead-end on
`NO_MATCH`. It says so in the response, and the customer it made is a customer like any other: listed,
random id, standard accounts, reusable by the next document.

A customer needs a last name to be matched at all, and a date of birth *or* a city and zip to be
matched unambiguously (a tracked decision). Nulling those out is allowed — it is how you drive `NO_MATCH` — and the
response says so, rather than letting you wonder later why every document dead-ends.

## Simulating inbound documents

Everything above plays a system MyService *calls*. This plays the four that call **it** — three
automated intake channels and an agent — so a local run can start where the product actually starts,
with a document arriving:

```bash
# one German OCR document through Queue intake, on Kafka
curl -X POST localhost:8090/__admin/simulate/queue-intake

# an agent uploading a scan and working it through to a case
curl -X POST localhost:8090/__admin/simulate/manual

# five, mixed across all four channels, mixed scenarios
curl -X POST 'localhost:8090/__admin/simulate/claims?channel=random&scenario=random&count=5'
```

`GET /__admin/simulate` prints the options. Each channel is driven over its **real** transport, so the
actual listener, deserialization and idempotency guard run — this is not a shortcut into the use case:

| channel | market | transport |
|---|---|---|
| `scan-intake` | GERMANY | REST multipart to `ANTIPODE_APP_URL` — `data` + a generated `file` |
| `queue-intake` | GERMANY | Kafka (`lib/kafka.mjs`), the scan inline as base64 |
| `partner-feed` | FRANCE | RabbitMQ, one message per document, sharing a `batchId` |
| `manual` | DE or FR | REST, as an agent — the eight calls below |

### The manual channel

The other three are a system delivering data. Manual is a **person**, and the eight calls it makes
are the reason it is worth simulating rather than curling:

```
POST /api/files/upload-url          a presigned slot; no bytes cross the backend
PUT  {uploadUrl}                    the scan, straight to object storage
POST /api/intake/manual             the document is born — data EMPTY — and a task opens with it
GET  /api/tasks                     that task, at the top of the market's queue
POST /api/tasks/{id}/assign         off the queue
POST /api/tasks/{id}/start          and into progress — without this the next call is a 409
PUT  /api/documents/{id}/data       the agent types the claim in
POST /api/documents/{id}/submit     and submits it, which is where a claim appears
```

An OCR document arrives *with* its data, so one call reaches a claim. A manual one arrives
empty by design, and the twenty fields a human would retype into Swagger first are exactly the ones
the generator already has — so it fills them from the same rules, in `CorrectDataRequest`'s flat
shape. `AmendDocumentUseCase` refuses an agent's edit with `TASK_NOT_IN_PROGRESS` unless that agent
has the document's task started, so the task steps are not ceremony: skip them and every simulated
manual document stays empty.

Stop wherever the state you want is: **`fillData=false`** leaves the empty document and its open
task, which is what an agent's worklist actually shows; **`submit=false`** leaves it filled in but
still `RECEIVED`. `market` (GERMANY or FRANCE — manual is the one channel that is not a single
market's pipeline) and `agent` are the other two options. `scenario=incomplete` is worth a look here:
the submit comes back `422 incomplete data: …`, the document keeps its task, and the response says
so rather than calling it an error.

The scan really is PUT to object storage, at the presigned URL the app minted against *its own* S3
endpoint — which inside Docker this container cannot reach, and whose signature covers the host, so
it cannot simply be rewritten. `lib/s3.mjs` connects to `ANTIPODE_S3_CONNECT` while sending the signed
`Host`, the way a proxy would.

**The customer on a generated document comes from the live Directory roster**, so the claim resolves to
a real customer, whose accounts Accounts invents and Balances funds — one call reaches a registered,
decided claim with money behind it. Purely random names could not do that: under the default
`strict` mode an invented name is a genuine `NoMatch`, so every simulated document would dead-end.

**From the roster of that document's own market**, since a case is never linked to another entity's
customer: a `partner-feed` document draws a `FRANCE` customer, and creates one if the roster holds
none — so a German-only world still reaches a decided French claim in one call instead of
dead-ending on a `NO_MATCH` nothing in the request asked for. Override the customer and the same rule
applies to whoever you named: the response says so when they exist but in the wrong entity, which is
otherwise indistinguishable from a typo.

**A French run records an the allowance first, if none is on record.** France freezes once, at acceptance, and
sizes that freeze against the *monthly allowance* — a figure the French government
announces and no integration sends us, so the app keeps it as agent-recorded reference data and, with
none on record for the day, hands **every** French freeze to an agent rather than guessing the floor
(20-hold §3c). Correct, and a dead end for anyone trying the happy path, so a run that will produce
a French document `POST`s one (635.71 EUR, from today) through the app's own
`/api/admin/hold/reorder-levels` — never by writing to its database — and says so in the
response `notes`. Record your own beforehand and it is left alone.

**A second French claim inside 30 days goes to an agent — unless it came in the same batch.** The
automatic freeze is for a customer with no *other delivery's* claim accepted in the last thirty days
(a tracked decision1). The distinction is easy to see here, because `count` shares one batch id across the run:

- `channel=partner-feed&count=2` with the same customer ⇒ **one batch, two orders**. Both stay
  automated, and the payout run splits what was frozen equally between them — one delivery is one
  priority tier.
- Two separate calls ⇒ **two batches**. The second claim's freeze arrives as a `FREEZE_CREATION` task
  with `RECENT_ACCEPTANCE` in its `context`.

Place an agent's freeze by hand with `POST /api/claims/{id}/hold/freeze` — it is sized
against the balances captured when *that* claim was accepted, so a deposit simulated in between is
out of its reach however long you wait.

**Partner feed always files `WHOLESALE`.** It is the FR tax pipeline, its message carries no
type field, and `PartnerOrderListener` registers one — so an `overrides` naming another type
is pinned back and reported as ignored, rather than echoed as a type the app never saw. The other
three channels carry the type on the wire and take whatever you give them.

Which is why the dead ends are reached **on purpose** instead — and along **three independent axes**,
because that is what they are. Each one stops the document somewhere else:

| axis | values | where it stops |
|---|---|---|
| `data` | `complete` · `incomplete` · `random` | **intake**: required fields dropped → `INCOMPLETE_DATA` → `ManualReviewRequested` (a tracked decision7) |
| `customer` | `match` · `no-match` · `multiple` · `random` | the **eligibility decision**: `NO_MATCH` (a tracked decision), or `MULTIPLE_MATCHES` |
| `labels` | `none` · `RESTRICTED_FLAG` · `INACTIVE` · `random` | **compliance**: escalated for review, or hard-rejected `PRODUCT_INACTIVE` |

They compose, which is the point of splitting them: `data=incomplete&labels=INACTIVE` is an incomplete
document for a deceased customer — a combination the old single `scenario` list had no name for, and
would have had to grow multiplicatively to express. Pass several labels comma-separated
(`labels=RESTRICTED_FLAG,INACTIVE`) to watch `AcceptancePolicy` reject on deceased before it reviews on restriction.

`scenario` still works as shorthand for the six combinations that were named, and every documented
one-liner still reads the same way:

| `scenario` | `data` | `customer` | `labels` |
|---|---|---|---|
| `complete` (default) | complete | match | — |
| `incomplete` | incomplete | match | — |
| `unknown-customer` | complete | no-match | — |
| `multiple-matches` | complete | multiple | — |
| `aml-flagged` | complete | match | `RESTRICTED_FLAG` |
| `deceased` | complete | match | `INACTIVE` |
| `random` | rolled | rolled | rolled |

An explicit axis overrides the part of the shorthand it names, so `scenario=deceased&data=incomplete`
is exactly what it looks like.

**A run cannot always reach what it asked for, and says so.** `AcceptancePolicy` decides in order:
claim type, then the customer match, then rejections, then reviews — so an `EXPEDITED` or `BACKORDER`
claim escalates before compliance is ever consulted, and `customer=multiple` settles the decision
before a label is read. Ask for a combination like that and the response carries a note naming what
pre-empted it rather than leaving you to wonder why the label did nothing.

`customer=multiple` **adds** the namesake it needs (same last name + DOB, different first name and
id): the seed roster is randomly generated and rarely contains such a pair. A `labels` run likewise
**adds** the customer it labels — a fresh one rather than a labelled roster pick, so later default
runs don't quietly start drawing a flagged customer. Both are mutations of state that outlive the
call, so they are reported in the response — `POST /__admin/reset/directory` (and
`/__admin/reset/labels`) undoes them.

Other options: `count`, `parallel`, `seed` (any string — replays a run exactly; the seed used is
always returned), `dryRun` (build the payloads, send nothing), and `overrides`, merged field by field
into every generated document — `{"customer":{"lastName":"Muller"}}` keeps the rest of the generated
customer, and an explicit `null` clears a field, which is how to ask for a specific defect. The
console lists a whole document — every field, with the values each one accepts — under the overrides
box.

**`parallel` is how many of them are in flight at once** (default 8, `1` for one after another). It
exists because a `count` used to be a queue: an Scan intake document is a synchronous request that does not
answer until the app has searched Directory, read Accounts, screened Labels and asked Balances for
balances, and manual makes eight calls per document, so ten of either was ten of those round trips
end to end — long enough that the first was finished before the second was sent, which is the one
thing a batch is not. The four channels run concurrently now too. Keep the window sane: the app holds
fifteen database connections and gives up waiting for one after three seconds, so a very wide window
does not arrive faster, it arrives as timeouts.

The response says what happened to each document, per channel: the Kafka partition/offset, the AMQP
`routed` flag, or Scan intake's `202` with the `documentId` and `fileId` the app minted. It also gives the
**`customerId`** of the roster entry the subject was drawn from — the id every follow-up needs (a
deposit for them, their pool, their holds) and the one thing the document itself cannot carry. It is
`null` exactly where no one is meant to match: `unknown-customer`, or an empty roster.

The scan the DE channels deliver is a real one-page PDF (`lib/pdf.mjs`) rendered from the same fields
the message carries, so "does the extracted data match the document" is a question an agent screen can
actually be judged on.

## Simulating account operations

The intake channels deliver claims. **Balances's movement feed** delivers what happens to the
money afterwards — deposits and hold changes, one Kafka stream into Hold — and it is the trigger
behind the DE trickle story: a claim is `ACTIVE`, funds fall short, and every later deposit is frozen
up to the remaining gap.

```bash
# €500 onto the account of whoever Holds is holding money for right now
curl -X POST localhost:8090/__admin/simulate/deposit

# a specific customer, a specific account, a specific amount
curl -X POST localhost:8090/__admin/simulate/deposit -H 'Content-Type: application/json' \
  -d '{"customerId":"…","accountId":"…","amount":"120.50"}'

# give a hold back — the gap reopens for the next deposit
curl -X POST localhost:8090/__admin/simulate/hold-release
```

**A deposit is two facts that have to agree, which is why this is an endpoint and not a one-line
`kafka-console-producer`.** Balances's balance grew, *and* the feed says so. The freeze the message
triggers is checked by Holds against that balance, so a hand-written record with no credit behind
it is refused for insufficient funds every single time — which reads exactly like a broken deposit
path and is really a missing half. So it credits Balances first, publishes second, and reports both
halves and the resulting balance:

```json
{
  "type": "DEPOSIT",
  "customerId": "cabd059f-…", "accountId": "5030d7c7-…",
  "amount": 800.00, "valueDate": "2026-08-15T06:55:24.257Z",
  "credited": 800.00,
  "balances": { "before": { "balance": 5774.07, "held": 5774.07, "available": 0.00 },
             "after":  { "balance": 6574.07, "held": 5774.07, "available": 800.00 } },
  "delivery": { "transport": "kafka", "topic": "myservice.hold.account-operations", "offsets": 0 }
}
```

Nothing about the app's side is shortcut: the record goes onto the real topic, so
`MovementListener` deserializes it, composes its `IdempotencyKey` from the record's own
topic/partition/offset, and the use case runs in its own transaction. The hold it produces carries
the message's `valueDate`, and matures a month and a day after it (a tracked decision) — not after the freeze.

| option | |
|---|---|
| `customerId` | whose pool reacts. Default: the customer behind Holds's newest live hold — i.e. whoever you were just working on |
| `accountId` | default: their first `ACTIVE` Accounts account; for a release, the account of their newest hold |
| `amount` | default `500.00`; a release defaults to that hold's full remaining amount |
| `currency` · `valueDate` | default `EUR` and now. `valueDate` is an ISO-8601 instant |
| `count` | 1..5000 records, credited once for the total — each record is its own delivery, so its own idempotency key |
| `type` | `DEPOSIT` or `HOLD_RELEASED`; `POST /__admin/simulate/hold-release` is the path form |
| `credit` | `false` — publish without adding the money, so the freeze has only what was already available and Holds can refuse it 422 (the `ReservationRejected` branch) |
| `dryRun` | `true` — return the exact record bytes, send nothing, change nothing |

`HOLD_RELEASED` releases against Holds instead of crediting Balances, oldest hold first, because the
release it announces is one that happened *outside* MyService (a competing hold, an expiry): the
app is only told about it, it never asks. Announce more than the account holds and the app cannot
match it either — `IncompleteRelease`, the retry topics, then the DLT — which is the point when that
is the branch you want; the response says so when it happens.

Two dead ends worth reaching on purpose:

```bash
# below the €1 de-minimis floor: observed, not frozen (a tracked decision/a tracked decision4)
curl -X POST 'localhost:8090/__admin/simulate/deposit?amount=0.40'

# announce money that never arrived: Holds refuses the freeze, the attempt is abandoned
curl -X POST 'localhost:8090/__admin/simulate/deposit?amount=5000.00&credit=false'
```

## Calling the app — `POST /__admin/call`

The two sections above simulate a **modelled** delivery: each one knows what a document or an account
operation looks like on the wire, and asks you only for the parts that vary. This one models nothing.
It sends the method, path, headers and body you hand it, at MyService, and answers with the app's own
status, bytes and content type — a use case that says 422 reads as a 422 here, not as a 200 wrapping
one. A `502` is this server's, and means the call never left.

```bash
curl -X POST localhost:8090/__admin/call \
  -H 'Content-Type: application/json' \
  -d '{"method":"POST","path":"/api/tasks/<id>/start","body":{"agent":"ops-anna"}}'
```

| field | |
|---|---|
| `method` | default `GET` |
| `path` | required, and on the app (`ANTIPODE_APP_URL`) — starting with `/` |
| `headers` | `{"Idempotency-Key":"..."}`. `Content-Type` defaults to `application/json` when there is a body |
| `body` | an object, or **a string sent byte for byte** — including one that is not JSON at all, which is how to ask an endpoint what it does with the malformed body a real client will send it one day |

Two reasons it is a route here rather than a `fetch` in the console: the browser cannot make that
call — the app allows the SPA's origin alone for `/api/**`
(`myservice.web.cors.allowed-origins`) — and a call made from a browser tab is not traffic anything
on the map ever saw. Coming through here it is one delivery like the rest: logged (as *the call it
made*, not as the envelope it arrived in), counted, and drawn down the custom card's wire into the
core.

It deliberately **cannot reach the systems on the right**. Those are what MyService calls; a console
that called Holds directly would be exercising this mock rather than the system it exists to
stand around, and everything arriving at MyService should arrive the way something outside it would
send it.

`GET /__admin/call` answers with every path the app publishes, read live from its own
`/v3/api-docs` — which is what the console's path picker offers, so it can never be a second copy of a
contract that changes with every controller. Everything under `/internal` is deliberately left out of
that spec, and is still callable by typing it.

## Aging the world — `rewind.sh`

The one thing no admin endpoint can fake is **time**: the waiting period (`registeredAt` + 1 month
+ 1 day) and the lever-3 review dates are real clocks, deliberately not configurable. Rewinding every
past-anchored timestamp simulates N elapsed days instead — the claim's `registeredAt` and its
interest `startDate`, every hold's `acquired_at`, and the scheduled review dates. A world where
everything happened N days earlier is indistinguishable from a world where N days have passed.

**It rewinds less than it used to, and that is a tracked decision3 (Round 40).** Holds carried a statutory month
each, with a deposit ledger and a watch window behind them to prove how old the money was, so ageing
the world meant turning four more clocks in step. That month is granted once per claim, from service
(the notification rule), so there is one clock left to turn and a rewound world has fewer ways to
come out inconsistent.

Two ways to run it, one set of statements (`rewind.sql`, so they cannot drift apart):

```bash
./rewind.sh 35                                    # from the host, through the container's psql
curl -X POST localhost:8090/__admin/rewind -d '{"days":35}'   # or the button in the console
```

**Scope it to one case, or age everything.** Once the database holds more than one claim, a
whole-world rewind drags every other clock with it:

```bash
./rewind.sh 35 --customer <uuid>          # only their claims, pool, holds, reviews, deposits
./rewind.sh 35 --claim <uuid>       # the same, named by case
curl -X POST localhost:8090/__admin/rewind -d '{"days":35,"orderId":"…"}'
```

A claim id is **resolved to its customer** first, and the response says so. It has to be: a
hold pool covers the sum of everything that customer owes, so ageing one claim while its
holds and reviews stood still would produce a world that cannot exist. Everything the SQL touches
carries `customer_id`, so the scope is one predicate throughout — including the counts it reports
back, which therefore describe what was actually moved.

The endpoint exists because the script cannot work from inside the mock server — it shells out to
`docker exec`, and there is no docker in that container. What there is, is a route to the database
on the compose network, so `lib/postgres.mjs` speaks the wire protocol to it directly: the same
no-dependencies bargain `lib/kafka.mjs` makes, for the same reason. It is also the one call in this
whole server that touches the **app's** database rather than playing an external system — worth
knowing before reaching for it.

The demo it was built for — **the payout date arrives, the payment fails, and daily accrual gets
frozen day by day (a tracked decision4 lever 3, a tracked decision)**:

```bash
# 1. A decided, funded claim (app running with the local profile)
curl -X POST 'localhost:8090/__admin/simulate/claims?channel=scan-intake&scenario=complete'

# 2. Break the payout — every Balances payment now fails
curl -X POST localhost:8090/__admin/faults -H 'Content-Type: application/json' \
  -d '{"service":"balances","method":"POST","path":"^/api/payments$","status":503}'

# 3. Age the world past the waiting period: holds matured, the review overdue
./rewind.sh 35
```

Within ten minutes (the review cron) the sweep visits the customer: coverage is now priced spot —
the forecast date is behind us — so the pool is a few days of interest short, and a small hold for
exactly that accrual appears (`GET /__admin/state/holds`, or `select * from reservation_entries order
by acquired_at desc`). The payout run tries the matured funds, Balances refuses, and the payout sits
`INITIATED` with the reconciler retrying — visible in `GET /__admin/requests?service=balances`. Then
each further "day":

```bash
./rewind.sh 1     # one more day of accrual; the rescheduled review falls due again
```

— another day-sized hold each time, which is lever 3 doing its job. Finish the story by clearing
the fault (`curl -X DELETE localhost:8090/__admin/faults`): the reconciler's next resend goes
through under the payout's original idempotency key, the claim settles at the spot figure, and the
excess the earlier freezes over-protected is released.

Local dev only: it mutates the compose Postgres in place, and `POST /__admin/reset` does not undo
it — recreate the stack for a clean slate.

## Admin API

`GET /__admin` lists everything. All state paths take a system name: `directory`, `accounts`, `balances`,
`holds`, `fees`.

| | |
|---|---|
| `GET /__admin/state` · `GET|PUT /__admin/state/{system}` | read / replace state |
| `POST /__admin/reset` · `POST /__admin/reset/{system}` | back to `seed/` |
| `GET /__admin/requests?service=&limit=&since=` | every call over the wire in either direction (in memory, last 500). `since=<seq>` is for *following* it — everything after the one you last saw, which is what the map polls with. An **inbound** row is written when the delivery goes in, not when it comes back, so what the app does answering it can never be logged first; until it answers the row reads `"status": null`, which is a delivery still inside the app |
| `GET /__admin/stats` | the numbers alone: `in`, `out`, and both per system, from counters the log's window cannot roll past |
| `DELETE /__admin/requests` | clear the log **and** zero those counters — the reset behind the console's `reset counts` |
| `GET|POST|DELETE /__admin/faults` · `DELETE /__admin/faults/{id}` | fault injection, below — all the rules, or one by id |
| `GET /__admin/simulate` · `POST /__admin/simulate/{claims\|scan-intake\|queue-intake\|partner-feed}` | [publish a document into the app](#simulating-inbound-documents) |
| `POST /__admin/simulate/{deposit\|hold-release}` | [credit an account and announce it on Balances's feed](#simulating-account-operations) |
| `POST /__admin/call` | [any call at all, on the app](#calling-the-app--post-__admincall), made from here because a browser cannot make it — its status and bytes come back as this call's |
| `GET /__admin/call` | every path the app publishes, read live from its own `/v3/api-docs` |
| `GET /` · `GET /__admin/console` | the console — every endpoint here as a form |
| `POST /__admin/rewind` | `{"days":35}`, optionally `customerId` or `orderId` — [age the world](#aging-the-world--rewindsh) without leaving the browser |
| `GET|POST /__admin/customers` · `GET /__admin/customers/{id}` | [the world](#building-a-world): read it, add to it |
| `POST /__admin/customers/{id}/accounts` · `/labels` | give them an account, or a compliance label |
| `PUT /__admin/balances/accounts/{accountId}` | `{"balance":"100.00"}` — set a balance directly |
| `POST /__admin/fees/fees/{feeId}/charge` | publish `CHARGED` now |
| `POST /__admin/fees/fees/{feeId}/refund` | publish `REFUNDED` (`{"amount":"10.00"}`) |
| `POST /__admin/fees/noise` | a notification of a *different* fee type — the listener must ignore it |

**The request log runs both ways.** An entry carries `direction`: `"out"` is a call the app made to
one of these systems (with its `request`, `response` and `idempotencyKey`), `"in"` is a document or
account operation pushed into the app through a channel, one entry **per delivery** — `count=3` is
three — and named by that channel (`scan-intake`, `queue-intake`, `partner-feed`, `manual`, `deposit`,
`custom`). Inbound entries carry no bodies: a simulation echoes the whole document back, and 500 of
those is a heap, not a log. Every entry has a `seq`, which is what a reader should dedupe on; two
deliveries of one simulate call agree in every other field.

An inbound entry is written **as the delivery leaves here**, and `status` is filled in when the app
answers. That ordering is the whole point of it: the app calls Directory, Accounts and Holds
*inside* the request an Scan intake document arrives on, and a row written when that request returned
would carry a higher `seq` than every call it caused — the map drew a two-hundred-document Queue intake
batch as a wall of outbound traffic with the IN count beside it still reading zero. So a broker
publish is logged on the ack (the ack *is* the delivery) and a call into the app is logged before
it, with `"status": null` meaning it is still in there — which the map draws as a hollow dot. A
delivery that never left is not logged at all; one the app *refused* is, because a 409 from the
idempotency guard means the document arrived.

### Fault injection

```bash
# The next two hold attempts fail with a 503 — the retryable/ambiguous case
curl -X POST localhost:8090/__admin/faults -H 'Content-Type: application/json' \
  -d '{"service":"holds","method":"POST","path":"^/api/holds$","status":503,"times":2}'
```

`service`, `method` and `path` (a regex over the path) all narrow, and all are optional; `times`
limits how often the rule fires (omit for unlimited); `status` + `body` + `contentType` shape the
response; `delayMs` adds latency.

**A rule with only `delayMs` is latency, not failure** — the handler still runs afterwards. That is
how to drive a response timeout against a call that *does* eventually land, which is the ambiguous
case the idempotency keys exist for:

```bash
curl -X POST localhost:8090/__admin/faults -H 'Content-Type: application/json' \
  -d '{"service":"balances","path":"/api/payments","delayMs":8000,"times":1}'
```

The app times out at 5s and retries under the same key; the mock is still holding exactly one
payment. Check with `GET /__admin/state/balances` — `attempts` counts the resends.

**The console's map is both ends of this.** A system's power button posts `{"service":…,"status":503}`,
the clock beside it posts `{"service":…,"delayMs":8000}`, and clicking again deletes *that* rule by
id — so a rule you narrowed to a path or a method is left alone, and the lamp draws it as a rule
rather than an outage: it breaks some of that system's calls and not others. Open the system and the
same two buttons sit on each endpoint, posting the narrow rule instead — `method` plus the `path`
regex for that one route, which is the rule the curl above writes by hand. It reads the other
direction too: a rule you did write by hand lights the rows it claims, tested against a concrete
path of that shape and taking the first match, exactly as the server picks one.

## Not covered

- **Scanner** — file sanitization is S3 + RabbitMQ, and `StubScanner` (the `local` profile)
  already auto-promotes dirty → clean.
- **Business-level deduplication of the movement feed** — a simulated deposit carries an
  `operationId`, but the app ignores it (redelivery is already covered by the record's
  topic/partition/offset), so publishing the same deposit twice really is two deposits here, as it
  would be in production.
- **Automated tests** still use in-process WireMock per test (`build.gradle.kts`); this server is for
  local runs.
