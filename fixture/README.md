# A service to point the skill at

`skill/antipode-config/SKILL.md` runs inside somebody else's repository, which makes it the one thing
here with no way to prove itself. This is that repository: a synthetic Kotlin/Spring service that
calls four systems and publishes four operations of its own.

**Nothing here is ever compiled.** There is no wrapper, no lockfile and no `src/test`. The skill reads
source; so this is only source. `build.gradle.kts` exists because the skill looks for one to decide it
is in a Spring repo at all.

```
orders-service/
  build.gradle.kts
  openapi.json                    the inbound side — what channels get built from
  src/main/resources/
    application.yml               where every ${…base-url} resolves
    application-local.yml         the profile that points them all at Antipode
  src/main/kotlin/com/example/orders/
    api/OrderController.kt        what the service publishes
    client/DirectoryClient.kt     @FeignClient, url from a property
    client/LedgerGateway.kt       WebClient, path prefix in a companion object
    client/NotifierGateway.kt     RestTemplate, URL built at the call site
    client/CatalogClient.kt       @HttpExchange — no host on it at all
    client/ClientConfig.kt        …the host is here, on the WebClient it is proxied over
  antipode/antipode.json          what the skill should produce
```

Each client is a different way of hiding the same two facts, which is the point: `DirectoryClient`
declares its host on the annotation, `LedgerGateway` takes it from a constructor `@Value` and keeps a
path prefix in a `companion object`, `NotifierGateway` interpolates the whole URL at the call site, and
`CatalogClient` carries only `/api/catalog` — its host is on a `WebClient` in `ClientConfig`, one file
away. A scan that only handles the first of those looks like it works.

## Checking it

```bash
node fixture/check.mjs
```

Runs `antipode/antipode.json` through Antipode's own `normalise` and `validate` and compiles every
expression in it. It does not check *behaviour* — for that, run a server against it:

```bash
ANTIPODE_PORT=8099 \
ANTIPODE_CONFIG_DIR=$(mktemp -d) ANTIPODE_DATA_DIR=$(mktemp -d) \
  node server.mjs   # after copying the fixture config into that config dir
```

The behaviour worth re-checking after any change, because each one was wrong once:

- `GET /api/accounts/{id}/balance` answers `1250.00` as a JSON **number**, not `1250` and not `"1250.00"`.
- A hold of `300.00` moves it to `950.00`; releasing that hold moves it back to exactly `1250.00`.
- The same `Idempotency-Key` twice returns the **first** hold and leaves the balance alone.
- `GET /api/catalog/items?query=grinder` matches "Burr grinder" — mid-string.
- The `cancel-order` channel sends a `DELETE` with **no body**.
