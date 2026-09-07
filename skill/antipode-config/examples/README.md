# Nine configs that already work

Every file here is lifted verbatim out of a world that runs — the `reference` preset — rather than
written to illustrate a point. That matters more than it sounds: config that has never been loaded
reads fine and fails in ways this document would then be teaching. If something here looks wrong,
load it and find out; it answered when it was taken.

They are **excerpts**, so each one is a fragment of the whole document — a `services[]` entry, or a
`channels[]` entry with the `transports[]` it needs. Drop one into the right array rather than saving
it as a config.

For the whole world in one piece, ask a running Antipode for it:

```bash
curl -s localhost:8090/__admin/config/presets/reference | jq .
curl -X POST localhost:8090/__admin/config/presets/reference/apply   # and then click around
```

| file | reach for it when |
|---|---|
| `stateful-service.json` | a system holds state and the next call has to agree with the last one |
| `answer-now-publish-later.json` | the real system answers immediately and the consequence arrives later |
| `service-with-collections.json` | somebody needs to see and edit a system's world in the console |
| `channel-presigned-upload.json` | a delivery carries something the service itself minted |
| `channel-drawn-from-state.json` | a delivery has to name somebody who genuinely exists |
| `channel-on-a-schema.json` | the consumer does not read JSON — Avro or Protobuf behind a registry id |
| `channel-on-a-queue.json` | the listener is on SQS, and the order two messages arrive in matters |
| `channel-fans-out.json` | the app publishes to an SNS topic, or subscribes to one |
| `channel-carries-a-file.json` | a delivery has to carry an actual file, not a description of one |

---

## `stateful-service.json` — a hold, checked and remembered

The Holds service places holds against balances that live in *another* service, and refuses when
the money is not there. The whole of it is config.

What to take from it:

- **`rules` are tried in order and the first match answers.** They are the refusals; `respond` is the
  happy path underneath. Writing the refusal as an `if` inside `respond` is the common mistake and
  costs you the readable list.
- **`when` is an array and every entry must hold.** That is an `and`; there is no `or` key, so an
  `or` goes inside one expression with `||`.
- **A rule reads across services** — `services.balances.accounts[body.accountId].balance` — which is
  what makes "available is balance minus held, and held is over here" expressible without code.
- **`idempotency` is a whole object, not a boolean**: `{ header, store, replayStatus, countAttempts }`.
  `store` names a key in this service's own state where the replies are kept, so a retried call gets
  the first answer back rather than placing a second hold. `countAttempts` is what lets a test assert
  the client actually retried.
- **Money never touches a float.** `cents()` in, `amount()` out, `addAmount()`/`subtractAmount()` for
  the arithmetic — inside a `set`, with the balance named on both sides — and `decimal()` when it has
  to reach the caller as a JSON number with its scale intact.
  `1250.00` and `1250` are different values to a listener parsing into a scale-sensitive decimal.

## `answer-now-publish-later.json` — 202 now, the event afterwards

The Fees service accepts a charge and answers `202` immediately, then publishes `CHARGED` some seconds later.
Real systems do this constantly and it is the shape that catches services out, because the code under
test has to cope with the answer arriving before the event.

What to take from it:

- **`emit` inside `respond`** sends down a transport after the response has gone.
- **`afterMs` on a mutation** delays the state change itself, so a balance that "settles later" really
  does read the old value until it does not. Both are how you get a race the service must survive.
- The response and the later event are written next to each other, which is the only way to keep them
  agreeing about the id they share.

## `service-with-collections.json` — a world somebody can edit

Directory filters a roster of people, and refuses to invent one it has never heard of.

What to take from it:

- **`collections` are the console's view of a service's state** — a table, and a form to add a row.
  `at` is the path into the state, `shape` is `map` or `list`, `id` names the identifying field.
- **`columns` is a display choice**, a subset of `fields` in the order you want them; omitting it
  shows the first five, which is why this one names all six it wants — `fields` has seven. `fields`
  is what the add-form asks for, and a collection without them has no form and earns a validation
  warning.
- **`readOnly: true`** is the honest alternative when a collection is only ever looked at.
- Seed records are hand-written literals on purpose. Fixed ids survive `POST /__admin/reset`, so an id
  pasted into a curl still resolves after the world is reset — which is worth more than ids that look
  freshly minted. Generate them once with a real UUID generator; do not type `0000-4000-8000` by hand,
  because it reads as fake to everyone who sees it afterwards.

## `channel-presigned-upload.json` — a delivery that has to ask first

An agent upload carries a storage key the **service** minted, so no template over the sender's answers
can produce one. `steps` runs the calls that get it.

What to take from it:

- **`request.steps[]`** runs before the delivery, in order; each answer binds under its `as`, so the
  body reads `{{ slot.body.storageKey }}`. A step's answer is `{{ x.status }}`, `{{ x.ok }}` and
  `{{ x.body }}` — parsed when the answer is JSON, the raw text when it is not.
- **A failing step ends the delivery** and names itself, instead of sending a document built on an
  answer that never came. A dry run describes the steps and runs none of them, because they act.
- **`via` names a transport to *connect to*, not to send down** — the one thing an `s3` transport is
  for, and the reason this example carries its `transports[]` entry with it. A presigned URL is signed
  for the endpoint the service knows (`localhost:9000` for a service on the host), which is not an
  address Antipode can resolve from inside Docker, and the host header is part of the signature so
  rewriting it breaks it. `via` connects to the transport's `connect` while sending the signed `Host`.
- **Do not give the minted value a field.** The storage key is the service's to choose; a field for it
  is a blank that fails every time it is left alone. Fields are for what the *sender* decides.

## `channel-drawn-from-state.json` — a delivery that names somebody real

The ops feed announces account operations. A message naming an account nobody has heard of dead-ends
on the service's first lookup, so this one draws its account out of a service's actual state.

What to take from it:

- **`services` is in scope in a channel body, read-only** — `services.accounts.customers` is the world
  as it stands right now, so a delivery can agree with it.
- **`$let` binds in order**, each name available to the next, which is how a customer is chosen and
  *then* an account of that customer. Nesting the whole lookup five times instead is the alternative.
- **`$map` with `$as`** avoids the trap underneath it: `filter(…, it.x)` binds `it` per element, so a
  filter inside a filter shadows the outer one and silently matches nothing. Naming the outer loop
  with `$as` is how the inner one stays reachable.
- **Do not name a `$let` binding after a function.** A binding called `amount` shadows `amount()`, and
  the next line that calls it dies with `amount is not a function`.
- **`i` is in scope per delivery.** Walking a list by `i % len(list)` gives a run of five deliveries
  five *different* records; `pick()` gives five draws, which collide about as often as you would
  expect and produce duplicates the service is right to refuse.

## `channel-on-a-schema.json` — a message the consumer can actually read

Every example above puts a JSON document on the wire. This one puts Avro on it, framed the way a
Confluent deserializer expects: five bytes in front of the body — a zero, then a schema **id** —
which the consumer resolves against its own registry. Bytes stamped with an id nobody can look
up fail at the deserializer, with a message about the registry rather than about the message, so
the world that sends them has to serve one too.

What to take from it:

- **A schema is a fourth kind of thing**, beside transports, services and channels, because it is
  named from several places and written down once. The destination then names it:
  `format: avro, schema: consignment`.
- **`framing` is a separate axis and is usually left out.** `avro` and `json-schema` both imply
  `confluent`. The one worth knowing is `avro-single-object`, which carries the schema's own
  fingerprint instead of an id and so needs no registry running at all.
- **`definition` inline, or `file` out of `config/schemas/` — never both.** This one is inline
  because it is small and because a preset is a single JSON document that cannot carry a second file,
  the same constraint `channel-carries-a-file.json` runs into. A `.proto` of four hundred lines is
  the other case, and then the file has to be put there separately.
- **The `registry` transport is an address, not a destination.** Nothing publishes down it; it is
  where the URL the app needs — its `schema.registry.url` — is written down beside the world it
  belongs to. Leave it out and the bytes are still right, which is why its absence is a warning and
  not an error: what is missing is something this server cannot tell the app.
- **`subject` is a name for humans.** A deserializer resolves by id and never asks about a subject.
- **The schema is what refuses, and it refuses rather than guesses.** An enum symbol spelled any other
  way, a decimal with a third place at scale 2, a field left out with no default — each is an error
  naming the field, before anything is sent. That is why this channel's selects offer exactly the
  symbols the schema declares, and why its amount goes through `amount(cents(…))` rather than a float.
- **Blank in the carrier reference sends `null`**, the other branch of the union, which is not the
  same as an empty string.
- **Rehearse it without a broker**: `POST /__admin/channels/queue-dispatch` with
  `{"count": 3, "dryRun": true}` renders, encodes and reports the format, the framing, the id and the
  byte count per delivery — and names the field in `problems` when one will not encode.

## `channel-on-a-queue.json` — a queue that keeps its order

The notice queue puts order lifecycle notices on **SQS**, on a `.fifo` queue, grouped by the order
they are about. Everything above goes down a topic, an exchange or a URL; this is the third wire, and
the only one where what the queue does with two messages depends on a field of the config.

What to take from it:

- **`kind: "sqs"`, and `target` is a queue *name*.** The account it lives in is on the transport
  (`accountId`, `region`, `endpoint`), so moving the world from LocalStack to a real account is one
  object's settings and not an edit to every channel. A `target` that is already a full queue URL is
  taken as one.
- **`destination.key` is the `MessageGroupId` on a `.fifo` queue** — the same field a topic uses for
  its record key, because both answer "which stream does this belong to". Here it is the order
  reference: blank invents one per delivery, so a run of six is six groups nothing orders against
  each other, and pinning it makes the six one ordered stream. That is the demonstration, and it is
  two sends.
- **`key` renders against the *delivery's* scope, not the body's.** `values`, `i`, `services` and the
  functions are in it; a `$let` binding is not, because that lives inside the body render. Key on
  `values.something` — every keyed channel in this world does, and a `{{ }}` naming a `$let` here
  quietly renders to nothing and groups everything under one fallback.
- **Nothing declares a deduplication id and nothing should.** The server mints one per message,
  which is what makes `{"count": 6}` mean six: SQS drops a repeat inside five minutes and reports
  every drop as a success, so a shared id would be one delivery and five that never happened.
- **The credentials are blank on purpose.** This document is the one the team commits;
  `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` are read from the server's environment instead, and
  `validate` warns when a secret is written in. A local stand-in takes anything.
- **`headers` become message attributes** — `__TypeId__` here, the same hint a Kafka record carries.

## `channel-fans-out.json` — one publish, every subscriber

Order events go out on **SNS**. It is the AWS shape of what a Kafka topic does, and it is the same
config as the queue beside it with three fields changed — which is exactly why it is worth reading
next to `channel-on-a-queue.json` rather than instead of it.

What to take from it:

- **`kind: "sns"`, and `target` is a topic *name*.** The ARN is assembled from the transport's
  `region` and `accountId`; a full `arn:aws:sns:…` is taken as one. An ARN names its own region and
  that name wins over the transport's, because publishing an `eu-west-1` topic at the `us-east-1`
  endpoint is a `NotFound` about a topic that plainly exists.
- **`headers` become message attributes, and on SNS that is not decoration.** A subscription's filter
  policy matches on them, so `__TypeId__` here decides which subscribers see the message at all.
  Templating it off a field — `"{{ values.type }}"` — is what makes one channel exercise every branch
  of a filter policy.
- **There is no `protocol` field.** SQS grew a JSON API and SNS never did, so the choice would have
  one option. The transport carries `subject` instead, which only an email subscription shows.
- **`published: true` does not mean anything was subscribed.** SNS accepts a publish to a topic with
  no subscriptions and answers with a message id. That is the service working as designed and the
  commonest reason a delivery "went" and nothing happened — `lib/amqp.mjs` can report `routed`
  because an exchange knows; there is no equivalent answer here.
- **Pick the kind from what the app is bound to.** A queue *fed* by a topic is still an `sqs` channel:
  what the listener reads is the queue, and publishing to the topic instead only arrives if a real
  subscription carries it. Use `sns` when the app is the subscriber, or when the fan-out is the thing
  under test.

---

## `channel-carries-a-file.json` — a delivery that carries a document

Everything else here sends JSON. This one sends a multipart request whose second part *is* a PDF,
taken out of the asset store by name.

It is the one example with a prerequisite, and that is the first thing to take from it:

- **`asset` names a file; it does not contain one.** The bytes live in `config/assets/`, and a preset
  is a single JSON document that cannot carry them — which is why this channel ships pointing at an
  `order.pdf` that is not there yet. Add one under that name (drop it on the console's **Files** box,
  or `curl -T order.pdf localhost:8090/__admin/assets/order.pdf`) and it sends. Leave it and the
  delivery **fails naming the file it wanted**, rather than sending a part containing `null` — which
  is the behaviour you want the first time a template gets a filename wrong.
- **Or hand the bytes to one run and keep nothing:** `files` beside the answers, a name to base64.
  It is an overlay for the length of that request — consulted before the store, never written to it —
  and the result says so, because the seed that replays a run's answers does not cover its files.
- **`asset` and `filename` are different questions.** `asset` is which bytes leave the store;
  `filename` is what the receiving app is told the document is called. Here they happen to be the
  same answer, and a channel that renames a scan on the way out is why they are two keys.
- **The name is a template**, which is what makes `count=200` worth sending: `invent: oneOf` over the
  field's own options draws a different document per delivery, reproducibly from the run's seed. Two
  hundred deliveries of one empty PDF exercise nothing the first one did not.
- **No `transports[]` entry.** Unlike `channel-presigned-upload.json`, this one sends over plain HTTP
  and connects to nothing, so it is a `channels[]` entry on its own.

For a file that has to travel *inside* a JSON payload rather than beside it as a part —
`{ "filename": …, "contentBase64": … }` on a Kafka record, say — the part is no use and
`{{ assetBase64('order.pdf') }}` is the way in. Same store, same failure when it is missing.
