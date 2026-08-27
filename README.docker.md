# Antipode

![Antipode — Gain Architectural Control](https://raw.githubusercontent.com/hussein-akar/antipode/main/assets/antipode.jpeg)

**Gain Architectural Control.** The world your service thinks is real.

A stateful stand-in for every external system your service calls — on one port, and *remembering what
happened*. It also plays the systems that call **it**: a document down a channel, a record on a
topic, a message on a queue, each over its real transport.

**Nothing about any one product is compiled in.** The service under test, the systems around it,
their endpoints, their seed state, the channels and where each sits on the map are one JSON file.
A hold subtracts from a ledger and the *next* balance call computes what it says — nobody writes the
reduced balance down.

## Run it

```bash
docker run -p 8090:8090 -v "$PWD/antipode:/app/config" husseinakar/antipode
```

- **the console** — <http://localhost:8090/>
- **the designer** — <http://localhost:8090/__admin/designer>

It boots empty. Load a world to look at:

```bash
curl -X POST localhost:8090/__admin/config/presets/starter/apply
```

`starter` is a shop: a directory that filters, a ledger whose balance really moves, a payment
endpoint that honours its `Idempotency-Key`, and a webhook that fires ten seconds later — with not a
line of JavaScript in it. `reference` is the harder one.

## In your compose

A `kafka` or `amqp` transport names the broker your *service under test* already runs, so Antipode
belongs in your compose project rather than one of its own:

```yaml
  antipode:
    image: 'husseinakar/antipode:latest'
    ports: ['8090:8090']
    volumes:
      - './antipode:/app/config'                  # your world, versioned with the service
      # - './antipode-pack:/app/behaviors/mine'   # a behaviour pack, if your repository ships one
    extra_hosts: ['host.docker.internal:host-gateway']
```

On your network `kafka:9092` and `http://rabbitmq:15672` resolve to the brokers you already have,
which is what the defaults assume — a config naming a transport needs telling nothing. `extra_hosts`
because `core.baseUrl` defaults to `http://host.docker.internal:8080`, the app on the host.

**Or on its own**, if every transport in your world is HTTP: `docker run` it and point your base URLs
at `localhost:8090`. You lose service names — a `kafka` transport has to name a host-published port,
and your broker has to advertise an address a container can reach — and you gain a world that is not
torn down with your compose project every time the app restarts.

## What to mount

| | |
|---|---|
| `/app/config` | the world — mount it and your config is a file in your repository |
| `/app/data` | live state, sown from each service's seed; safe to delete |
| `/app/behaviors` | behaviour packs, for the sharp end a config cannot reach |

With nothing mounted it writes all three inside the container and boots to an empty map — a fine way
to look around, a poor way to keep anything.

The container runs as **uid 1000**. On Linux a bind mount keeps the host's ownership, so a `config/`
the designer saves into has to be writable by that uid — or run it as yourself with
`--user "$(id -u):$(id -g)"`.

## Tags

`latest` follows the default branch. `1.2.3` and `1.2` are published when a push to it carries a
commit that asks for a release — see the repository's README, *Releases*. Built for `linux/amd64`
and `linux/arm64`.

## Everything else

The full documentation — the config format, the expression language, channels, seeds, idempotency,
fault injection, the admin API, and the Claude Code skill that writes a config by reading your
service's source — is in the repository:

**<https://github.com/hussein-akar/antipode>**

## Licence

[Apache License 2.0](https://github.com/hussein-akar/antipode/blob/main/LICENSE).
