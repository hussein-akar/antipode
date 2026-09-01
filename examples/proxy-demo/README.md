# Proxy demo — one ledger, two worlds

`server.mode` decides what Antipode does with a call it has matched. In `mock` it answers from the
world it holds; in `proxy` it sends the call on to the real system named by that service's `uri` and
hands back what came out. This directory is the *real system*, so the second half of that sentence
has something to point at.

Everything else in this repository is a config. This is the one thing that is not, and it is here
because a pass-through is a claim about somebody else's process — the only honest way to show one is
to have somebody else's process.

## Run it

Two terminals, no install step in either.

```bash
node examples/proxy-demo/ledger.mjs      # the real ledger, on :8085
node server.mjs                          # Antipode, on :8090
```

Then load the world that points at it:

```bash
curl -X POST localhost:8090/__admin/config/presets/proxy/apply
```

It loads in **mock** mode, which is the interesting way round: you see the world Antipode holds
before you see it get out of the way.

```bash
curl localhost:8090/api/accounts/acc-1
# {"accountId":"acc-1","balance":"100.00","source":"MOCK"}
```

Now open <http://localhost:8090/__admin/designer>, click **Server**, and set the mode to `proxy`.
Same URL, same shape, different world:

```bash
curl localhost:8090/api/accounts/acc-1
# {"accountId":"acc-1","balance":"500.00","source":"REAL"}
```

`source` is the whole trick. The two systems answer the same four cases in the same shapes and
disagree about every number in them, so nothing on a terminal is ever ambiguous about which one
replied.

**Running the image instead of the source?** `localhost:8085` inside a container is the container.
The preset already says `http://host.docker.internal:8085`, which is the address the run command's
`--add-host` provides — see *The four addresses* in the main README. Against `node server.mjs` on
your own machine, change `services[ledger].uri` to `http://localhost:8085`.

The three channels need the same treatment, and for a reason worth knowing: they are aimed at
**Antipode itself**, not at your app. That is deliberate — a call has to come through this server for
the mode to mean anything — but a channel URL is written in full, and nothing in the expression scope
names the address this server answers on. So they say `http://host.docker.internal:8090`, and on the
host they want `http://localhost:8090`. Change them in the designer, or rewrite the two fields that
hold an address:

```bash
curl -s localhost:8090/__admin/config > /tmp/w.json
python3 - <<'EOF'
import json
w = json.load(open('/tmp/w.json'))
host = lambda u: u.replace('host.docker.internal', 'localhost')
for service in w['services']:
    service['uri'] = host(service['uri'])
for channel in w['channels']:
    channel['request']['url'] = host(channel['request']['url'])
    for step in channel['request'].get('steps', []):
        step['url'] = host(step['url'])
json.dump(w, open('/tmp/w.json', 'w'))
EOF
curl -X PUT localhost:8090/__admin/config -H 'Content-Type: application/json' -d @/tmp/w.json
```

Named fields rather than a `sed` over the whole document, and the difference is not fussiness: a
config carries prose as well as addresses — hints, notes, descriptions — and a blind text replace
edits those too. The version of this that ran `sed` over `/__admin/config` quietly rewrote a hint
telling somebody which `curl` to type.

The port is the one the preset also writes to `server.port`, so if you move that, move these too.

## What to try

| | mock | proxy |
|---|---|---|
| `GET /api/accounts/acc-1` | `100.00` · MOCK | `500.00` · REAL |
| `GET /api/accounts/acc-404` | 404 · MOCK | 404 · REAL |
| `POST /api/payments` 30.00 | `70.00` · MOCK | `470.00` · REAL |
| `POST /api/payments` 9999 on `acc-2` | 409 insufficient · MOCK | 409 insufficient · REAL |

Afterwards, `GET /__admin/state/ledger` still shows the mock world exactly as the mock run left it.
Proxy mode does not empty a service's state, it stops consulting it — so switching back restores the
world you had. (What it cannot restore is the app's memory of ids the *real* ledger minted, which is
why flipping back mid-flow is not clean. `POST /__admin/reset` is the honest end of a session.)

### Break the real one

Fault rules sit above the handler, so every one of them means what it always meant — the difference
is only what is behind it. In proxy mode that is a real system:

```bash
# never dialled: the rule short-circuits before the forward
curl -X POST localhost:8090/__admin/faults -H 'Content-Type: application/json' \
  -d '{"service":"ledger","path":"/api/payments","status":503,"times":2}'

# dialled, and late: the delay is here, the answer is real
curl -X POST localhost:8090/__admin/faults -H 'Content-Type: application/json' \
  -d '{"service":"ledger","path":"/api/accounts","delayMs":8000,"times":1}'
```

`GET /__admin/requests` tells the two apart. A forwarded row carries `origin: "upstream"`, the
address it went to, and `upstream.tookMs` beside the total — so a slow call says whether the real
system was slow or Antipode was holding it. A row the rule answered outright says `origin: "model"`,
because nothing was dialled.

### The retry question, against something real

The preset's **Retry under one key** channel pays once as a `request.step` and then retries under the
same `Idempotency-Key`. One click, and the two attempts sit next to each other in the log:

```bash
curl -X POST localhost:8090/__admin/channels/retry -H 'Content-Type: application/json' -d '{}'
```

The ledger answers `201` to the first and `200 … "replayed": true` to the second, and the balance
moves once. That is the case the whole project is shaped around — *was the retry recognised, or did
we just do it again* — and here it is being asked of a system Antipode is not simulating.

The key is a field rather than `{{ uuid() }}` written twice, and that is not a detail: called twice
it is two different keys, the ledger is right to charge twice, and the channel demonstrates the
opposite of what it is for.

## The ledger itself

Two accounts (`acc-1` at 500.00, `acc-2` at 250.00), an idempotency table, ~90 lines of `node:http`
and nothing else.

| | |
|---|---|
| `GET /api/accounts/{id}` | the balance, or a 404 |
| `POST /api/payments` | `{"accountId":"acc-1","amount":"30.00"}` — 201, or 409 on insufficient funds |

It honours `Idempotency-Key`, takes an amount as either `"30.00"` or `30.00`, and answers `400` for
anything that is neither. Restarting it is the reset; there is no store on purpose, because the point
of this file is that the world here is *not* the one in `data/`, and a file on disk would only invite
somebody to go looking for it in the wrong place.

`LEDGER_PORT` moves it if 8085 is taken. Change `services[ledger].uri` to match.
