# Antipode

![Antipode — Gain Architectural Control](https://raw.githubusercontent.com/hussein-akar/antipode/main/assets/antipode.jpeg)

**Gain Architectural Control.** A stateful stand-in for every external system your service calls.

Instead of mocking endpoints in code, Antipode is a stateful simulator on one port — and it remembers
what happened: a hold subtracts from a ledger, and the *next* balance call computes what it says.
Nobody writes the reduced balance down. It plays the systems that call **your** service too: a
document down a channel, a record on a topic, a message on a queue, each over its real transport.

**Nothing about any one product is compiled in.** The service under test, the systems around it, their
endpoints, their seed state, the channels and where each sits on the map are one JSON file — with no
JavaScript in it.

## 1. Quick start

```bash
docker run -p 8090:8090 \
  --name antipode \
  -v "$PWD/antipode:/app/config" \
  --add-host host.docker.internal:host-gateway \
  husseinakar/antipode
```

`--add-host` is how Antipode reaches your app to deliver into it. Docker Desktop provides that name
already and does not mind being told; Linux needs telling.

| | |
|---|---|
| **the console** | <http://localhost:8090/> |
| **the designer** | <http://localhost:8090/__admin/designer> |

### Load a world

It boots empty. `starter` is a shop — a directory that filters, a ledger whose balance really moves,
and a payment endpoint that honours its `Idempotency-Key` and settles on a queue ten seconds later:

```bash
curl -X POST localhost:8090/__admin/config/presets/starter/apply
```

Everything in it but that settle is HTTP, so it is worth loading before a broker is anywhere near
this. `reference` is the harder one.

## 2. Volumes

Three directories are yours. Mount none of them and it writes all three inside the container — a fine
way to look around, a poor way to keep anything.

| path | what it is | |
|---|---|---|
| `/app/config` | the world | mount it and your config is a file in your repository, versioned with the service it stands in for |
| `/app/data` | live state | sown from each service's seed; safe to delete |
| `/app/behaviors` | behaviour packs | the escape hatch, for answers no config should hold |

**On Linux**, the container runs as **uid 1000** and a bind mount keeps the host's ownership — so a
`config/` the designer saves into has to be writable by that uid, or run the container as yourself
with `--user "$(id -u):$(id -g)"`.

## 3. Your own config

Nobody writes the JSON by hand. Two ways, and both write the same document.

### Option A (recommended) — have an agent read it out of your service

**This is the one to start with.** The container carries a skill that writes the document from your
service's own source: the Feign / `WebClient` call sites and the `${…base-url}` each resolves
against for the systems you call, and your OpenAPI document for the channels that call you. It is
already written down; nobody should be typing it a second time.

```bash
cd ~/code/your-service
mkdir -p .claude/skills/antipode-config
curl -s localhost:8090/__admin/skill -o .claude/skills/antipode-config/SKILL.md
```

Then invoke `/antipode-config` in that repository. It asks three things — which module is the service
under test, which port Antipode is on, and which of your published operations become inbound channels
— and writes a file for you to read and commit. Loading it into a running instance is a separate act,
and deliberately not its job.

**The path above is the only Claude-specific thing about it.** The file itself is plain Markdown —
a procedure, tables of what to grep for, and `curl` calls against this container. It names no
vendor, no tool call and no SDK, so any coding agent that can read a file, search a repository and
run a shell command can follow it. Save it where yours looks: `GEMINI.md` (or a file it `@`-imports)
for Gemini CLI, `.cursor/rules/antipode-config.mdc` for Cursor, `AGENTS.md` for anything that reads
one — or any path at all, and tell it *follow `antipode-config.md` in this repository*.

### Option B — the designer

<http://localhost:8090/__admin/designer>. Drag the map together: the systems, their endpoints, the
state each starts with, the channels that call you. It saves into the `config/` you mounted. This is
also where you *edit* what Option A generated, which is the usual order.

## 4. Networking

Four addresses, two in each direction. **They are the only thing that changes** between the quick
start above and running Antipode inside your own compose project:

| | standalone container | inside your compose project |
|---|---|---|
| your app's base URLs for the systems Antipode plays | `http://localhost:8090` | `http://antipode:8090` |
| `core.baseUrl` — where channels deliver into your app | `http://host.docker.internal:8080` ᵈ | `http://your-app:8080` |
| a `kafka` transport's `brokers` | `host.docker.internal:9092` | `kafka:9092` ᵈ |
| an `amqp` transport's `url` | `http://host.docker.internal:15672` | `http://rabbitmq:15672` ᵈ |
| an `sqs` or `sns` transport's `endpoint` | `http://host.docker.internal:4566` | `http://localstack:4566` ᵈ |

ᵈ the built-in default, so a config that agrees with it says nothing at all.

### Brokers

**RabbitMQ — port 15672, not the 5672 your app is bound to.** Antipode publishes over the HTTP
management API with `fetch` and opens no AMQP connection, which is what keeps this half of a flow free
of a dependency. Enable the management plugin (the `rabbitmq:management` image has it), publish that
port, and give the transport the user your own compose creates — the built-in `guest`/`guest` is a
user RabbitMQ admits only from loopback, which a published port is not.

**SQS and SNS — wherever they are, over HTTP.** Neither has any other kind of API, so the client is a
`fetch` this container signs itself: no SDK, and the same bytes against real AWS, LocalStack or
ElasticMQ. Point the transport's `endpoint` at whichever is standing in, or leave it empty for the real
thing and let `region` decide the host. Leave the credentials blank and export `AWS_ACCESS_KEY_ID` /
`AWS_SECRET_ACCESS_KEY` into the container instead — the config is the file the team commits.

**Kafka — port 9092, spoken directly.** The wire protocol, so there is nothing to expose over HTTP and
no REST proxy to run. A single-node broker advertising `PLAINTEXT://localhost:9092` is reachable from
inside a container as it stands: Antipode produces on the connection it opened and never follows the
leader out of the metadata response, so it is never handed that address to dial.

### Joining your project's network

Staying out of your compose *file* does not mean staying off its network. One command, on the
container you already have:

```bash
docker network connect your-project_default antipode
```

Compose registers every service under its plain name there, so `kafka:9092` and
`http://rabbitmq:15672` — the built-in defaults — resolve from inside Antipode, and an `s3`
transport's `connect` can name the object store's service instead of a published port. Those rows of
the table flip to the right-hand column. The other two do not: your app is still where it was.

It is additive. The container keeps the network it started on, so the published 8090 and
`host.docker.internal` both go on working, and `--add-host` is still doing its job.

This is convenience rather than repair — a published broker port works without it — and what it buys
is that the defaults become correct, so the config names nothing. Two things to know: the network is
named after the compose project, which is its directory unless `COMPOSE_PROJECT_NAME` says otherwise,
and `docker compose down` will end on `Network your-project_default  Resource is still in use`. Its
own containers stop and are removed regardless; the network survives, and the next `up` reuses it.

### Inside your compose project

The right-hand column above is what the defaults already assume, so a config naming a transport needs
telling nothing:

```yaml
  antipode:
    image: 'husseinakar/antipode:latest'
    ports: ['8090:8090']
    volumes:
      - './antipode:/app/config'                  # your world, versioned with the service
      # - './antipode-pack:/app/behaviors/mine'   # a behaviour pack, if your repository ships one
    extra_hosts: ['host.docker.internal:host-gateway']
```

`extra_hosts` earns its place there too, for the common case of an app you start yourself rather than
from that compose file — it is still on the host.

What you give up is a lifetime. Antipode is stateful, which is the whole argument for it over canned
stubs, and in someone else's compose project the world goes down when the project does — which under
Spring Boot's docker-compose support is every restart of the app.

## Everything else

The config format, the expression language, channels, seeds, idempotency, fault injection, the admin
API and the skill in full:

**<https://github.com/hussein-akar/antipode>**

**Tags** — `latest` follows the default branch. `1.2.3` and `1.2` are published when a push to it
carries a commit that asks for a release. Built for `linux/amd64` and `linux/arm64`.

**Licence** — [Apache License 2.0](https://github.com/hussein-akar/antipode/blob/main/LICENSE).
