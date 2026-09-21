---
name: antipode-config
description: Build an Antipode config from a Spring Boot service — read the outbound call sites to generate the systems the service calls, and read the service's own controllers, its Kafka, RabbitMQ, SQS and SNS listeners, the Avro or Protobuf schemas behind them and its OpenAPI document — whichever of them it has — to generate the channels that call it. Use when someone wants to stand up Antipode for their service, generate antipode.json, refresh it after the code changed, or add a channel for an endpoint, a topic or a queue their service reads.
---

# An Antipode config, from the source

[Antipode](http://localhost:8090/) plays every external system a service calls, and the channels that
call it, from one JSON document. This skill writes that document by reading the service's own code.

Two directions, and they come from different places:

| | read from | becomes |
|---|---|---|
| **outbound** — what the service calls | Feign / `WebClient` / `RestTemplate` / `@HttpExchange` call sites, plus `application*.yml` | `services[].endpoints[]` |
| **inbound** — what calls the service | the service's own `@RestController`s and listeners; its OpenAPI document when it has one | `channels[]` |

Run this **in the service's repository**, not in Antipode's. The output is one file the team commits.

Nothing below is tied to one assistant. It asks for a file to be read, a repository to be searched
and `curl` to be run, and names no tool beyond that — any agent that can do those three things can
follow it end to end.

## Before you start

1. Confirm you are in the service repo: a `build.gradle.kts` / `pom.xml` and `src/main/kotlin|java`.
   In a multi-module build, ask which module is the service under test.
2. Find whether an Antipode is reachable, and **ask which port** rather than assuming. 8090 is the
   default, and it is also where a colleague's Antipode with somebody else's world loaded will be
   sitting. `GET /__admin/health` reports the *configured* port, not the one you reached it on, so it
   cannot confirm you have the right instance. Reading from it is safe — the whole of this skill's
   use for a running server is reading — and **writing to one is a separate question you have to
   ask**: see Phase 3.
   Once you have one, **fetch `GET /__admin/config/schema`**: it is the live list of mutation
   ops, field types, inventors, expression functions and param shapes for that build. This file carries
   the shape; the server carries the vocabulary. Where the two disagree on a *fact* rather than a name,
   say so rather than silently picking one — that is a bug in whichever is wrong.
3. Decide where the output goes, and check the repo for an existing convention first: a `compose.yaml`
   that mounts a directory into Antipode, or a `CLAUDE.md`/`AGENTS.md`/README that names one, beats
   any default.
   Absent that, `antipode/antipode.json` in the repo root.

   **That folder is Antipode's config folder, not only where the file goes.** `antipode/schemas/` is
   where a `.proto` or an `.avsc` a channel needs is read from, and `antipode/assets/` where a file a
   delivery carries is. You can write into both — Phase 2.6 copies schema files there — and when
   Antipode runs with the folder mounted, which is the README's command
   (`-v "$PWD/antipode:/app/config"`), everything you put there is already on the server.

   Then say **how the file gets loaded**, because a committed config is inert until something reads it,
   and this is the question the next person on the team asks:

   - `PUT /__admin/config` — replaces the running world now, and opens a `data/<key>.json` for every
     service in it. The immediate one, and the one to be careful with; Phase 3 does not do it for you.
   - `POST /__admin/config/presets/{name}/apply` — loads it as a named starting world, `?merge=true` to
     add it beside what is already there. Requires the file to be on the server as a preset: either
     `presets/{name}.json` in its checkout, or `preset.json` inside a mounted behaviour-pack directory
     — and a directory only registers as a pack if it also contains an `index.mjs`, so a lone
     `preset.json` will not appear.
   - Mounting the file at `config/antipode.json` — the server reads it on boot and on every change to
     its mtime.

   `presets/{name}.json` in the checkout wins a name clash against a mounted pack's `preset.json`.

## The document, in full

Everything below adds to this shape. **Read it before writing anything**, because a key in the wrong
place is not an error: unknown keys are dropped during normalisation and the save still answers
`{"ok":true,"errors":[],"warnings":[]}`. An endpoint whose `mutate` sat one level too high validates
perfectly and changes nothing.

```json
{
  "version": 1,
  "meta": { "name": "orders-service", "description": "…" },
  "server": { "port": 8090, "requestLogLimit": 1000, "parallel": 8, "mode": "mock" },
  "core": { "name": "orders-service", "baseUrl": "http://host.docker.internal:8080", "openApi": "/v3/api-docs" },
  "transports": [],
  "schemas": [],
  "services": [
    {
      "key": "ledger",
      "name": "Ledger",
      "sub": "ledger.base-url",
      "uri": "https://ledger.internal",
      "seed": { "accounts": { "acc-1": { "accountId": "acc-1", "available": "1250.00", "currency": "EUR" } }, "holds": {} },
      "collections": [
        { "key": "accounts", "label": "Accounts", "at": "accounts", "shape": "map", "id": "accountId",
          "columns": ["available", "currency"],
          "fields": [ { "name": "available", "label": "available", "type": "text", "invent": "amount" } ] }
      ],
      "endpoints": [
        {
          "method": "POST",
          "path": "/api/accounts/{accountId:uuid}/holds",
          "caller": "LedgerGateway.placeHold",
          "note": "write · honours Idempotency-Key",
          "idempotency": { "header": "Idempotency-Key", "store": "replies", "replayStatus": null, "countAttempts": true },
          "rules": [
            { "name": "no such account",
              "when": ["!state.accounts[params.accountId]"],
              "respond": { "status": 404, "body": { "error": "ACCOUNT_NOT_FOUND" } } }
          ],
          "respond": {
            "let": { "holdId": "{{ uuid() }}" },
            "status": 201,
            "body": { "holdId": "{{ holdId }}", "amount": "{{ decimal(amount(cents(body.amount))) }}" },
            "mutate": [
              { "op": "set", "target": "state.holds[holdId]",
                "value": { "holdId": "{{ holdId }}", "amount": "{{ body.amount }}" } },
              { "op": "set", "target": "state.accounts[params.accountId].available",
                "value": "{{ subtractAmount(state.accounts[params.accountId].available, body.amount) }}" }
            ]
          }
        }
      ]
    }
  ],
  "channels": []
}
```

Six things in there are load-bearing and easy to get wrong:

- **`let`, `mutate` and `emit` live inside `respond`**, not beside it on the endpoint. The full set is
  `respond: { let, status, contentType, headers, body, delayMs, mutate, emit }`.
- **A mutation's path key is `target`**, not `at` or `path`. The whole entry is
  `{ op, target, value, when, each, as, afterMs }`, and `op` is one of `push`, `merge`, `delete`,
  `set` — four, with no arithmetic among them. **A sum is a `set` whose value says the sum**, naming
  the target on both sides: the value is rendered before anything is written, so the right-hand side
  is the old number. `{ "op": "set", "target": "state.a.n", "value": "{{ number(state.a.n ?? 0) + 1 }}" }`.
- **Every `let` value is a template.** `"holdId": "uuid()"` binds the literal string `uuid()`; only
  `"{{ uuid() }}"` evaluates. A mutation's `target`, uniquely, is a bare expression with no braces.
- **A `collection` needs `fields`**, or the console has no form to add a record with and validation
  warns. `readOnly: true` is the alternative when a collection is only ever looked at. Its `columns`
  are which of those fields the console shows as table columns, in order — a display choice, not a
  schema; leaving it out shows the first five, so a collection with more than five fields has to name
  the rest here to see them.
- **A field holding another service's record names the column it takes.** An account's `customerId`
  is `{ "name": "customerId", "type": "text", "invent": "record", "of": "adenine.customers.customerId" }`:
  the service key, the referenced collection's `at`, then the column — its real id field, so
  `customerId` and not `id`, which that record does not have and which comes back blank. Write the
  column even when it matches the field's own name. Left off, the server has to guess (the field's
  name, then that collection's `id`), and nobody reading the config can tell which one it took. The
  only `of` without a column is on a `json` field that wants the whole record, which is a *seed*
  record's field: leaving it blank then points at a record the other service really starts with.
  **On a channel, the whole record belongs in `derived`, not on the form** — a form is what the
  console asks, and nobody types a customer into a JSON box. See the `derived` bullet below.
- **`schemas` is top-level**, beside `transports` — not inside the channel or the destination that
  names one. A destination says `"schema": "consignment"`; what that key stands for is written down
  once, up here, because several destinations and emits can name the same one. Most configs leave the
  array empty: it is needed only when a message is something other than a JSON document. Phase 2.6.
- **What a channel works out rather than asks is `derived`**, top-level on the channel beside
  `fields` — an ordered array of `{ "name", "value" }`. Each is rendered once per delivery, before
  the steps, in a scope holding the ones above it, and bound under its own name: `{{ customer.city }}`,
  with no `values.` in front. Use one when a value is *drawn* rather than answered, or when the same
  branch is about to be written into more than one template. Phase 2.4 has the shape.
- **A channel's prep calls are `request.steps`**, beside `body` inside `request` — not on the channel.
  A delivery carrying something the service minted needs them; most channels have none. Phase 2.4 has
  the shape.

### Answering, or passing through

`server.mode` is `mock` or `proxy` and applies to the whole instance. In `mock` — the default, and
what everything below this line is about — a matched call is answered from the world: rules, state,
collections. In `proxy` the same match happens, the same service is identified, and then the call
goes to that service's `uri` and the real system's answer comes back untouched.

**Write `mock` and fill in `uri` anyway.** The mode is a property of the deployment rather than of
the document — `ANTIPODE_MODE` overrules whatever is saved, so one committed config runs as a
stand-in on a laptop and as a pass-through in a shared environment with nothing different between
them. Your job is to leave both doors open: the world for `mock`, and the address for `proxy`. Do not
set `proxy` in a config you are generating; that is somebody's decision about an environment you
cannot see.

The switch is one setting for the whole map and not one per service, which is worth knowing while
you write: expressions reach across services (`services.directory.customers`), so a world with half
its systems real and half modelled would have expressions reading files nothing is writing. They
would not fail — they would fall through a `??` and invent something plausible.

### Names, and what the card already says

Every `name` and `sub` you write lands on a card 214 pixels wide — 280 for a system — beside a tag
the console fills in for you. Both surfaces measure the text and **clip what does not fit**, so a long name is not a fuller
description — it is a truncated one, with the rest of it hidden in a tooltip nobody hovers.

- **`name` is two or three words, in the domain's own language, saying what happens.** `Place an
  order`. `Order feed`. `Ledger`. It is a label, not a sentence, and never a restatement of the
  route — `Place an order`, not `Create a new order via POST /api/orders`.
- **`sub` is a short clarifier, or nothing at all.** Three or four words that tell this card apart
  from the one under it — `bulk, up to 50`, `after settlement`, `two-day retry` — and nothing else.
  Most channels have nothing to say here, and saying nothing is the right answer.
- **Never the transport.** The card already carries a tag with the kind on it, spelled the way a
  person says it: **HTTP**, **Kafka**, **RabbitMQ**, **SQS**, **SNS**. A `sub` of `Kafka · orders`
  prints the word Kafka twice on one card. The same holds for a system: it is `Ledger`, not
  `Ledger REST API` and not `Ledger (Feign client)`.
- **Never the method, the path, the URL, the topic, the format or the schema.** The channel's own
  panel already lists `method`, `url` and `sends` for an HTTP channel, and `transport`,
  `topic`/`queue`, `key`, `body`, `schema` and `framed` for the rest. Anything copied up onto the card
  is a second copy of a fact that can now go stale.
- **An empty `sub` is better than a redundant one**, and it is not blank: the console falls back to the
  kind label, and to `kafka · avro` once a message has a format — the one line on the map that can say
  a message is not a JSON document, which is worth more than most sentences you would put there.

The single exception is a **system's `sub`**, which is a breadcrumb of the property names that resolve
to it (1.3) rather than a description of it. Property names only: no host, no client class, no
transport word.

### Configs that already run

Excerpts lifted verbatim out of a world that loads — one per shape you are likely to need, each with
a note on the trap it avoids. **Read the one nearest what you are writing before you write it.**

They are not in this repository — only this file was copied into it. The Antipode you found in
*Before you start* hands the rest over, the same way it hands over the schema:

```bash
curl -s localhost:8090/__admin/skill/examples                       # every file, and what each is for
curl -s localhost:8090/__admin/skill/examples/stateful-service.json # then the one you want
```

**Ask the index for the names.** This file deliberately does not list them, so that a file added to
that shelf is one you find rather than one nobody told you about.

For a whole world rather than a fragment, the same server has one of those too:

```bash
curl -s localhost:8090/__admin/config/presets/reference | jq .
```

Two keys this file does not otherwise cover, so you recognise them rather than invent a use:

- **`behavior`**, on a service or an endpoint, hands the answer to a named JavaScript handler in a
  mounted behaviour pack instead of computing it from the config — `"behavior": "mine/ledger.hold"`.
  That is the escape hatch for logic no config should hold, and it is *not* something to generate: an
  endpoint naming a handler no mounted pack publishes answers 501, and `validate` warns about it. Leave
  it unset. Mention it only if the repo already has a pack and you are extending it.
- **`transports`** names the brokers, buckets and registries a channel reaches. Deployment detail
  rather than anything readable from a call site, so the *values* are hand-configured — but which
  entries have to exist is decided by what you generate, and there are three kinds of entry:
  one to **publish down** (a `kafka`/`amqp`/`sqs`/`sns` channel names it — Phase 2.5), one to **connect to**
  (a step with `via` — see `request.steps` in Phase 2.4), and one that is only an **address written
  down** for the app to be given. `database`, `s3` and `registry` are the third kind: nothing
  publishes down any of them, and pointing a channel at one is a mistake `validate` catches. Leave
  the array `[]` when you generate none of those.

---

## Searching a repository you have not read

Both phases begin the same way: this file names a Spring annotation, and you have to find every place
the repository spells it. That search is where a generated config is usually wrong, and it is wrong by
**omission** — a second client nobody grepped for, a listener under the first one, half a path that
lives in another file. None of those look like failures. They look like a smaller service.

**Read the build file first.** `build.gradle.kts`, `build.gradle`, `pom.xml`, and the version catalog
at `gradle/libs.versions.toml`. Nothing can be in the source that is not on the classpath, so the
dependency list decides which of 1.1's six client rows and which of 2.2's listener kinds can exist at
all. Two minutes here saves six empty searches and, more usefully, tells you when an empty search is
the truth:

| what the build has | what to go looking for |
|---|---|
| `spring-cloud-starter-openfeign` | `@FeignClient` |
| `spring-boot-starter-webflux`, or `spring-web` on its own | `WebClient`, `RestClient`, `@HttpExchange` |
| `spring-boot-starter-web` | `RestTemplate`, and Phase 2's `@RestController`s |
| `retrofit` | `@GET(` / `@POST(` |
| `spring-kafka`, `spring-cloud-stream-binder-kafka` | `@KafkaListener`, `spring.cloud.stream.bindings` |
| `spring-boot-starter-amqp` | `@RabbitListener` |
| `spring-cloud-aws-starter-sqs` | `@SqsListener`, `SqsMessageDrivenChannelAdapter` |
| `springdoc-openapi` | a spec at `/v3/api-docs` — 2.1's first rung |
| `org.apache.avro`, `com.google.protobuf`, `kafka-avro-serializer`, `kafka-protobuf-serializer`, `kafka-json-schema-serializer`, or the `avro` / `protobuf` build plugin | `*.avsc`, `*.proto`, `SpecificRecord`, `parseFrom(` — a message that is not JSON, 2.2 |

A build with no messaging line in it is a service with no listeners. That is an answer, not a search
that failed.

**Search for the word that cannot be renamed.** `@FeignClient` is spelled one way in every repository
that has ever existed; the interface under it is `LedgerClient` here, `LedgerGateway` there and
`AccountsPort` in the next one. Grep the framework's own annotations and types — every table in 1.1,
2.1 and 2.2 is that shape on purpose — and never the domain word you are hoping for. A search for
`ledger` finds the four places that happen to say it and misses the client that does not.

**Count first, then read.**

```bash
rg -c -F -e '@FeignClient' -e '@HttpExchange' -e 'RestTemplate' -e 'WebClient' -e 'RestClient' -e '@GET('
```

`-F` because these are literals and `@GET(` carries a bracket a regex would read. `-c` counts per
file rather than per pattern, so this one request is the map — which files call out, and how loudly —
and the files it names are the ones to open. Opening files one at a time to find out whether they
contain anything is how a search becomes twenty requests and still misses the last one.

**Do not stop at the first client you find.** A service with a Feign interface *and* a hand-rolled
`WebClient` for the one call Feign could not express is the ordinary shape of a codebase two years
old, and the second one is always the interesting call.

**Follow the symbol; never guess its value.** Three things are routinely written somewhere other than
where they are used, and each is its own second search:

| you found | search next |
|---|---|
| `.uri("$ACCOUNTS/$id")` | `rg -n 'ACCOUNTS\s*='` — a `const val` in a companion object or a `Paths` object |
| `@KafkaListener(topics = ["${app.topics.orders}"])` | the property, as below |
| an `@HttpExchange` interface with no host in it | `rg -n 'HttpServiceProxyFactory'` — the `@Configuration` that hands it a `WebClient` |

**A dotted property is not spelled that way in the YAML.** `ledger.base-url` is three nested lines in
`application.yml`, so a grep for the dotted form finds nothing and the honest-sounding conclusion —
"no base URL is configured" — is wrong. Search the **last segment**, across every resource file at
once, and read the indentation around the hit:

```bash
rg -n --glob '**/application*.{yml,yaml,properties}' 'base-url|baseUrl|topics|queue'
```

An `application.properties` *does* spell it dotted, and a `.yml` and a `.properties` in one repository
disagreeing about a property is a thing that happens. Read every profile variant, as 1.2 says —
`-local`, `-dev`, `-test`, `-docker` — and then the files that are not resources at all: a
`compose.yaml`, a `.env`, a chart's `values.yaml` and the `environment:` block of a test container all
set the same properties under their environment-variable spelling, `LEDGER_BASE_URL`.

**Read the test sources.** They are the highest-value directory in the repository for Phase 1 and the
one most often skipped, because whatever the service calls, somebody has already had to fake it:

- A **WireMock or MockServer stub** — `stubFor(get(urlPathMatching(…)))`, or a JSON file under
  `src/test/resources/mappings/` — is an outbound endpoint with its path, its status and a real
  response body already written down. That is 1.4 and 1.5 done for you, by somebody who ran it.
- **`@SpringBootTest(properties = …)`** and `src/test/resources/application*.yml` resolve the
  placeholders the main resources leave empty.
- **Recorded payloads** under `src/test/resources` are what a `seed` should look like, in the domain's
  own vocabulary, instead of the `foo`/`bar` 1.5 warns you off.
- A **`@WebMvcTest`** names the controller it stands up, which is a list of Phase 2's entry points.

**Widen by taking words away.** A search that comes back empty is either a fact or a spelling
mistake, and one more search says which: drop `@KafkaListener` to `Listener`, `@FeignClient` to
`Feign`, `base-url` to `url`; add `-i`, drop `-w`. If the loosened search is empty too, the build file
already told you why.

**Search the whole repository, then narrow.** Ripgrep honours `.gitignore`, which is what you want —
`build/` and `target/` hold generated Avro and Protobuf classes that are copies of a `.avsc` you would
rather read directly. But a multi-module build hides things one directory further out than you expect,
so run the first pass from the repository root rather than from the module, and only then narrow with
a path.

**Say what you did not find.** An empty result is a finding, and Phase 3 asks you to report it. A
plausible endpoint invented to close the gap is the single outcome this whole file is arranged
against.

---

## Phase 1 — the systems the service calls

### 1.1 Find every call site

Search for all of these, the way *Searching a repository you have not read* asks: the build file
first, then one counting pass, then the files it named. Each row is a real pattern; do not stop at the
first one that hits.

| Client | What to grep | Where the method and path are |
|---|---|---|
| OpenFeign | `@FeignClient` | the interface's `@GetMapping` / `@PostMapping` / `@RequestMapping` |
| Spring interface client | `@HttpExchange` | `@GetExchange` / `@PostExchange` on each method |
| WebClient | `WebClient`, `.retrieve()` | `.get()`/`.post()` + `.uri("…")`, including the `uri { }` builder form |
| RestTemplate | `restTemplate.` | `getForObject`, `postForEntity`, `exchange(url, HttpMethod.X, …)` |
| RestClient | `RestClient` | `.get().uri(…)` |
| Retrofit | `@GET(`, `@POST(` | the annotation argument |

Two things are easy to miss:

- **A path prefix declared away from the call.** `@HttpExchange(url = "/api/catalog")` on the interface
  and `@GetExchange("/items/{sku}")` on the method make `/api/catalog/items/{sku}`. Same for a
  `companion object { const val ACCOUNTS = "/api/accounts" }` interpolated into `.uri("$ACCOUNTS/…")`.
- **A base URL that never appears at the call site.** `@HttpExchange` carries no host; find the
  `WebClient` the interface is proxied over (`HttpServiceProxyFactory`, usually in a `@Configuration`)
  and take the `baseUrl(...)` from there.

### 1.2 Resolve the base URLs

Placeholders (`${ledger.base-url}`) resolve against `application.yml`, `application.properties` and
every profile variant. Read them all — a `local` profile that points everything at `localhost:8090` is
the profile the team will run against Antipode, and it tells you which systems are *expected* to be
mocked.

**Do not expect either profile to tell you which system is which.** The `local` profile collapses them
all onto one host, and the default profile is frequently `"${LEDGER_BASE_URL:}"` — an empty placeholder
filled in per environment. It is normal for a repository to contain no resolved host at all.

**Write the real one down as `uri` when you find it.** A service's `uri` is the value the property
held *before* it was pointed at Antipode — scheme, host, and any gateway path — and it is the one
field you are already holding the answer to. It costs a line here and it is the difference between a
generated config that can only stand in for a system and one that can also pass calls through to it
(`server.mode`, below). Take it from the profile that names a real host: a `dev` or `staging` profile,
or the default when it resolves. Leave `uri` out when nothing in the repository resolves — a guessed
address is worse than an absent one, because proxy mode would dial it.

Do **not** take it from the `local` profile. That one points at Antipode, and a `uri` of
`http://localhost:8090` is this server told to forward to itself.

### 1.3 Group call sites into services

**One Antipode service per external system**, not per client class and not per property. A system is
identified by **the name of the thing being called** — the adapter's own name, its package, the
`@FeignClient(name = …)`, the property's middle segment. Not by its host.

Grouping by host is wrong twice over: in a `local` profile every host is identical, so it yields one
service containing everything; in a default profile every host is empty, so it yields nothing.

Expect **more properties than systems**. A codebase where each module configures its own dependencies
independently will have several base URLs for one system:

```yaml
billing.disputes.ledger.base-url: "${DISPUTES_LEDGER_BASE_URL:}"
billing.refunds.ledger.base-url:  "${REFUNDS_LEDGER_BASE_URL:}"
```

That is **one** service, `ledger`, called from two places. Two services would mean two worlds, and a
hold taken through one would be invisible to the other.

- `key`: slug of the system's name — `ledger`.
- `name`: title case of the key, and nothing after it. `Ledger` — not `Ledger API`, not
  `Ledger (Feign client)`, not `Ledger REST Service`. *Names, and what the card already says.*
- `sub`: **every** property that resolves to it, joined with ` · `, so a reader can trace it back. It
  is a free-text breadcrumb, not a single property, and listing all of them is how the doubling stays
  visible instead of looking like something you missed. Property names only — the host, the client
  class and the word HTTP each belong somewhere else, and this is the one card line with no room to
  spare.

### 1.4 Turn each call site into an endpoint

```json
{
  "method": "POST",
  "path": "/api/accounts/{accountId:uuid}/holds",
  "caller": "LedgerGateway.placeHold",
  "note": "write · honours Idempotency-Key"
}
```

- **Type the path parameters from the Kotlin signature.** `UUID` → `{id:uuid}`, `Long`/`Int` →
  `{id:int}`, a slug-like `String` → `{sku:word}`, anything else → `{name}`. This matters: an endpoint
  that answers a malformed id is a mock teaching the app a lesson the real system would not.
- `caller` is the class and function that makes the call. It is the only breadcrumb back to the code.
- `note` starts `read ·` or `write ·` and then a handful of words. It is a line on a card, not a
  sentence about one; the same rule the rest of the document's names follow.
- If the call sends an `Idempotency-Key` header, add the `idempotency` block. It is the single most
  valuable thing a generated endpoint can carry, because it is what makes "the retry was recognised"
  distinguishable from "we just did it again":

```json
"idempotency": { "header": "Idempotency-Key", "store": "replies", "replayStatus": null, "countAttempts": true }
```

### 1.5 Give it a body worth answering with

A stub that answers `{}` is not worth generating. Read the DTO the call deserializes into
(`ResponseEntity<BalanceResponse>`, `bodyToMono<PostingPage>()`) and build the answer out of state.

**Choose the state shape from how the resource is addressed** — this decides everything downstream:

- **Fetched by id** (`GET /accounts/{id}`) → a **keyed map**, `"accounts": { "<id>": { … } }`.
  Lookups are `state.accounts[params.accountId]` and mutations write straight at
  `state.accounts[params.accountId].available`.
- **Searched or listed** (`POST /customers/search`) → a **list**, and `filter(...)` over it.

A resource that is both is usually better as a list, with `find(...)` for the by-id case.

Then, per verb:

| The call | The answer |
|---|---|
| `GET /thing/{id}` | a `404` rule when it is absent, then the record |
| `POST /thing/search` | `filter(state.things, (trim(body.x) == "" \|\| same(it.x, body.x)) && …)` — every supplied field narrows, an absent one does not constrain. `trim(x) == ""` rather than `!x`: the latter also treats a `0` as unsent, and a blank-but-present string as a value to match on |
| `GET /parent/{id}/children` | `filter` the child collection by the parent id |
| `POST /thing` (create) | `let` a new id, answer with it, and `set state.things[id]` in `mutate` |
| `DELETE /thing/{id}` | `204`, and `delete` at `state.things[params.id]` — plus whatever it reverses |

Seed two or three records that look like the domain, not `foo`/`bar`. Add a `collections` entry per
resource so the console can edit it: `at` is the path in state, `shape` is `list` or `map`, `id` names
the identifying field.

Write the 404 as a **rule**, not an `if` in the body — rules are first-match-wins and the endpoint's
own `respond` is the fallback. A matching rule **replaces the endpoint's whole answer, its `mutate`
included**, which is exactly what you want for a refusal: a 404 that still moved the balance would be
a worse mock than no mock. A rule's `respond` takes the same keys, so a rule can carry its own `let`
and `mutate` when a refusal does need to record something.

```json
"rules": [
  { "name": "no such account",
    "when": ["!state.accounts[params.accountId]"],
    "respond": { "status": 404, "body": { "error": "ACCOUNT_NOT_FOUND", "accountId": "{{ params.accountId }}" } } }
]
```

---

## Phase 2 — what calls the service

### 2.1 Find what the service publishes

**Most repositories have no OpenAPI document, and that is not a blocker.** A spec is a convenience: it
hands you paths, parameter names and schemas already collated. The controllers hold the same facts and
hold them more exactly — a spec loses the validation constraints, and a generated one is only as
honest as its annotations. Work down this ladder and stop at the first rung that answers:

1. **A running app.** `curl -s localhost:8080/v3/api-docs`. Only when `springdoc-openapi` is in the
   build, and the path moves: `springdoc.api-docs.path` relocates it and `server.servlet.context-path`
   prefixes it, both in `application.yml`.
2. **A committed spec.** `rg -l -g '*openapi*' -g '*swagger*' -g '*api-docs*'` over the repository,
   for `.json`, `.yml` and `.yaml` alike. A contract-first repository keeps one under
   `src/main/resources`, `api/` or `contracts/`, and there it is authoritative — the code is generated
   from it.
3. **A generator.** `./gradlew generateOpenApiDocs`, `mvn springdoc-openapi:generate` — only when the
   plugin is actually in the build, and knowing that most of them start the app to do it.
4. **The controllers.** The normal case, and the rest of this section.

Whichever rung answered, set `core.openApi` to the path a browser can fetch the spec from and
`core.swaggerUi` to the UI's path if there is one: those two are what the console's link to the
service's own documentation is made of. **When there is no spec, write `"openApi": ""`.** It defaults
to `/v3/api-docs`, so leaving the key out publishes a documentation link that 404s, and the ad-hoc
card offers a path list it cannot fetch.

#### When there is no spec, read the controllers

```bash
rg -c -F -e '@RestController' -e '@RequestMapping' -e '@GetMapping' -e '@PostMapping'
```

Then open every file that hit. Two entry points a grep for `@RestController` misses on its own:

- **A `@Controller` with `@ResponseBody`**, on the class or on each method — the older spelling of the
  same thing, and still what a service written before 2016 looks like.
- **A functional route.** A `RouterFunction<ServerResponse>` bean, or Kotlin's `coRouter { }`, carries
  no annotation at all: the method and the path are arguments, `GET("/api/orders", handler::list)`.
  `rg -n -e 'RouterFunction' -e 'coRouter'` finds them. A WebFlux service is about as likely to be
  written this way as with annotations, and a grep that only knows about annotations reports it as a
  service with no API.

Then read out of each handler the things a spec would have collated for you:

| in the code | becomes |
|---|---|
| the class's `@RequestMapping("/api/orders")` | the prefix on **every** path below it |
| `@GetMapping("/{id}")`, or `@PostMapping` with no argument at all | `request.method`, and the rest of `request.url` |
| `@PathVariable id: UUID` | a field, and the `{{ values.id }}` in the URL |
| `@RequestParam(required = false) status: String?` | a field the URL has to be able to **omit** — 2.4 |
| `@RequestHeader("Idempotency-Key")` | an `advanced` field with an `invent` |
| `@RequestBody order: PlaceOrder` | `request.body`, one entry per property of that class |

Five things to get right, and the first is the one that quietly ruins a whole config:

- **Half the path lives somewhere else, exactly as in 1.1.** A class-level `@RequestMapping`, a
  `const val BASE = "/api/orders"` interpolated into the annotation, and — the one no controller
  mentions at all — `server.servlet.context-path` or `spring.webflux.base-path`, which prefixes every
  route in the service. Read `application.yml` for those two before you write a single URL.
- **The `@RequestBody` class is the body template.** Read the data class: one field per top-level
  property, and keep a nested object nested rather than flattening it into dotted field names. An enum
  property becomes a `select` over that enum's constants — which is *better* than a spec would have
  given you, because you can read the constants where they are declared.
- **The validation annotations decide whether a generated channel works at all.** `@field:NotBlank`,
  `@Size(min = 8)`, `@Pattern`, `@Positive`, `@Email`, `@Past` are what the service rejects on, and a
  channel whose invented value violates one is a card that answers 400 every single time it is
  pressed. Choose the `invent` and its arguments to satisfy them, and where nothing can — a
  `@Pattern` of somebody's internal reference format — say so and put a `hint` on the field.
- **Check for authentication before you generate twenty channels that all answer 401.**
  `rg -n -e 'SecurityFilterChain' -e 'WebSecurityConfigurerAdapter' -e '@PreAuthorize'`. A service behind
  a bearer token needs an `Authorization` field on every channel — `"advanced": true`, with a `hint`
  saying where a token comes from — and it is worth saying in your report that somebody has to supply
  one, because it is the one value here you cannot invent.
- **A `@RestControllerAdvice` is the error half of the contract**, and it is where the status codes
  the app really answers are written down. Worth a read when a channel is meant to exercise a refusal.

A service with no controllers at all is a legitimate answer, not a failed search. A pure consumer's
`channels[]` is topics and queues, and 2.2 is the whole of Phase 2 for it.

### 2.2 Find the listeners

A REST call is not the only way into a service, and on the kind of service this stands in for it is
often not the main one. Read the consumer side too:

- `@KafkaListener`, `@RabbitListener`, `@SqsListener` (or a `SqsMessageDrivenChannelAdapter`), and
  the functional style — a `Consumer<…>` or `Function<…, …>` bean wired up by
  `spring.cloud.stream.bindings.<name>.destination`. Look for all of them rather than stopping at the
  first: a service reading a topic *and* a queue is the normal case, not the exotic one.
- **The topic or queue each one reads.** It is usually a placeholder — `@KafkaListener(topics =
  "${app.topics.orders}")` — and it resolves exactly the way a base URL does in 1.2: against
  `application.yml`, `application.properties` and every profile variant. The same warning applies,
  and applies harder here: it is normal for a repository to contain no resolved topic name at all,
  and a topic you invented is a delivery that lands somewhere nothing is listening.
- **The payload type in the listener's signature.** That is the single most useful thing on this
  page for 2.6: a method taking a generated `SpecificRecord` is an Avro topic, one taking a
  hand-written POJO is almost always plain JSON.

A few addresses come out of the same files and are worth reading while you are in them:
`spring.kafka.bootstrap-servers` and `spring.kafka.properties.schema.registry.url`, and for a queue on
AWS, `spring.cloud.aws.sqs.endpoint` / `.sns.endpoint` / `.region` (or `cloud.aws.*` on the older
starter). They are what the `kafka`, `registry`, `sqs` and `sns` transports get filled with. Where they resolve to nothing — and in a
repository that fills them per environment they will — **say so and leave the default**, rather than
inventing a broker that will look configured and connect to nothing.

**Take the credentials from nowhere.** An `sqs` transport's `accessKeyId` and `secretAccessKey` stay
blank whatever the repository has in it: the server reads the environment, and a key copied out of an
`application-local.yml` into a file the team commits is the one mistake here with a blast radius
outside this repository.

**Then decide what each listener reads, and prove it.** This is the step that gets skipped, and it
gets skipped in one direction: a listener is called JSON because JSON is the default, and the `.proto`
two directories away is found by the consumer's stack trace a week later. So the rule is the reverse
of the default — **a schema file anywhere in the repository is a claim that some message is not
JSON, and every listener has to be matched against it before you may call that listener JSON.** Run
these before reading a single listener:

```bash
rg --files -g '*.avsc' -g '*.avdl' -g '*.proto'
rg -n -F -e 'SpecificRecord' -e 'GenericRecord' -e 'parseFrom(' -e 'GeneratedMessage' -e 'KafkaAvroDeserializer' -e 'KafkaProtobufDeserializer' -e 'KafkaJsonSchemaDeserializer' -e 'schema.registry.url' -e 'specific.avro.reader'
```

Then, per listener, the evidence — any one of these decides it, and the first two are the ones
that are usually there:

| evidence | it says |
|---|---|
| the payload type in the listener's signature extends `SpecificRecordBase` or `GenericRecord` | Avro |
| it extends `GeneratedMessageV3` / `GeneratedMessage`, or the body arrives as `byte[]` / `String` and the method calls `Something.parseFrom(…)` | Protobuf — and this is the SQS and SNS shape, where nothing is a deserializer |
| `spring.kafka.consumer.value-deserializer`, the binder's `value.deserializer`, or a `ConsumerFactory` bean naming `KafkaAvroDeserializer` / `KafkaProtobufDeserializer` / `KafkaJsonSchemaDeserializer` | `avro` / `protobuf` / `json-schema` |
| a `JsonDeserializer`, a `MessageConverter` on a `Jackson2JsonMessageConverter`, or a plain POJO with no schema anywhere in the repository | JSON — and say *which* of those you saw |

Write the verdict down per listener, in the report, with the evidence beside it: *Order feed: Avro —
`OrderPlaced extends SpecificRecordBase`, `src/main/avro/order-placed.avsc`.* A verdict of JSON with
nothing beside it is the omission this paragraph exists to stop. The file each schema type came from
is what 2.6 copies: a generated `com.acme.orders.OrderPlaced` is the `.avsc` declaring that
`namespace` and `name`, or the `.proto` whose `package` and `message` spell it.

An `.avdl` (Avro IDL) is a schema this server cannot read; the `.avsc` it generates is usually in
`build/` or `target/`, and that is the file to copy. If nothing generated it, say so in the report
rather than translating the IDL by hand.

### 2.3 Let the user choose

**Do not import everything.** A service with sixty operations and nine topics needs four channels; the
rest are noise on a map somebody has to read across. So this is a question, and how you ask it decides
whether the answer is any use.

**Do not group by tag, or by controller, or by package.** An OpenAPI tag is the controller class's
name with the punctuation moved — `customer-operations`, `order-controller`, `default` — and a heading
like that describes how the *code* is filed, not anything a person wants to do. Asked under those
headings, a reader has to translate every line before they can answer, and what they answer is "all of
them".

**Group by shape instead, into exactly two lists.**

- **Workflows** — one thing a person wants to do that is *several calls*. The test is exact and
  mechanical: the second call **cannot be made** without something the first one answered — a
  `storageKey`, an upload URL, a session handle, a draft id. A presigned upload is the standard
  example. Each of these is **one** channel with `request.steps` (2.4), and they are the half of the
  service worth the most here, because nobody can exercise them by hand.
- **Channels** — one call, one delivery. Every operation that stands alone, and every topic and queue
  from 2.2.

Two calls a person happens to make one after the other are two channels. Only a data dependency makes
a workflow, and inventing one where there is none produces a card whose first step is pointless.

Give each candidate the **name you would put on the card** — the two or three words of *Names, and
what the card already says* — and put the route or the topic beside it only so the reader can tell
which one you mean:

```
Workflows
  1. Upload a scan           POST /api/files/upload-url → PUT → POST /api/intake/manual
  2. Order with a document   POST /api/orders/draft → POST /api/orders/{id}/confirm

Channels
  3. Place an order          POST /api/orders
  4. Cancel an order         POST /api/orders/{id}/cancel
  5. Order feed              Kafka · myservice.intake.orders
  6. Payment results         SQS · payments-results

Which of these should I build? Numbers are fine.
```

**That second column is for picking, not for the card.** It does not become the `name` and it does not
become the `sub` — writing it into either is exactly the duplication the naming rules are about.

**Number the list and say numbers are fine.** A reader picking from names has to retype them; `1, 3, 5`
is an answer somebody gives in four seconds, which is the difference between a choice and a rubber
stamp.

A topic is usually the more valuable half of the Channels list, because a REST call can be made by
hand with curl and a message on a topic cannot. Put the topics where they will be read rather than
under sixty routes, and say why they are worth taking.

Use the ad-hoc card (`POST /__admin/call`) for one-offs — it takes any method and any path, and
offers the spec's own path list when the service has a spec — so an operation somebody wants to press
once is not a reason to add a card.

**`{{ core.baseUrl }}` is the app and `{{ self.baseUrl }}` is Antipode.** Nearly every channel you
write wants the first — a channel *is* something calling the service, so its URL is the app's. Reach
for `self.baseUrl` only for a delivery deliberately aimed at one of the systems on the right, to
drive that system with no app in front of it. Never write either address out in full: a literal host
is right in one place to run this and wrong in the other.

### 2.4 Build a channel per chosen operation

```json
{
  "key": "place-order",
  "name": "Place an order",
  "kind": "http",
  "request": {
    "method": "POST",
    "url": "{{ core.baseUrl }}/api/orders",
    "contentType": "application/json",
    "headers": { "Idempotency-Key": "{{ values.idempotencyKey }}" },
    "body": { "customerId": "{{ values.customerId }}", "amount": "{{ decimal(amount(cents(values.amount))) }}" }
  },
  "fields": [
    { "name": "customerId", "label": "customer", "type": "text", "width": "lg", "invent": "uuid" },
    { "name": "amount", "label": "amount", "type": "text", "invent": "amount", "min": 500, "max": 25000 },
    { "name": "status", "label": "status", "type": "select", "options": ["", "OPEN", "CLOSED"],
      "hint": "blank does not constrain" },
    { "name": "idempotencyKey", "label": "Idempotency-Key", "type": "text", "invent": "uuid",
      "advanced": true }
  ]
}
```

Every key a field can carry is in that example bar one: `name`, `label`, `type`, `width`, `invent`,
inventor args, `options`, **`hint`** (grey text under the input) and **`advanced`** (folded away
behind a disclosure, still pinnable). The one left out is **`showWhen`** — an expression over the
form's other answers, `"showWhen": "values.status == \"CLOSED\""`, for a field the rest of the form
sometimes makes nonsense of. The console does not ask it while that is false and does not send what
it did not ask. Operators only, no functions.

**`derived`: what the channel works out, beside what it asks.** Top-level on the channel, ordered,
each one `{ "name": "…", "value": "…" }`. It is rendered once per delivery — before the steps, in a
scope holding the form, the world, the run (`seed`, `i`, `n`) and the derived values above it — and
bound under its own name.

```json
"derived": [
  { "name": "customer",
    "value": "{{ values.match == \"NONE\" ? values.stranger : pick(services.adenine.customers, seed + \"/\" + i) }}" },
  { "name": "market", "value": "{{ customer.legalEntity ?? values.market }}" }
]
```

Two rules decide whether something is a field or a derived value:

- **A field is a question somebody can answer.** A text box holding an id, a select, an amount. If
  the only honest way to fill the box is to paste a record into it, it is not a question — it is a
  draw, and it belongs here. `"type": "json"` on a channel field is nearly always that mistake.
- **A branch written into more than one template belongs here once.** Six body properties each
  carrying their own copy of `values.match == "NONE" ? … : …` is six places for one typo to hide.

**`derived` or `$let`.** A template can already name something for itself with
`{ "$let": { "customer": "…" }, "$in": { … } }`, and for a value only *one* template uses, that is
the smaller tool — keep it. `derived` is for a value more than one template needs: the body **and**
the message key, the body **and** a step, two steps. Written as a `$let` in each of them it is not
one value shared, it is two draws that disagree, and a message keyed by a customer the document does
not name is the bug that follows.

A derived value cannot be called `values`, `core`, `self`, `services`, `seed`, `count`, `channel`,
`i`, `n`, the name of a step, or the name of any function (`sum`, `pick`, `merge`, …): it binds
beside all of them and would take that name away from every template on the channel. Validation
refuses the config rather than letting it render something else once. It also cannot read a step's
answer — those are rendered after it, and they already have names.

- **There is no `sub` in that example, and that is the shape to copy.** The card's tag already says
  HTTP and its panel already says `POST` and the URL. A `sub` here earns its line only when two cards
  would otherwise read alike, and then it says the difference between them and nothing else.
- The URL is always `{{ core.baseUrl }}` + the path, with `{param}` replaced by `{{ values.param }}`.
- **An optional query parameter must be able to vanish**, or the service receives `status=`:
  `…/api/orders?customerId={{ values.customerId }}{{ values.status ? '&status=' + values.status : '' }}`
- One `field` per path param, query param and top-level body property. Map the schema:
  `enum` → `select` (include `""` first when the parameter is optional, hinted "blank does not
  constrain"), `integer`/`number` → `number`, `boolean` → `checkbox`, everything else → `text`.
- Give fields an `invent` so a blank form still sends something real — `uuid`, `amount`, `firstName`,
  `iban`, `oneOf`. `GET /__admin/config/schema` lists them with their arguments.
- A required header like `Idempotency-Key` becomes a field with `"advanced": true` and
  `"invent": "uuid"` — folded away, but pinnable, which is how you send the same key twice on purpose.
- **A multipart operation is a channel too.** Set `contentType` to `multipart/form-data` and describe
  the parts; `request.body` is then ignored except through `$body`:

  ```json
  "request": {
    "method": "POST",
    "url": "{{ core.baseUrl }}/api/intake/scans",
    "contentType": "multipart/form-data",
    "body": { "reference": "{{ values.reference }}" },
    "parts": [
      { "name": "payload", "contentType": "application/json", "value": "$body" },
      { "name": "file", "filename": "scan.pdf", "contentType": "application/pdf", "value": "%PDF-1.4…" }
    ]
  }
  ```

  A part takes exactly `name`, `contentType`, `value`, `filename` — set it and the part is sent as a
  file rather than a field — and `asset`. **`"value": "$body"` is a sentinel** meaning "the rendered
  `request.body` here", which is how the JSON half of a scan-plus-metadata upload stays templated.
  Every other `value` is rendered as a template. Do not infer part keys by writing one and seeing what
  survives normalisation: unlike the rest of the document, `parts` is passed through untouched, so an
  invented key survives and is then ignored by the sender.

  **`asset` is a real file rather than a template** — `{ "asset": "order.pdf" }` sends the bytes of
  `config/assets/order.pdf`, which is the only way to carry a document that is not text: a `value` is
  UTF-8 by the time it reaches the wire, so a compressed PDF or a JPEG cannot survive one. Write
  `value` here anyway. A config you generate is read on a machine whose `config/assets/` you have
  never seen, and a part naming a file that is not there fails that delivery; the inline PDF above
  works everywhere and whoever wants a real scan attaches one in the designer, which rewrites this
  part for them — or picks one in the console's **Files** box, which carries it for that send only
  and leaves the config alone. Neither is yours to arrange: write `value`. The same key exists on a step, for the upload half of a presigned flow, and on
  `request` itself — an operation whose whole body is a document, `POST /api/scans` as
  `application/pdf` with no JSON around it, is a channel with `"asset"` beside its `contentType` and
  no `parts` at all.

- **A document carried *inside* a payload is a function, not a key.** The shape is a message holding
  `{ "filename": …, "contentType": …, "contentBase64": … }`, which is common on a Kafka record and in
  a REST body that takes its attachment inline. `asset` cannot express it — the file is a value in
  the template — and `"{{ assetBase64('order.pdf') }}"` can. Same rule as above: write a plausible
  base64 literal when you are generating a config from a spec, because the file it names has to exist
  on the machine that runs it, and whoever wants a real one swaps it in the designer.

- **A workflow off 2.3's first list is a channel with `steps`** — several calls, one card, one name.
  The tell is a request body carrying an id the caller cannot invent — a `storageKey`, an upload
  token, a session handle — with a *second* operation next to it that hands one out. A presigned
  upload is the usual shape, and it is three calls, not one:

  ```json
  "request": {
    "method": "POST",
    "url": "{{ core.baseUrl }}/api/intake/manual",
    "steps": [
      { "as": "slot", "method": "POST", "url": "{{ core.baseUrl }}/api/files/upload-url" },
      { "as": "scan", "method": "PUT", "url": "{{ slot.body.uploadUrl }}", "via": "objectstore",
        "contentType": "application/pdf", "body": "%PDF-1.4…" }
    ],
    "body": { "storageKey": "{{ slot.body.storageKey }}", "filename": "{{ values.filename }}" }
  }
  ```

  A step takes `as`, `method`, `url`, `contentType`, `headers`, `body`, `asset` and `via`. They run in order
  before the delivery, and each one's answer is in scope for everything after it as
  `{{ <as>.status }}`, `{{ <as>.ok }}` and `{{ <as>.body }}` — parsed when the answer is JSON, the raw
  text when it is not. A step that answers 4xx/5xx ends the delivery there and names itself in the
  result, rather than sending a document built on an answer that never came.

  **`via` names a transport to connect to, not to send down** — the one place an `s3` transport is
  load-bearing. A presigned URL is signed for the endpoint *the service* knows (`localhost:9000` for
  an app on the host), which is not an address this server can resolve from inside Docker, and the
  host header is part of the signature so rewriting it breaks it. `via` connects to the transport's
  `connect` while sending the signed `Host`, the way a proxy does. Without it, the step is an ordinary
  call to the URL as written.

  **Do not give the minted value a field.** The storage key is the service's to choose, so there is
  nothing for a sender to type; a field for it is a blank that fails every time it is left alone,
  which is the bug this replaced. Fields are for what the *sender* decides — market, document type,
  the filename on their machine.

### 2.5 Build a channel per chosen topic

A topic channel is the same object as an HTTP one with the `request.url` unused and a
`destination` naming where the message goes:

```json
{
  "key": "queue-orders",
  "name": "Order feed",
  "kind": "kafka",
  "request": {
    "body": { "orderReference": "{{ values.orderReference }}", "placedAt": "{{ now() }}" }
  },
  "destination": {
    "transport": "kafka",
    "target": "myservice.intake.orders",
    "key": "{{ values.orderReference }}"
  },
  "fields": [
    { "name": "orderReference", "type": "text", "width": "lg", "invent": "reference", "prefix": "PO" }
  ]
}
```

**No `sub` again**, and on a topic channel writing one actively costs you something. A channel that
leaves it empty gets `Kafka` from the console — and `kafka · avro` once 2.6 has given it a format,
which is the only line on the map that can say a message is not a JSON document. A hand-written
`Kafka · orders` overwrites that with the word the tag beside it is already showing.

`kind` is `kafka`, `amqp`, `sqs` or `sns`, and `transport` names an entry in the top-level
`transports` — the broker, not the topic. `target` is the topic or the queue: a name, not a URL, and
for the two AWS kinds the account it lives in is on the transport. Take the kind from what the
*listener* in the app is bound to — `@KafkaListener`, `@RabbitListener`,
`@SqsListener`/`SqsMessageDrivenChannelAdapter` — rather than from what the team says they use,
because a service reading two of them is the normal case.

**`sns` is for a topic the app publishes to or subscribes to directly.** A queue that happens to be
*fed* by an SNS topic is still an `sqs` channel: what the listener reads is the queue, and putting the
message on the topic instead only works if a real subscription exists to carry it there — which on a
mock is a subscription nobody made. Use `sns` when the app itself is the subscriber, or when what you
are exercising is the fan-out.

The kind is written lowercase because it is a discriminator rather than a name, and the designer shows
it as `RabbitMQ`, `SQS`, `SNS`. Either spelling is read back, so a hand-written `"kind": "SQS"` is fine
and normalisation writes the lowercase one out.

**Never write an `sqs` or `sns` transport's `secretAccessKey` into the file.** Leave it blank: the server reads
`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` from its own environment, and this document is the one
the team commits. `validate` warns about it, and the warning is the only one here that is about
something other than the config being wrong.

**`key` is the record key, and it matters more than it looks.** A destination with no `key` sends an
unkeyed record, which is not the same as one with an empty key, and on a compacted topic it is not
the same as anything useful. Key it with whatever the app partitions or dedupes on — usually the same
identifier the body's own reference field carries.

Everything 2.4 says about `fields` applies unchanged: the form is what turns "a topic you can publish
to" into a control somebody can use, and `count` renders the body once per delivery with `i` in
scope, so a run of two hundred is two hundred different messages rather than one message sent two
hundred times.

### 2.6 What the message is

2.2 decided, per listener, what it reads. This step writes that down for every listener that is not
JSON — there is nothing to do here for one that is — because a message this server can send and a
message the app can *read* are two different things, and the schema is what closes the gap.

**Copy the schema file into `antipode/schemas/`, and its imports with it.** Not the text into the
JSON: the file. `src/main/proto/orders.proto` becomes `antipode/schemas/orders.proto`, and the config
names it with `file`. It is the same file the app compiles, it diffs as one, and when the app's
changes it is a copy rather than a transcription to redo. Three things go with it:

- **Every sibling a `.proto` imports.** `import "common/money.proto";` is read from
  `antipode/schemas/common/money.proto`, or from `antipode/schemas/money.proto` if you copy the tree
  in flat — either is fine. The `google/protobuf/*.proto` imports are built in and need nothing.
  An import that is neither is not an error until a field needs a type from it; then the save
  refuses with the file named, and until then `validate` warns, because the consumer fetching this
  schema from the registry will go looking for it. Copy it in and it is registered as a reference.
- **Every `.avsc` an `.avsc` names.** `Customer` saying `"type": "com.shop.Address"` finds
  `Address` in any `.avsc` in the folder, and the registered schema has it written in at its first
  mention — which is what the generated class carries too. Copy the whole `src/main/avro/` directory
  rather than choosing.
- **An `.avdl` is not a schema this server reads**; copy the `.avsc` it generated, from `build/` or
  `target/`.

Then write the entry once, top-level, and point the destination at it:

```json
"schemas": [
  { "key": "order-placed", "kind": "avro", "subject": "myservice.intake.orders-value", "file": "order-placed.avsc" },
  { "key": "payment-result", "kind": "protobuf", "subject": "payments-results-value", "file": "payments.proto", "message": "PaymentResult" }
],
"transports": [
  { "key": "registry", "kind": "registry", "url": "http://localhost:8090/__registry" }
]
```

```json
"destination": { "transport": "kafka", "target": "myservice.intake.orders",
                 "format": "avro", "schema": "order-placed" }
```

The same two keys on a queue, and nothing more — no `framing`, no `registry` transport:

```json
"destination": { "transport": "sqs", "target": "payments-results",
                 "format": "protobuf", "schema": "payment-result" }
```

That sends the bare protobuf message, base64 in the body, with a `Content-Transfer-Encoding: base64`
message attribute beside it. It is what an `@SqsListener` that base64-decodes the body and calls
`PaymentResult.parseFrom(bytes)` reads, which is the usual shape of "protobuf on SQS".

**When you cannot write a file** — you are producing the document for somebody else's machine, or
the folder is not yours — the same entry takes `definition` inline instead of `file`, with the schema
as an object for Avro and JSON Schema and as a string for a `.proto`. Say in your report that you did
that and why: a four-hundred-line `.proto` inside a JSON string is a thing to move out again, and an
inline `.proto` with sibling imports still needs those siblings copied into the folder.

Six things to get right. The first four are refused at save rather than at send, which is the whole
point of declaring a schema here — a framed record is five bytes and a body, and the broker reads
neither, so every one of these would otherwise be a successful delivery and an exception in somebody
else's consumer:

- **`file` or `definition`, never both.** A config that says a thing twice is a config with a stale
  half, and the save refuses it rather than guess which.
- **`kind` has to agree with the `format` naming it.** An `avro` schema under a `protobuf` format is
  refused, not coerced.
- **Leave `framing` out.** It follows the wire. On Kafka, `avro`, `protobuf` and `json-schema` imply
  `confluent`, the five bytes a registry-aware deserializer reads first. On SQS, SNS, RabbitMQ and
  HTTP they imply `none`: the consumer is handed the body and calls `parseFrom` itself, and on the
  two AWS queues the message travels as base64 in the body, which is what "protobuf on SQS" means
  in every listener that reads one. Set it only for `avro-single-object`, which carries the schema's
  own fingerprint instead of a registry id and so needs no registry at all — or for a queue whose
  consumer really does go through a registry, which is rare enough to be worth writing down.
- **Name the `message` on a `protobuf` schema whenever the `.proto` declares more than one.** It is
  optional and falls back to the first top-level message, which is a *valid* encode of the wrong
  shape when the file holds several — and the message index that goes on the wire is derived from
  which one it picked. **proto2 is refused rather than attempted**, because the two differ in exactly
  the way that is invisible on the wire; if the file says `syntax = "proto2"`, report it instead of
  editing it.
- **`subject` defaults to the key and is a name for humans.** A deserializer resolves by **id**. Match
  the app's convention anyway — `<topic>-value` is the usual one — so a browsing client sees what it
  expects.
- **Add the `registry` transport** whenever anything is confluent-framed. Its absence is a warning
  rather than an error, because the bytes are right either way; what is missing is the URL this server
  cannot tell the app. That URL is also the one thing here you should expect to be wrong: it has to be
  what the *app* can reach, so a containerised app and an app on the host do not write the same value.

**Do not copy the vocabulary out of this file.** The same rule the inventors and functions follow:
`GET /__admin/config/schema` serves `messageFormats`, `messageFramings`, `schemaFormats`,
`impliedFramings` and `schemaKinds` from the build you are talking to, so a format that arrived after
this page was written is one you find rather than one nobody told you about.

### 2.7 The transports

One entry in `transports` per broker the listeners in 2.2 are bound to, plus `registry` when
anything in 2.6 is confluent-framed. A channel's `destination.transport` names one by `key`. Take the
shape from `GET /__admin/config/schema` rather than from memory; what is here is which fields matter:

```json
"transports": [
  { "key": "kafka", "kind": "kafka", "brokers": "host.docker.internal:9092" },
  { "key": "rabbit", "kind": "amqp", "url": "http://host.docker.internal:15672", "username": "app", "password": "app", "vhost": "/" },
  { "key": "sqs", "kind": "sqs", "endpoint": "http://host.docker.internal:4566", "region": "eu-west-1", "accountId": "000000000000" },
  { "key": "sns", "kind": "sns", "endpoint": "http://host.docker.internal:4566", "region": "eu-west-1", "accountId": "000000000000" },
  { "key": "registry", "kind": "registry", "url": "http://localhost:8090/__registry" }
]
```

- **The address is where the broker is *from Antipode*, and that depends on how Antipode runs.** The
  README's command runs it in Docker with `host.docker.internal` mapped to the machine, so a broker
  in a container of its own with a published port is `host.docker.internal:<port>`; the same broker
  from an Antipode started with `node server.mjs` is `localhost:<port>`; and inside one Compose
  project it is the service's name, `kafka:9092`, which is what the defaults already say. Take the
  port from the repository's `compose.yaml` and the host from that rule, and say in the report which
  case you wrote for.
- **The registry's URL is the one address the *app* has to reach**, not Antipode: it goes into the
  app's `schema.registry.url`. `http://localhost:8090/__registry` for an app on the machine and
  Antipode's port published; `http://antipode:8090/__registry` inside Compose.
- **RabbitMQ is the management API, port 15672, not 5672**, and `guest` only works from localhost —
  write the user the repository's `compose.yaml` creates. Region and account for SQS and SNS come
  from `spring.cloud.aws.region.static` and the queue URL or ARN in the properties; LocalStack's
  account is `000000000000`.
- **The queue or the topic does not have to exist.** Kafka, SQS and SNS create it on the first send,
  so nothing has to be run before a channel can be pressed. A RabbitMQ queue is declared by the app
  when it starts, so the app has to be up.
- **The `registry` transport is for Kafka.** A `protobuf` or `avro` channel on SQS or SNS carries no
  registry id — see 2.6 — so a world with queues and no topics needs no registry entry, and the
  app's `schema.registry.url` is not a line to hand over.
- **Credentials stay blank**, as 2.2 says.

---

## Phase 3 — write it, prove it, hand it over

1. **Write the file. That is the deliverable.** It is what the team commits and what a colleague
   loads; a running Antipode is where you *check* it, not where it lives.
2. **Do not load it into anybody's Antipode unless you were asked to.** `PUT /__admin/config`
   replaces the world that instance is serving — a colleague's, if you guessed the port — and the
   server opens a `data/<key>.json` for **every service key in the document, correct or not**.
   Nothing prunes the ones that stop being named, so a config pushed with a key you later rename
   leaves its store behind for good. Ask before writing, and say which instance you mean.
3. **Validate the document you wrote, without loading it.** `POST /__admin/config/validate` with the
   file as the body judges it in place and answers with `config` — the document **as normalisation
   understood it**. Diff that against what you sent. Validation only judges the keys it recognises: a
   misplaced or misspelled one is dropped in silence and still answers `ok:true`, so this diff is the
   only check that catches the whole class, and it now costs one request and no writes.

   **Read only the removals.** Normalisation fills in every default it has, so the diff is dominated by
   keys you did not write: on a config of six services and six channels it added *seventy-six* distinct
   paths — `enabled`, `behavior`, `layout`, `id`, `match`, `sample`, `display`, `index`, `params`,
   `adhoc`, `maxCount`, `defaults`, `destination`, `generator`, `newId`, `readOnly`, `value`,
   `latencyMs`, and `default`/`hint`/`width`/`showWhen`/`advanced` on every field. Every one is
   expected. Ignore all of them, or the one real loss is invisible.

   Then discount the *rewrites*, because they look like losses. `"options": ["A"]` comes back as
   `[{"value": "A", "label": "A"}]`. And **every** named argument to an inventor migrates into
   `invent.args`: `{"invent": "amount", "min": 500}` becomes
   `{"invent": {"as": "amount", "args": {"min": 500}}}`, and the same happens to `max`, `prefix`,
   `locale`, `minDays`, `maxDays` and anything else the schema names for that inventor. Both forms are
   accepted and the nested one is canonical.

   What is left after that — a key that vanished and did not reappear anywhere — is a key Antipode does
   not have. That is the whole point of the check, and on a correct config there are none.

   **The same answer carries `encoding`, and it is a list of problems rather than a report.** Empty is
   the good outcome: nothing in the document would fail to encode. An entry names a channel whose body
   the schema would refuse, and the field it stopped on. Two limits worth knowing before you lean on
   it — it renders with *invented* answers, so it can be wrong in a way the document checks cannot and
   is deliberately unable to block a save; and it rehearses only channels that land on a topic or a
   queue, skipping
   `adhoc` ones, ones with a `generator` and ones with `steps`, so an `emit` inside a service is never
   rehearsed at all.

4. **Rehearse a schema-framed channel before you believe it.** For anything you gave a `format` in 2.6,
   `POST /__admin/channels/{key}` with `{"count": 3, "dryRun": true}` renders the payloads, encodes
   them and sends nothing. What comes back is the proof:

   ```json
   "encoded": [{ "index": 0, "format": "avro", "framing": "confluent",
                 "schema": "order-placed", "schemaId": 1, "bytes": 74, "keyBytes": 13 }]
   ```

   A schema id and a byte count mean the registry resolved it and the body satisfied the schema. A
   payload the schema refuses comes back in `problems`, per delivery, naming the field. This needs no
   broker, which is the point: it is the one check that closes the gap between "the document is
   well-formed" and "the app could read what this sends".

   **On a queue the proof is shorter, and that is right.** A `protobuf` or `avro` channel on SQS, SNS
   or RabbitMQ comes back with `format` and `bytes` and no `framing` and no `schemaId`, because
   nothing is put in front of the message and no registry is asked — see 2.6. That is the message
   the consumer reads, not a rehearsal that skipped a step. Only a Kafka channel, or one whose config
   says `"framing": "confluent"` on purpose, should show an id.

   **A channel you have not loaded can be rehearsed too.** `POST /__admin/config/channels/{key}/preview`
   with `{"channel": {…}}` renders three deliveries of a channel that exists in your file and nowhere
   else, and sends nothing — the document stays unloaded, which is what step 2 asks of you. It is worth
   doing for every channel rather than only the schema-framed ones: it is where a `values.…` naming a
   field the form does not declare shows up as a `null` in the document, which is the commonest way a
   generated channel is wrong. Read **`documents`** rather than `payloads` — those are the exact texts a
   delivery would carry, so an amount reads `1250.00` there rather than the `1250` a JSON parser leaves.
   Two things come off the *running* instance rather than off your draft: `{{ core.baseUrl }}` and every
   `services.…` the template reads across at, so a channel drawing a customer out of a world that
   instance has not got renders `null` where a loaded config would render a name. A channel with a
   `generator` is refused rather than run.

5. **Exercise the arithmetic** — on an instance you were told to use, and only once step 2 has been
   answered. For any endpoint that moves a number, actually make the calls: read the
   balance, take the hold, read it again. A config that validates can still be wrong in a way only a
   second request shows. `POST /__admin/config/services/{key}/endpoints/{id}/try` runs one endpoint
   against a made-up request without a socket — but it is **not** a dry run: it applies the mutations
   and persists them like any other call, so a `try` on a hold really does move the balance. Give it a
   `path`, not a `params` object; parameters are matched out of the path, and a `params` key is
   ignored, which silently tries the endpoint's sample path instead of yours.
6. **Reset before handing over**: `POST /__admin/reset` puts every service back to its seed, so the
   team starts from the world you described rather than the wreckage of your testing.
7. Report what you could not resolve — a base URL built at runtime, a path from a variable you could
   not follow — rather than inventing a plausible endpoint. A missing endpoint is a `404` the developer
   will notice; a wrong one is a bug they will chase.
8. **End the report with what has to be true before the first send**, as a short list, because the
   next person reads that and nothing else:
   - the files you copied into `antipode/schemas/`, and any import you could not find;
   - the address you wrote for each transport, and the case it assumes (Antipode in Docker, from
     source, or in Compose) — see 2.7;
   - the one line the app needs: `schema.registry.url`, when anything is framed;
   - the environment Antipode needs: `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` for an `sqs` or
     `sns` transport, even against LocalStack, which accepts anything but not nothing;
   - which listeners you decided were JSON, with the evidence from 2.2 — so a wrong call is one line
     away from being corrected rather than rediscovered.

---

## Phase 4 — running it again

The code will change, and by then the config will have hand-tuning in it worth more than anything you
generate. So a second run **merges**:

- Endpoint identity is `method` + `path` within a service (Antipode hashes exactly that into the id).
- For an endpoint that already exists, **keep the existing `respond`, `rules`, `idempotency` and the
  service's `seed`**. Only refresh `caller` and `note`.
- Add endpoints that are new in the code.
- For endpoints in the config but no longer in the code, **say so and leave them**. Deleting somebody's
  work because a call site moved is worse than a stale card on the map.
- **Keep the existing `schemas` and every `destination`.** A subject renamed to match a convention, a
  `message` picked out of a `.proto` that holds six, and above all a `registry` `url` corrected to an
  address the app can actually reach are exactly the edits somebody made *because* a generated guess
  was wrong. Copy the files in `antipode/schemas/` afresh from the repository when the `.avsc` or
  `.proto` there has genuinely changed, imports included, and say that you did — a schema that changes
  gets a new registry id, and records already on a topic still carry the old one. A listener that
  was JSON last time and reads a generated class now is a format change; 2.2's evidence rule applies
  on every run, not only the first.

---

## The expression language, and the traps in it

Values come from `body`, `params`, `query`, `headers`, `key`, `state`, `services`, `core`, `attempt`.
A response body is a JSON template: `"{{ expr }}"` alone yields the *value* (an object stays an
object), while `"a {{ b }} c"` yields a string. `let` names things once, before the mutations run, and
every mutation and the body see them.

These six cost real debugging time. Every one of them fails **quietly**.

1. **To echo an amount back, write `decimal(amount(cents(x)))`.** All three, in that order. Each one
   alone is a trap:
   - `amount(x)` converts *minor units* to a decimal string, so `amount(body.amount)` turns `300.00`
     into `3.00`.
   - `decimal(x)` is right for a decimal *string* and wrong by a factor of 100 for a *number* —
     `decimal("25.50")` is `25.50`, but `decimal(25.50)` is `0.26`. Jackson serialises a `BigDecimal`
     as a JSON number, so a body from a real Spring service takes the wrong branch every time. A
     hand-written `curl` sending `"25.50"` takes the right one, which is how this survives testing.
   - `cents(x)` parses either form to an integer, `amount()` formats it back, and `decimal()` marks it
     to serialize as a JSON **number with its scale kept** — `JSON.stringify(1250.00)` would otherwise
     flatten to `1250` and Jackson would build a `BigDecimal` of scale 0.

   Every one of these reads its input as **major** units, whatever its type: `cents(25.50)` and
   `cents("25.50")` are both `2550`, and `cents(1250)` is `125000`. So the sandwich is a normaliser,
   not a converter — it returns the amount you gave it, correctly typed:

   | `x` | `decimal(amount(cents(x)))` |
   |---|---|
   | `25.50` | `25.50` |
   | `"25.50"` | `25.50` |
   | `1250` | `1250.00` |
   | `"1250.00"` | `1250.00` |

   Nothing here ever takes minor units, so never feed it a `priceMinor` — that is a hundredfold error
   in the other direction. This applies to a **channel body** exactly as to a response: `values.amount`
   is a string when a person typed it or an inventor made it, and a number when something POSTs the
   form as JSON.
2. **Store plain, answer with the sandwich — but "plain" still needs the scale.** Keep `"1250.00"` in
   `seed`, and write `"{{ amount(cents(x)) }}"` into state. A marked decimal written to state leaks
   `@@dec:…@@` into the state file, which is why the response-body sandwich is wrong here — but a bare
   `"{{ body.amount }}"` is wrong too, and quietly:

   | written to state | with `body.amount` of `25.00` | of `"25.00"` |
   |---|---|---|
   | `{{ body.amount }}` | `25` | `"25.00"` |
   | `{{ amount(cents(body.amount)) }}` | `"25.00"` | `"25.00"` |

   Jackson sends `25.00` as the JSON number `25.00`, and a JSON number has no scale — so the state file
   ends up holding `25` next to a seed holding `"4180.00"`, and every later `cents()` on it still reads
   `2500` so nothing fails. It just looks wrong forever, and it makes the state file's two halves
   disagree about what an amount is. `amount(cents(x))` is the same normaliser as the response sandwich
   with the `decimal()` marker left off.
3. **A `let` name that collides fails the whole call.** `"let": {"size": …}` throws, because `size` is
   a function. So are about a hundred other names — `sum`, `now`, `count`, `first`, `last`, `map`,
   `filter` among them — and `state`, `body`, `params`, `query`, `values` are scope. Do not work from a
   list of names to avoid; **check the `functions` array in `GET /__admin/config/schema`** before
   choosing a `let` name, or sidestep it with a name no library would use: `pageSize`, not `size`.
4. **A mutation only persists if its target starts with `state.` or `services.`** — that prefix is how
   Antipode knows which file to write. Mutating a `let`-bound object changes it in memory and saves
   nothing.
5. **Nothing tests whether one string contains another.** `substr` exists but only *cuts* a string, and
   `contains(a, b)` is list membership — it silently answers false for `contains("hello world", "lo")`.
   Use `len(split(lower(haystack), lower(needle))) > 1`, or the `matches` operator, which is a regex —
   readable, but it throws on a needle containing `(` or `[`.
6. **Money is integer minor units underneath, and nothing you write is.** Compare with
   `cents(a) < cents(b)`, and move it with `addAmount(a, b)` / `subtractAmount(a, b)` — or
   `amount(cents(a) - cents(b))` when the sum does more than one step — rather than arithmetic on the
   decimal strings, where `0.1 + 0.2` drifts and `+` on two strings concatenates. All of those take
   the **decimal** form like everything else: `subtractAmount(state.accounts[id].balance, body.amount)`
   for an amount of `250.00`. Minor units are what `cents()` converts *to*, never what it takes.
   There is no arithmetic mutation op — a balance moves by `set`ting it to the sum, which is why the
   target appears on both sides.

**Inventors are callable from an expression, positionally.** `ref('PAL')` gives `PAL-606FDF19C4`,
`uuid()`, `amount()`, `iban('DE')`. The schema documents their arguments *by name*, which reads like
named-argument syntax — but `ref(prefix: 'PAL')` is a parse error. Pass them in the order the schema
lists them.

`POST /__admin/config/expression` with `{"expression":"…"}` evaluates one against live state and hands
back the value. Use it **before** writing anything complicated, not after it fails: object literals,
`ref()`'s calling convention, and whether a function you half-remember exists are all one request each,
and guessing costs a whole edit-validate-retry loop. Add `"service": "ledger"` to put that system's
state in scope, `"body"`/`"params"`/`"query"` to supply a request, `"values"` to test a channel, and
`"channel": "<key>"` to put the names a *delivery* has — `i`, `n`, `count`, `seed` — in scope, without
which `pad(1000 + i, 6)` fails here and works in the document. **Read `text`, not `value`.** They are
the same answer, but `text` is what the expression would serialise to, so the money sandwich reads
`1250.00` there and `1250` in the `value` your JSON parser has already been over.
