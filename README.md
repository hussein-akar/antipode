# Antipode

![Antipode — Gain Architectural Control](assets/antipode.jpeg)

**The world your service thinks is real.**

Your service calls other systems: a ledger, a customer directory, a stock service, a partner's API.
Antipode plays all of them, on one port, and remembers what happened. Take a payment and the balance
goes down. Ask for the balance and you get the new number. Retry with the same idempotency key and the
money still leaves only once.

It plays the other direction too. Webhooks, Kafka records and RabbitMQ, SQS or SNS messages go into
your service over the real transport, at the press of a button.

You build that world in your browser, or a coding agent writes it for you from your service's code.
There is nothing to program, and nothing to install besides Node or Docker.

![The console: channels that call your service on the left, your service in the middle, the systems it calls on the right](assets/console.jpg)

[Try it](#try-it) · [How it fits together](#how-it-fits-together) · [Use it with your service](#use-it-with-your-service) · [The designer](#the-designer) · [The console](#the-console) · [Brokers and Docker](#brokers-and-docker) · [More](#more)

## Try it

1. **Start Antipode, and the demo service that stands in for yours.** Two terminals:

   ```bash
   docker run --rm -p 8090:8090 --add-host host.docker.internal:host-gateway husseinakar/antipode
   docker run --rm -p 8080:8080 --add-host host.docker.internal:host-gateway \
     -e ANTIPODE_URL=http://host.docker.internal:8090 \
     husseinakar/antipode node examples/demo-service/service.mjs
   ```

   Or from source, with Node 22 or newer:

   ```bash
   git clone https://github.com/hussein-akar/antipode
   cd antipode
   node server.mjs
   node examples/demo-service/service.mjs
   ```

   The demo service is a small `node:http` server in `examples/demo-service`. It answers what the
   example world sends and makes the calls a real service would make, so the picture has a middle.

2. **Load the example world.** Open the designer at <http://localhost:8090/__admin/designer>. Click
   **Template**, then **Presets**. Under **Reference world**, press **Load it** and confirm. Running
   from source? Click **Your service**, set **Base URL** to `http://localhost:8080`, and press **Save**.

3. **Open the console.** Press **Console →** at the top right. Your service, *MyService*, is in the
   middle: today that is the demo service. The channels that call it are on the left. The systems it
   calls are on the right.

4. **Send an order.** Hover the **Order walk** card and press ▶. One order goes into your service, and
   six calls go out to the systems on the right. The counters read **IN 1** and **OUT 6**.

5. **See what changed.** Hover **Reservations** and press its list button, **what it holds**. The hold
   your order just placed is in the table.

Then try these:

- **Make it refuse.** Press the sliders button on **Order walk**, set **stock** to **short**, press
  **Save**, then ▶. Reservations answers **422**: `Insufficient stock on account …`. Nobody wrote that
  answer down. A rule compared the order with the stock and refused it. Set **stock** back to
  **enough** when you are done.
- **Break a system.** Hover **Reservations**, press the power button, and choose **once** and
  **503 Unavailable**. The card turns red. Send another order: it stops at Reservations, and Surcharges
  is never called. The card is green again, because the break was for one call.
- **Undo it all.** **All live** in the top bar clears every break. **Reset to seed**, in a system's
  **what it holds** panel, puts its data back.

## How it fits together

The map has three lanes, and all of it is saved in one file, `antipode.json`.

| Lane | What it is | Add one in the designer with |
|---|---|---|
| **Systems we call**, on the right | The external systems your service talks to. Each one has endpoints, rules and data of its own. | **External service** |
| **Your service**, in the middle | The app you are building. Antipode delivers to its base URL. In the tour, the demo service stands there. | **Your service** |
| **Channels that call us**, on the left | Webhooks, topics and queues that send documents into your service. | **Inbound channel** |

- The **designer** is where you build the world. It saves `antipode.json`.
- The **console** is where you use it: send, watch, break, inspect.
- The **skill** writes a first `antipode.json` for you, from your service's code.

Each system's live data is a small JSON file of its own under `data/`. **Reset to seed** puts it back
to how it started.

## Use it with your service

### 1. Run Antipode from your service's repository

```bash
cd ~/code/your-service
docker run -p 8090:8090 --name antipode \
  -v "$PWD/antipode:/app/config" \
  --add-host host.docker.internal:host-gateway \
  husseinakar/antipode
```

The `antipode/` folder in your repository is now Antipode's config folder. What you save in the
designer lands in `antipode/antipode.json`, and when that file changes, Antipode loads it.

`--add-host` lets the container reach your service on your machine. Docker Desktop has that built in,
and Linux needs the line. On Linux the container runs as user 1000, so the folder must be writable by
that user, or add `--user "$(id -u):$(id -g)"`.

Running from source instead? Point it at the same folder:

```bash
ANTIPODE_CONFIG_DIR="$HOME/code/your-service/antipode" node server.mjs
```

### 2. Generate the world from your code

A coding agent can read your service and write `antipode.json`. The instructions ship with Antipode as
a skill. Install it into your service's repository:

```bash
mkdir -p .claude/skills/antipode-config
curl -s localhost:8090/__admin/skill \
  -o .claude/skills/antipode-config/SKILL.md
```

In Claude Code, run `/antipode-config`. The skill reads:

- your Feign clients, `WebClient` and `RestTemplate` calls, and the `base-url` properties behind them,
  for the systems you call;
- your controllers, listeners and OpenAPI document, for what calls you, and the Avro or Protobuf
  schemas behind the listeners, which it copies into `antipode/schemas/`.

It asks which module is your service, which port Antipode is on, and which of your endpoints should
become channels. Then it writes `antipode/antipode.json` and lists anything it could not work out.

The skill is plain Markdown, so any agent that can read files and run commands can follow it:

| Agent | Save the file as |
|---|---|
| Claude Code | `.claude/skills/antipode-config/SKILL.md`, then run `/antipode-config` |
| Cursor | `.cursor/rules/antipode-config.mdc` |
| Gemini CLI | `GEMINI.md`, or a file that `GEMINI.md` imports |
| Anything that reads `AGENTS.md` | `AGENTS.md`, or a file it points to |

### 3. Check it in the designer

With the folder mounted, the new world is already loaded: refresh the designer. If Antipode runs
somewhere else, use **Template → Import**. Paste the file, press **Load**, look it over, then **Save**.

Walk through it. Open each system, and use **Try it** on the endpoints that matter. Add the rules and
starting data the code could not tell the skill, then **Save**.

You don't have to generate it. You can build the world by hand in the designer, or load
**Starter shop** from **Template → Presets** and reshape it. The demo service in `examples/demo-service`
answers its webhook, if you want the map to move before your own service does.

### 4. Point your service at Antipode

Every system your service calls now has the same address. In a Spring Boot local profile:

```yaml
ledger:
  base-url: http://localhost:8090
directory:
  base-url: http://localhost:8090
```

Antipode tells the systems apart by the path of each call, so they can share one address.

Then tell Antipode where your service is, so channels can reach it. In the designer, click
**Your service** and set **Base URL**: `http://host.docker.internal:8080` from Docker, which is the
default, or `http://localhost:8080` from source. Stop the demo service if it is still on that port.

### 5. Commit the world

Commit `antipode/antipode.json`. A colleague who clones your repository and runs the same command gets
the same world. Add `antipode/history/` to your `.gitignore`: it holds earlier versions of the file.

## The designer

Open <http://localhost:8090/__admin/designer>, or press the gear button in the console.

![The designer, with the Ledger system selected](assets/designer.png)

### A system your service calls

Drag **External service** from the left column onto the right lane, and give it a name. Its **Key**
names its data file, for example `data/ledger.json`.

Press **+ Endpoint**, or double-click the card, to add a call your service makes on it. The endpoint
opens in a drawer with four tabs:

| Tab | What you set there |
|---|---|
| **The answer** | The method and path, such as `GET /api/accounts/{accountId}`. The status and body it answers with, and how slow it is. **Idempotency**, so a retry with the same key gets the first answer back. |
| **Rules** | Special cases, checked in order. The first rule whose conditions all hold answers instead: *no such account* answers 404, *not enough money* answers 422. |
| **Effects** | **What the call changes** in the system's data, such as taking a payment off a balance. **What it sends elsewhere**: a message on a queue or topic, straight away or after a delay. |
| **Try it** | Send the endpoint a request and see its answer. The changes it makes are real. |

![A rule on the Ledger's payment endpoint](assets/designer-rules.png)

In the same panel, **Seed state** is the data the system starts with, and returns to on every reset.
**Collections** turn parts of that data, like accounts or customers, into tables you can browse and
add to in the console.

### A channel that calls your service

Drag **Inbound channel** onto the left lane.

- **The way in**: HTTP, Kafka, RabbitMQ, SQS or SNS, and where the delivery goes.
- **The form the console asks**: the fields you fill in before sending. A field can invent its value
  when you leave it blank, such as a name, an IBAN, an amount or a date. That way a hundred deliveries
  are a hundred different documents.
- **Values worked out per delivery**: what the channel decides for itself instead of asking. A value
  called `customer` is `{{ customer.firstName }}` in every template on the channel, so a document
  about one of the customers your service already holds is a line here rather than a box on the form
  asking somebody to paste a record in. They read the form, the world and each other, in order.
- **The payload**: the document itself. **Preview** shows what would be sent, without sending it.
- **Steps before the delivery**: calls to make first, for a document that needs something your service
  hands out, like an upload URL.

### Your service

Click the card in the middle, or **Your service** in the left column. **Base URL** is where channels
deliver.

No app yet? Run the demo service in `examples/demo-service`. It answers what the **Starter shop** and
**Reference world** presets send and makes the calls a real service would make, so the map moves end
to end. Copy it and change its routes when yours are different.

### Values that depend on the request

Any text box can hold `{{ … }}`, which is filled in when a call arrives:

- `{{ params.accountId }}` is part of the path.
- `{{ body.amount }}` is a field of the request body.
- `{{ state.accounts }}` is this system's own data, and `{{ services.ledger.accounts }}` is another
  system's.

The **Expressions** button beside a field lists everything you can use, with examples. **Run** shows
what an expression gives right now.

### Saving

Nothing is written until you press **Save**. The chip at the top says whether the world
**checks out** or has warnings, and **Discard** drops what you have not saved. The **Template** menu
holds the rest:

| Item | What it does |
|---|---|
| **Presets** | Load a ready-made world, or add one to yours. |
| **Import** | Paste a config, such as one the skill wrote, look at it, then save it. |
| **Export** | Copy this world as JSON. |
| **Files** | Upload documents, like a PDF, for channels to send. |
| **Version history** | Put back an earlier save. |

## The console

Open <http://localhost:8090/>. Every call travels its wire as it happens. Hover a card to see its
buttons.

**A system, on the right**

| Button | What it does |
|---|---|
| List | **What it holds**: the system's data as tables. Add a record, edit the **Raw JSON**, **Reset to seed**, or **Take as seed** to keep the current data as the new starting point. |
| Power | Break it. Choose for how many calls, from **once** to **until I stop**, and how: **503**, **500**, **502**, **504**, **429**, **401** or **404**, or a refusal: **422**, **409** or **400**. |
| Clock | Slow it down by 1 to 30 seconds, for as many calls as you choose. |
| Eye | Take the card off the map. |

Click the card itself to open **the calls we make on it**: each endpoint, how often it was called, its
last answer, and its own power and clock buttons.

**A channel, on the left**

| Button | What it does |
|---|---|
| Sliders | The form: what one delivery carries. A field showing `~ amount` invents its value unless you set one. |
| Loop | How many to send: **Once**, **×10**, **×100**, **×1000**, or any number. The **Seed** repeats a run exactly. |
| ▶ | Send. |
| Eye | Take the card off the map. |

**Custom call** sends any request you type to your service.

In the top bar, **All live** clears every break and slowdown, **Reset counts** zeroes the counters,
**Pause** stops the animation, and **Showing all** finds a card by name or hides what was never called.

The **Response** panel under the map shows the request behind your last click, and its answer.

## Brokers and Docker

### The addresses that change

Your service needs Antipode's address, and Antipode needs your service's address and your brokers'.
When Antipode runs from source, all of them are on `localhost`. In a container they change:

| Address | Antipode in Docker | Antipode in your Compose project |
|---|---|---|
| Antipode, in your service's base URLs | `http://localhost:8090` | `http://antipode:8090` |
| Your service, in **Base URL** | `http://host.docker.internal:8080` ᵈ | `http://your-app:8080` |
| Kafka, in the transport's **brokers** | `host.docker.internal:9092` | `kafka:9092` ᵈ |
| RabbitMQ, in the transport's **url** | `http://host.docker.internal:15672` | `http://rabbitmq:15672` ᵈ |
| SQS or SNS, in the transport's **endpoint** | `http://host.docker.internal:4566` | `http://localstack:4566` ᵈ |

ᵈ is the default.

In the designer, **Base URL** is under **Your service**, and each broker's address is on its transport,
under **Transports** in the left column.

- **A topic or queue that does not exist yet is created on the first send**, on Kafka, SQS and SNS.
  Nothing to run first. A RabbitMQ queue is declared by your service, so start it before sending.
- **RabbitMQ is reached on port 15672**, its management API, not on 5672. Use the
  `rabbitmq:management` image, publish that port, and give the transport a real user. RabbitMQ only
  lets `guest` in from localhost.
- **SQS and SNS** work against real AWS, LocalStack and ElasticMQ. Leave the credentials empty and set
  `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` where Antipode runs. A Protobuf or Avro message
  travels as base64 in the body, with nothing in front of it, which is what a consumer that decodes
  the body and calls `parseFrom` expects. On Kafka the same message carries the registry prefix.
- **Kafka** is spoken directly on port 9092. A single-node broker that advertises `localhost:9092`
  works from inside Docker.
- **Avro, Protobuf and JSON Schema** messages: under **Schemas**, press **Add a file…** and pick your
  service's own `.avsc` or `.proto`, or copy it into `antipode/schemas/`. A `.proto`'s imports go in
  the same folder, an `.avsc` may name a type another `.avsc` there defines, and the `google.protobuf`
  types are built in. Pick the schema on the channel, and point your service's `schema.registry.url`
  at `http://localhost:8090/__registry`.

### In your Docker Compose file

```yaml
services:
  antipode:
    image: husseinakar/antipode:latest
    ports: ['8090:8090']
    volumes:
      - ./antipode:/app/config
    extra_hosts: ['host.docker.internal:host-gateway']
```

The broker defaults already match a Compose project. Keep `extra_hosts` if you start your service from
your IDE, outside Compose.

One trade-off: Antipode's data stops with the project, which with Spring Boot's Compose support means
every restart of your app. A standalone container keeps its data, and
`docker network connect your-project_default antipode` puts it on the project's network as well.

### Folders in the container

| Path | What it holds | Mount it? |
|---|---|---|
| `/app/config` | `antipode.json`, its earlier versions, uploaded files | Yes, to keep your world |
| `/app/data` | Each system's live data | Only to keep data between containers |
| `/app/behaviors` | Behaviour packs | Only if you have one |

## More

### Proxy mode

In the designer, **Server → Mode** can be **proxy**. Each call then goes to the real system at its
**Where the real one is** address instead of being answered, and breaks and slowdowns still apply. Use
it to watch what your service really does, then switch back to **mock**. `ANTIPODE_MODE=proxy` does
the same without changing the file. [The proxy demo](examples/proxy-demo/README.md) has a small real
ledger to try it on.

### Behaviour packs

For the rare answer a config can't give, such as reading a real database or rendering a PDF, an
endpoint can hand the call to a JavaScript module. Keep the module in your service's repository and
mount it at `/app/behaviors/<name>`. The endpoint drawer then offers it under **Backed by code**.

### Automating it

Every console button calls an HTTP endpoint under `/__admin`, and the **Response** panel shows which
one. <http://localhost:8090/__admin> lists them all, so a test suite can load a preset, reset the data
or break a system between tests.

A script or a test suite calls them freely. A page in your browser can change something only if it is
served from this machine, like the console and designer themselves, so a website you happen to have
open cannot.

### Environment variables

| Variable | What it does |
|---|---|
| `ANTIPODE_PORT` | The port. Default `8090` |
| `ANTIPODE_MODE` | `mock` or `proxy`, overriding **Server → Mode** |
| `ANTIPODE_CONFIG_DIR` | The config folder. Default `config/`, which is `/app/config` in Docker |
| `ANTIPODE_DATA_DIR` | Where each system's data is written. Default `data/` |
| `ANTIPODE_BEHAVIOR_DIR` | Where behaviour packs are loaded from. Default `behaviors/` |
| `ANTIPODE_ALLOWED_HOSTS` | Other hostnames the console, designer and admin API answer on, comma-separated, such as a Codespaces URL. `.example.com` allows every name under it. `localhost`, IP addresses, one-word names like `antipode`, and names ending in `.localhost`, `.internal` or `.local` always work |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Credentials for SQS and SNS transports that leave theirs empty |

### What Antipode is not

- It doesn't record and replay traffic, and it has no API for verifying calls. Tests check the data
  the world ended up with.
- It doesn't speak gRPC.
- It is a development and test tool. The designer and console have no login. They answer only on this
  machine's own names, and only pages served from this machine can change the world, but anyone who
  can reach the port directly can. Don't expose Antipode to a network you don't control.

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) has the ground rules: no dependencies, and commit messages that
decide releases. Bug reports are welcome, and the most useful ones include the `antipode.json` that
shows the problem.

## Licence

[Apache License 2.0](LICENSE).
