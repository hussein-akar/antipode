# Antipode

![Antipode — Gain Architectural Control](assets/antipode.jpeg)

**Gain Architectural Control.** The world your service thinks is real.

A small Node server that plays every external system your service calls — on one port, and
*remembers what happened*. It also plays the systems that call **it**: a document down a channel, a
record on a topic, a message on a queue, each over its real transport.

**Nothing about any one product is compiled in.** The topology — the service under test, the systems
around it, their endpoints, their seed state, the channels, and where each sits on the map — is one
JSON file, `config/antipode.json`. No restart, no build step, no dependencies.

## Five minutes

Node 22+ and this checkout. It boots empty, so the first thing to do is load a world:

```bash
node server.mjs                                                   # 1 · start it
curl -X POST localhost:8090/__admin/config/presets/starter/apply  # 2 · load a world
```

Then open <http://localhost:8090/> — that is **the console**, and the map on it is the world you just
loaded. `starter` is a shop: a directory that filters, a ledger whose balance really moves, a payment
endpoint that honours its `Idempotency-Key` and a webhook that fires ten seconds later — **and not a
line of JavaScript in it**, which is the honest demonstration of how far the config alone reaches.

Now spend a payment against it. This is the whole argument, in four requests:

```bash
curl -s localhost:8090/__admin/state/ledger        # acc-1001 holds 1250.00

curl -s -X POST localhost:8090/api/payments -H 'Content-Type: application/json' \
     -H 'Idempotency-Key: k-1' -d '{"accountId":"acc-1001","amount":"25.00"}'
# → {"paymentReference":"PAY-…","accountId":"acc-1001","balance":1225.00}

curl -s localhost:8090/__admin/state/ledger        # 1225.00 — the world moved

curl -s -X POST localhost:8090/api/payments -H 'Content-Type: application/json' \
     -H 'Idempotency-Key: k-1' -d '{"accountId":"acc-1001","amount":"25.00"}'
# → the first call's own answer, verbatim, and the money is still spent once
```

Nobody wrote "the reduced balance response" down; it was *computed* from a world that changed. Ask
for `"amount": "9999.00"` and the refusal counts what is left — `Insufficient funds on acc-1001:
asked 9999.00 EUR, available 1225.00 EUR` — which is a sentence no mapping table holds either. Watch
the next one travel its wire on the map.

## Where to go next

Four things you might be doing, and where each of them starts:

| I want to… | Read, in this order |
|---|---|
| see what it does, before wiring anything up | *Five minutes* above, then **[the console](#the-console)** |
| stand it up in front of my own service | **[Running](#running)** → **[the four addresses](#the-four-addresses)** → **[a config from your service](#a-config-from-your-service)** |
| write or edit a world by hand | **[Configuring a world](#configuring-a-world)**, then the reference sections after it |
| have a stand-in that must *do* something, not merely answer | **[behaviour packs](#behaviour-packs-where-the-config-stops)** |

**The first config is the one to have written for you** — which is why it is the last step of the
second row rather than the first. Every system your service calls is already written down in its own
repository, in the Feign interfaces, the `WebClient` call sites and the `${…base-url}` each of them
resolves against; a skill reads them out and writes the document. It is not tied to one assistant:
the skill is plain Markdown any coding agent can follow.

Afterwards you *edit* that world — in the designer at <http://localhost:8090/__admin/designer>, or in
the file itself. All three write the same document, and the server rebuilds its router the moment it
changes.

### Contents

**Getting it running** — [Why not a canned stub](#why-not-a-canned-stub) ·
[Running](#running) · [Choosing a world](#choosing-a-world) ·
[The four addresses](#the-four-addresses) ·
[Joining your project's network](#joining-your-projects-network) ·
[Alongside your service](#alongside-your-service)

**Getting a world** — [A config from your service](#a-config-from-your-service) ·
[The console](#the-console) · [Configuring a world](#configuring-a-world) ·
[Answering, or passing through](#answering-or-passing-through)

**What a config can say** — [The systems your service calls](#the-systems-your-service-calls) ·
[The expression language](#the-expression-language) ·
[What a call changes, and what it sends](#what-a-call-changes-and-what-it-sends) ·
[Channels: what calls your service](#channels-what-calls-your-service) ·
[Behaviour packs](#behaviour-packs-where-the-config-stops) ·
[The transports, in full](#the-transports-in-full) ·
[The fields a form can ask for](#the-fields-a-form-can-ask-for)

**Reference** — [The config API](#the-config-api) · [The environment](#the-environment) ·
[Layout](#layout) · [Admin API](#admin-api) · [Fault injection](#fault-injection) ·
[Releases](#releases) · [Contributing](#contributing)

## Why not a canned stub

A mapping tool makes you author every state's response *and* the transitions between them: the
balance before the hold, the balance after it, and the edge joining them. Antipode holds a world and
computes the answer from it — a hold subtracts from `data/ledger.json`, and the next balance call
*calculates* what it says. Nobody writes "the reduced balance response" down. That matters in two
places: keys minted at runtime, milliseconds ago, that no mapping could have matched on; and
combinatorics, where every step's correct answer is arithmetic over the steps before it and the set
of reachable states is not bounded.

What it costs, stated plainly: a configured endpoint is JSON anyone can write, but a *system's rules*
are still something somebody has to think through, and the sharp end of one is a behaviour pack,
which is JavaScript somebody maintains. Record-and-playback, a verification API, gRPC — none of that
is here. The two are not competitors.

Proxying *is* here, and it is not the usual reason for it: `server.mode` decides whether a matched
call is answered from the world or sent on to the real system, and the point of having both is the
seam between them — see [answering, or passing through](#answering-or-passing-through).

| | WireMock | Antipode |
|---|---|---|
| unit of authorship | a response | a system's rules |
| what a test asserts | this exact call happened | the world ended up in this state |
| scope | one test, isolated | one world, shared across a session |
| state | scenario transitions you enumerate | a store you mutate and query |
| cost | mappings anyone can write | a config anyone can write, and code for the sharp end |

## Running

No install step and no dependencies — Node 22+ and the source:

```bash
node server.mjs                  # or: ANTIPODE_PORT=8091 node server.mjs
```

Or the image, which is the same server with the source already in it:

```bash
docker run -p 8090:8090 \
  --name antipode \
  -v "$PWD/antipode:/app/config" \
  --add-host host.docker.internal:host-gateway \
  husseinakar/antipode
```

`--add-host` is how it reaches your app on the host to deliver into it. Docker Desktop provides that
name already and does not mind being told; Linux needs telling.

Then open <http://localhost:8090/> for **the console**, and
<http://localhost:8090/__admin/designer> to change what it is playing.

Three directories are yours and none of them are baked in: `/app/config` is the world (mount it and
your config is a file in your repository, versioned with the service it stands in for),
`/app/data` is the live state sown from its seeds, and `/app/behaviors` is where a behaviour pack is
mounted. With nothing mounted it writes all three inside the container and boots to an empty map,
which is a fine way to look around and a poor way to keep anything.

It runs as uid 1000. On Linux a bind mount keeps the host's ownership, so a `config/` the designer
has to save into must be writable by that uid — or run the container as yourself with
`--user "$(id -u):$(id -g)"`.

### Choosing a world

**The first thing to do is decide what world you want.** A fresh checkout has none: there is no
`config/antipode.json` until the first boot writes an empty one, so the map opens with your service
in the middle and nothing around it. Load a world, or start naming things:

```bash
curl -X POST localhost:8090/__admin/config/presets/starter/apply     # a whole world, to look at
curl -X POST localhost:8090/__admin/config/presets/reference/apply   # and a much harder one
curl -X POST localhost:8090/__admin/config/presets/empty/apply       # and back to nothing, whenever
curl -X PUT   localhost:8090/__admin/config -d '{"core":{"name":"My service"}}' \
     -H 'Content-Type: application/json'                           # or just say what yours is called
```

`proxy` is the third, and the one to load when you want to see the mode rather than the map: one
ledger modelled here and standing in front of a real one, so the same four calls answer twice and
disagree about every number. It needs the little service in `examples/proxy-demo/` running beside it.

`starter` is the one to read first, because it is small enough to hold in your head. `reference` is
the one to read when you want to know where the ceiling is: six systems whose state really moves, an
available stock level summed across two of them, a reservation refused against it in a sentence, a
surcharge that answers `202` now and publishes `BILLED` later, and twelve channels over REST, Kafka,
RabbitMQ, SQS and SNS — including an agent upload that presigns, PUTs a scan to object storage and
registers the key it was handed, and a FIFO queue whose grouping you can watch change with one pinned
field. Two more are the app's own half of that, so the world moves with nothing else running — see
[a walk with no app behind it](#a-walk-with-no-app-behind-it). There is no JavaScript behind any of it.

Empty rather than exemplary on purpose. A server that ships with three imaginary systems in it is a
server you have to *delete* before you can build yours, and the first thing every reader does is
wonder which parts are load-bearing. `config/antipode.json` is gitignored for the same reason — it is
*your* world, not this repository's. A team standing Antipode up for their own product should commit
theirs; see `.gitignore`.

### The four addresses

Connecting Antipode to anything is deciding what to write in four addresses, two in each direction.
**They are the only thing that changes** between the three ways of running it:

| | `node server.mjs` on the host | the image, on your machine | a service in your compose project |
|---|---|---|---|
| your app's base URLs for the systems it plays | `http://localhost:8090` | `http://localhost:8090` | `http://antipode:8090` |
| `core.baseUrl`, where channels deliver into your app | `http://localhost:8080` | `http://host.docker.internal:8080` ᵈ | `http://your-app:8080` |
| a `kafka` transport's `brokers` | `localhost:9092` | `host.docker.internal:9092` | `kafka:9092` ᵈ |
| an `amqp` transport's `url` | `http://localhost:15672` | `http://host.docker.internal:15672` | `http://rabbitmq:15672` ᵈ |
| an `sqs` or `sns` transport's `endpoint` | `http://localhost:4566` | `http://host.docker.internal:4566` | `http://localstack:4566` ᵈ |

ᵈ the built-in default, so a config that agrees with it says nothing at all. The transports are a lane
of their own in the document — [the transports, in full](#the-transports-in-full) — and
`ANTIPODE_KAFKA_BROKER`, `ANTIPODE_RABBIT_URL`, `ANTIPODE_RABBIT_USER` and `ANTIPODE_RABBIT_PASS` —
listed in full under [the environment](#the-environment) — are
the fallback for a value you would rather not commit: a transport field left as `""` falls through to
them, one left out does not, because normalisation fills it in first. An `sqs` transport's
credentials work the same way and fall through to `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`
too, which is where anybody pointing this at a real account already keeps them.

**RabbitMQ is reached over its HTTP management API** — port 15672, not the 5672 your app is bound to.
Antipode publishes with `fetch` and opens no AMQP connection at all, which is what keeps the callback
half of a flow free of a dependency (`lib/amqp.mjs`). Run the `rabbitmq:management` image or enable
the plugin, publish that port, and give the transport the user your own compose creates —
`guest`/`guest` is the built-in default and a user RabbitMQ admits only from loopback, which a
published port is not. `presets/reference.json` names `myuser`/`secret` for exactly that reason.

**SQS and SNS are only ever HTTP**, so there is nothing to reach for at all: the client is a `fetch`
this server signs itself (`lib/aws.mjs` for SigV4, `lib/sqs.mjs` and `lib/sns.mjs` for the two
requests), and it talks to real AWS, LocalStack and ElasticMQ over the same bytes. Point `endpoint` at
whichever is standing in, or leave it empty for the real thing and let the region decide the host.
See [SQS, with nothing installed](#sqs-with-nothing-installed).

**Kafka is the wire protocol, on 9092** — spoken directly in ~200 lines of `node:net`
(`lib/kafka.mjs`), so there is nothing to expose over HTTP and no REST proxy to put in front of it.
A single-node broker advertising `PLAINTEXT://localhost:9092` — which is what a local one is usually
told to advertise, for the app on the host — is reachable from inside a container as it stands:
Antipode produces on the connection it opened and never follows the leader out of the metadata
response, so it is never handed that address to dial. Against a real multi-broker cluster it would
answer `NOT_LEADER_OR_FOLLOWER`, surfaced rather than retried; that is not what this is for.

### Joining your project's network

Staying out of your compose *file* does not mean staying off its network. One command, on the
container you already have:

```bash
docker network connect your-project_default antipode
```

Compose registers every service under its plain name there, so `kafka:9092` and
`http://rabbitmq:15672` — the built-in defaults — resolve from inside Antipode. Those two rows of the
table flip to the right-hand column; the other two do not, because your app is still where it was.
`ANTIPODE_KAFKA_BROKER` and `ANTIPODE_RABBIT_URL` name those same two hosts, so a transport field
left as `""` needs no value at all.

An `s3` transport's `connect` moves the same way, and it is the one that most wants to: that field
changes the address dialled and nothing else, which is precisely what a presigned URL needs. SigV4
signs the `Host` header, so rewriting the URL breaks the signature while naming a service to dial
does not.

It is additive. The container keeps the network it started on, so the published 8090 and
`host.docker.internal` both go on working, and `--add-host` is still doing its job.

This is convenience rather than repair — a published broker port works without it — and what it buys
is that the defaults become correct, so the config names nothing. Two things to know: the network is
named after the compose project, which is its directory unless `COMPOSE_PROJECT_NAME` says otherwise,
and `docker compose down` will end on `Network your-project_default  Resource is still in use`. Its
own containers stop and are removed regardless; the network survives, and the next `up` reuses it.

### Alongside your service

**There is no `compose.yaml` in this repository**, on purpose. A broker transport of any kind
names the broker the *service under test* already runs — its compose starts it, its topics are declared
against it, its consumers are bound to it — and a second Kafka started next to it would be an empty
one competing for the same port. So when you want it on that network, Antipode is a service in
**your** compose project rather than a project of its own:

```yaml
  antipode:
    image: 'husseinakar/antipode:latest'
    ports: ['8090:8090']
    volumes:
      - './antipode:/app/config'                  # your world, versioned with the service
      # - './antipode-pack:/app/behaviors/mine'   # a behaviour pack, if this repository ships one
    extra_hosts: ['host.docker.internal:host-gateway']
```

That is the whole integration: the third column above is what the defaults in `lib/` already assume,
so a config naming a transport needs telling nothing. `extra_hosts` earns its place even here, for the
common case of an app you start yourself — `./gradlew bootRun` rather than that compose file — which
is on the host and not on that network.

A **behaviour pack** belongs in your repository too, beside the service it stands in for, and mounts
at `/app/behaviors/<key>` — the commented line above. It imports the server's own toolkit from inside
the image, so there is no second checkout to arrange; see
[behaviour packs](#behaviour-packs-where-the-config-stops).

To run a *checkout* beside your service instead — while you are working on Antipode itself — swap the
image for `image: 'node:22-alpine'` with `working_dir: /app`, `command: ['node', 'server.mjs']` and
`- '${ANTIPODE_PATH:-../antipode}:/app'`. Nothing else changes.

**Or on its own, which is the `docker run` at the top of *Running*.** Nothing about it is limited to
HTTP: a broker transport of any kind works from there too, naming a host-published port instead of a
service — the middle column of the table. What you give up is that the addresses stop being the
defaults and have to be written down once.

What you get is a lifetime of its own. Antipode is stateful — that is the whole argument for it over
canned stubs — and in your compose project the world goes down when the project does, which for
Spring Boot's docker-compose support means every restart of the app. Standalone, it is still holding
what it held. There is also no path to a checkout in your compose file, which is one fewer thing to
be wrong on somebody else's machine.

## A config from your service

**Approach A, and the recommended one: let an agent read the source.** The first config is the
tedious one, and it is already written down in your service's own repository: the Feign interfaces,
the `WebClient` and `RestTemplate` call sites, the `${…base-url}` each of them resolves against,
and — for the other direction — the OpenAPI document of everything your service publishes.
`skill/antipode-config/SKILL.md` reads all of it and writes the document. The two ways of writing
the same file by hand — [the designer and the file itself](#configuring-a-world) — are approaches B
and C, and they are what you *edit* with afterwards rather than what you start from.

Three things have to be true, and nothing else: Antipode is running, the skill is in your service's
repository, you run it there.

### 1. Point it at a running Antipode

Any of the ways above. Note the port — the skill asks, and it asks rather than assuming because 8090
is also where a colleague's Antipode with somebody else's world loaded will be sitting, and
`PUT /__admin/config` over that one replaces their config.

### 2. Install the skill into your service's repository

The container hands it over, so there is nothing to clone and no version to match:

```bash
cd ~/code/your-service
mkdir -p .claude/skills/antipode-config
curl -s localhost:8090/__admin/skill -o .claude/skills/antipode-config/SKILL.md
```

One file is the whole install. The worked examples it reads before writing anything stay on the
server — `GET /__admin/skill/examples` — for the same reason it fetches the schema: what it reads
comes from the build it is talking to, so there is no second copy to fall behind this one.

**That path is the only Claude-specific thing about it.** What is in the file is a procedure:
tables of what to grep for, the shape of the document, the traps, and `curl` calls against a running
Antipode. It names no vendor, no tool call and no SDK, so any coding agent that can read a file,
search a repository and run a shell command has everything it needs. Save it where yours looks:

| | |
|---|---|
| Claude Code | `.claude/skills/antipode-config/SKILL.md`, then `/antipode-config` |
| Gemini CLI | `GEMINI.md`, or a file beside it that `GEMINI.md` `@`-imports |
| Cursor | `.cursor/rules/antipode-config.mdc` |
| anything that reads an `AGENTS.md` | there, or a file it points at |
| anything else | any path you like, and say *follow `antipode-config.md` in this repository* |

The YAML header at the top — `name` and `description` — is how Claude Code decides when to offer the
skill without being asked. Everywhere else it is two lines of text at the top of a Markdown file:
harmless to leave, safe to delete.

### 3. Run it there

Start your agent in that repository and invoke `/antipode-config` — or, where there are no slash
commands, tell it to follow the file by name. It asks three things, and they are the only judgement
calls: **which module** is the service under test, **which port** Antipode is on, and **which
operations** from your OpenAPI document should become inbound channels — it lists them rather than
importing all sixty.

It fetches `GET /__admin/config/schema` for itself, which is the live list of mutation ops, field
types, inventors and expression functions for that build, so the skill and the server cannot drift
apart on vocabulary.

What comes back is a draft to read, not a config to trust. It names the class and function behind
every endpoint in `caller`, and it says which call sites it could not resolve rather than inventing
an endpoint for them — a missing endpoint is a 404 you will notice, a wrong one is a bug you will
chase.

### 4. Import it

**The skill writes the file and stops there, deliberately.** The document is the deliverable — it is
what the team commits and what a colleague loads — and putting it into a running Antipode is a
separate act with a blast radius. `PUT /__admin/config` replaces whatever world that instance was
serving, and the server opens a `data/<key>.json` for every service key in the document, correct or
not. Nothing prunes a store whose key stops being named, so a config loaded under a name you later
change leaves it behind for good.

A committed config is inert until something reads it, and which of these you want is the question the
next person on the team asks. The repo convention beats any default — a `compose.yaml` that mounts a
directory, or a `CLAUDE.md`/`AGENTS.md` that names one:

| | |
|---|---|
| mount it at `config/antipode.json` | the server reads it on boot and on every change to its mtime |
| `presets/{name}.json` in this checkout | then `POST /__admin/config/presets/{name}/apply` loads it by name; `?merge=true` adds it beside what is there, and applying **re-sows every service's seed** unless you pass `?seed=false` |
| `PUT /__admin/config` | replace the running world now — the immediate one, and the one to be careful with |

A behaviour pack's `preset.json` reaches the same shelf, but only if the directory also holds an
`index.mjs` — a lone `preset.json` does not register. `presets/{name}.json` wins a name clash against
one.

### 5. Check it

**Validate the file without loading it anywhere.** `POST /__admin/config/validate` with the document
as the body judges it in place and answers with `config` — the document *as normalisation understood
it*:

```bash
curl -s -X POST localhost:8090/__admin/config/validate \
     -H 'Content-Type: application/json' --data-binary @antipode/antipode.json \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["ok"], d["errors"], d["warnings"], d["expressions"])'
```

An empty body — `-d '{}'` — validates the *live* document instead.

**Then diff that `config` against what you sent.** Validation only judges the keys it recognises: a
misplaced or misspelled one is dropped in silence and still answers `ok:true`, so an endpoint whose
`mutate` sat one level too high validates perfectly and changes nothing. That diff is the only check
which catches the whole class, and it costs one request and no writes.

**Read only the removals.** Normalisation fills in every default it has — on a config of six systems
it added seventy-six distinct paths — so the additions are noise. Discount the rewrites too:
`"options": ["A"]` comes back as `[{"value":"A","label":"A"}]`, and every named argument to an
inventor migrates into `invent.args`. A key that vanished and reappeared nowhere is a key Antipode
does not have, and on a correct config there are none.

**Then load it somewhere you meant to, and exercise anything that moves a number** — because a config
that validates can still be wrong in a way only a second request shows:

```bash
curl -s localhost:8090/__admin/health                     # the systems and channels it now plays
curl -s localhost:8090/__admin/state/ledger               # the balance
curl -X POST localhost:8090/__admin/config/services/ledger/endpoints/{id}/try \
     -H 'Content-Type: application/json' \
     -d '{"path":"/api/payments","body":{"accountId":"acc-1001","amount":"25.00"}}'
curl -s localhost:8090/__admin/state/ledger               # and again
```

Two traps in that one route: it takes a **`path`**, not a `params` object — a `params` key is ignored
and it silently tries the endpoint's own sample path instead of yours — and it is **not** a dry run.
Mutations apply and persist, so a `try` on a payment really moves the balance.

Send a channel from the console to exercise the inbound half, then `POST /__admin/reset` before
handing over, so the team starts from the world you described rather than the wreckage of your
testing.

### Running it again

The code will change, and by then the config will have hand-tuning in it worth more than anything
regenerated. So a second run **merges**: it keeps the `respond` bodies, rules, idempotency and seeds
you have tuned, refreshes `caller` and `note`, adds what is new in the code, and *tells* you which
endpoints no longer have a call site rather than deleting them.

## The console

It opens on a **live map**: the service under test in the middle, the channels that call it on the
left, the systems it calls on the right — all read from the config, so the map is whatever you
configured and never a second copy of it. Every call travels its wire as it happens, at the speed it
actually took, in both directions.

A system's card carries two numbers and they answer different questions: the one in brackets beside
the name is how many calls it has — the size of the fan before you open it — and the `×1005` on the
right is the log's count of what has actually been through it. One is the shape of the config and
never moves; the other climbs all session.

Clicking a system fans out the calls made on it — what it is, who in the app makes it, how many times
and what the last one answered. A second system joins the first rather than replacing it, so two fans
can be read against each other; clicking an open one folds it back in, and `Esc` folds them all in at
once. The first button on its card opens what it *holds*: a table per declared collection with an
`add` form, the raw state file, and `reset to seed` / `take as seed`. The power button breaks a call
or the whole system, the clock makes it slow, and each asks *how* — the statuses in the two bands an
app tells apart, or delays straddling its read timeout.

A channel's sliders open **what it sends** and the triangle **sends it**, using the fields the config
declares for it. The last card in that lane is `Custom call`: any method, any path on the core
service, with the query, headers and body you type — the escape hatch for a delivery this console
does not model, or one you want to make wrong on purpose.

**A crowded world.** The map is one picture scaled to fit, so a lane deep enough to run off the
bottom used to be paid for in *scale* — eighteen systems in one column came out at half size, with a
third of the stage empty either side of it. Past the point where that would happen the lanes **pack**
themselves into as many columns as the shape of your window actually wants, which is measured rather
than guessed: every arrangement is priced at what it would render at and the fewest columns that get
near the best wins, so a world of six stays in one column. A packed card's controls stand down until
you point at it, which gives its name the whole card back, and its wire lights when you do — one line
you can follow across a lane of eighteen instead of a moiré of them.

`Showing` in the bar is the other half of it, for when even that is too much to read at once: find a
card by name, keep **only what has been called** — the log already knows which four of your eighteen
systems this test is about, and anything the traffic reaches afterwards comes back on its own — or
put one card away with the eye on the card itself. It is also where the layout is settled: `Auto`
packs only when the document would not fit, `Fit` always packs, and `As placed` puts every card back
where the designer left it.

It is `console.html`, served from disk on each request, so editing it needs no restart.

## Configuring a world

Three ways to write one, and **all three write the same file** — so what any one of them produces,
the other two edit:

| | how | what it is for |
|---|---|---|
| **A** | [an agent reads your service's source](#a-config-from-your-service) | the first config, which is the tedious one and the one not to type |
| **B** | the designer, at `/__admin/designer` | shaping a world you can see, and the way to edit A's draft |
| **C** | `config/antipode.json` in your editor | the field a form has no control for, and a diff in a review |

A is [its own section](#a-config-from-your-service), above. B and C are here.

**The designer** is a canvas: drag a card out of the palette onto the right-hand lane and it is a
system your service calls, onto the left and it is something that calls your service. Click it to
name it, give it endpoints, declare the records it holds and seed them on the collection's own
**Seed** tab. `⌘S` saves. Nothing is written to disk until you do, every save keeps the document it
replaced under `config/history/`, and the routes are live on the next request — only a **port**
change needs the server to rebind, which it offers to do without restarting the process.

**Or edit `config/antipode.json`.** It is re-read when it changes on disk, same as the state files
next to it, so `vim` and save is a working edit loop.

### Answering, or passing through

Everything above assumes this server *is* the world. It does not have to be. `server.mode` is `mock`
or `proxy`, and it decides what happens after a call has been matched:

| | `mock` | `proxy` |
|---|---|---|
| a matched endpoint | answered from rules, state and collections | sent to that service's `uri`, and the real answer comes back |
| an unmatched path | 404 | 404 — nothing names a service, so nothing names a destination |
| `data/<service>.json` | the world | dormant, and still there when you switch back |
| fault rules | as always | as always, and now in front of a real system |

**`uri` is the value the app's base-url property held before it was pointed here.** That is the whole
rule, and everything else follows from it: a forward is `uri` + the pathname the call arrived on +
its query string, verbatim. Nothing is stripped, nothing is rewritten. It holds when the real system
sits behind a gateway path too — if the property was `https://gateway.internal/ledger`, the whole of
that string is the `uri`, because the app was already sending paths relative to it.

```json
{ "key": "ledger", "name": "Ledger", "uri": "https://ledger.internal", "endpoints": [ … ] }
```

`proxy` needs a `uri` on every enabled service and the save is refused without one. Set it whichever
mode you are in: it costs a line, it is read only when proxying, and the two together are what let
**one committed document run both ways**. `ANTIPODE_MODE` wins over the file exactly as
`ANTIPODE_PORT` does — so the config in your repository is a stand-in on a laptop and a pass-through
in a shared environment, with nothing different between them but an environment variable. The
override is never written back; the document stays as the team wrote it.

**Why one switch rather than one per service.** Endpoints read across services —
`{{ find(services.directory.customers, …) }}` is the ordinary way one system knows about another. A
world with half its systems real and half modelled has those expressions reading a file nothing is
writing, and they do not fail: they fall through a `??` and invent something plausible. A single
switch makes that combination unreachable. Per-service exceptions want a validator that reads the
expressions and refuses the entangled ones, and that is a larger piece of work than this.

**What proxy mode is for.** Not "a mock you can turn off" — it is the seam. Point it at the real
systems, watch what the app actually does, and then take one over at a time as the questions get
sharper: this endpoint answers from a world I control, the other forty do not. A pass-through with
faults on it is a thing you already have — this is the half where the world takes over.

**And what it costs.** Request bodies are buffered, so a large upload is held in memory. Responses
are forwarded whole rather than streamed, so SSE and long-poll do not work through it. There is no
`upgrade` handler, so WebSocket does not either, and `node:http` will not carry gRPC. Client
certificates to a real system need an agent `fetch` cannot reach. `Location` and `Set-Cookie` come
back exactly as the real system wrote them — which for an OAuth-shaped flow means the app is handed
the real host. This is a development tool pointed at development systems.

`presets/proxy.json` is a worked one, with a real service in `examples/proxy-demo/` to point it at.

## The systems your service calls

**Everything from here down is reference** — the vocabulary a config is written in, section by
section, rather than a path to walk. Read the one you need; the contents at the top list them all.

A **service** is one card on the right of the map: a key, the calls made on it, and the world it
holds. It comes first because every other section reads or writes that world.

### A service, and the calls made on it

```json
{
  "key": "ledger",
  "name": "Ledger",
  "sub": "balances · payments",
  "uri": "https://ledger.internal",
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

- **`seed`** is the world this service starts in. It is **sown** into `data/<key>.json` on first use
  and on every reset — expressions in it are run, and blanks in a declared record fill themselves
  from the fields (see [Starting with something in it](#starting-with-something-in-it)). Expressions
  read the result as `state`. The live file is re-read whenever it changes on disk, so
  `vim data/ledger.json` takes effect on the next request.
- **`path`** takes parameters: `{id}` matches one segment, `{id:uuid}` only a UUID, `{n:int}` only
  digits, `{rest:*}` the remainder including slashes. They arrive as `params.id`. The regex the router
  matches on and a concrete sample path are both derived and written back into the file, so a fault
  rule targeting exactly this endpoint and the endpoint itself cannot drift apart.
- **`rules`** are checked in order and the first whose conditions *all* hold answers the call;
  `respond` is what happens when none of them do. This is where the interesting branches live — not
  found, would not fit, already exists.
- **`latencyMs`** on the endpoint, or `delayMs` on one answer, makes it slow without a fault rule.
  Both sleep after the world has been read and the rule chosen — and after a replay has been
  answered, so a second call carrying a key this endpoint already knows comes back at once. That is
  the pairing an ambiguous timeout wants: the first attempt times out on the latency, the retry is
  *visibly* recognised. A [fault](#fault-injection) rule's `delayMs` sleeps in the router ahead of
  all of it and knows nothing about replays, which is why the rule that drives the same story there
  spends a `times` budget on the first call.
- **`enabled: false`** unmounts something without deleting it, and every level takes it: a whole
  service, one endpoint, one rule, or a channel. The card stays on the map reading `off`, an
  unmounted route 404s like a path nobody configured, a skipped rule leaves the next one to
  answer, and a switched-off channel refuses its own send with a 409. That is the difference
  between it and a [fault](#fault-injection): a fault is a system behaving badly, this is a
  system that is not there.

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
- **`value`** shapes the record when it is not simply the form's answers. Labels are a
  *list of strings* keyed by customer, which no amount of `fields` describes:
  `"value": "{{ map(split(values.labels, \",\"), trim(it)) }}"`.
- **`readOnly`** is for the collections the app writes and you only read — holds, payments, fees. A
  table to look at, with no `add` form, which is the point of it.

**A collection is a view of the state, never a replacement for it.** The parts nobody declared are
still there and still yours: `GET|PUT /__admin/state/{service}` is the whole file, and the map's panel
keeps `raw JSON` one click from the tables.

### Starting with something in it

A collection says what a record *is*. A seed says which of them are already there when the world
starts — and it is the same declaration answering both, so a starting record costs what an `add`
costs:

```json
"collections": [
  {
    "at": "customers",
    "id": "customerId",
    "fields": [
      { "name": "customerId", "invent": "uuid" },
      { "name": "firstName", "required": true, "invent": "firstName", "locale": "DE" },
      { "name": "lastName",  "required": true, "invent": "lastName",  "locale": "DE" },
      { "name": "legalEntity", "required": true, "default": "GERMANY" }
    ]
  }
],
"seed": {
  "customers": [
    {},
    {},
    { "customerId": "known-1", "lastName": "Hopper" }
  ]
}
```

Three customers: two invented outright, and one whose id you can write down in a test. Nothing else
had to be typed, because the fields had already said what a good answer looks like.

A seed is **sown** rather than copied. Three things happen to it on the way to `data/<key>.json`:

1. **Expressions are rendered.** `"{{ fullName('DE') }}"` in any cell becomes a name, and
   `{ "$map": "{{ range(50) }}", "$do": { … } }` becomes fifty of something. It is the same template
   language the endpoints answer with — see [the expression language](#the-expression-language).
2. **Blanks in a declared record fill themselves**, from the field's `default` and then its
   `invent`. Exactly the three passes an `add` goes through, in the same order, run by the same code.
3. **A record with no id gets one**, from `newId` where the collection says how. On a `map` that
   means the key it is filed under, so `{ "": { } }` is a record waiting to be told who it is.

**The same world comes back on every reset.** Every invented value is drawn from a seed built out of
the service, the collection, where the record sits and the field's name — never the clock, never
`Math.random`. Reset twice and you get the identical fifty customers, which is what makes a seeded
world something a test can refer to. `{{ uuid() }}` and `{{ now() }}` written in by hand are the
documented exceptions, here as everywhere: `derived()` is the one to reach for when an id has to hold
still.

**A seed cannot read a world.** The scope is the standard functions and `core`, and deliberately not
`state` or `services` — a seed *is* the state, and reading one would mean asking for a world in the
middle of building that world's first copy. A reference across services belongs in an endpoint, which
runs when both worlds exist.

In the designer this is the **Seed** tab on the collection itself: a form with one row per record and
one column per field, each blank cell showing what will fill it (`~ firstName`, `GERMANY`,
`required`), a JSON view of the same slice for pasting records in wholesale, and a **Preview** that
sows the draft and shows you what a reset would write — without writing anything.

## The expression language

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
filter(state.customers, same(it.lastName, body.lastName) && (trim(body.city) == "" || same(it.city, body.city)))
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

…and a key ending in `?` is **dropped** when its value renders `null`, which is how an optional field
stays absent rather than becoming an explicit `null` the app then has to read.

### Naming something once

An expression is evaluated where it stands, which is right for reading the world and wrong for
minting: `ref("PAY")` in a change's target and `ref("PAY")` in the body are two different
references, so the payment gets written down under one and answered with another. `let` names it
first, and everything after — the changes, the body, the emits — means the same value by it:

```json
"respond": {
  "let": { "paymentReference": "{{ ref('PAY') }}" },
  "mutate": [{ "op": "set", "target": "state.payments[paymentReference]", "value": { "at": "{{ now() }}" } }],
  "body": { "paymentReference": "{{ paymentReference }}" }
}
```

Bindings are worked out in the order they are written and each may be built out of the ones above
it, exactly as `{"$let": …}` works inside a template — this is the same idea one level up, where the
writes can reach it. A name the world already has (`state`, `body`, `now`) is refused rather than
shadowed, loudly, on the call that named it.

## What a call changes, and what it sends

`mutate` runs before the body is rendered, so an answer that reports the new state is telling the
truth. `emit` is for the systems whose real answer does not come back in the response.

```json
"respond": {
  "status": 200,
  "mutate": [
    { "op": "set", "target": "state.accounts[body.accountId].balance",
      "value": "{{ subtractAmount(state.accounts[body.accountId].balance, body.amount) }}" },
    { "op": "push", "target": "services.audit.entries", "value": { "at": "{{ now() }}" } }
  ],
  "emit": [
    { "transport": "rabbit", "target": "payments.settled", "afterMs": 10000,
      "payload": { "type": "PAYMENT_SETTLED", "at": "{{ now() }}" } }
  ]
}
```

`op` is one of `push`, `merge`, `delete`, `set` — four, and there is no arithmetic among them. A sum
is a `set` whose value says the sum: the target is readable from the value like anything else, and
the value is rendered *before* anything is written, so naming the target on both sides reads the old
number and writes the new one. `addAmount(a, b)` and `subtractAmount(a, b)` are money moved without
a float going near it (see `lib/money.mjs`), `amount(cents(a) - cents(b))` is the same thing opened
up when the sum does more than one step, and `number(x ?? 0) + 1` counts. Configs written when
`increment`, `decimalAdd` and `decimalSubtract` were operations of their own are rewritten into that
form on read, and the first save writes it out.

A `target` is a *place*, not a value — a member chain like `state.x[y].z`, with the objects on the way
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

**Two promises falling due together are not ordered**, and one that reads what the other wrote has to
say so with its `afterMs`. A change and a message given the same delay are two timers with the same
deadline, and which of them runs first is the runtime's business, not this config's — so a message
gated on `status == "BILLED"`, or carrying a `feesReference` the change mints, sends nothing at all
half the time and announces a `null` the other half. Give the message the later number:

```json
"mutate": [{ "op": "merge", "afterMs": 10000, "target": "state.fees[body.reference]",
             "when": "state.fees[body.reference].status == 'REQUESTED'",
             "value": { "status": "BILLED", "billedAt": "{{ now() }}" } }],
"emit":   [{ "transport": "rabbit", "target": "fees.notifications", "afterMs": 10500,
             "when": "state.fees[body.reference].status == 'BILLED'",
             "payload": { "event": "BILLED" } }]
```

Half a second is plenty — it is an ordering, not a wait. `presets/reference.json` bills a surcharge
this way, and the gap is the whole reason its `BILLED` notification is a message you can watch arrive
rather than one that silently declines itself.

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

## Channels: what calls your service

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

`kind` is `http`, `kafka`, `amqp`, `sqs` or `sns` — written lowercase, shown as `RabbitMQ` and `SQS`
and read back either way; see [why `kind` is lowercase](#why-kind-is-lowercase-and-what-you-actually-see).
`fields` is the form the console asks before sending, and the
answers arrive in the template as `values` — which is what turns "a topic you can publish to" into a
control somebody can use without reading the config. `POST /__admin/channels/{key}` sends one;
`{"count": 200}` sends two hundred, and the template is rendered **per delivery** with `i` in scope,
so that is two hundred different messages rather than one message sent two hundred times, which no
idempotency guard would accept and no listener would show you anything interesting about.
`{"dryRun": true}` renders them and sends nothing, and `{"files": {…}}` hands the run a document to
carry without keeping it — see [the files a delivery carries](#the-files-a-delivery-carries).

Those two hundred go out **eight at a time**. Eight is wide enough to be traffic and narrow enough
that what comes back is your app's behaviour rather than its accept queue — sending them one after
another would measure your app's round trip rather than the channel, and all two hundred at once
measures nothing at all, because an app holding fifteen database connections does not answer them
faster, it answers them with 500s. Eight is a **default**, not a ceiling: `{"parallel": 100}` on the
call asks what a hundred at once does, `ANTIPODE_PARALLEL=100` says it for a whole container, and
`server.parallel` says it for a whole world — in that order of precedence, clamped to the channel's
`maxCount`. The width a run actually used comes back in the result beside its `seed`, so a sweep —
two hundred at 8, at 32, at 100 — can label the point it is reading.

A channel's expressions also see `services` — every service's state, read-only — so a delivery can
name somebody who genuinely exists rather than dead-ending on the first lookup the app makes.

**Two addresses, and a channel usually wants the first.** `{{ core.baseUrl }}` is your app, which is
where a delivery belongs: something out there is calling your service, and that is the whole shape
this server is drawn around. `{{ self.baseUrl }}` is **this server**, for the other kind — a delivery
aimed at one of the systems on the right, to drive it with no app in front of it at all. It resolves
to loopback at the port actually bound, so a channel written with it follows the port, follows the
container, and needs no editing when either moves. A URL written out in full cannot: `localhost:8090`
is right on a laptop and wrong inside the image, and `host.docker.internal:8090` is the reverse.

A delivery aimed with `self.baseUrl` never touches your app, and the map says so rather than assuming
otherwise — it draws an arch to the system it really lands on, and the core's two counters do not move
for it. `presets/proxy.json` is three channels written that way.

### Fields that fill themselves in

Rendering per delivery is only half of it. A template that says `{{ values.amount }}` sends the same
amount two hundred times if `values.amount` is a literal default, so a field can declare what a good
answer *looks like* instead of what it is:

```json
"fields": [
  { "name": "customerName", "invent": "fullName", "locale": "DE" },
  { "name": "iban",       "invent": "iban",     "locale": "DE" },
  { "name": "amount",     "invent": "amount",   "min": 500, "max": 25000 },
  { "name": "customer",   "invent": "record",   "of": "directory.customers" }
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

Two things sit outside that on purpose. `date` and `timestamp` are anchored to *now*, so "eleven days
ago" is eleven days before the replay rather than before the original — a delivery date that drifted
into last month would stop exercising the gate it was written for. And `{{ uuid() }}` or `{{ now() }}`
called from the *body* is not invention at all: those are the expression functions, documented as
unstable, with `derived()` as the one to reach for when an id has to hold still.

The inventors are the `lib/fake.mjs` corpus — `person`, `organisation`, `firstName`, `lastName`,
`fullName`, `email`, `phone`, `address`, `street`, `city`, `postcode`, `country`, `company`,
`birthDate`, `iban`, `bic`, `words`, `sentence` — plus the structural ones a form needs: `uuid`,
`derived`, `reference`, `digits`, `letters`, `alphaNumeric`, `integer`, `amount`, `date`,
`timestamp`, `oneOf`, `boolean`, `sometimes`, and `record`, which draws one entry already in a
service's state. `person` and `organisation` return whole coherent objects, so `{{ values.customer.city }}` and `{{ values.customer.zipCode }}`
agree with each other. `GET /__admin/config/schema` lists them all with their arguments, which is
where the designer's picker comes from.

A field marked `"advanced": true` is folded behind a disclosure in the console. That is what most
invented fields are: a knob that exists so a value *can* be pinned, not one anybody sets on the way
past — and a form of thirty controls buries the three that matter. A field with a `showWhen` is not
folded but *unasked* until the other answers call for it, and what it is not asked for it does not
send — see [the fields a form can ask for](#the-fields-a-form-can-ask-for).

A channel that lands on a topic or a queue — `kafka`, `amqp`, `sqs` or `sns` — names a **transport**,
and so does an `emit`:

```json
"transports": [
  { "key": "kafka", "kind": "kafka", "brokers": "kafka:9092" },
  { "key": "rabbit", "kind": "amqp", "url": "http://rabbitmq:15672", "username": "myuser", "password": "secret" },
  { "key": "aws", "kind": "sqs", "endpoint": "http://localstack:4566", "region": "eu-west-1", "accountId": "000000000000" },
  { "key": "events", "kind": "sns", "endpoint": "http://localstack:4566", "region": "eu-west-1", "accountId": "000000000000" }
]
```

### What the message is made of

A `destination` and an `emit` also say **how** the message is encoded, and what it carries beside the
body. Every key here is optional, and left out means what this server did before any of them existed:
a JSON value and a string key.

```json
"destination": {
  "transport": "kafka",
  "target": "account-operations",
  "key": "{{ values.customerId }}",
  "format": "json",
  "keyFormat": "string",
  "headers": { "traceId": "{{ uuid() }}", "__TypeId__": "com.bank.AccountOperation" }
}
```

| `format` | what goes on the wire |
|---|---|
| `json` | the rendered body through the JSON encoder, so a decimal keeps its scale. The default |
| `string` | text as text — a csv row, an xml document, a bare reference |
| `bytes` | base64 in, raw bytes out: `"{{ assetBase64('order.pdf') }}"` puts a real file on a topic |
| `tombstone` | no value at all, which on a compacted topic deletes the key. Kafka only |
| `json-schema` | the same document, behind the five bytes a Confluent deserializer reads first — see [Schemas and the registry](#schemas-and-the-registry) |
| `avro` | Avro binary against a declared schema, written here rather than by a library |
| `protobuf` | proto3 against a `.proto` this server parses itself — no `protoc`, no generated code |

`keyFormat` is `string` (the default), `json` or `bytes`, and applies to the `key` template. A
destination with no `key` sends an unkeyed record, which is not the same as an empty one.

**A format this build cannot encode is refused**, at save time by `validate` and at send time by the
encoder — it does not quietly fall back to JSON, because a topic full of documents the consumer
cannot read is worse than a delivery that failed and said so.

`headers` are templates like everything else, rendered per delivery. Kafka carries them as record
headers, AMQP as message properties. A `contentType` may be set beside them for the wires that have
one; without it the format decides.

All of it is editable in the designer: a Kafka or AMQP channel gets a **What the message is** group
beside its address, an `emit` gets the same controls, and a schema is a thing in the rail like a
transport. The pickers are drawn from `GET /__admin/config/schema`, so the designer cannot offer a
format this build does not have.

### Schemas and the registry

Some consumers do not read a bare document. A Confluent deserializer reads **five bytes first** — a
zero, then a schema **id** as a big-endian int32 — and resolves that id against its own
`schema.registry.url`. Bytes stamped with an id nobody can look up fail at the deserializer, with a
message about the registry rather than about the message.

So this server serves a registry, at `/__registry`, in no dependencies. Point the app at it:

```properties
spring.kafka.properties.schema.registry.url=http://localhost:8090/__registry
```

A schema is a fourth kind of thing in the config, beside transports, services and channels — named
from several places, so written down once. `kind` is `json-schema`, `avro` or `protobuf`:

```json
"schemas": [
  { "key": "account-operation", "kind": "avro", "subject": "account-operations-value",
    "file": "account-operation.avsc" },
  { "key": "payment", "kind": "protobuf", "subject": "payments-value",
    "file": "payment.proto", "message": "com.bank.Payment" },
  { "key": "receipt", "kind": "json-schema",
    "definition": { "type": "object", "properties": { "amount": { "type": "string" } } } }
],
"transports": [
  { "key": "registry", "kind": "registry", "url": "http://localhost:8090/__registry" }
]
```

`definition` is inline; `file` reads it out of `config/schemas/` instead, for the ones too big to sit
in a JSON string — the same split `config/assets/` makes for the bytes a delivery carries, and the
directory is gitignored for the same reason. One of the two, never both. `subject` defaults to the
key: a deserializer resolves by **id** and never asks about a subject, so the subject is a name for
humans and for a client that browses.

A destination or an `emit` then names one:

```json
"destination": { "transport": "kafka", "target": "account-operations",
                 "format": "json-schema", "schema": "account-operation" }
```

`framing` is the second axis and is usually left out — `json-schema` and `avro` both imply
`confluent`. The other two are worth knowing about:

| `framing` | what goes in front of the body |
|---|---|
| `none` | nothing. A bare Avro datum, for a consumer that already has the schema compiled in |
| `confluent` | `0x00` and the registry id as a big-endian int32. The default for both schema formats |
| `avro-single-object` | `0xC3 0x01` and the schema's 8-byte CRC-64-AVRO fingerprint, little-endian — Avro's own framing from the specification, which needs **no registry running at all**. `avro` bodies only |

A `protobuf` body carries one thing more inside `confluent` framing: a `.proto` holds many messages,
so between the id and the body goes the **message index** — the path to the message through the
file's nested declarations, as zigzag varints, with the common `[0]` shortened to a single zero byte.
It is added automatically from the schema's `message`.

### Avro, without a library

`lib/avro.mjs` writes Avro binary directly, for the reason `lib/kafka.mjs` speaks the Kafka protocol
directly: `avsc` would cost a lockfile, an install step and a rebuild on every edit, in a server whose
whole shape is a stock image with the source mounted. The full type system is there — records, enums,
arrays, maps, unions, `fixed`, recursive and namespaced named types — with the logical types that
actually turn up: `decimal` (on `bytes` and on `fixed`), `date`, `time-millis`, `timestamp-millis`,
`timestamp-micros`, `uuid`.

Because a config writes JSON, values are taken in the spellings JSON has: a number as a string, a date
as `"2026-08-27"`, an instant as `"2026-08-27T09:30:00Z"`, `bytes` as base64, and an amount as the
same `@@dec:` marker every other amount here travels as. Avro's `decimal` is an unscaled integer plus
a scale in the schema, which is exactly what `lib/money.mjs` has been doing since it was written.

**It refuses rather than guesses, and that is not fussiness.** Avro has no tags and no lengths — a
record is its fields concatenated, so a field written in the wrong order or one too few is not a
corrupt message, it is a *valid* message that decodes into different values. Nothing notices. So a
missing field with no schema default is an error, an enum symbol nobody declared is an error listing
the ones that exist, an amount with more decimal places than the scale is an error rather than a
rounding, and every message names the field it was standing on when it stopped.

`test/avro-vectors.json` is the answer key: schema, input, expected hex, canonical form and
fingerprint for forty-odd cases, generated once by **fastavro** in a virtualenv that was then deleted.
It is not a dependency and never was — what is checked in is the hex. One vector carries a `note`,
where fastavro and Java disagree about whether a decimal's two's-complement run has to be minimal;
this matches Java, which is what a JVM producer writes, and fastavro was asked to read the shorter
form back before the vector was recorded.

### Protobuf, without protoc

`lib/proto.mjs` parses proto3 and encodes against it. The usual Protobuf answer is not "install a
library" — it is *run a compiler over a file and check the generated code in*, and a server whose
whole premise is that a world is **configured** cannot have a build step between editing a `.proto`
and sending a message. So the `.proto` is read and compiled in memory at save time, and editing it is
editing it.

The parser takes proto3 as people write it: nested `message` and `enum`, `repeated`, `optional`,
`oneof`, `map<K,V>`, every scalar, and C++-style name resolution walking outward from the enclosing
scope. `import`, `option`, `reserved`, `extend` and `service` are parsed and ignored — they say
nothing about the bytes. proto2 is **refused** rather than attempted, because the two differ in
exactly the way that is invisible: proto2 gives every field explicit presence, so a proto3 encoder
would drop each one holding a default and the reader would never know.

`test/proto-vectors.json` holds the golden bytes from `protoc` and the official Python runtime, plus
the message-index prefixes from **Confluent's own serializer** — that framing is a convention rather
than a format, so there is nothing to derive it from. Two of those vectors exist because they caught
something: a map entry writes its key *and* value even when both hold the default, and `protoc`
synthesises a nested `<Field>Entry` type for every `map` field at the source position of the field,
which takes up a slot in the message index.

The `registry` transport is an **address, not a destination**: nothing publishes down one. It is
where the URL the app has to be given is written down, beside the world it belongs to, so the console
can show it and `validate` can say when a framed message has nowhere to point.

Six things are refused at save rather than at send, because a framed record is five bytes and a body
and **the broker reads neither** — every one of these is a successful delivery here and an exception
in somebody else's consumer:

- a `format` this build cannot encode
- a message that needs a `schema` and names none — because its format encodes against one, or because
  its framing points at one
- a `schema` key nothing in `config.schemas` defines — the message lists what is there
- a schema whose `kind` disagrees with the format using it
- a `framing` this build cannot write, or `avro-single-object` round a body that is not Avro
- a definition that will not parse or will not compile, reported once at the schema rather than at
  every user of it

A **confluent**-framed message with no `registry` transport anywhere is a **warning**, not an error:
the bytes are right either way, and what is missing is an address this server cannot tell the app.
Single-object framing carries the schema's own fingerprint instead of a registry id, so it needs
nothing running and gets no such warning.

**Ids survive a restart, and that is the point of them.** They are sequential int32s assigned in
declaration order, persisted under `data/registry.json`, and `POST /__admin/reset` deliberately does
not touch them — resetting the world does not un-send what is already on a topic, and those records
still carry the ids they were framed with. `GET /__admin/registry` shows what is held;
`DELETE /__admin/registry` is the door that renumbers from 1, and its answer says what that just made
unreadable.

The registry API itself is Confluent's, enough of it for a client to work against:
`POST /subjects/{s}/versions`, `GET /schemas/ids/{id}`, `GET /subjects`,
`GET /subjects/{s}/versions[/{v}|/latest]`, `POST /subjects/{s}` for a lookup by body, and
`GET`·`PUT /config`. Compatibility answers `NONE` and means it — a mock world is not where evolution
rules get enforced. Registration is idempotent on identical schema text, and the text is
canonicalised first, so a save that only moved the indentation strands nothing.

Calls to it appear in the request log like any other system, which is worth having: `GET
/__registry/schemas/ids/1` next to the record that carried it is the whole handshake, visible.

### Finding out before you send

Two things change once a message can be something other than JSON, and both are about learning where
it was written rather than where it landed.

**A dry run encodes.** `POST /__admin/channels/{key}?dryRun=true` already rendered the payloads and
sent nothing; it now also encodes each one and reports what it would weigh:

```json
"encoded": [{ "index": 0, "format": "avro", "framing": "confluent",
              "schema": "account-operation", "schemaId": 1, "bytes": 16, "keyBytes": 6 }]
```

A payload the schema refuses comes back in `problems`, per delivery, with the field named. The same
rehearsal runs on every edit in the designer — `POST /__admin/config/validate` answers with an
`encoding` list beside `errors`, `warnings` and `expressions`, and the chip counts it. It is
deliberately **not** part of `validate` itself and cannot block a save: it renders with invented
answers, so it can be wrong in a way the document checks cannot, and a config editor that refuses to
save over its own guess is worse than one that says nothing.

**The designer previews the draft.** The payload pane has two modes, `Template` and `Preview`, and
Preview renders three deliveries of the channel *as it stands in the panel* — unsaved fields, unsaved
template and all. `POST /__admin/config/channels/{key}/preview` takes the draft in its body the way a
seed preview takes a service, and answers with the same dry run: the documents, the answers the form
gave them, the parts, and the problems per delivery. That is the question a body template cannot be
read for — which `values.…` the form actually declares, what a `chance(0.6)` does across a run, what
a `$let` bound once puts into five leaves — and until it was here the only way to ask it was to save
over the world somebody was mid-session in, or to send. Nothing is sent, no step is run, and a
channel whose payload comes from a **generator is refused rather than run**: a pack is a program, and
a route that promises nothing happens cannot keep that promise while calling one.

Read `documents` rather than `payloads`. They are the same deliveries, but a document is serialised
by the encoder the sender uses, so a marked decimal reads `1250.00` there exactly as it goes on the
wire — the `payloads` beside them have been through `JSON.parse` by the time a browser prints one,
which turns `1250.00` into `1250` and makes the panel that exists to show what goes out the one place
the scale is lost.

**And there is a bar under both modes**, the same one a rule's `when` has always had, wired for this
lane: it runs one expression against the live world with the channel's own scope — `services`, `core`,
and the delivery's `i`, `n`, `count` and `seed` — so a `filter(…)` can be settled before it is pasted
into a leaf, and a leaf that came out `null` can be taken apart where it went wrong. `values.…` are
the answers the last preview invented, which is the loop: preview once, then read the document and
the names it was built from in the same panel. It writes nothing into the config.

**The log records the payload, never the bytes.** An inbound row for a schema-framed delivery carries
a `codec` (`{"format":"avro","schemaId":1}`), the byte count, and the payload **as it stood before
encoding**. Only for the formats whose bytes nobody can read: for JSON the wire *is* the document,
and a run of two hundred would put two hundred copies of it in memory to say what the wire already
says. Storing the bytes instead would fill the map with mojibake, and the map is where somebody goes
to find out what actually arrived. In the console, a channel card whose message is not a plain JSON
document says so on its second line — `kafka · avro`.

An `http` channel with a `multipart/…` content type declares its `parts`, where `"value": "$body"`
means "this part is the rendered document" — the common shape, one JSON part plus one file part. A
part is `name`, `contentType`, `value`, `filename` (set it and the part is sent as a file), and
`asset` — [a real file](#the-files-a-delivery-carries) rather than a template, for the half of an
upload that is not text.

### Deliveries that have to ask first

Some documents cannot be built before they are sent. An agent upload carries a storage key the *app*
minted, so no template over the sender's answers can produce one — what is needed is a call, and then
a call that reads its answer. `steps` is that: an ordered list run before the delivery, each answer in
scope for everything after it.

```json
"request": {
  "method": "POST",
  "url": "{{ core.baseUrl }}/api/intake/manual",
  "steps": [
    { "as": "slot", "method": "POST", "url": "{{ core.baseUrl }}/api/files/upload-url" },
    { "as": "scan", "method": "PUT", "url": "{{ slot.body.uploadUrl }}", "via": "objectstore",
      "contentType": "application/pdf", "asset": "order.pdf" }
  ],
  "body": { "storageKey": "{{ slot.body.storageKey }}", "filename": "{{ values.filename }}" }
}
```

A step is `as`, `method`, `url`, `contentType`, `headers`, `body`, `asset`, `via`. Its answer reads as
`{{ slot.status }}`, `{{ slot.ok }}` and `{{ slot.body }}` — parsed when the answer is JSON, the text
of it when it is not. One that answers 4xx or 5xx **ends the delivery there** and names itself in the
result, rather than sending a document built on an answer that never came; and a dry run *describes*
the steps and runs none of them, because each one acts on something outside this process. **No step is
an arrival**: the number on a channel's card counts documents, one per delivery, and a two-step upload
that logged its own machinery would report twice as many as it sent. What each step did comes back in
the run's `steps`, with its method, URL and status.

**`via` names a transport to connect to rather than to send down**, which is what an `s3` transport is
for. A presigned URL is signed for the endpoint the *app* knows — `localhost:9000` for an app on the
host — and inside a container that address is the container. Rewriting the host breaks the signature,
since the host header is part of what was signed. `via` connects to the transport's `connect` while
sending the signed `Host`, the way a proxy in front of an object store does:

```json
{ "key": "objectstore", "kind": "s3", "connect": "host.docker.internal:9000" }
```

### A walk with no app behind it

Every other channel delivers into `core.baseUrl` and stops there. The calls on the right of the map
are made by the **app**, so with nothing at that address a press of the triangle answers `502` and the
six systems never move — which is the honest picture, and a poor first five minutes. Nothing is in the
way of a better one: a step's `url` is a template like every other, and nothing says it has to name
the app.

Name this server instead, and the channel makes the calls the app would have made:

```json
"request": {
  "method": "POST",
  "url": "http://localhost:8090/api/surcharges",
  "steps": [
    { "as": "match",    "method": "POST", "url": "http://localhost:8090/api/customers/search", "body": { "lastName": "…" } },
    { "as": "accounts", "method": "GET",  "url": "http://localhost:8090/api/customers/{{ first(match.body.matches).customerId }}/accounts" },
    { "as": "levels",   "method": "POST", "url": "http://localhost:8090/api/stock/levels",
      "body": { "accountIds": "{{ pluck(accounts.body.accounts, \"accountId\") }}" } },
    { "as": "hold",     "method": "POST", "url": "http://localhost:8090/api/reservations", "body": { "accountId": "…" } }
  ]
}
```

`Order walk` in `presets/reference.json` is that, in full: one press, six calls, five systems, and a
world that is different afterwards — a customer provisioned into Accounts and into Stock, a hold taken
out of an available balance computed from what the call before it answered, and a surcharge that says
`202` now and bills itself ten seconds later. `Dispatch walk` is the far end of the same flow: a
movement recorded against the consignee, and the hold `Order walk` left behind released. Ask the
first one for `stock: short` and Reservations answers `422` on the amount, the step list stops there,
and the run names the step it stopped at.

It is a stand-in for the app and does not pretend otherwise. The number on the card still counts one
delivery, because one document is what it sent; the calls before it are its machinery, exactly as an
upload's presign is. Nothing here is special-cased, which is the useful part — the same steps against
your own base URL are a channel that drives **your** app through the same flow.

`localhost:8090` is this server from inside its own process wherever it is running: on the host, in
the image, or as a service in your compose project. A loopback is the one address the
[four addresses](#the-four-addresses) table does not move, so the walks say it literally, the way the
built-in `registry` transport already does. `server.port` or `ANTIPODE_PORT` pointed somewhere else is
the one thing that moves it, and then the walks are a find-and-replace.

### The files a delivery carries

A channel's `body`, a part's `value` and a step's `body` are **templates**: a string in the config,
rendered per delivery and put on the wire as UTF-8. That is the right shape for the JSON half of an
upload and it cannot hold the other half — JSON has no byte string, `{{` inside a compressed stream
is read as an expression, and every byte over 0x7F comes back as `�`. Which is why the PDF in the
shipped presets is a hand-written, uncompressed, pure-ASCII one: the largest real document that
survives being text.

So the bytes live in `config/assets/` and the document names one — on a part, on a step, or on the
request itself when the document *is* the file and there is no JSON around it:

```json
{ "name": "file", "contentType": "application/pdf", "asset": "order.pdf" }
```

```json
"request": {
  "method": "POST",
  "url": "{{ core.baseUrl }}/api/scans",
  "contentType": "application/pdf",
  "asset": "order.pdf"
}
```

`asset` wins over `value` and `body` when both are there — a channel that carries a file keeps its
body template, still in scope for anything that reads it, and does not send it — and a part carrying
a file with no `filename` is sent under the file's own name. A `multipart/…` channel's body is its
parts, so `asset` belongs on one of those rather than beside them; naming both is a warning at save
time. A name that is not in the store **fails that delivery** saying so — an upload of nothing is a
document the app accepts and somebody finds days later.

**A document that travels *inside* the payload** is the other shape, and `asset` is no use to it:
a Kafka record carrying `{ "filename": …, "contentType": …, "contentBase64": … }` holds the file as
a *value* in the template, which is exactly where bytes cannot go. `assetBase64(name)` is the way in:

```json
"file": {
  "filename": "order-{{ values.externalReference }}.pdf",
  "contentType": "application/pdf",
  "contentBase64": "{{ assetBase64('order.pdf') }}"
}
```

The other way is to make the record *be* the file: `"format": "bytes"` over the same expression sends
the document itself as the value, with no JSON around it. Which one is right is the app's business —
a listener expecting a wrapper wants the shape above; one expecting a scan wants the bytes.

It is the one expression function that reads the disk, and it reaches exactly what the store holds —
whole files, by name, no path. It **throws** when there is no such file, so that delivery fails and
says which one rather than putting `null` where the scan should be; a run reports it per delivery,
beside the ones that went. For a text file — an XML envelope, a line of CSV —
`unbase64(assetBase64(…))` is the whole of it.

Add one in the designer, under `Template › Files` or from the part itself; or from a terminal:

```bash
curl -T order.pdf localhost:8090/__admin/assets/order.pdf
```

Files are written the moment they arrive rather than on save, because they are not part of the
document — the config would otherwise carry megabytes of base64 into every archive under
`config/history/`. They are gitignored for the same reason `config/antipode.json` is, and a preset
cannot carry one, being a single JSON file.

**Or send one without keeping it.** Everything above is about a file the world is *made of*, and it
is a lot of ceremony for finding out whether the intake endpoint takes a PDF at all. So a delivery
may carry its own bytes instead — `files` beside the answers, a name to base64:

```bash
curl -X POST localhost:8090/__admin/channels/scan-upload \
  -H 'Content-Type: application/json' \
  -d '{ "values": { "externalReference": "PO-2214" }, "files": { "order.pdf": "JVBERi0xLjQK…" } }'
```

Every place a name works, this works: a part, a step, the request itself, and `assetBase64('…')`
inside a payload. It is an overlay for the length of one run — consulted before the store, never
written to it, and a file of that name already in `config/assets/` is left exactly as it was.

In the console, a channel that names a file grows a **Files** box on its form: one slot per name the
document uses, and a file picked for `order.pdf` is sent as `order.pdf` whatever it is called on your
disk. A slot whose name is a template is the one this cannot label — which file it wants is an answer
the form gives — so the name is typed there, and the row grows another for the next one.

The run reports it, and this is the part that matters:

```json
"ephemeral": {
  "files": ["order.pdf"],
  "note": "Carried with this request rather than out of config/assets/ — seed 'zrrwxo8h' replays the answers, not the files."
}
```

The seed is a promise that a run comes back identically, and files handed to one request are the one
thing it does not cover. So the result says so, the log row says so, and **Keep** beside the file in
the console is the `POST /__admin/assets` that makes it stop being true. Ephemeral is the try; the
store is what a colleague gets when they clone the repository.

**The name is a template**, which is what makes a run of two hundred worth sending. Put the choice in
the form and let it invent:

```json
"fields": [
  { "name": "scan", "type": "select", "invent": "oneOf",
    "options": ["order.pdf", "invoice.pdf", "photo.jpg"] }
],
"parts": [
  { "name": "payload", "contentType": "application/json", "value": "$body" },
  { "name": "file", "contentType": "application/pdf", "asset": "{{ values.scan }}" }
]
```

The same shape works on the request and on a step. `oneOf` with no `of` draws from the field's own
options, so the console offers the three by name with `~ random` above them: a sender who cares pins
one, and a run nobody pinned carries two hundred draws from the store — reproducibly, from the seed
in the answer. Which is the difference between two hundred deliveries of one empty PDF and two
hundred deliveries of documents an app has to cope with.

## Behaviour packs: where the config stops

Further out than it used to be, twice. `POST /api/holds` — a hold checked against a balance two
systems away and refused with a sentence — was this section's example of something that had to be
code, and it is config now; so was uploading to a presigned URL, until a channel's `steps` took it.
What is left is not "stand-ins that are programs" but **what is not an answer**: acting on the world
outside this process (a real database, a rendered PDF), making traffic no ordered list of calls can
describe, admin routes a product brings with it, and an answer that has to call something else on the
way — an *endpoint* can send a message and change the world, but still not make a request and use what
comes back.

So a module under `behaviors/` publishes named handlers, and an endpoint can name one:

```json
{ "method": "POST", "path": "/api/documents", "behavior": "mine/documents.upload" }
```

The endpoint's *topology* still comes from the config — its path, where it sits on the map, which
faults hit it, what the console says about it. Only the answer comes from code, and its timing with
it: `latencyMs` is *not* applied to a behaviour-backed endpoint, because the pack times its own
answer. A fault rule's delay still lands, since that one sleeps in the router ahead of the handler.
A pack may
also publish **generators** — a channel's payload maker — and admin routes of its own, which are
mounted only for a config that actually uses that pack.

A generator is now the *last* resort rather than the first. A body template whose fields invent
themselves reaches everything a generator used to be reached for except one thing: **acting**.
Uploading a file to a presigned URL, making eight calls in order, writing a label into
another service before delivering — those are programs, and this is where programs go.

```js
export const key = 'mine';                 // defaults to the file or directory name
export const title = 'My systems';         // and description — for the designer's picker
export const handlers = { 'accounts.read': (ctx) => json(200, { … }) };
export const generators = { order: ({ config, channel, options }) => … };
export const admin = [ { method: 'POST', pattern: /^\/__admin\/mine\/reset$/, handler: … } ];
export function boot(config) { /* re-arm anything a restart dropped */ }
```

`GET /__admin/config/schema` lists every pack, handler and generator the server found. **A pack
nobody names costs nothing**: its admin routes are not mounted and its `boot` is never called unless
a configured endpoint, service or channel points at it.

**A file, or a directory.** `behaviors/mine.mjs` is a handful of handlers with nothing else to carry;
`behaviors/mine/index.mjs` is a pack with its own modules and, beside it, an optional `preset.json` —
which appears on the preset shelf under the directory's name, because a topology that names handlers
and a pack that publishes them are no use apart. A directory without an `index.mjs` is ignored rather
than refused, since a bind mount Docker created and a half-moved checkout both look like one.

**A pack belongs in the repository of the service it stands in for**, and is mounted here — a mock
server has no business shipping somebody else's ledger, and a stand-in belongs where the person
changing the contract can change both in one commit:

```yaml
antipode:
  image: 'husseinakar/antipode:latest'
  volumes:
    - './antipode-pack:/app/behaviors/mine'
```

Mounted rather than pointed at, because a pack imports this server's own toolkit —
`../../lib/store.mjs`, `../../lib/http.mjs`, `../../lib/money.mjs` — which is inside the image, one
directory up from where the pack lands. A path that resolved only when two checkouts happened to sit
beside each other would not be a seam, it would be a coincidence; against the image there is nothing
to arrange. (`ANTIPODE_BEHAVIOR_DIR` moves the whole directory elsewhere; the same reasoning applies
to wherever you point it.)

That is your compose file, not this one — the same block as
[alongside your service](#alongside-your-service), with the pack line uncommented.

## The transports, in full

A transport is named once and used by any channel or `emit` that names it. `kind` decides which
fields it takes:

| kind | fields | used for |
|---|---|---|
| `kafka` | `brokers` — `host:port`, one is enough | channels and emits that publish to a topic |
| `amqp` | `url` (the management API, e.g. `http://rabbitmq:15672`), `username`, `password`, `vhost`, `exchange` | channels and emits that publish to a RabbitMQ queue |
| `sqs` | `endpoint` (empty for real AWS), `region`, `accountId`, `accessKeyId`, `secretAccessKey`, `sessionToken`, `protocol`, `delaySeconds` | channels and emits that publish to an SQS queue |
| `sns` | the same account fields, plus `subject`; no `protocol` — SNS has only ever had one | channels and emits that publish to an SNS topic |
| `http` | `timeoutMs` | an emit that posts somewhere; a channel names its URL directly |
| `database` | `engine`, `host`, `port`, `database`, `username`, `password`, `ssl` — and the rest [below](#a-database-whichever-one-it-is) | a behaviour pack that reads a real database |
| `s3` | `connect` — `host:port`, when the signed URL names one this container cannot reach | a behaviour pack that uploads |
| `registry` | `url` — where [the schema registry](#schemas-and-the-registry) this server serves is reachable from the app's side | the address that goes into `schema.registry.url` |

Three questions divide that list, and the answers are one table in `lib/config.mjs` rather than the
four hand-written lists they used to be:

| | | |
|---|---|---|
| **lands on a queue** | `amqp`, `sqs` | a channel over it names a queue |
| **lands on a topic** | `kafka`, `sns` | a channel over it names a topic |
| **names its own URL** | `http` | a channel over it has no `destination` at all |
| **an address, not a destination** | `database`, `s3`, `registry` | something reads it to know where to dial; nothing publishes down it |

The last row is the one `validate` is built on: pointing a channel at one of those three is the
mistake, and being told at save time beats a card that draws a beam on the map and then answers
`No transport of kind 's3'` when you press send.

The queue/topic split is the newer half and it earns its keep in small places: it is the word the
designer puts on the destination field, and it used to be `kind === 'kafka' ? 'topic' : 'queue'` —
true while Kafka was the only topic, wrong the hour SNS arrived.

### Why `kind` is lowercase, and what you actually see

The value in the document is a **discriminator**, not a name: it is a `case` in `lib/transports.mjs`,
a key in the defaults table, and a word in a file the team commits and diffs. Those stay lowercase.
What a *reader* sees is a `label` in the same table — `RabbitMQ`, `SQS`, `HTTP` — and every surface
that shows a kind shows that instead: the card on the map, the transport list, the panel chip, both
pickers. `RabbitMQ` is not a capitalisation of `amqp`, which is the whole argument for a column
rather than a formatting rule.

It reads back too. A hand-written `"kind": "SQS"` or `"kind": "RabbitMQ"` resolves to the kind it
plainly means rather than falling through to `http`, and the first save writes the canonical spelling
out, so the document never carries two of them.

### SQS, with nothing installed

SQS has no protocol but HTTP, which makes it the cheapest broker here to speak: the whole client is a
signed `fetch` (`lib/sqs.mjs`). What it costs instead is **SigV4**, written out rather than installed,
and that is the trade this repository makes everywhere — the signature is sixty lines of HMAC that
never change, an SDK is a version to keep up with forever. It is checked against AWS's own published
vectors in `test/sqs.test.mjs`, because a signature is either byte-for-byte right or it is worthless
and there is no queue in CI to find that out against.

```json
{ "key": "aws", "kind": "sqs", "endpoint": "http://localstack:4566", "region": "eu-west-1", "accountId": "000000000000" }
```

Five things are worth knowing before you point one at anything:

- **The queue is named, not addressed.** A channel's `target` is a queue *name*, the way an `amqp`
  channel's is, and the transport carries the account it lives in — so moving a world from LocalStack
  to a real account is one object's settings and not an edit to every channel. A `target` that is
  already a full queue URL is taken as one, because that is what the AWS console hands you.
- **`endpoint` empty means real AWS**, whose host is derived from the region. Set it for LocalStack,
  ElasticMQ, or anything else standing in.
- **Leave the credentials blank.** This document is the one the team commits; blank reads
  `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` out of the environment, which is where a real one
  belongs. `validate` warns when a secret is written into the config. A local stand-in takes anything.
- **A `.fifo` queue is handled as one.** The `destination.key` — the same field a topic uses for its
  record key — becomes the `MessageGroupId`, and every message gets a fresh deduplication id.
  Without that last part `{"count": 200}` would be one accepted message and 199 drops that SQS
  reports as successes.
- **A message is a string on SQS**, not bytes. Anything that is not valid UTF-8 — an Avro record —
  is base64'd and carries a `Content-Transfer-Encoding: base64` message attribute saying so, rather
  than arriving as text the consumer will parse and fail on.

`protocol` picks the wire: `json` is what every current SDK sends and is the default; `query` is the
older form-encoded `Action=SendMessage`, for a stand-in pinned to a version that only speaks that.
`delaySeconds` is SQS's own delivery delay, which is the honest way to build a world where the queue
is genuinely slow rather than one where it is instant and the test sleeps.

### SNS, the fan-out beside it

`sns` is the same account, the same signer (`lib/aws.mjs`, shared) and the same base64 rule. It is a
separate kind rather than a flag on `sqs` because three things about it genuinely differ, and each one
is silent when it is wrong:

- **The target is an ARN**, not a URL — `arn:aws:sns:{region}:{account}:{topic}`, derived from the
  transport when a channel names a bare topic. A real ARN names its own region, and that name wins:
  publishing an `eu-west-1` topic at the `us-east-1` endpoint is a `NotFound` about a topic that
  plainly exists.
- **The request is addressed to the service**, not to the topic. The ARN travels in the body.
- **A message attribute is spelled `MessageAttributes.entry.N`**, where SQS spells the same idea
  `MessageAttribute.N` — one word apart, in a form body nothing type-checks.

There is no `protocol` field: SNS never grew a JSON API, so a choice with one option would be a field
that can only be set wrong. `.fifo` topics take a group and a fresh deduplication id exactly as FIFO
queues do, for the same reason. And `published: true` says the topic took it — **not** that anything
was subscribed, because SNS accepts a publish to a topic with no subscriptions and answers with a
message id. That is the service working as designed, and it is also the commonest reason a delivery
"went" and nothing happened.

### A database, whichever one it is

This kind was called `postgres` until the name started deciding things it had no business deciding.
Not one of its fields is about PostgreSQL: a world whose service reads MySQL had the choice of
declaring a transport called `postgres` and ignoring what it said on the tin, or of going without and
putting the connection details in the pack's own environment — which is the thing transports exist to
stop. So the kind is `database` and the product is a field.

```json
{
  "key": "orders-db",
  "kind": "database",
  "engine": "postgres",
  "host": "postgres",
  "port": 5432,
  "database": "orders",
  "username": "myuser",
  "password": "secret",
  "ssl": "verify-full",
  "sslRootCert": "/certs/ca.pem",
  "options": { "application_name": "antipode" }
}
```

`engine` is one of `postgres`, `mysql`, `mariadb`, `mssql`, `mongodb` — or `other`, which is the
escape hatch and the reason that list does not have to be complete. Leave `port` out and it is the
one that engine listens on.

`ssl` is libpq's five, because a config has to pick one vocabulary and this is the one with a name
for every distinct thing:

| mode | what is encrypted, and what is checked |
|---|---|
| `disable` | plain TCP |
| `prefer` | encrypted if the server offers it |
| `require` | encrypted, certificate unchecked |
| `verify-ca` | encrypted, certificate signed by the CA |
| `verify-full` | that, and the host name matches the certificate |

Every other engine's names are a translation of those five rather than a sixth set to learn —
`verify-full` reaches MySQL as `sslMode=VERIFY_IDENTITY` and SQL Server as `encrypt=true` with
`trustServerCertificate=false`. `sslRootCert`, `sslCert` and `sslKey` are paths **inside this
container**, so the files have to be mounted in.

Two fields exist for the cases the rest cannot describe. `options` is added to the query string over
the top of anything worked out from the fields above, so a driver this build has never heard of is a
JSON object away. `url` is the whole connection string, and written down it wins outright — which is
what an Oracle DSN, a JDBC URL or a failover list needs, and what `engine: "other"` is for.

Nothing in this process ever dials any of it: Antipode has no database driver and is not going to
grow one. What a **behaviour pack** does with the transport is read it, and `lib/database.mjs` is
there so that every pack does not write the same line slightly differently:

```js
import { databaseFor } from '../../lib/database.mjs';

const db = databaseFor(config, 'orders-db');
// db.url === 'postgresql://myuser:secret@postgres:5432/orders?sslmode=verify-full&sslrootcert=%2Fcerts%2Fca.pem&application_name=antipode'
```

The designer's panel shows that same string, built by that same function — it loads
`lib/database.mjs` over `/__admin/database.mjs` rather than keeping a second copy of it, the same way
the console imports `/__admin/expr.mjs`. It is the only way to see what `verify-full` does, or what an
`options` entry is called once it reaches the query string.

A transport written before the rename still loads: `"kind": "postgres"` is read as
`{"kind": "database", "engine": "postgres"}` with every field keeping its name and its value, and the
first save afterwards writes the new spelling. Nothing has to be migrated by hand.

## The fields a form can ask for

| type | what it is |
|---|---|
| `text` | a line |
| `number` | a number, sent as a number |
| `select` | `options: ["A", "B"]`, or `[{"value":"a","label":"A"}]` |
| `checkbox` | true/false, `default` is a boolean |
| `textarea` | several lines |
| `json` | an object typed in, sent as an object |

Every field also takes `label`, `hint`, `default`, `width`, `showWhen` (below) and `advanced: true`,
which folds it behind a disclosure — which is what most invented fields want to be: a knob that
exists so a value *can* be pinned, not one anybody sets on the way past.

`showWhen` is for a field only some of the other answers make sense with:

```json
{ "name": "agent", "invent": "email", "showWhen": "values.documentType == \"ORDER\"" }
```

It is judged in the console as you answer, and a field it hides is a field nobody answered — the
value is left out of the document or the record entirely, and the server fills it in the way it fills
in any other blank. What it may say is *operators*: `==`, `!=`, `&&`, `||`, `!`, `in`, `matches`, a
ternary, and a bare `values.x` for "answered at all", over `values` — every answer on the panel,
whether or not the field asking it is showing. There are no functions, because the console imports
this server's own parser (`/__admin/expr.mjs`) rather than carrying a second one that would agree
with it until the day it did not; the comparison is the same loose one the rest of a config gets, so
`== "germany"` matches `GERMANY`. A condition that will not evaluate **shows** the field and says why
in the browser's console — a question nobody can see is one nobody can answer. A syntax error in one
does not wait for that: `POST /__admin/config/validate` parses it with the rest of the document's
expressions and names the field, which is the check the designer runs after every edit and counts in
its top-bar chip.

`required: true` is the field a record is not a record without. The console marks the input, an `add`
that leaves it blank is refused by name, a channel that would deliver without it does not send, and a
seed record missing one is a warning when the config is saved rather than a surprise on the first
call that reads it. A blank is still allowed to *fill itself*: a required field with a `default` or an
`invent` is one nobody has to type, and the rule is that the record ends up with a value, not that a
person put it there.

## The config API

The designer is a front end for these; they are also the scripting interface.

| | |
|---|---|
| `GET|PUT /__admin/config` | read or replace the whole document |
| `POST /__admin/config/validate` | check a document without saving it — errors, warnings, and every expression parsed |
| `GET /__admin/config/schema` | the vocabulary: methods, mutation ops, scope names, every function, every behaviour pack |
| `PUT /__admin/config/core` · `/server` · `/meta` · `/layout` | one part of it |
| `POST|PUT|DELETE /__admin/config/services[/{key}]` | add, change or remove a system |
| `PUT /__admin/config/services/{key}/seed` | set its starting state, and sow it over the live one unless `?apply=false` |
| `POST /__admin/config/services/{key}/seed/preview` | what a seed would make, sown and handed back — writes nothing. Send `{"service": {…}}` to preview a draft |
| `POST|PUT|DELETE /__admin/config/services/{key}/endpoints[/{id}]` | one call on it |
| `POST /__admin/config/services/{key}/endpoints/{id}/try` | run it against a made-up request — no socket, no fault rules, no rows in the log |
| `POST|PUT|DELETE /__admin/config/channels[/{key}]` · `/transports[/{key}]` | the other two lanes |
| `POST /__admin/config/channels/{key}/preview` | what it would send, rendered and handed back — sends nothing. Send `{"channel": {…}}` to preview a draft, and read `documents` rather than `payloads` for the text that goes on the wire |
| `GET /__admin/config/presets` · `GET /__admin/config/presets/{key}` | the shipped worlds, and one of them read without loading it |
| `POST /__admin/config/presets/{key}/apply` | load one; `?merge=true` adds beside what is there rather than replacing, `?seed=false` keeps the state files you already have |
| `GET /__admin/config/history` · `POST /__admin/config/history/{file}/restore` | the last twenty documents |
| `POST /__admin/config/expression` | evaluate one expression against the live world. `"service"` puts one system's state in scope, `"channel"` puts a delivery's `i` / `n` / `count` / `seed` in it, `"values"` supplies a form's answers — and `text` beside the value is what it would serialise to, which is where a decimal keeps its scale |
| `POST /__admin/restart` | rebind, for the one change that cannot be applied in place |

A save is refused if the document would not be valid — a duplicate route is a coin toss about which
handler answers, and finding out at request time is worse than being told here. The running server
keeps the topology it already had.

## The environment

Where a config field says the same thing, the config is the better place for it — the port, the
brokers, the credentials. These stay because a container is sometimes the only thing you can reach,
and because the paths below name where the document itself lives, which the document cannot.

| Variable | Default | |
|---|---|---|
| `ANTIPODE_PORT` | the config's `server.port` | wins over it, for a container told which port to use |
| `ANTIPODE_MODE` | the config's `server.mode` | `mock` or `proxy`, and the reason the switch is on `server` rather than in the map — see [answering, or passing through](#answering-or-passing-through) |
| `ANTIPODE_CONFIG` | `./config/antipode.json` | the topology |
| `ANTIPODE_CONFIG_DIR` | `./config` | where `history/` is kept |
| `ANTIPODE_DATA_DIR` | `./data` | where live state is written |
| `ANTIPODE_BEHAVIOR_DIR` | `./behaviors` | the packs to load |
| `ANTIPODE_REQUEST_LOG_LIMIT` | the config's `server.requestLogLimit` | wins over it, the way the port does |
| `ANTIPODE_PARALLEL` | the config's `server.parallel` | wins over it the same way — how many deliveries of one run are in flight at once |
| `ANTIPODE_RABBIT_URL` | `http://rabbitmq:15672` | the fallback for an `amqp` transport that names none |
| `ANTIPODE_RABBIT_USER` / `ANTIPODE_RABBIT_PASS` / `ANTIPODE_RABBIT_VHOST` | `myuser` / `secret` / `/` | the same, for the credentials |
| `ANTIPODE_KAFKA_BROKER` | `kafka:9092` | the fallback for a `kafka` transport that names none |
| `ANTIPODE_SQS_ENDPOINT` / `ANTIPODE_SNS_ENDPOINT` | — | the same, for an `sqs` or an `sns` transport |
| `ANTIPODE_SQS_REGION` / `ANTIPODE_SQS_ACCOUNT` | `us-east-1` / `000000000000` | the region and account both of them fall back to |
| `ANTIPODE_SQS_KEY` / `ANTIPODE_SQS_SECRET` / `ANTIPODE_SQS_TOKEN` | `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN` | its credentials, which fall through to the AWS-standard names rather than needing twins |

**Two things that look like they belong here and do not.** `core.baseUrl` defaults to
`http://host.docker.internal:8080` and an `s3` transport's `connect` defaults to the signed URL's own
host — both are config fields with no environment override, so a container that has to reach the app
or an object store somewhere else says so in the document.

## Layout

```
Dockerfile            the image: this source on a stock Node, with config/, data/ and behaviors/ left empty
README.docker.md      the image's page on Docker Hub — this file is 25,000 bytes too long for it
config/antipode.json  the world: the core, the systems, their endpoints and seeds, the channels
config/history/       the last twenty documents, gitignored
config/assets/        the files deliveries carry — a scan, a statement, a JPEG. Gitignored; named from a part or a step
presets/              worlds you can load whole
skill/antipode-config/ the skill that writes a config by reading a service's source, served at /__admin/skill
designer.html         the topology with hands on it, served at /__admin/designer
console.html          the admin API with buttons on it, served at /
server.mjs            routing, fault injection, the core admin API
configure.mjs         the config API the designer is a front end for
lib/config.mjs        loading, normalising, validating and saving that document
lib/engine.mjs        what answers a configured endpoint: rules, templates, mutations, idempotency
lib/expr.mjs          the expression language
lib/functions.mjs     what an expression can call
lib/fake.mjs          invented people, places and bank details, seeded or not
lib/invent.mjs        the inventors a field names, and the seed that makes them repeat
lib/channels.mjs      deliveries *into* the core, and the raw call
lib/collections.mjs   the records inside a service's state, and the routes over them
lib/transports.mjs    one way to send down a configured Kafka, AMQP, SQS or HTTP transport
lib/aws.mjs           SigV4, and the credentials and answers SQS and SNS share
lib/sqs.mjs           a message on an SQS queue
lib/sns.mjs           a publish to an SNS topic
lib/serde.mjs         what a message is made of, and what goes in front of it
lib/schemas.mjs       the schemas a world declares, and where each one's text comes from
lib/registry.mjs      a schema registry, served at /__registry
lib/avro.mjs          Avro binary, the canonical form and the CRC-64-AVRO fingerprint
lib/proto.mjs         a proto3 parser and wire encoder, and Confluent's message index
lib/varint.mjs        varints — zigzag for Kafka and Avro, plain for Protobuf
lib/behaviors.mjs     finding, loading and naming the packs
lib/                  the store, HTTP, the request log, money, Kafka, AMQP, SQS, SNS
test/                 the vectors for the wire formats — `npm test`, no dependencies
data/                 live state — gitignored, created from each service's seed, safe to delete
```

`npm test` runs `node --test` over `test/`, which needs nothing installed. It is where the wire
formats are held honest: a v2 record batch is built by hand in `lib/kafka.mjs`, and a length one byte
out comes back from a broker as a checksum failure that names no field, so the batch is taken back
apart by a decoder written from the protocol description rather than from the encoder; Avro is checked
against golden hex from implementations that share no code with this one — fastavro for Avro, protoc
for Protobuf. The registry gets the
test that matters most for it — the module is thrown away, re-imported against the same directory,
and asked again, because an id is only correct if it means the same thing after a restart.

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
| `GET /__admin/health` | what it is playing right now: the core's name, every service and channel key, and the packs this config uses. Its `port` is the **configured** one, so a container started with `ANTIPODE_PORT` is answering somewhere this field does not say |
| `GET /__admin/state` · `GET|PUT /__admin/state/{system}` | read / replace state |
| `GET|POST /__admin/state/{system}/{collection}` | [the records in one part of it](#the-records-inside-a-service), and adding one |
| `PUT|DELETE /__admin/state/{system}/{collection}/{id}` | one record |
| `POST /__admin/reset` · `POST /__admin/reset/{system}` | back to the seed that service carries in the config |
| `GET /__admin/requests?service=&limit=&since=` | every call over the wire in either direction (in memory, the last 1000 — `server.requestLogLimit`, which takes effect on save and trims the log to it there and then; both shipped presets ask for 500). `since=<seq>` is for *following* it — everything after the one you last saw, which is what the map polls with. An **inbound** row is written when the delivery *starts*, not when it comes back, so nothing done because of it can be logged first; until it ends the row reads `"status": null`, and a delivery that never arrived ends with `noAnswer` instead of a status |
| `GET /__admin/stats` | the numbers alone: `in`, `out`, and both per system, from counters the log's window cannot roll past |
| `DELETE /__admin/requests` | clear the log **and** zero those counters — the reset behind the console's `Reset counts` |
| `GET|POST|DELETE /__admin/faults` · `DELETE /__admin/faults/{id}` | fault injection, below — all the rules, or one by id |
| `GET /__admin/channels` · `POST /__admin/channels/{key}` | the configured channels, and sending one down its own transport |
| `GET /__admin/assets` | [the files a delivery can carry](#the-files-a-delivery-carries), with the type and size of each |
| `POST /__admin/assets` | add one as `{ "name": "order.pdf", "base64": "…" }` — what the designer sends, JSON like the rest of this API |
| `PUT /__admin/assets/{name}` | add one as the bytes themselves: `curl -T order.pdf …`. The only body here that is not a document |
| `GET · DELETE /__admin/assets/{name}` | the file as this server would send it, and removing it. A name a config still points at is a delivery that fails saying so |
| `GET · DELETE /__admin/registry` | what the [schema registry](#schemas-and-the-registry) holds, and the one door that renumbers it. `POST /__admin/reset` deliberately leaves it alone: resetting the world does not un-send the records already carrying its ids |
| `GET /__admin/designer` | [the topology, with hands on it](#configuring-a-world) |
| `GET /__admin/skill` | [the skill that writes a config from a service's source](#a-config-from-your-service), to save into that service's repository |
| `GET /__admin/skill/examples` · `GET /__admin/skill/examples/{name}.json` | the excerpts that skill reads before it writes — the index says what each is for. Served rather than shipped with it, because the install copies one file into a repository that is not this one |
| `GET|PUT /__admin/config` and the rest of `/__admin/config/**` | [the config API](#the-config-api) |
| `POST /__admin/restart` | rebind on a new port, in the same process |
| `POST /__admin/call` | any call at all, on the service under test, made from here because a browser cannot make it — its status and bytes come back as this call's |
| `GET /__admin/call` | every path the app publishes, read live from its own `/v3/api-docs` |
| `GET /` · `GET /__admin/console` | the console — every endpoint here as a form |
| `GET /__admin/expr.mjs` | `lib/expr.mjs` itself, which the console imports to judge a field's `showWhen` in the browser rather than keeping a second parser there |

The registry itself is **not** under `/__admin` — it is an API a client speaks, not an operator one,
so the app's `schema.registry.url` can point at `/__registry` directly. Its calls are logged like any
other system's.

**The request log runs both ways.** An entry carries `direction`: `"out"` is a call the service under
test made to a configured system (with its `request`, `response` and `idempotencyKey`), `"in"` is
something pushed into it down a channel, one entry **per delivery** — `count=3` is three. Inbound
entries carry no bodies — with one exception, [a schema-framed delivery](#finding-out-before-you-send),
whose bytes nobody could read back — and every entry has a `seq`, which is what a reader should dedupe
on.

An inbound entry is written **as the delivery starts here** — before its `request.steps`, not after
them — with `status` filled in when the app answers, so `"status": null` means it is still going on.
Written the other way round, every call made *because of* a delivery would carry a lower `seq` than
the delivery itself: the app's calls answering it, and, for [a walk](#a-walk-with-no-app-behind-it),
its own steps. One the app refused is still logged — a 409 from the idempotency guard means the
document arrived. A run that never got as far as sending — one that stops at a step, or on a
template that will not render — delivered nothing, and its entry says so with `noAnswer` naming what
stopped it; nothing counts it, and its `path` is the URL template, since there is no address it
actually went to. `tookMs` is the app's own time over the delivery, not the run's: a channel's steps
are not part of what the app was asked.

### Fault injection

```bash
# The next two payment attempts fail with a 503 — the retryable/ambiguous case
curl -X POST localhost:8090/__admin/faults -H 'Content-Type: application/json' \
  -d '{"service":"ledger","method":"POST","path":"^/api/payments$","status":503,"times":2}'
```

`service`, `method` and `path` (a regex over the path) all narrow, and all are optional; `times`
limits how often the rule fires (omit for unlimited); `status` + `body` + `contentType` shape the
response; `delayMs` adds latency.

**A rule with only `delayMs` is latency, not failure** — the handler still runs afterwards. That is
how to drive a response timeout against a call that *does* eventually land, which is the ambiguous
case the idempotency keys exist for:

```bash
curl -X POST localhost:8090/__admin/faults -H 'Content-Type: application/json' \
  -d '{"service":"ledger","path":"/api/payments","delayMs":8000,"times":1}'
```

The app times out at 5s and retries under the same key; the mock is still holding exactly one
payment. Check with `GET /__admin/state/ledger` — `attempts` counts the resends.

## Releases

The version is not written by hand. `.github/workflows/image.yml` reads the commits since the last
`v*` tag and decides, so **the subject line of a commit is what cuts a release**:

| subject starts | release |
|---|---|
| `feat: …` | minor — `1.2.0` → `1.3.0` |
| `fix: …`, `perf: …` | patch — `1.2.0` → `1.2.1` |
| `feat!: …`, or a `BREAKING CHANGE:` footer | major — `1.2.0` → `2.0.0` |
| `docs:`, `chore:`, `refactor:`, `test:`, `ci:`, or no prefix at all | none |

The highest one in the range wins, and a push whose commits are all in the last row publishes
`:latest` and nothing else — no image version, no tag, no bump. Which is most pushes, and is meant to
be: a release is something you ask for by how you write the subject.

When one is due, a single run does the whole of it — writes the version into `package.json`, builds
the image *from* that, publishes `:1.3.0` and `:1.3` beside `:latest`, then commits
`chore(release): v1.3.0` and tags it. So `git pull` before your next push, because that commit is on
`main` and yours is not on top of it yet.

Run `node .github/next-version.mjs` to see what your commits would do before you push them: it prints
every commit it read, what each one counted for, and the version they add up to.

## Contributing

**[CONTRIBUTING.md](CONTRIBUTING.md)** — what a change to this repository has to hold to, and the
three things about it that surprise people: it has **no dependencies** and is not going to grow any,
the **subject line of a commit is what cuts a release** (the table above), and the README you are
reading *is* the documentation, so a change to behaviour changes it in the same commit.

Bugs and worlds that did not behave are as welcome as code. The best reproduction here is the config
itself — it is one JSON document, which makes this an unusually easy repository to hand somebody a
failing case for.

## Licence

[Apache License 2.0](LICENSE). Permissive, with an explicit patent grant — use it, change it, ship it
inside whatever you like, keeping the notice.
