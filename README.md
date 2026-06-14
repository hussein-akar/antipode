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

Two worlds ship with it. `myservice` is the one this server grew up as — six stateful systems, four
intake channels and an movement feed, kept because it is a real example of a product with
genuinely stateful integrations. `starter` is a shop: a directory that filters, a ledger whose balance
really moves, a payment endpoint that honours its `Idempotency-Key` and a webhook that fires ten
seconds later — **and not a line of JavaScript in it**, which is the honest demonstration of how far
the config alone reaches.

```bash
curl -X POST localhost:8090/__admin/config/presets/starter/apply
```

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

**The first thing to do is decide what world you want.** A fresh checkout ships with the MyService
preset in `config/antipode.json`, so that world is what boots. Swap it for the starter shop, or for
nothing at all, and build your own:

```bash
curl -X POST localhost:8090/__admin/config/presets/starter/apply   # a whole world, to look at
curl -X PUT   localhost:8090/__admin/config -d '{"core":{"name":"My service"}}' \
     -H 'Content-Type: application/json'                           # or start from empty
```

### The console

It opens on a **live map**: the service under test in the middle, the channels that call it on the
left, the systems it calls on the right, each with a lamp — all of them read from the config, so the
map is whatever you configured and never a second copy of it. Every call travels its wire as it
happens, at the speed it actually took, so a slow system is something you watch rather than read —
and it travels **in both directions**, because a document pushed in is traffic too: the core counts
`in` and `out` separately, and `reset counts` zeroes them.

**A burst is one dot, not a hail of them**: more than five calls down the same wire in the same tick
arrive as a single larger dot carrying `×43`, because forty-three identical dots is not forty-three
things happening, it is one thing happening forty-three times, and it reads as a glitch to anyone
watching. Five and under stay separate and unlabelled — a few dots trailing down a wire *is* what a
few calls look like, each keeping its own flight time, which is its own latency. The numbers beside
the cards come from the server's own counters rather than from counting rows, so `count=100` says
`×100` — the log holds the last 500 calls, and a hundred documents plus everything the app does about
them rolls straight past that.

**Clicking a system fans out the calls we make on it**, each on its own wire to the right: what it is,
who in the app makes it, how many times and what the last one answered — click one for that call in
full, idempotency key included. **The first button on the card opens what it *holds*** rather than
what it answers: a table per declared collection with an `add` form, the raw state file under them,
and `reset to seed` / `take as seed` beside that. A system is a world first and a failure second, and
the card said nothing at all about the world until that button. The power button breaks a call, or the
whole system if you press the one on its card; the clock makes it slow; `down` and `slow` in the bar decide *how* (a `504` behaves
nothing like the `422` an app accepts as an answer, and 3s versus 8s straddles its own read timeout).
Clicking again brings it back — worth doing while traffic is flowing, because the call you just broke
visibly dies short of the node. `Esc` closes the system again.

**A channel carries two buttons**: the sliders open **what it sends**, the triangle **sends it**. The
panel is that channel's own form, built from the fields the config declares for it, moved up beside
its card and put back when the panel closes — not a copy of the form in the cards below, but that
form, so the options are stated once rather than twice. What it configures is the **message**; the
card you press is the **transport**, which is why the panel never asks which channel: the card said.

**The last card in that lane is `Custom call`** — dashed, because it is the one card with no shape of
its own: any method, any path **on the core service**, with the query, headers and body you type. Its
second line is not a description but the call itself. What it does *not* have is a different
destination — every card in this lane ends at the core, because everything in this lane is something
arriving at the app, and it is [`POST /__admin/call`](#calling-the-app--post-__admincall) that makes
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
    "key": "customers",
    "label": "Roster",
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

A **body template** also understands three directives, for the shapes interpolation alone cannot
reach:

```json
{ "$if": "{{ state.strict }}", "$then": { "matches": [] }, "$else": { "matches": "{{ state.customers }}" } }
{ "$map": "{{ state.accounts }}", "$as": "account", "$do": { "id": "{{ account.id }}" } }
{ "$raw": { "left": "{{ exactly as written }}" } }
```

…and a key ending in `?` is **dropped** when its value renders empty, which is how an optional field
stays absent rather than becoming an explicit `null` the app then has to read.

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

An emit with `afterMs: 0` is awaited, so a broker that is down is in the log before the response goes
out; a delayed one is a timer.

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

The declarative engine reaches a long way and it does not reach everywhere. Some stand-ins are
genuinely programs, and writing those as a thousand lines of JSON expressions would be a worse
artefact than writing them as a hundred lines of JavaScript. So a module under `behaviors/` publishes
named handlers, and an endpoint can name one:

```json
{ "method": "POST", "path": "/api/holds", "behavior": "myservice/holds.hold" }
```

The endpoint's *topology* still comes from the config — its path, its latency, where it sits on the
map, which faults hit it, what the console says about it. Only the answer comes from code. A pack may
also publish **generators** (a channel's payload maker, for documents no template can build) and
admin routes of its own, which are mounted only for a config that actually uses that pack.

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

## Layout

```
config/antipode.json  the world: the core, the systems, their endpoints and seeds, the channels
config/history/       the last twenty documents, gitignored
presets/              worlds you can load whole
behaviors/            named JavaScript handlers a config can point at, and the generators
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
lib/                  the store, HTTP, the request log, money, Kafka, AMQP, Postgres, PDF
services/             the MyService pack's handwritten systems, reached through behaviors/myservice.mjs
simulate.mjs          its four intake channels and the movement feed
customers.mjs         its world builder: customers, their accounts, their labels
rewind.sql            its time machine's statements, shared by rewind.sh and POST /__admin/rewind
seed/                 committed starting state for the stores that are not services (faults)
data/                 live state — gitignored, created from each service's seed, safe to delete
```

`data/*.json` is re-read whenever it changes on disk, so **editing a file takes effect on the next
request** — no restart, no admin call. Broken JSON is logged and the last good state keeps serving.
`config/antipode.json` behaves the same way.

## Admin API

`GET /__admin` lists everything, including whatever the current config named. All state paths take a
configured service's key.

Rows marked *(pack)* come from a behaviour pack rather than from the core API — the ones below are
MyService's. A config that does not use that pack does not answer them, and the console hides the
cards that post to them.

| | |
|---|---|
| `GET /__admin/state` · `GET|PUT /__admin/state/{system}` | read / replace state |
| `GET|POST /__admin/state/{system}/{collection}` | [the records in one part of it](#the-records-inside-a-service), and adding one |
| `PUT|DELETE /__admin/state/{system}/{collection}/{id}` | one record |
| `POST /__admin/reset` · `POST /__admin/reset/{system}` | back to the seed that service carries in the config |
| `GET /__admin/requests?service=&limit=&since=` | every call over the wire in either direction (in memory, last 500). `since=<seq>` is for *following* it — everything after the one you last saw, which is what the map polls with. An **inbound** row is written when the delivery goes in, not when it comes back, so what the app does answering it can never be logged first; until it answers the row reads `"status": null`, which is a delivery still inside the app |
| `GET /__admin/stats` | the numbers alone: `in`, `out`, and both per system, from counters the log's window cannot roll past |
| `DELETE /__admin/requests` | clear the log **and** zero those counters — the reset behind the console's `reset counts` |
| `GET|POST|DELETE /__admin/faults` · `DELETE /__admin/faults/{id}` | fault injection, below — all the rules, or one by id |
| `GET /__admin/channels` · `POST /__admin/channels/{key}` | the configured channels, and sending one down its own transport |
| `GET /__admin/designer` | [the topology, with hands on it](#configuring-a-world) |
| `GET|PUT /__admin/config` and the rest of `/__admin/config/**` | [the config API](#the-config-api) |
| `POST /__admin/restart` | rebind on a new port, in the same process |
| `GET /__admin/simulate` · `POST /__admin/simulate/{claims\|scan-intake\|queue-intake\|partner-feed}` | *(pack)* [publish a document into the app](#simulating-inbound-documents) |
| `POST /__admin/simulate/{deposit\|hold-release}` | *(pack)* [credit an account and announce it on Balances's feed](#simulating-account-operations) |
| `POST /__admin/call` | [any call at all, on the app](#calling-the-app--post-__admincall), made from here because a browser cannot make it — its status and bytes come back as this call's |
| `GET /__admin/call` | every path the app publishes, read live from its own `/v3/api-docs` |
| `GET /` · `GET /__admin/console` | the console — every endpoint here as a form |
| `POST /__admin/rewind` | *(pack)* `{"days":35}`, optionally `customerId` or `orderId` — [age the world](#aging-the-world--rewindsh) without leaving the browser |
| `GET|POST /__admin/customers` · `GET /__admin/customers/{id}` | *(pack)* [the world](#building-a-world): read it, add to it |
| `POST /__admin/customers/{id}/accounts` · `/labels` | *(pack)* give them an account, or a compliance label |
| `PUT /__admin/balances/accounts/{accountId}` | *(pack)* `{"balance":"100.00"}` — set a balance directly |
| `POST /__admin/fees/fees/{feeId}/charge` | *(pack)* publish `CHARGED` now |
| `POST /__admin/fees/fees/{feeId}/refund` | *(pack)* publish `REFUNDED` (`{"amount":"10.00"}`) |
| `POST /__admin/fees/noise` | *(pack)* a notification of a *different* fee type — the listener must ignore it |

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

---

# The MyService preset

Everything below describes `presets/myservice.json`, the world this server grew up as and the one a
fresh checkout boots into. It is worth reading even if you are here for another product: it is a
worked example of a topology whose systems are genuinely stateful, and of where the line between a
configured endpoint and a behaviour pack actually falls.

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

Anything you leave out is invented, from the same corpus a generated document draws on and a config
reaches through `{{ person('DE') }}` (`lib/fake.mjs`), so `POST /__admin/customers` with no body at
all is a whole customer:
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

## Not covered

- **Scanner** — file sanitization is S3 + RabbitMQ, and `StubScanner` (the `local` profile)
  already auto-promotes dirty → clean.
- **Business-level deduplication of the movement feed** — a simulated deposit carries an
  `operationId`, but the app ignores it (redelivery is already covered by the record's
  topic/partition/offset), so publishing the same deposit twice really is two deposits here, as it
  would be in production.
- **Automated tests** still use in-process WireMock per test (`build.gradle.kts`); this server is for
  local runs.
