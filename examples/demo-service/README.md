# Demo service — something real in the middle

Antipode plays the systems around your service and the channels that call it. It does not play your
service: the card in the middle of the map is the one thing on it that is real. With nothing standing
there, a delivery has nowhere to land and no call ever comes out. This directory is the something.

It is a small `node:http` server, no dependencies, and it is deliberately *not* part of Antipode. A
service that is really a mock demonstrates a shape no real service has. This one has the shape yours
has: it answers what the presets send, and it makes the calls a real service would make, against
Antipode, by URL. Copy it, change the routes, and it is a first draft of the real thing.

## Run it

Two terminals, no install step in either.

```bash
node examples/demo-service/service.mjs   # your service, on :8080
node server.mjs                          # Antipode, on :8090
```

Load **Reference world** or **Starter shop** from **Template → Presets** in the designer. Both aim
their channels at `{{ core.baseUrl }}`, which the presets set to `http://host.docker.internal:8080`,
the address a container reaches your machine by. Running Antipode from source, click **Your
service**, set **Base URL** to `http://localhost:8080`, and **Save**.

**Running the image instead of the source?** The examples are in it, so the same image runs this:

```bash
docker run --rm -p 8080:8080 --add-host host.docker.internal:host-gateway \
  -e ANTIPODE_URL=http://host.docker.internal:8090 \
  husseinakar/antipode node examples/demo-service/service.mjs
```

`ANTIPODE_URL` is where this finds Antipode, `http://localhost:8090` unless told otherwise.
`SERVICE_PORT` moves it off 8080; change **Base URL** to match.

## What it answers

| | |
|---|---|
| `POST /api/orders` | Reference world. Finds the buyer in Directory, reads their accounts and restrictions, asks Stock what they hold, places a hold with Reservations, queues a surcharge. Six calls out, one answer back. |
| `POST /api/dispatch` | Reference world. Pays the consignee through Stock's movements, then releases the hold. |
| `POST /api/webhooks/orders` | Starter shop. Finds the customer in Directory, reserves the item in Inventory, takes the payment in Ledger. |
| `POST /api/files/upload-url` and `PUT /api/files/{key}` | The reference world's agent upload: a slot to put the scan in, and the key to register it under. The slot is on this service, the one place a demo can be sure exists. The preset's scan step dials the `objectstore` transport instead, the presigned-PUT case; clear that step's **via** to upload here, or run an object store at the transport's address. |
| anything else under `/api` | Accepted with a `202`, and nothing else happens. That is what an intake nobody has written yet says. |

The three flows honour `Idempotency-Key`: the same key again is answered from memory, with
`replayed: true`, and nothing downstream is called twice. Restarting is the reset.

A system that refuses ends the flow there, and the refusal comes back as it was said. Set **stock**
to **short** on the **Order walk** card and Reservations answers `422 Insufficient stock on account …`;
the order comes back `422` with the same sentence, and Surcharges is never called. Break Reservations
with the power button and the order comes back `503`. A system that cannot be reached at all is a
`502`. None of that is Antipode being clever: it is what a service that does not catch a downstream
rejection does, and it is the honest default for a demonstration, because the refusal shows on the
card that refused.
