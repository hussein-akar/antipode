# Antipode

![Antipode — Gain Architectural Control](assets/antipode.jpeg)

**Gain Architectural Control.** The world your service thinks is real.

A small Node server that plays every external system your service calls — on one port, and
*remembers what happened*. It also plays the systems that call **it**: a document down a channel, a
record on a topic, a message on a queue, each over its real transport.

**Nothing about any one product is compiled in.** The topology — the service under test, the systems
around it, their endpoints, their seed state, the channels, and where each sits on the map — is one
JSON file, `config/antipode.json`. Drag it together at
<http://localhost:8090/__admin/designer>, or edit the file; both write the same document, and the
server rebuilds its router the moment it changes. No restart, no build step, no dependencies.

All of it has a **console** at <http://localhost:8090/>, if you would rather click than curl.

It boots empty. `starter` is the world to load first — a shop: a directory that filters, a ledger
whose balance really moves, a payment endpoint that honours its `Idempotency-Key` and a webhook that
fires ten seconds later, **and not a line of JavaScript in it**, which is the honest demonstration of
how far the config alone reaches.

```bash
curl -X POST localhost:8090/__admin/config/presets/starter/apply
```

`presets/myservice.json` is the longer demonstration: six stateful systems for one product — customer
search that answers with none, one or several, an account master that invents a customer's accounts
and registers them with the ledger, a ledger, holds checked across it, a fee that answers `202` and
charges itself ten seconds later — and no JavaScript in any of them either. They were handwritten
modules until the engine could answer them.

A product that needs more than an answer ships a **behaviour pack** from its own repository and
mounts it in — a directory under `behaviors/` with an `index.mjs` and, usually, a `preset.json`
beside it. That is for acting on the world outside this process (a presigned URL, a real database, a
PDF), for generating the traffic that comes *in*, and for admin routes a product brings with it. See
[`behaviors/README.md`](behaviors/README.md).

## Why not a canned stub

**First, what a tool like WireMock actually does**, because two things are commonly said against it
that are not true and a comparison resting on them falls over on contact with anyone who knows the
tool. It has an admin API: you `POST /__admin/mappings` and the stub is live, `DELETE` and it is
gone, and `POST /__admin/mappings/reset` reloads the files from disk — **no restart, for any of it**.
And it is not limited to canned answers: **Scenarios** are a genuine state machine
(`requiredScenarioState` → `newScenarioState`), so *"the first call returns 202 and the second 409"*
is native. Fixed and random delays, dribbled responses and connection resets are built in too, so
fault injection is not a difference either.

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

**What this costs, stated plainly.** A configured endpoint is JSON anyone can write, but a *system's
rules* are still something somebody has to think through, and the sharp end of one — a ledger whose
available balance spans three services — is a behaviour pack, which is JavaScript somebody maintains.
WireMock also brings record-and-playback against a real backend, a verification API for asserting what
was called, proxying, gRPC and GraphQL, and a large community; none of that is here. *"We wrote our
own mock server"* is a sentence that has aged badly in plenty of codebases, and it is only worth
saying when the world is the thing being tested.

**Which is why they are not competitors, and the codebase this came from still runs both.** Its
adapter tests use WireMock in-process, one instance per test, because there you want to pin one exact
interaction and assert that it happened. Antipode is the world you *explore*: one process, several
systems that agree with each other, state that survives a restart, and a clock you can wind backwards.

| | WireMock | Antipode |
|---|---|---|
| unit of authorship | a response | a system's rules |
| what a test asserts | this exact call happened | the world ended up in this state |
| scope | one test, isolated | one world, shared across a session |
| state | scenario transitions you enumerate | a store you mutate and query |
| cost | mappings anyone can write | a config anyone can write, and code for the sharp end |

## Running

No install step and no dependencies — Node 18+ and the source:

```bash
node server.mjs                  # or: ANTIPODE_PORT=8091 node server.mjs
```

`docker compose up` does the same on **http://localhost:8090** (the `antipode` service). Then open
<http://localhost:8090/> for **the console**, and <http://localhost:8090/__admin/designer> to change
what it is playing.

**The first thing to do is decide what world you want.** A fresh checkout has none: there is no
`config/antipode.json` until the first boot writes an empty one, so the map opens with your service
in the middle and nothing around it. Load a world, or start naming things:

```bash
curl -X POST localhost:8090/__admin/config/presets/starter/apply   # a whole world, to look at
curl -X POST localhost:8090/__admin/config/presets/empty/apply     # and back to nothing, whenever
curl -X PUT   localhost:8090/__admin/config -d '{"core":{"name":"My service"}}' \
     -H 'Content-Type: application/json'                           # or just say what yours is called
```

Empty rather than exemplary on purpose. A server that ships with three imaginary systems in it is a
server you have to *delete* before you can build yours, and the first thing every reader does is
wonder which parts are load-bearing. `config/antipode.json` is gitignored for the same reason — it is
*your* world, not this repository's. A team standing Antipode up for their own product should commit
theirs; see `.gitignore`.

### The console

It opens on a **live map**: the service under test in the middle, the channels that call it on the
left, the systems it calls on the right, each with a lamp — all of them read from the config, so the
map is whatever you configured and never a second copy of it. Every call travels its wire as it
happens, at the speed it actually took, so a slow system is something you watch rather than read —
and it travels **in both directions**, because a document pushed in is traffic too: the core counts
`in` and `out` separately, and `Reset counts` zeroes them. A delivery that got no answer — the app is
not up, the port is wrong, a broker would not take it — is drawn and not counted: the dot goes red on
the wire, and `in` stays where it was, since the one thing the map must not do is report an arrival
at a service that never heard from anybody.

**A burst is one dot, not a hail of them**: more than five calls down the same wire in the same tick
arrive as a single larger dot carrying `×43`, because forty-three identical dots is not forty-three
things happening, it is one thing happening forty-three times, and it reads as a glitch to anyone
watching. Five and under stay separate and unlabelled — a few dots trailing down a wire *is* what a
few calls look like, each keeping its own flight time, which is its own latency. The numbers beside
the cards come from the server's own counters rather than from counting rows, so `count=100` says
`×100` — the log holds the last 1000 calls, and a few hundred documents plus everything the app does about
them rolls straight past that.

**Clicking a system fans out the calls we make on it**, each on its own wire to the right: what it is,
who in the app makes it, how many times and what the last one answered — click one for that call in
full, idempotency key included. **The first button on the card opens what it *holds*** rather than
what it answers: a table per declared collection with an `add` form, the raw state file under them,
and `reset to seed` / `take as seed` beside that. A system is a world first and a failure second, and
the card said nothing at all about the world until that button. The power button breaks a call, or the
whole system if you press the one on its card; the clock makes it slow. Each one **asks how**: a panel
opens beside the card with the statuses a break can answer with, in the two bands the app tells apart
(a `504` it retries behaves nothing like the `422` it accepts as an answer), or the delays a slow call
can be held for, straddling the app's own read timeout. Pressing the answer a card already has brings
it back — worth doing while traffic is flowing, because the call you just broke visibly dies short of
the node. `Esc` closes the panel, and again closes the system.

**A channel carries two buttons**: the sliders open **what it sends**, the triangle **sends it**. The
panel is that channel's own form, built from the fields the config declares for it, moved up beside
its card and put back when the panel closes — not a copy of the form in the cards below, but that
form, so the options are stated once rather than twice. What it configures is the **message**; the
card you press is the **transport**, which is why the panel never asks which channel: the card said.

**The last card in that lane is `Custom call`** — dashed, because it is the one card with no shape of
its own: any method, any path **on the core service**, with the query, headers and body you type. Its
second line is not a description but the call itself. What it does *not* have is a different
destination — every card in this lane ends at the core, because everything in this lane is something
arriving at the app, and it is [`POST /__admin/call`](#admin-api) that makes
it, so the beam, the count and the log row are the same kind of fact as any other channel's. It is the
escape hatch: every other form here is one delivery this console already knows how to make, and this
is for the ones it does not model, or for the ones you want to make *wrong* on purpose — a submit
carrying a body no real client would send, the same `Idempotency-Key` twice, a task started by
somebody who never took it. The path field offers every path the app publishes, read from its own
OpenAPI document.

**Below the map there is one thing: the response.** There used to be a column of cards under it — a
form per channel, the fault rules, the raw call, the state files — and every one of them was a second
way of doing something the map already does, which is a second copy to keep true. The forms did not
go anywhere; they live off-stage and come up in the panel beside the card they belong to, so the
options a channel has are stated exactly once. What the cards *only* did is now reached through the
admin API: `GET /__admin/state/{system}`, `GET /__admin/requests`, `POST /__admin/faults` for a rule
narrower than a whole system, and the pack routes in the table below. It is `console.html`, served
from disk on each request, so editing it needs no restart.

### The environment

Everything in the table below is also a field in the config, and the config is the better place for
it — these stay because a container is sometimes the only thing you can reach.

| Variable | Default | |
|---|---|---|
| `ANTIPODE_PORT` | the config's `server.port` | wins over it, for a container told which port to use |
| `ANTIPODE_CONFIG` | `./config/antipode.json` | the topology |
| `ANTIPODE_CONFIG_DIR` | `./config` | where `history/` is kept |
| `ANTIPODE_DATA_DIR` | `./data` | where live state is written |
| `ANTIPODE_BEHAVIOR_DIR` | `./behaviors` | the packs to load |
| `ANTIPODE_RABBIT_URL` | `http://rabbitmq:15672` | the fallback for an `amqp` transport that names none |
| `ANTIPODE_RABBIT_USER` / `ANTIPODE_RABBIT_PASS` | `myuser` / `secret` | matches `compose.yaml` |
| `ANTIPODE_KAFKA_BROKER` | `kafka:9092` | the fallback for a `kafka` transport that names none |
| `ANTIPODE_APP_URL` | `http://host.docker.internal:8080` | the fallback for `core.baseUrl` |
| `ANTIPODE_S3_CONNECT` | `host.docker.internal:9000` in compose | where to reach the object storage the app's presigned URLs name; unset, the URL's own host |

## A world, step by step

Everything below is one world, built from nothing, one feature at a time. Each step is a `curl` you
can paste and a line about where the same thing lives in the designer. Nothing here needs a
behaviour pack; the finished world is the shape of `presets/starter.json` with more of the engine
showing.

Start empty and keep the server running:

```bash
curl -X POST localhost:8090/__admin/config/presets/empty/apply
```

Every `/__admin/config/…` route answers with the whole document and what validating it said, so add
` | python3 -m json.tool` when you want to read one, and `-o /dev/null -w '%{http_code}\n'` when you
do not. Routes are live on the next request; nothing needs a restart.

### 1. A system your service calls

```bash
curl -X POST localhost:8090/__admin/config/services -H 'Content-Type: application/json' -d '{
  "key": "ledger", "name": "Ledger", "sub": "balances · payments",
  "seed": { "currency": "EUR", "defaultBalance": "1000.00", "provisionUnknown": true,
            "accounts": {}, "payments": {}, "fees": {} }
}'
```

`key` names its state file (`data/ledger.json`), its fault rules and its row in the log. `seed` is
the world it starts in — copied to that file on first use and on every reset, and read by every
expression on this service as `state`.

*In the designer:* drag **External service** onto the right-hand lane, name it, write the seed.

### 2. An endpoint that answers out of the state

```bash
curl -X POST localhost:8090/__admin/config/services/ledger/endpoints -H 'Content-Type: application/json' -d '{
  "method": "GET", "path": "/api/accounts/{accountId}",
  "note": "read · available is balance minus what is held",
  "respond": { "status": 200, "body": {
    "accountId": "{{ params.accountId }}",
    "available": "{{ decimal(amount(cents(state.accounts[params.accountId].balance ?? state.defaultBalance) - cents(state.accounts[params.accountId].held ?? 0))) }}",
    "currency": "{{ state.currency }}"
  } }
}'

curl localhost:8090/api/accounts/acc-1001
```

`{id}` matches one segment, `{id:uuid}` only a UUID, `{n:int}` only digits, `{rest:*}` the remainder
including slashes. Money never goes through a float: `cents()` in, `amount()` out, `decimal()` to put
it on the wire as a number with its scale intact.

*In the designer:* double-click the card, or `+ Endpoint` in its panel.

### 3. A branch, for the case worth showing

An endpoint is edited by the `id` the server gave it — every endpoint in `GET /__admin/config` has
one — so pick it up first:

```bash
ID=$(curl -s localhost:8090/__admin/config | python3 -c \
  'import json,sys; print(next(e["id"] for s in json.load(sys.stdin)["services"] if s["key"]=="ledger" \
   for e in s["endpoints"] if e["path"].endswith("{accountId}")))')

curl -X PUT localhost:8090/__admin/config/services/ledger/endpoints/$ID \
  -H 'Content-Type: application/json' -d '{
  "rules": [
    { "name": "unknown account",
      "when": ["!has(state.accounts, params.accountId) && !state.provisionUnknown"],
      "respond": { "status": 404, "contentType": "text/plain", "body": "No account {{ params.accountId }}" } }
  ]
}'
```

Now `GET /api/accounts/nope` still answers a default balance, because the seed says
`provisionUnknown`; flip that to `false` in the seed and the same call is a 404. Rules are checked in
order and the first whose conditions **all** hold answers the call; `respond` is what happens when
none of them do. A rule is where the interesting half of a stub lives — not found,
would not fit, already exists — and each has its own status, body, changes and messages.

*In the designer:* the endpoint drawer's **Rules** tab.

### 4. Making part of the state a table

```bash
curl -X PUT localhost:8090/__admin/config/services/ledger -H 'Content-Type: application/json' -d '{
  "collections": [
    { "at": "accounts", "shape": "map", "id": "accountId", "columns": ["balance", "held"],
      "fields": [
        { "name": "balance", "type": "text", "default": "1000.00" },
        { "name": "held", "type": "text", "default": "0.00" }
      ] }
  ]
}'

curl -X POST localhost:8090/__admin/state/ledger/accounts -H 'Content-Type: application/json' \
  -d '{"accountId":"acc-1001","balance":"1250.00","held":"0.00"}'
```

`shape` is the difference between an array whose records carry their own id (`list`) and an object
keyed by it (`map`) — an empty seed cannot say which, and guessing wrong writes the first record
where nothing reads it. The console draws a table with an add form for each collection, and the four
`/__admin/state/{service}/{collection}` routes appear without anybody writing them.

### 5. A call that changes the world, and names what it minted

```bash
curl -X POST localhost:8090/__admin/config/services/ledger/endpoints -H 'Content-Type: application/json' -d '{
  "method": "POST", "path": "/api/payments",
  "respond": {
    "status": 200,
    "let": { "paymentReference": "{{ ref(\"PAY\") }}" },
    "mutate": [
      { "op": "set", "target": "state.payments[paymentReference]", "value": {
          "consigneeIban": "{{ body.consigneeIban ?? null }}",
          "amount": "{{ amount(cents(body.amount ?? 0)) }}",
          "executedAt": "{{ now() }}" } },
      { "op": "decimalSubtract", "target": "state.accounts[body.accountId].balance", "value": "{{ amount(cents(body.amount ?? 0)) }}" }
    ],
    "body": { "paymentReference": "{{ paymentReference }}" }
  }
}'

curl -X POST localhost:8090/api/payments -H 'Content-Type: application/json' \
  -d '{"accountId":"acc-1001","consigneeIban":"DE89…","amount":"250.00"}'
```

`let` is why the payment written down and the payment answered are the same one: an expression is
evaluated where it stands, so `ref("PAY")` in the target and `ref("PAY")` in the body would be two
references. `mutate` runs before the body renders, so an answer that reports the new balance is
telling the truth. `op` is one of `set`, `merge`, `push`, `delete`, `increment`, `decimalAdd`,
`decimalSubtract`.

*In the designer:* **Named once per call** and the **Effects** tab.

### 6. The second call under the same key

```bash
PAY=$(curl -s localhost:8090/__admin/config | python3 -c \
  'import json,sys; print(next(e["id"] for s in json.load(sys.stdin)["services"] if s["key"]=="ledger" \
   for e in s["endpoints"] if e["path"]=="/api/payments"))')

curl -X PUT localhost:8090/__admin/config/services/ledger/endpoints/$PAY \
  -H 'Content-Type: application/json' \
  -d '{"idempotency": {"header": "Idempotency-Key", "store": "replies", "replayStatus": 200, "countAttempts": true}}'

curl -X POST localhost:8090/api/payments -H 'Idempotency-Key: k-1' -H 'Content-Type: application/json' -d '{"accountId":"acc-1001","amount":"10.00"}'
curl -X POST localhost:8090/api/payments -H 'Idempotency-Key: k-1' -H 'Content-Type: application/json' -d '{"accountId":"acc-1001","amount":"10.00"}'
```

The second call gets the *first call's own answer* and changes nothing — no second payment, no second
`decimalSubtract` — and `data/ledger.json` shows the attempt counted under `replies`. This is the
single most valuable thing a stub can do and the one a canned mapping cannot: it is the difference
between "the retry was recognised" and "we just did it again". `replayStatus` exists because systems
disagree about what a replay answers — the original status, or 200, or 409.

### 7. Two systems that agree with each other

```bash
curl -X POST localhost:8090/__admin/config/services -H 'Content-Type: application/json' -d '{
  "key": "accounts", "name": "Account master",
  "seed": { "templates": [ {"category":"MAIN","opening":"1250.00"}, {"category":"SAVINGS","opening":"8400.00"} ], "customers": {} },
  "endpoints": [{
    "method": "GET", "path": "/api/customers/{customerId:uuid}/accounts",
    "respond": {
      "status": 200,
      "mutate": [
        { "op": "set", "target": "state.customers[params.customerId]", "value": {
            "$map": "{{ state.templates }}", "$as": "template",
            "$do": { "accountId": "{{ derived(params.customerId, \"account\", i) }}", "category": "{{ template.category }}" } } },
        { "op": "set", "each": "state.templates", "as": "template",
          "target": "services.ledger.accounts[derived(params.customerId, \"account\", i)]",
          "value": { "balance": "{{ template.opening }}", "held": "0.00" } }
      ],
      "body": { "accounts": "{{ state.customers[params.customerId] }}" }
    }
  }]
}'

curl localhost:8090/api/customers/11111111-1111-1111-1111-111111111111/accounts
curl localhost:8090/__admin/state/ledger | head -c 300
```

`services.<key>` reaches another service's state, for reading and for writing, which is what lets two
stand-ins agree without either faking it. `each` makes one change **per element** of a list, with the
element in scope and its index in `i` — so a world whose size is a number in the config is written
down at whatever that number is, rather than by repeating the mutation by hand. `derived()` mints an
id that is the same on every run, so a reset does not orphan every reference to it.

### 8. Work that finishes later

```bash
curl -X POST localhost:8090/__admin/config/transports -H 'Content-Type: application/json' \
  -d '{"key": "rabbit", "kind": "amqp", "url": "http://rabbitmq:15672", "username": "guest", "password": "guest"}'

curl -X POST localhost:8090/__admin/config/services/ledger/endpoints -H 'Content-Type: application/json' -d '{
  "method": "POST", "path": "/api/fees",
  "respond": {
    "status": 202,
    "let": { "feeReference": "{{ ref(\"FEE\") }}" },
    "mutate": [
      { "op": "set", "target": "state.fees[body.reference]", "value": { "status": "REQUESTED", "at": "{{ now() }}" } },
      { "op": "merge", "afterMs": 10000, "target": "state.fees[body.reference]",
        "when": "state.fees[body.reference].status == \"REQUESTED\"",
        "value": { "status": "CHARGED", "feeReference": "{{ feeReference }}", "chargedAt": "{{ now() }}" } }
    ],
    "emit": [
      { "transport": "rabbit", "target": "fees.notifications", "afterMs": 10000,
        "when": "state.fees[body.reference].status == \"CHARGED\"",
        "payload": { "event": "CHARGED", "reference": "{{ body.reference }}" } }
    ]
  }
}'
```

The systems worth mocking are not all request/response: this one answers `202` now and is `CHARGED`
ten seconds later, in its own state and on a queue. Both halves are written to `data/pending.json`
when the answer goes out and re-armed at boot, so a restart in between does not swallow them; both
are judged and rendered **when they fire**, against the world as it is then, which is why `when` can
say "unless somebody already dealt with it".

### 9. Something that calls *your* service

```bash
curl -X POST localhost:8090/__admin/config/channels -H 'Content-Type: application/json' -d '{
  "key": "orders", "name": "Partner orders", "kind": "http",
  "request": {
    "method": "POST", "url": "{{ core.baseUrl }}/api/orders", "contentType": "application/json",
    "body": { "orderId": "{{ uuid() }}", "customer": "{{ values.customerName }}", "amount": "{{ values.amount }}", "n": "{{ i }}" }
  },
  "fields": [
    { "name": "customerName", "invent": "fullName", "locale": "DE" },
    { "name": "amount", "invent": "amount", "min": 500, "max": 25000 },
    { "name": "type", "type": "select", "options": ["PLACED", "CANCELLED"], "default": "PLACED" }
  ]
}'

curl -X POST localhost:8090/__admin/channels/orders -H 'Content-Type: application/json' -d '{"count": 20}'
curl -X POST localhost:8090/__admin/channels/orders -H 'Content-Type: application/json' -d '{"count": 3, "dryRun": true}'
```

A real delivery goes to your service, so `core.baseUrl` has to be answering for the first of those
two to do anything — `{"dryRun": true}` is the one to run when it is not. A channel is a card on the
left of the map and a form in the console. `fields` is what it asks before
sending and the answers arrive as `values`; a field with `invent` fills itself in when nobody
answered, differently per delivery and identically for the same run seed. The body is rendered **per
delivery** with `i` in scope, so `{"count": 200}` is two hundred different messages rather than one
sent two hundred times. `{"dryRun": true}` renders them and sends nothing — it answers with the
`target`, the `values` it invented and the `payloads` themselves, which is the fastest way to see
whether a template says what you meant. Every run answers with its `seed`, so one you liked happens
again with `{"seed": "…"}`.

A `kafka` or `amqp` channel sends down a transport instead of over HTTP:

```json
{ "key": "feed", "kind": "kafka",
  "destination": { "transport": "kafka", "target": "orders.events", "key": "{{ values.customerId }}" },
  "request": { "body": { "type": "ORDER_PLACED" } } }
```

An `http` channel with a `multipart/…` content type declares its `parts` — the common shape is one
JSON part and one file part, where `"value": "$body"` means "this part is the rendered document":

```json
"parts": [
  { "name": "metadata", "contentType": "application/json", "value": "$body" },
  { "name": "file", "contentType": "application/pdf", "filename": "order.pdf", "value": "{{ values.document }}" }
]
```

And a channel marked `"adhoc": true` has no shape of its own: it is the escape hatch card, any method
and any path typed at send time, which posts to `POST /__admin/call` and is offered every path your
service's OpenAPI document publishes.

### 10. Breaking it on purpose

```bash
# the next two payment attempts fail with a 503
curl -X POST localhost:8090/__admin/faults -H 'Content-Type: application/json' \
  -d '{"service":"ledger","method":"POST","path":"^/api/payments$","status":503,"times":2}'

# or make it slow enough for the caller to give up, while it still lands
curl -X POST localhost:8090/__admin/faults -H 'Content-Type: application/json' \
  -d '{"service":"ledger","path":"/api/payments","delayMs":8000,"times":1}'
```

`service`, `method` and `path` (a regex) each narrow and all are optional; `times` limits how often
the rule fires. A rule with only `delayMs` is latency rather than failure — the handler still runs —
which is how you drive a client timeout against a call that *does* land, the ambiguous case
idempotency keys exist for. The console's map has both buttons on every card and every endpoint.

### And back to a known world

```bash
curl -X POST localhost:8090/__admin/reset                  # every service back to its seed
curl -X POST localhost:8090/__admin/config/validate -H 'Content-Type: application/json' -d @config/antipode.json
curl localhost:8090/__admin/config/presets                 # worlds you can load whole
curl localhost:8090/__admin/config/history                 # the last twenty saves
```

`validate` is what the designer's chip runs and what a save runs before writing: it parses every
expression in the document, so a typo in a rule is found at save time rather than as a 500 on the one
call that exercised it days later.

### The transports, in full

A transport is named once and used by any channel or `emit` that names it. `kind` decides which
fields it takes:

| kind | fields | used for |
|---|---|---|
| `kafka` | `brokers` — `host:port`, one is enough | channels and emits that publish to a topic |
| `amqp` | `url` (the management API, e.g. `http://rabbitmq:15672`), `username`, `password`, `vhost`, `exchange` | channels and emits that publish to a queue |
| `http` | `timeoutMs` | an emit that posts somewhere; a channel names its URL directly |
| `postgres` | `host`, `port`, `username`, `password`, `database` | a behaviour pack that reads a real database |
| `s3` | `connect` — `host:port`, when the signed URL names one this container cannot reach | a behaviour pack that uploads |

`postgres` and `s3` are connection details for a pack to read, not wires this server publishes down;
pointing a channel at one is the mistake `validate` catches.

### The fields a form can ask for

| type | what it is |
|---|---|
| `text` | a line |
| `number` | a number, sent as a number |
| `select` | `options: ["A", "B"]`, or `[{"value":"a","label":"A"}]` |
| `checkbox` | true/false, `default` is a boolean |
| `textarea` | several lines |
| `json` | an object typed in, sent as an object |

Every field also takes `label`, `hint`, `default`, `width`, `showWhen` (an expression over the form's
own `values`, for a field only some answers make sense with) and `advanced: true`, which folds it
behind a disclosure — which is what most invented fields want to be: a knob that exists so a value
*can* be pinned, not one anybody sets on the way past.

## Configuring a world

There are two ways in and they write the same file. **The designer** (`/__admin/designer`) is a
canvas: drag a card out of the palette onto the right-hand lane and it is a system your service
calls, onto the left and it is something that calls your service. Click it to name it, give it
endpoints, write its seed state. `⌘S` saves. Nothing is written to disk until you do, every save
keeps the document it replaced under `config/history/`, and the routes are live on the next request —
only a **port** change needs the server to rebind, which it offers to do without restarting the
process.

**Or edit `config/antipode.json`.** It is re-read when it changes on disk, same as the state files
next to it, so `vim` and save is a working edit loop.

### A service, and the calls made on it

```json
{
  "key": "ledger",
  "name": "Ledger",
  "sub": "balances · payments",
  "layout": { "x": 766, "y": 102 },
  "seed": { "accounts": { "acc-1001": { "balance": "1250.00", "held": "0.00" } } },
  "endpoints": [
    {
      "method": "GET",
      "path": "/api/accounts/{accountId}",
      "note": "read · available is balance minus what is held",
      "rules": [
        {
          "name": "unknown account",
          "when": ["!state.accounts[params.accountId]"],
          "respond": { "status": 404, "body": { "error": "No account {{ params.accountId }}" } }
        }
      ],
      "respond": {
        "status": 200,
        "body": {
          "accountId": "{{ params.accountId }}",
          "available": "{{ decimal(amount(cents(state.accounts[params.accountId].balance) - cents(state.accounts[params.accountId].held))) }}"
        }
      }
    }
  ]
}
```

- **`seed`** is the world this service starts in. It is copied to `data/<key>.json` on first use and
  on every reset, and expressions read it as `state`. The live file is re-read whenever it changes on
  disk, so `vim data/ledger.json` takes effect on the next request.
- **`path`** takes parameters: `{id}` matches one segment, `{id:uuid}` only a UUID, `{n:int}` only
  digits, `{rest:*}` the remainder including slashes. They arrive as `params.id`. The regex the router
  matches on and a concrete sample path are both derived and written back into the file, so a fault
  rule targeting exactly this endpoint and the endpoint itself cannot drift apart.
- **`rules`** are checked in order and the first whose conditions *all* hold answers the call;
  `respond` is what happens when none of them do. This is where the interesting branches live — not
  found, would not fit, already exists.
- **`latencyMs`** on the endpoint, or `delayMs` on one answer, makes it slow without a fault rule.

### The records inside a service

A service's world is a JSON file, and a file is an honest place to keep one and a miserable place to
*add a customer to*. Name the parts of it that are records and the console draws a table with an
`add` form over each, and four routes appear that nobody had to write:

```json
"collections": [
  {
    "at": "customers",
    "shape": "list",
    "id": "customerId",
    "newId": "{{ derived('directory', values.lastName, values.firstName ?? '') }}",
    "columns": ["lastName", "firstName", "city"],
    "fields": [ ... the same shape a channel's form uses ... ]
  }
]
```

```
GET|POST   /__admin/state/{service}/{collection}
PUT|DELETE /__admin/state/{service}/{collection}/{id}
```

- **`at`** is the whole of a collection's identity: a dotted path into this service's own state,
  `customers` or `regions.de.customers`. Its last segment becomes the `key` the route ends in and the
  `label` the table is headed with — `/…/customers` and `Customers` — so the designer asks for the
  path and nothing else. Write `key` or `label` yourself only to override one: `"label": "Roster"`
  for a heading the path does not say, or a `key` when two paths end in the same word and cannot both
  answer on it.
- **`shape`** is the difference between the two ways a set of records gets written down. A `list` is
  an array whose records carry their own id in a field; a `map` is an object *keyed* by the id, with
  the record as the value. Neither can be inferred from an empty seed — `[]` and `{}` are what a
  world starts as — and guessing wrong puts the first record somewhere the endpoints do not read.
- **`newId`** is worth writing. A derived id is the same on every run, so a reference to a record
  survives a reset and adding the same person twice replaces them rather than making a twin; a random
  one does neither.
- **`value`** shapes the record when it is not simply the form's answers. Compliance labels are a
  *list of strings* keyed by customer, which no amount of `fields` describes:
  `"value": "{{ map(split(values.labels, \",\"), trim(it)) }}"`.
- **`readOnly`** is for the collections the app writes and you only read — holds, payments, fees. A
  table to look at, with no `add` form, which is the point of it.

**A collection is a view of the state, never a replacement for it.** The parts nobody declared are
still there and still yours: `GET|PUT /__admin/state/{service}` is the whole file, and the map's panel
keeps `raw JSON` one click from the tables.

### The expression language

Anything in a config may be an expression: `"{{ … }}"` inside a string, or a bare condition in a
`when`. A string that is *entirely* one interpolation keeps its value's type, so a body template's
numbers stay numbers and its objects stay objects.

```
body.amount                             the request
params.accountId  ·  query.page  ·  headers["x-tenant"]  ·  key
state.accounts[body.accountId]          this service's own world
services.ledger.accounts                another service's, so two mocks can agree
core.name  ·  core.baseUrl              the service under test
attempt                                 how many times this idempotency key has been seen
```

Operators are the ones you would guess — `+ - * / %`, `== != < <= > >=`, `&& || !`, `?:`, `??`, plus
`in` and `matches` (a regex). `==` compares strings case- and whitespace-insensitively, because every
value on one side came off a wire and every value on the other came out of a file somebody typed, and
`"GERMANY" == state.market` failing over a lower-case `g` is a config bug with no error message.

`filter`, `find`, `some`, `every`, `count`, `map`, `reject` and `sortBy` take a **predicate**, with
each element bound to `it`:

```
filter(state.customers, same(it.lastName, body.lastName) && (!body.city || same(it.city, body.city)))
```

Money is never touched as a float: `cents("1250.00")` is `125000`, `amount(125000)` is `"1250.00"`,
and `decimal(…)` marks an amount so it reaches the app as a JSON **number** with its scale intact —
`1250.00`, not `1250` and not `"1250.00"`. There are about ninety functions;
`GET /__admin/config/schema` lists them all, and the designer's expression bar runs one against the
live world so you can find out what it means before a request does.

### Somebody who does not exist

A mock world needs people to put in it, so the vocabulary invents them. `person`, `firstName`,
`lastName`, `fullName`, `email`, `phone`, `company`, `address`, `street`, `city`, `postcode`,
`country`, `iban`, `bic`, `birthDate`, `words` and `sentence`, in `en`, `de` and `fr` — a locale is
whatever you write for it, so `'DE'`, `'de-DE'` and `'GERMANY'` are the same country and an unknown
one falls back to English rather than throwing.

`person(locale)` gives a **coherent** one — the postcode belongs to the city, the email is built from
the name, the country matches the locale — because a Berliner with a Marseille postcode is exactly
the detail that sends somebody debugging their own service. `iban` carries real mod-97 check digits,
so whatever parses it on the far side accepts it.

Every one of them takes an optional **last** argument, a seed:

```
{{ firstName('DE') }}                     somebody, any body
{{ firstName('DE', params.customerId) }}  the same somebody, always
```

The second form is the one that matters for a mocked lookup. An endpoint that invents a customer per
request is a customer whose name changes while you are reading it; keyed off the id in the path, the
same id returns the same person across calls, restarts and resets — the promise `derived()` makes
for identifiers, extended to everything hanging off them.

There is no faker here and no `node_modules`: the corpus is `lib/fake.mjs`, a few hundred names and
places. Antipode is bind-mounted into a stock `node:22` image with no install step, no lockfile and
nothing to rebuild after an edit, and one npm dependency ends all three — the same bargain
`lib/kafka.mjs` keeps by speaking the wire protocol by hand. What a mock world needs is a name that
does not make you think, not four thousand of them.

A **body template** also understands five directives, for the shapes interpolation alone cannot
reach:

```json
{ "$if": "{{ state.strict }}", "$then": { "matches": [] }, "$else": { "matches": "{{ state.customers }}" } }
{ "$map": "{{ state.accounts }}", "$as": "account", "$do": { "id": "{{ account.id }}" } }
{ "$let": { "who": "{{ pick(state.customers) }}" }, "$in": { "name": "{{ who.lastName }}" } }
{ "$merge": [ { "amount": null }, "{{ values.overrides }}" ] }
{ "$raw": { "left": "{{ exactly as written }}" } }
```

`$let` names something **once** — five leaves that each said `pick(state.customers)` would pick five
different customers. `$merge` folds objects together, later wins, all the way down: shallow would be
the wrong depth for the thing it exists for, since an override of `{"customer":{"lastName":"X"}}`
means *that one name*, not a customer with only a last name. A part that is not an object is skipped,
so an unanswered `overrides` field does not erase the document it was going to amend.

…and a key ending in `?` is **dropped** when its value renders empty, which is how an optional field
stays absent rather than becoming an explicit `null` the app then has to read.

### Naming something once

An expression is evaluated where it stands, which is right for reading the world and wrong for
minting: `ref("PAY")` in a change's target and `ref("PAY")` in the body are two different
references, so the payment gets written down under one and answered with another. `let` names it
first, and everything after — the changes, the body, the emits — means the same value by it:

```json
"respond": {
  "let": { "paymentReference": "{{ ref('BALANCES-PAY') }}" },
  "mutate": [{ "op": "set", "target": "state.payments[paymentReference]", "value": { "at": "{{ now() }}" } }],
  "body": { "paymentReference": "{{ paymentReference }}" }
}
```

Bindings are worked out in the order they are written and each may be built out of the ones above
it, exactly as `{"$let": …}` works inside a template — this is the same idea one level up, where the
writes can reach it. A name the world already has (`state`, `body`, `now`) is refused rather than
shadowed, loudly, on the call that named it.

### What a call changes, and what it sends

`mutate` runs before the body is rendered, so an answer that reports the new state is telling the
truth. `emit` is for the systems whose real answer does not come back in the response.

```json
"respond": {
  "status": 200,
  "mutate": [
    { "op": "decimalSubtract", "target": "state.accounts[body.accountId].balance", "value": "{{ body.amount }}" },
    { "op": "push", "target": "services.audit.entries", "value": { "at": "{{ now() }}" } }
  ],
  "emit": [
    { "transport": "rabbit", "target": "payments.settled", "afterMs": 10000,
      "payload": { "type": "PAYMENT_SETTLED", "at": "{{ now() }}" } }
  ]
}
```

`op` is one of `set`, `merge`, `push`, `delete`, `increment`, `decimalAdd`, `decimalSubtract`. A
`target` is a *place*, not a value — a member chain like `state.x[y].z`, with the objects on the way
created as needed — and anything else is refused loudly, because a mutation that silently writes into
a temporary reads in the config exactly like one that worked. `services.<key>` reaches another
service's state, which is what lets a hold placed here be missing from the balance read over there
without either of them faking it.

**`each` makes the change once per element of a list**, with the element in scope under `as` (`it`
by default) and its index in `i` — the same pair `{"$map": …}` hands a template:

```json
{ "op": "set", "each": "state.accountTemplates", "as": "template",
  "target": "services.ledger.accounts[derived(params.customerId, 'account', i)]",
  "value": { "balance": "{{ template.openingBalance }}", "held": "0.00" } }
```

Without it, a world whose size is a number in the config could be *answered* but not *written down*:
one mutation per account, typed out, agreeing with a four-template config and quietly disagreeing
with a five-template one. `when` is judged per element, so "for each of these, if it is still open,
close it" is one change rather than a filter in the list expression.

**`afterMs` makes the change happen later**, which is what the systems that answer `202` and finish
the work afterwards are made of:

```json
{ "op": "merge", "afterMs": 10000, "target": "state.fees[body.reference]",
  "when": "state.fees[body.reference].status == 'REQUESTED'",
  "value": { "status": "CHARGED", "chargedAt": "{{ now() }}" } }
```

The world is read again when the timer fires rather than held from the call — a store re-reads its
file whenever it changes, so the state this call saw may have been replaced by a hand-edit or a
reset, and writing into the old one would land in an object nothing persists. The request and any
`let` names are carried across, so the change means the same fee it meant when the `202` went out.
`when` is judged then too, which is the useful half: *charge it, unless somebody already has*.

**A pending change survives a restart.** It is written to `data/pending.json` when the answer goes
out and struck off when it fires, and the next boot re-arms whatever is left — with the delay it has
still to run, or at once if it fell due while the process was down. A fee that answers `202` and
charges itself ten seconds later would otherwise stay `REQUESTED` for ever if you restarted in
between, with the app on the other side waiting for a confirmation nobody was going to send.

The change itself is written down, not a pointer at the config slot it came from: it is a promise
made by the config as it was, and editing that slot should not make a *different* change to somebody
else's fee ten seconds later. The endpoint is looked up rather than stored, so a promise whose
endpoint has left the config is dropped with a line in the log — that world is gone. A reset drops
all of them, and `POST /__admin/reset/<service>` drops that system's.

A delayed `emit` is written down the same way, and is the same promise: rendered against the world
as it is when it goes rather than the world that answered the call, `when` judged then, re-armed at
boot. What that costs is a message sent twice if the process dies between the send and the record
being struck off — the right way round for a stand-in, since the app under test has to cope with a
duplicate anyway, and a delivery that never arrives is the thing nobody notices until production.

An emit with `afterMs: 0` is awaited, so a broker that is down is in the log before the response goes
out, and its `when` is judged there and then. A delayed one is a promise: see above.

### Idempotency

The single most valuable thing you can give an endpoint, and the reason this exists rather than a
folder of canned mappings:

```json
"idempotency": { "header": "Idempotency-Key", "store": "replies" }
```

A second call carrying the same key gets **the first call's own body** back — the same reference, the
same id — and changes nothing, with `attempts` counting how often it was asked. It is kept in the
service's own state under `store`, so replays are visible in `data/<service>.json` like everything
else rather than in an invisible cache. `replayStatus` covers the systems that answer a replay
differently from the original (200 where they first said 201, or 409).

### Channels: what calls your service

```json
{
  "key": "webhook",
  "name": "Partner webhook",
  "kind": "http",
  "request": {
    "method": "POST",
    "url": "{{ core.baseUrl }}/api/webhooks/orders",
    "body": { "eventId": "{{ uuid() }}", "orderId": "ORD-{{ pad(1000 + i, 6) }}", "type": "{{ values.type }}" }
  },
  "fields": [
    { "name": "type", "type": "select", "options": ["ORDER_PLACED", "ORDER_CANCELLED"], "default": "ORDER_PLACED" }
  ]
}
```

`kind` is `http`, `kafka` or `amqp`. `fields` is the form the console asks before sending, and the
answers arrive in the template as `values` — which is what turns "a topic you can publish to" into a
control somebody can use without reading the config. `POST /__admin/channels/{key}` sends one;
`{"count": 200}` sends two hundred, and the template is rendered **per delivery** with `i` in scope,
so that is two hundred different messages rather than one message sent two hundred times, which no
idempotency guard would accept and no listener would show you anything interesting about.
`{"dryRun": true}` renders them and sends nothing.

A channel's expressions also see `services` — every service's state, read-only — so a delivery can
name somebody who genuinely exists rather than dead-ending on the first lookup the app makes.

#### Fields that fill themselves in

Rendering per delivery is only half of it. A template that says `{{ values.amount }}` sends the same
amount two hundred times if `values.amount` is a literal default, so a field can declare what a good
answer *looks like* instead of what it is:

```json
"fields": [
  { "name": "subjectName", "invent": "fullName", "locale": "DE" },
  { "name": "iban",       "invent": "iban",     "locale": "DE" },
  { "name": "amount",     "invent": "amount",   "min": 500, "max": 25000 },
  { "name": "subject",     "invent": "record",   "of": "directory.customers" }
]
```

`invent` names one of the inventors in `lib/invent.mjs`; anything else on the field is an argument to
it. A field invents only when it was **not answered** — the sender's value wins, then a non-empty
`default`, then invention — with one addition: the literal answer `random` re-triggers it, so a
select offering `complete | incomplete | random` keeps meaning what it always meant.

Every value comes from a seed built out of the run's seed, the field's name and the delivery's index.
Two fields of one document do not collide, delivery 7 differs from delivery 8, and the same seed
invents the same values again — `deliver` mints one when you did not give one and **always returns
it**, so a run you have already watched go past is one `{"seed": "…"}` away from happening again.

Two things sit outside that on purpose. `date` and `instant` are anchored to *now*, so "eleven days
ago" is eleven days before the replay rather than before the original — a delivery date that drifted
into last month would stop exercising the gate it was written for. And `{{ uuid() }}` or `{{ now() }}`
called from the *body* is not invention at all: those are the expression functions, documented as
unstable, with `derived()` as the one to reach for when an id has to hold still.

The inventors are the `lib/fake.mjs` corpus — `person`, `party`, `firstName`, `email`, `iban`, `bic`,
`address`, `city`, `company`, `birthDate`, `words`, `sentence` — plus the structural ones a form needs:
`uuid`, `derived`, `ref`, `digits`, `letters`, `alnum`, `int`, `amount`, `date`, `instant`, `oneOf`,
`bool`, `maybe`, and `record`, which draws one entry already in a service's state. `person` and
`party` return whole coherent objects, so `{{ values.subject.city }}` and `{{ values.subject.zipCode }}`
agree with each other. `GET /__admin/config/schema` lists them all with their arguments, which is
where the designer's picker comes from.

A field marked `"advanced": true` is folded behind a disclosure in the console. That is what most
invented fields are: a knob that exists so a value *can* be pinned, not one anybody sets on the way
past — and a form of thirty controls buries the three that matter.

A `kafka` or `amqp` channel names a **transport**, and so does an `emit`:

```json
"transports": [
  { "key": "kafka", "kind": "kafka", "brokers": "kafka:9092" },
  { "key": "rabbit", "kind": "amqp", "url": "http://rabbitmq:15672", "username": "myuser", "password": "secret" }
]
```

An `http` channel with a `multipart/…` content type declares its `parts`, where `"value": "$body"`
means "this part is the rendered document" — the common shape, one JSON part plus one file part.

### Behaviour packs: where the config stops

Further out than it used to. `POST /api/holds` — a hold checked against a balance two systems away
and refused with a sentence — was this section's example of something that had to be code, and it is
config in `presets/myservice.json` now. What is left is not "stand-ins that are programs" but **what
is not an answer**: acting on the world outside this process (uploading to a presigned URL, a real
database, a PDF), making the traffic that comes *in*, admin routes a product brings with it, and an
answer that has to call something else on the way — the engine can send a message and change the
world, but not yet make a request and use what comes back.

So a module under `behaviors/` publishes named handlers, and an endpoint can name one:

```json
{ "method": "POST", "path": "/api/documents", "behavior": "mine/documents.upload" }
```

The endpoint's *topology* still comes from the config — its path, its latency, where it sits on the
map, which faults hit it, what the console says about it. Only the answer comes from code. A pack may
also publish **generators** — a channel's payload maker — and admin routes of its own, which are
mounted only for a config that actually uses that pack.

A generator is now the *last* resort rather than the first. A body template whose fields invent
themselves reaches everything a generator used to be reached for except one thing: **acting**.
Uploading a file to a presigned URL, making eight calls in order, writing a compliance label into
another service before delivering — those are programs, and this is where programs go.

```js
export const key = 'mine';
export const handlers = { 'accounts.read': (ctx) => json(200, { … }) };
export const generators = { order: ({ config, channel, options }) => … };
export const admin = [ { method: 'POST', pattern: /^\/__admin\/mine\/reset$/, handler: … } ];
```

`GET /__admin/config/schema` lists every pack, handler and generator the server found.

### The config API

The designer is a front end for these; they are also the scripting interface.

| | |
|---|---|
| `GET|PUT /__admin/config` | read or replace the whole document |
| `POST /__admin/config/validate` | check a document without saving it — errors, warnings, and every expression parsed |
| `GET /__admin/config/schema` | the vocabulary: methods, mutation ops, scope names, every function, every behaviour pack |
| `PUT /__admin/config/core` · `/server` · `/meta` · `/layout` | one part of it |
| `POST|PUT|DELETE /__admin/config/services[/{key}]` | add, change or remove a system |
| `PUT /__admin/config/services/{key}/seed` | set its starting state, and apply it to the live one unless `?apply=false` |
| `POST|PUT|DELETE /__admin/config/services/{key}/endpoints[/{id}]` | one call on it |
| `POST /__admin/config/services/{key}/endpoints/{id}/try` | run it against a made-up request — no socket, no fault rules, no rows in the log |
| `POST|PUT|DELETE /__admin/config/channels[/{key}]` · `/transports[/{key}]` | the other two lanes |
| `GET /__admin/config/presets` · `POST /__admin/config/presets/{key}/apply` | the shipped worlds; `?merge=true` adds rather than replaces |
| `GET /__admin/config/history` · `POST /__admin/config/history/{file}/restore` | the last twenty documents |
| `POST /__admin/config/expression` | evaluate one expression against the live world |
| `POST /__admin/restart` | rebind, for the one change that cannot be applied in place |

A save is refused if the document would not be valid — a duplicate route is a coin toss about which
handler answers, and finding out at request time is worse than being told here. The running server
keeps the topology it already had.

### Generating one from the service's source

The first config is the tedious one: every system your service calls is already written down in its
own repository, in the Feign interfaces and the `WebClient` call sites and the `${…base-url}` each of
them resolves against. `skill/antipode-config/SKILL.md` is a Claude Code skill that reads them and
writes the document — the systems from the call sites, and the channels from the operations your
service publishes, picking from its OpenAPI document rather than importing all sixty.

It runs in **your service's** repository, not in this one, so a running container hands it over:

```bash
mkdir -p .claude/skills/antipode-config
curl -s localhost:8090/__admin/skill -o .claude/skills/antipode-config/SKILL.md
```

Then ask for a config. What comes back is a draft to read, not a config to trust: it names the class
and function behind every endpoint in `caller`, and it says which call sites it could not resolve
rather than inventing an endpoint for them. Run it again after the code moves — it merges, keeping the
`respond` bodies and seeds you have tuned since, and tells you which endpoints no longer have a call
site instead of deleting them.

`fixture/` is a synthetic Spring service the skill is developed against, and `node fixture/check.mjs`
is what proves the config it should produce still validates.

## Layout

```
config/antipode.json  the world: the core, the systems, their endpoints and seeds, the channels
config/history/       the last twenty documents, gitignored
presets/              worlds you can load whole
behaviors/            where a product mounts its own pack — empty here, and see its README
skill/antipode-config/ the skill that writes a config by reading a service's source, served at /__admin/skill
fixture/              a synthetic Spring service to develop that skill against — never compiled
designer.html         the topology with hands on it, served at /__admin/designer
console.html          the admin API with buttons on it, served at /
server.mjs            routing, fault injection, the core admin API
configure.mjs         the config API the designer is a front end for
lib/config.mjs        loading, normalising, validating and saving that document
lib/engine.mjs        what answers a configured endpoint: rules, templates, mutations, idempotency
lib/expr.mjs          the expression language
lib/functions.mjs     what an expression can call
lib/fake.mjs          invented people, places and bank details, seeded or not
lib/channels.mjs      deliveries *into* the core, and the raw call
lib/collections.mjs   the records inside a service's state, and the routes over them
lib/transports.mjs    one way to send down a configured Kafka, AMQP or HTTP transport
lib/behaviors.mjs     finding, loading and naming the packs
lib/                  the store, HTTP, the request log, money, Kafka, AMQP
data/                 live state — gitignored, created from each service's seed, safe to delete
```

`data/*.json` is re-read whenever it changes on disk, so **editing a file takes effect on the next
request** — no restart, no admin call. Broken JSON is logged and the last good state keeps serving.
`config/antipode.json` behaves the same way.

## Admin API

`GET /__admin` lists everything, including whatever the current config named. All state paths take a
configured service's key.

A **behaviour pack** can add rows of its own — a way to put an account back to a known balance, to
publish a notification nobody asked for, to wind the app's clock back. They are the pack's, not this
API's: a config that does not use that pack does not answer them, `GET /__admin` does not list them,
and the console hides the cards that post to them. See the pack's own README for what it brings.

| | |
|---|---|
| `GET /__admin/state` · `GET|PUT /__admin/state/{system}` | read / replace state |
| `GET|POST /__admin/state/{system}/{collection}` | [the records in one part of it](#the-records-inside-a-service), and adding one |
| `PUT|DELETE /__admin/state/{system}/{collection}/{id}` | one record |
| `POST /__admin/reset` · `POST /__admin/reset/{system}` | back to the seed that service carries in the config |
| `GET /__admin/requests?service=&limit=&since=` | every call over the wire in either direction (in memory, last 1000 by default — `server.requestLogLimit`). `since=<seq>` is for *following* it — everything after the one you last saw, which is what the map polls with. An **inbound** row is written when the delivery goes in, not when it comes back, so what the app does answering it can never be logged first; until it answers the row reads `"status": null`, which is a delivery still inside the app |
| `GET /__admin/stats` | the numbers alone: `in`, `out`, and both per system, from counters the log's window cannot roll past |
| `DELETE /__admin/requests` | clear the log **and** zero those counters — the reset behind the console's `Reset counts` |
| `GET|POST|DELETE /__admin/faults` · `DELETE /__admin/faults/{id}` | fault injection, below — all the rules, or one by id |
| `GET /__admin/channels` · `POST /__admin/channels/{key}` | the configured channels, and sending one down its own transport |
| `GET /__admin/designer` | [the topology, with hands on it](#configuring-a-world) |
| `GET /__admin/skill` | [the skill that writes a config from a service's source](#generating-one-from-the-services-source), to save into that service's repository |
| `GET|PUT /__admin/config` and the rest of `/__admin/config/**` | [the config API](#the-config-api) |
| `POST /__admin/restart` | rebind on a new port, in the same process |
| `POST /__admin/call` | any call at all, on the service under test, made from here because a browser cannot make it — its status and bytes come back as this call's |
| `GET /__admin/call` | every path the app publishes, read live from its own `/v3/api-docs` |
| `GET /` · `GET /__admin/console` | the console — every endpoint here as a form |

**The request log runs both ways.** An entry carries `direction`: `"out"` is a call the service under
test made to one of the configured systems (with its `request`, `response` and `idempotencyKey`),
`"in"` is something pushed into it down a channel, one entry **per delivery** — `count=3` is three —
and named by that channel's key. Inbound entries carry no bodies: a send echoes the whole payload
back, and a thousand of those is a heap, not a log. Every entry has a `seq`, which is what a reader should dedupe on; two
deliveries of one simulate call agree in every other field.

An inbound entry is written **as the delivery leaves here**, and `status` is filled in when the app
answers. That ordering is the whole point of it: a service typically calls three or four of its
dependencies *inside* the request a delivery arrives on, and a row written when that request returned
would carry a higher `seq` than every call it caused — the map drew a two-hundred-document batch as a
wall of outbound traffic with the IN count beside it still reading zero. So a broker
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
