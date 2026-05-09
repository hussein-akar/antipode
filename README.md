# Mock external systems

A small Node server that plays every external system MyService calls — **Directory**, **Accounts**,
**Balances**, **Holds**, **Fees**, **Labels** — on one port, and *remembers what
happened*. It replaces the canned WireMock mappings that used to sit here.

It also drives the systems that call **MyService**: `POST /__admin/simulate/claims` publishes a
generated claim document through Scan intake, Queue intake or Partner feed, over each channel's real
transport. See [Simulating inbound documents](#simulating-inbound-documents).

## Why not WireMock

The systems this app integrates with are stateful, and almost every hard decision in the codebase is
about what happens when we call one of them **twice**:

- **a tracked decision8** — bounded retries on ambiguous outcomes, made safe by an `Idempotency-Key`.
- **a tracked decision0** — a freeze attempt staged before Holds is called, resumed by a reconciler that
  cannot know whether the first call landed.
- **30-payouts.md §4** — the payout reconciler resending a transfer under the payout's own key.

Canned mappings answer the second call exactly like the first, so *"the retry was recognised"* and
*"we just did it again"* are indistinguishable — the one question those designs exist to answer.
A fixed balance has the same problem in the other direction: freezing 300 € of a 1250 € account left
the next read saying 1250 € forever, so no local run could ever show a second freeze finding less
money than the first.

Here, a hold reduces the balance, a replayed key returns the original reference, and everything is a
JSON file you can read, edit while the server runs, and reset.

## Running

`docker compose up` starts it on **http://localhost:8090** (the `mockserver` service), the same port
the WireMock instance used — so `application-local.yaml` is unchanged. Run the app with the `local`
profile to point every real adapter at it:

```bash
./gradlew bootRun --args='--spring.profiles.active=local'
```

Standalone, without Docker (Node 18+, no `npm install` — there are no dependencies):

```bash
cd mocks && node server.mjs                       # or: MOCK_PORT=8091 node server.mjs
```

| Variable | Default | |
|---|---|---|
| `MOCK_PORT` | `8090` | |
| `MOCK_DATA_DIR` | `./data` | where live state is written |
| `MOCK_RABBIT_URL` | `http://rabbitmq:15672` | use `http://localhost:15672` outside Docker |
| `MOCK_RABBIT_USER` / `MOCK_RABBIT_PASS` | `myuser` / `secret` | matches `compose.yaml` |
| `MOCK_KAFKA_BROKER` | `kafka:9092` | simulation only; `localhost:9092` outside Docker |
| `MOCK_APP_URL` | `http://host.docker.internal:8080` | simulation only; where Scan intake posts |
| `MOCK_QUEUE_INTAKE_TOPIC` / `MOCK_FRENCH_QUEUE` | the `application.yaml` defaults | simulation only |

## Layout

```
server.mjs          routing, fault injection, request log, admin API
simulate.mjs        the other direction: publishing documents *into* the app
services/           one module per external system: its endpoints and its rules
lib/                store, HTTP, money, AMQP publishing, Kafka producer, PDF rendering
seed/               committed starting state, one file per system
data/               live state — gitignored, created from seed/, safe to delete
```

`data/*.json` is re-read whenever it changes on disk, so **editing a file takes effect on the next
request** — no restart, no admin call. Broken JSON is logged and the last good state keeps serving.

## What each system does

### Directory — `POST /api/customers/search`

Real matching against the roster in `directory.json`, using the adapter's own rule: last name + DOB, or
last name + city + zip when the document has no DOB (a tracked decision); a first name narrows further. None / one /
several ⇒ `NoMatch` / `Match` / `MultipleMatches`.

The seeded roster is the same four people as `StubCustomerDirectory.SEED`, so the in-process stub and
this server answer identically.

- **Anna + Bernd Schmidt** share a last name and DOB — search without a first name for
  `MULTIPLE_MATCHES`. `POST /api/customers/search` itself doesn't collapse this the way the app's
  `findCustomer` does — it always returns every match, details included; the app's `search` port
  (Round 21) is what an agent's manual customer search calls to browse them.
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
identical on every later call.

Seeded: `1111…1111` (Hussein Akar) has fixed account ids including one `CLOSED` account;
`0000…0000` has **no accounts** — eligibility hard-rejects. Flip any account to `CLOSED`/`BLOCKED` in
`accounts.json` and `AccountsBalancesAccountFunds` drops it from the draining order.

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

## Simulating inbound documents

Everything above plays a system MyService *calls*. This plays the three that call **it** — the
automated intake channels — so a local run can start where the product actually starts, with a
document arriving:

```bash
# one German OCR document through Queue intake, on Kafka
curl -X POST localhost:8090/__admin/simulate/queue-intake

# five, mixed across all three channels, mixed scenarios
curl -X POST 'localhost:8090/__admin/simulate/claims?channel=random&scenario=random&count=5'
```

`GET /__admin/simulate` prints the options. Each channel is driven over its **real** transport, so the
actual listener, deserialization and idempotency guard run — this is not a shortcut into the use case:

| channel | market | transport |
|---|---|---|
| `scan-intake` | GERMANY | REST multipart to `MOCK_APP_URL` — `data` + a generated `file` |
| `queue-intake` | GERMANY | Kafka (`lib/kafka.mjs`), the scan inline as base64 |
| `partner-feed` | FRANCE | RabbitMQ, one message per document, sharing a `batchId` |

**The customer on a generated document comes from the live Directory roster**, so the claim resolves to
a real customer, whose accounts Accounts invents and Balances funds — one call reaches a registered,
decided claim with money behind it. Purely random names could not do that: under the default
`strict` mode an invented name is a genuine `NoMatch`, so every simulated document would dead-end.

Which is why the dead ends are reached **on purpose** instead, each one a different context's decision:

| `scenario` | what it exercises |
|---|---|
| `complete` (default) | passes `OrderSubmission.validate`, matches one customer → claim |
| `incomplete` | required fields dropped → `INCOMPLETE_DATA` → `ManualReviewRequested` (a tracked decision7) |
| `unknown-customer` | registers, then the **eligibility decision** dead-ends on `NO_MATCH` (a tracked decision) |
| `multiple-matches` | a namesake in the roster + no first name → `MULTIPLE_MATCHES` |
| `aml-flagged` | a fresh, Labels-labelled customer → the decision escalates on `RESTRICTED_FLAG` |
| `deceased` | the same with `INACTIVE` → hard reject, `PRODUCT_INACTIVE` |
| `random` | weighted mix — mostly `complete`, as real traffic is |

`multiple-matches` **adds** the namesake it needs (same last name + DOB, different first name and id):
the seed roster is randomly generated and rarely contains such a pair. `aml-flagged` and `deceased`
similarly **add** the labelled customer they need — a fresh one rather than a labelled roster pick, so
later `complete` runs don't quietly start drawing a flagged customer. All three are mutations of state
that outlive the call, so they are reported in the response — `POST /__admin/reset/directory` (and
`/__admin/reset/labels`) undoes them.

Other options: `count` (1–50), `seed` (any string — replays a run exactly; the seed used is always
returned), `dryRun` (build the payloads, send nothing), and `overrides`, merged field by field into
every generated document — `{"customer":{"lastName":"Muller"}}` keeps the rest of the generated
customer, and an explicit `null` clears a field, which is how to ask for a specific defect.

The response says what happened to each document, per channel: the Kafka partition/offset, the AMQP
`routed` flag, or Scan intake's `202` with the `documentId` and `fileId` the app minted.

The scan the DE channels deliver is a real one-page PDF (`lib/pdf.mjs`) rendered from the same fields
the message carries, so "does the extracted data match the document" is a question an agent screen can
actually be judged on.

## Aging the world — `rewind.sh`

The one thing no admin endpoint can fake is **time**: the waiting period (`registeredAt` + 1 month
+ 1 day), hold maturity, and the lever-3 review dates are all real clocks, deliberately not
configurable. `./rewind.sh N` simulates N elapsed days by rewinding every past-anchored timestamp
instead — the claim's `registeredAt` and its interest `startDate`, every hold's
`acquired_at`/`matures_at`, and the scheduled review dates. A world where everything happened N
days earlier is indistinguishable from a world where N days have passed.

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
| `GET /__admin/requests?service=&limit=` | what the app actually sent (in memory, last 500) |
| `DELETE /__admin/requests` | clear the log |
| `GET|POST|DELETE /__admin/faults` | fault injection, below |
| `GET /__admin/simulate` · `POST /__admin/simulate/{claims\|scan-intake\|queue-intake\|partner-feed}` | [publish a document into the app](#simulating-inbound-documents) |
| `PUT /__admin/balances/accounts/{accountId}` | `{"balance":"100.00"}` — set a balance directly |
| `POST /__admin/fees/fees/{feeId}/charge` | publish `CHARGED` now |
| `POST /__admin/fees/fees/{feeId}/refund` | publish `REFUNDED` (`{"amount":"10.00"}`) |
| `POST /__admin/fees/noise` | a notification of a *different* fee type — the listener must ignore it |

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

## Not covered

- **Scanner** — file sanitization is S3 + RabbitMQ, and `StubScanner` (the `local` profile)
  already auto-promotes dirty → clean.
- **The Balances movement feed** — the other inbound Kafka topic (hold's
  `MovementListener`). `lib/kafka.mjs` can now produce to it; nothing generates its messages
  yet. Publish with the broker's own tooling, or add a generator next to `simulate.mjs`.
- **Automated tests** still use in-process WireMock per test (`build.gradle.kts`); this server is for
  local runs.
