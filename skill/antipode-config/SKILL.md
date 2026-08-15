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
2. Find whether an Antipode is reachable — try `curl -s localhost:8090/__admin/health`. If it answers,
   **fetch `GET /__admin/config/schema`** and prefer it over anything written here: it is the live list
   of mutation ops, field types, inventors, expression functions and param shapes for that build. This
   file carries the shape; the server carries the vocabulary.
3. Decide where the output goes. Default `antipode/antipode.json` in the repo root.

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
own `respond` is the fallback:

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
    "body": { "customerId": "{{ values.customerId }}", "amount": "{{ decimal(values.amount) }}" }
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
2. **Validate before claiming anything.** With a container: `POST /__admin/config/validate`. Then
   `PUT /__admin/config` to load it, and `POST /__admin/config/services/{key}/endpoints/{id}/try` to
   dry-run an endpoint without leaving the config.
3. **Exercise the arithmetic.** For any endpoint that moves a number, actually make the calls: read the
   balance, take the hold, read it again. A config that validates can still be wrong in a way only a
   second request shows.
4. Report what you could not resolve — a base URL built at runtime, a path from a variable you could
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

1. **`amount()` is not "make this an amount".** It converts *minor units* to a decimal string, so
   `amount(body.amount)` turns `300.00` into `3.00`. To echo a decimal back, use **`decimal(...)`** —
   it also makes the value serialize as a JSON number with its scale intact, which
   `JSON.stringify(1250.00)` would otherwise flatten to `1250`.
2. **Store plain, answer with `decimal`.** Keep `"1250.00"` in `seed` and in anything you write to
   state; wrap in `decimal()` only in the response body. A marked decimal written into state leaks
   `@@dec:…@@` into the state file.
3. **A `let` name that collides fails the whole call.** `size`, `sum`, `now`, `count`, `first`, `last`,
   `map`, `filter` are functions; `state`, `body`, `params`, `query` are scope. `"let": {"size": …}`
   throws. Use `pageSize`.
4. **A mutation only persists if its target starts with `state.` or `services.`** — that prefix is how
   Antipode knows which file to write. Mutating a `let`-bound object changes it in memory and saves
   nothing.
5. **There is no substring function.** `contains(a, b)` is list membership and will silently say false
   for a string. Use `len(split(lower(haystack), lower(needle))) > 1`, or the `matches` operator, which
   is a regex — readable, but it throws on user input containing `(` or `[`.
6. **Money is integer minor units underneath.** Compare with `cents(a) < cents(b)`, and move it with
   the `decimalAdd` / `decimalSubtract` mutation ops rather than arithmetic on the decimal strings.

A useful sanity check before writing anything complicated:
`POST /__admin/config/expression` with `{"expression":"…"}` evaluates it and hands back the value.
