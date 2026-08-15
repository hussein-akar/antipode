---
name: antipode-config
description: Build an Antipode config from a Spring Boot service — read the outbound call sites to generate the systems the service calls, and import chosen operations from its OpenAPI document as inbound channels. Use when someone wants to stand up Antipode for their service, generate antipode.json, refresh it after the code changed, or add a channel for an endpoint their service publishes.
---

# An Antipode config, from the source

[Antipode](http://localhost:8090/) plays every external system a service calls, and the channels that
call it, from one JSON document. This skill writes that document by reading the service's own code.

Two directions, and they come from different places:

| | read from | becomes |
|---|---|---|
| **outbound** — what the service calls | Feign / `WebClient` / `RestTemplate` / `@HttpExchange` call sites, plus `application*.yml` | `services[].endpoints[]` |
| **inbound** — what calls the service | the service's own OpenAPI document | `channels[]` |

Run this **in the service's repository**, not in Antipode's. The output is one file the team commits.

## Before you start

1. Confirm you are in the service repo: a `build.gradle.kts` / `pom.xml` and `src/main/kotlin|java`.
   In a multi-module build, ask which module is the service under test.
2. Find whether an Antipode is reachable, and **ask which port** rather than assuming. 8090 is the
   default, and it is also where a colleague's Antipode with somebody else's world loaded will be
   sitting; `PUT /__admin/config` over that one replaces their config. `GET /__admin/health` reports
   the *configured* port, not the one you reached it on, so it cannot confirm you have the right
   instance — check `GET /__admin/config` and expect an empty or familiar world before writing.
   Once you have the right one, **fetch `GET /__admin/config/schema`**: it is the live list of mutation
   ops, field types, inventors, expression functions and param shapes for that build. This file carries
   the shape; the server carries the vocabulary.
3. Decide where the output goes. Default `antipode/antipode.json` in the repo root.

## The document, in full

Everything below adds to this shape. **Read it before writing anything**, because a key in the wrong
place is not an error: unknown keys are dropped during normalisation and the save still answers
`{"ok":true,"errors":[],"warnings":[]}`. An endpoint whose `mutate` sat one level too high validates
perfectly and changes nothing.

```json
{
  "version": 1,
  "meta": { "name": "orders-service", "description": "…" },
  "server": { "port": 8090, "requestLogLimit": 1000 },
  "core": { "name": "orders-service", "baseUrl": "http://host.docker.internal:8080", "openApi": "/v3/api-docs" },
  "transports": [],
  "services": [
    {
      "key": "ledger",
      "name": "Ledger",
      "sub": "ledger.base-url",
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
              { "op": "decimalSubtract", "target": "state.accounts[params.accountId].available",
                "value": "{{ body.amount }}" }
            ]
          }
        }
      ]
    }
  ],
  "channels": []
}
```

Four things in there are load-bearing and easy to get wrong:

- **`let`, `mutate` and `emit` live inside `respond`**, not beside it on the endpoint. The full set is
  `respond: { let, status, contentType, headers, body, delayMs, mutate, emit }`.
- **A mutation's path key is `target`**, not `at` or `path`. The whole entry is
  `{ op, target, value, when, each, as, afterMs }`, and `op` is one of `set`, `merge`, `push`,
  `delete`, `increment`, `decimalAdd`, `decimalSubtract`.
- **Every `let` value is a template.** `"holdId": "uuid()"` binds the literal string `uuid()`; only
  `"{{ uuid() }}"` evaluates. A mutation's `target`, uniquely, is a bare expression with no braces.
- **A `collection` needs `fields`**, or the console has no form to add a record with and validation
  warns. `readOnly: true` is the alternative when a collection is only ever looked at.

---

## Phase 1 — the systems the service calls

### 1.1 Find every call site

Search for all of these. Each row is a real pattern; do not stop at the first one that hits.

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
mocked. Prefer the default profile's value for identifying a system, since the local one collapses
them all onto one host.

### 1.3 Group call sites into services

**One Antipode service per distinct base URL**, not per client class. Two gateways hitting the same
host are one system.

- `key`: slug of the property name or Feign client name — `ledger.base-url` → `ledger`.
- `name`: title case of the key. `sub`: the property it came from, so a reader can trace it back.

### 1.4 Turn each call site into an endpoint

```json
{
  "method": "POST",
  "path": "/api/accounts/{accountId:uuid}/holds",
  "caller": "LedgerGateway.placeHold",
  "note": "write · honours Idempotency-Key; a retry gets the first answer back, unchanged"
}
```

- **Type the path parameters from the Kotlin signature.** `UUID` → `{id:uuid}`, `Long`/`Int` →
  `{id:int}`, a slug-like `String` → `{sku:word}`, anything else → `{name}`. This matters: an endpoint
  that answers a malformed id is a mock teaching the app a lesson the real system would not.
- `caller` is the class and function that makes the call. It is the only breadcrumb back to the code.
- `note` starts `read ·` or `write ·` — it is what the designer shows on the card.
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
| `POST /thing/search` | `filter(state.things, (!body.x \|\| same(it.x, body.x)) && …)` — every supplied field narrows, an absent one does not constrain |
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

## Phase 2 — the operations that call the service

### 2.1 Get the spec

In order of preference: a running app (`curl localhost:8080/v3/api-docs`), a committed
`openapi.json`, or the springdoc gradle task (`./gradlew generateOpenApiDocs`). If none is available,
read the `@RestController` classes directly — the controller *is* the spec.

### 2.2 Let the user choose

**Do not import everything.** List the operations grouped by tag, as `METHOD /path — summary`, and ask
which to build channels for. A service with sixty operations needs four channels; the rest are noise
on the map. Use the adhoc card (`POST /__admin/call`) for one-offs — it already offers every path in
the spec.

### 2.3 Build a channel per chosen operation

```json
{
  "key": "place-order",
  "name": "Place an order",
  "sub": "POST /api/orders",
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
    { "name": "amount", "label": "amount", "type": "text", "invent": "amount", "min": 500, "max": 25000 }
  ]
}
```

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

---

## Phase 3 — write it, prove it, hand it over

1. Write the file.
2. **Validate, then read it back.** `POST /__admin/config/validate`, then `PUT /__admin/config`. But
   validation only judges the keys it recognises — a misplaced or misspelled one is dropped in silence
   and still answers `ok:true`. So `GET /__admin/config` afterwards and **diff it against what you
   sent**. This is the only check that catches the whole class, and it costs one request.

   Read that diff carefully, because normalisation legitimately *rewrites* as well as drops, and the
   rewrites look like losses. `{"invent": "amount", "min": 500}` comes back as
   `{"invent": {"as": "amount", "args": {"min": 500}}}`, and `"options": ["A"]` comes back as
   `[{"value": "A", "label": "A"}]`. Both forms are accepted and the nested one is canonical. The rule
   is **anything that vanished and did not reappear somewhere else** — a key that simply evaporated is
   one Antipode does not have.
3. **Exercise the arithmetic.** For any endpoint that moves a number, actually make the calls: read the
   balance, take the hold, read it again. A config that validates can still be wrong in a way only a
   second request shows. `POST /__admin/config/services/{key}/endpoints/{id}/try` runs one endpoint
   against a made-up request without a socket — but it is **not** a dry run: it applies the mutations
   and persists them like any other call, so a `try` on a hold really does move the balance. Give it a
   `path`, not a `params` object; parameters are matched out of the path, and a `params` key is
   ignored, which silently tries the endpoint's sample path instead of yours.
4. **Reset before handing over**: `POST /__admin/reset` puts every service back to its seed, so the
   team starts from the world you described rather than the wreckage of your testing.
5. Report what you could not resolve — a base URL built at runtime, a path from a variable you could
   not follow — rather than inventing a plausible endpoint. A missing endpoint is a `404` the developer
   will notice; a wrong one is a bug they will chase.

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
2. **Store plain, answer with the sandwich.** Keep `"1250.00"` in `seed` and in anything you write to
   state; convert only in the response body. A marked decimal written into state leaks `@@dec:…@@`
   into the state file.
3. **A `let` name that collides fails the whole call.** `size`, `sum`, `now`, `count`, `first`, `last`,
   `map`, `filter` are functions; `state`, `body`, `params`, `query` are scope. `"let": {"size": …}`
   throws. Use `pageSize`.
4. **A mutation only persists if its target starts with `state.` or `services.`** — that prefix is how
   Antipode knows which file to write. Mutating a `let`-bound object changes it in memory and saves
   nothing.
5. **Nothing tests whether one string contains another.** `substr` exists but only *cuts* a string, and
   `contains(a, b)` is list membership — it silently answers false for `contains("hello world", "lo")`.
   Use `len(split(lower(haystack), lower(needle))) > 1`, or the `matches` operator, which is a regex —
   readable, but it throws on a needle containing `(` or `[`.
6. **Money is integer minor units underneath.** Compare with `cents(a) < cents(b)`, and move it with
   the `decimalAdd` / `decimalSubtract` mutation ops rather than arithmetic on the decimal strings.

A useful sanity check before writing anything complicated:
`POST /__admin/config/expression` with `{"expression":"…"}` evaluates it and hands back the value.
