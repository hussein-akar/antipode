/**
 * The world, as a file: `config/antipode.json`.
 *
 * Everything this server plays used to be source code — six modules under `services/`, a hardcoded
 * lane of channels in the console, one product's endpoints written into both. That is a fine shape
 * for one product and a dead end for every other: standing this up for a second service meant
 * editing JavaScript in five places and hoping the console's copy of the topology agreed with the
 * server's.
 *
 * So the topology moved here. A config names the **core** (the service under test), the **services**
 * it calls (each with its endpoints and its seed state), the **channels** that call it (each with a
 * transport), the **transports** themselves, and where every one of those sits on the map. The
 * server builds its router from it, the console draws its map from it, and the designer
 * (`/__admin/designer`) edits it — one document, three readers, no second copy to drift.
 *
 * Two rules carried over from `lib/store.mjs`, because they are what make this pleasant to live in:
 *
 * 1. **Hand-editable while it runs.** The file's mtime is checked on read and a newer file is
 *    re-read, so `vim config/antipode.json` takes effect on the next request — same as the state
 *    files next to it.
 * 2. **Nothing is lost by saving.** Every write keeps the previous document under
 *    `config/history/`, so a designer session that mangled the map is one file copy from the way it
 *    was. The last 20 are kept.
 *
 * `normalise` is the important function here. It is what lets the rest of the codebase — and every
 * line of the designer — assume a field is present: a config a human typed half of comes back with
 * ids minted, layouts placed, defaults filled and keys deduplicated, and *that* is what is written
 * back to disk. There is exactly one shape downstream, and it is this one.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { generatorFor, handlerFor, packFiles } from './behaviors.mjs';
import { seedGaps } from './collections.mjs';
import { inventorNames, inventors } from './invent.mjs';
import { assetNames, contentTypeFor, namedInExpressions } from './assets.mjs';
import { standardFunctions } from './functions.mjs';
import { DATABASE_ENGINES, SSL_MODES, connectionUrl, defaultPort, knownEngine } from './database.mjs';
import { sources } from './expr.mjs';
import { landingOf } from './wiring.mjs';
import { FORMATS, FRAMINGS, KEY_FORMATS, framingOf, schemaKindFor } from './serde.mjs';
import { SCHEMA_KINDS, schemaProblem, schemaWarning } from './schemas.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

export const configDir = process.env.ANTIPODE_CONFIG_DIR || join(root, 'config');
export const configFile = process.env.ANTIPODE_CONFIG || join(configDir, 'antipode.json');
export const presetDir = join(root, 'presets');
const historyDir = join(configDir, 'history');
const HISTORY_KEPT = 20;

export const CONFIG_VERSION = 1;

/**
 * What this instance does with a call it has matched.
 *
 * `mock` answers it from the world — rules, state, collections, every bit of what this server is
 * for. `proxy` sends it to the real system named by the matched service's `uri` and hands back what
 * that system said. The switch is one setting for the whole instance rather than one per service,
 * and that is deliberate: `scopeFor` in lib/engine.mjs gives every endpoint a handle onto every
 * *other* service's store, so a world where half the systems are real and half are modelled has
 * expressions reading files that nothing is writing — and they do not fail, they fall through a
 * `??` and invent something plausible. One switch makes that combination unreachable.
 *
 * Per-service exceptions are worth having later. They need a validator that reads the expressions
 * and refuses the entangled ones, and that is a larger piece of work than this.
 */
export const MODES = ['mock', 'proxy'];

/**
 * The environment wins, exactly as it does for the port and the log window.
 *
 * This is the whole reason the switch is on `server` rather than on `core`: it makes the mode a
 * property of the *deployment* instead of a property of the document. One config file, committed
 * once, runs as a stand-in on a laptop and as a pass-through in staging with nothing different
 * between them but `ANTIPODE_MODE`. A config that had to be edited to be deployed would be a config
 * that forks, and then there are two of them.
 *
 * Read here rather than written by `normalise`, and that distinction matters: baking the override
 * into the document would mean a single run with the variable set rewrites what the team committed.
 */
const modeFromEnvironment = MODES.includes(process.env.ANTIPODE_MODE) ? process.env.ANTIPODE_MODE : null;

export const mode = (live) => modeFromEnvironment ?? (live ?? config()).server.mode;

/** Whether a call this server matched should be sent on rather than answered. */
export const proxying = (live) => mode(live) === 'proxy';

/**
 * Every kind a transport may declare, in one table, because four questions were being asked of it
 * and each one used to be its own hand-written list.
 *
 * The questions:
 *
 * - **What is it called on screen?** `label`. The value stays lowercase and always will: it is the
 *   discriminator in a JSON document the team commits, an object key in `DEFAULT_TRANSPORTS`, and a
 *   `case` in lib/transports.mjs — an identifier, not a name. What a reader should see is `RabbitMQ`,
 *   which is not even a spelling of `amqp`, and that gap is the argument for two fields rather than a
 *   capitalisation rule. `aliases` closes it from the other side: somebody who reads `RabbitMQ` in
 *   the designer and writes it in the file gets what they meant, and so does anyone who writes `SQS`.
 * - **Can this server send down it?** `sendable`. `database`, `s3` and `registry` are **addresses
 *   rather than destinations**: something reads them to know where to dial, and nothing publishes
 *   down them. A pack that has to reach a database or an object store reads its transport out of the
 *   config like everything else, which keeps its settings in the same document as the rest of the
 *   world instead of in its own environment variables — and a `registry` transport is where this
 *   server's own registry answers, written down so an app's `schema.registry.url` has one source.
 *   Saying so here is what lets `validate()` catch a channel pointed at one at save time, instead of
 *   a card that draws a beam on the map and then answers `No transport of kind 's3'`.
 * - **Does a channel over it land somewhere, and is that somewhere a topic or a queue?**
 *   `destination`. This is the one that had been faked as `kind === 'kafka' ? 'topic' : 'queue'` in
 *   three places — a ternary that was right while Kafka was the only topic and became wrong the hour
 *   SNS arrived. An HTTP channel names its own URL on `request` and never reaches `destination` at
 *   all, so it has none, and judging its format or rehearsing its encoding would be judging a field
 *   nothing reads.
 * - **May a channel go down it?** Every sendable kind, which is why there is no fourth list. A wire
 *   a channel can use and a wire a transport can publish down are the same set by construction, and
 *   the two lists that said so separately were one list waiting to disagree.
 */
export const KINDS = [
  { value: 'http', label: 'HTTP', sendable: true, destination: null },
  { value: 'kafka', label: 'Kafka', sendable: true, destination: 'topic' },
  { value: 'amqp', label: 'RabbitMQ', sendable: true, destination: 'queue', aliases: ['rabbitmq', 'rabbit'] },
  { value: 'sqs', label: 'SQS', sendable: true, destination: 'queue' },
  { value: 'sns', label: 'SNS', sendable: true, destination: 'topic' },
  // `postgres` was a kind of its own until the product stopped being the interesting part of it —
  // see lib/database.mjs, and `normaliseTransport` for the engine that comes with the rename.
  { value: 'database', label: 'Database', sendable: false, destination: null, aliases: ['postgres'] },
  { value: 's3', label: 'S3', sendable: false, destination: null },
  { value: 'registry', label: 'Registry', sendable: false, destination: null },
];

const KIND_OF = new Map();
for (const kind of KINDS) {
  KIND_OF.set(kind.value, kind);
  for (const alias of kind.aliases ?? []) KIND_OF.set(alias, kind);
}

/**
 * The kind this word means, however it was spelled — or null.
 *
 * Case-insensitive, and through the aliases, so a hand-edited `"kind": "SQS"` is the kind the
 * designer called SQS rather than an unknown word falling back to `http`. The document keeps the
 * canonical spelling from the first save onwards; nothing downstream ever sees the alias.
 */
export const kindNamed = (word) => KIND_OF.get(String(word ?? '').trim().toLowerCase()) ?? null;

export const TRANSPORT_KINDS = KINDS.map((kind) => kind.value);
export const SENDABLE_KINDS = KINDS.filter((kind) => kind.sendable).map((kind) => kind.value);
export const DESTINATION_KINDS = KINDS.filter((kind) => kind.destination).map((kind) => kind.value);
/** A channel may go down anything a transport can be sent down — the same set, said once. */
export const CHANNEL_KINDS = SENDABLE_KINDS;
/** What a reader should see. Falls back to the word itself for a kind this build does not know,
 *  which is a config saying something rather than this table having a gap. */
export const labelOf = (kind) => kindNamed(kind)?.label ?? String(kind ?? '');
/** `topic`, `queue`, or null for a wire whose channel names its own URL. */
export const destinationWord = (kind) => kindNamed(kind)?.destination ?? null;
/** Whether this channel lands on a topic or a queue — see `KINDS`. */
export const hasDestination = (channel) => Boolean(destinationWord(channel?.kind));

/** The two wire protocols SQS answers on — see the header of lib/sqs.mjs for why both are here.
 *  SNS is not offered the choice: its API is the query one and has never been anything else. */
export const SQS_PROTOCOLS = ['json', 'query'];

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

// ---------------------------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------------------------

/**
 * What a config is before anybody configures anything: a named core on a port, and nothing around
 * it.
 *
 * Empty rather than exemplary, on the same principle as an empty seed — a starter world with
 * three imaginary systems in it is a world you have to *delete* before you can build yours, and the
 * first thing every reader would do is wonder which parts were load-bearing. The presets are where
 * examples live, one command away (`POST /__admin/config/presets/starter/apply`).
 */
export function blankConfig() {
  return {
    version: CONFIG_VERSION,
    meta: { name: 'Antipode', description: 'The world your service thinks is real.', updatedAt: null },
    server: { port: 8090, requestLogLimit: 1000, parallel: 8, mode: 'mock', upstreamTimeoutMs: 30000 },
    core: {
      key: 'core',
      name: 'Your service',
      sub: 'the service under test',
      baseUrl: 'http://host.docker.internal:8080',
      openApi: '/v3/api-docs',
      swaggerUi: '/swagger-ui/index.html',
      layout: { x: 420, y: 163, w: 200, h: 150 },
    },
    transports: [],
    schemas: [],
    services: [],
    channels: [],
  };
}

const DEFAULT_TRANSPORTS = {
  http: { timeoutMs: 20000 },
  kafka: { brokers: 'kafka:9092', clientId: 'antipode' },
  amqp: { url: 'http://rabbitmq:15672', username: 'guest', password: 'guest', vhost: '/', exchange: 'amq.default' },
  // LocalStack's, because that is what a queue is on a laptop: its endpoint, its fake account, and
  // the fake key it accepts anything for. Pointed at a real account, `endpoint` empties out and the
  // host is derived from the region — see `queueUrlFor` in lib/sqs.mjs. The credentials stay blank
  // rather than being invented here so the AWS-standard environment variables can answer for them.
  sqs: {
    endpoint: 'http://localstack:4566',
    region: 'us-east-1',
    accountId: '000000000000',
    accessKeyId: '',
    secretAccessKey: '',
    sessionToken: '',
    protocol: 'json',
    // SQS's own delivery delay, held back before a consumer can see the message. Zero is off. It is
    // on the transport rather than the message because what it is for is a *world* where the queue
    // is slow — the 202-now-CHARGED-later flow with a real gap in it — and setting it per channel
    // would be the same number written out once per channel.
    delaySeconds: 0,
  },
  // The same account as an `sqs` transport, minus the two settings a topic has no use for: SNS never
  // grew a second wire protocol, and a publish is not held back the way a queue message can be.
  sns: {
    endpoint: 'http://localstack:4566',
    region: 'us-east-1',
    accountId: '000000000000',
    accessKeyId: '',
    secretAccessKey: '',
    sessionToken: '',
    // Shown by an email subscription and by nothing else, so it is empty rather than invented.
    subject: '',
  },
  // The parts a driver needs, in the order somebody fills them in, and nothing that is not a
  // setting: `url` is empty because the parts describe it, and `options` is empty because the
  // engine's own defaults are almost always what you want. See lib/database.mjs for what each of
  // them does to the connection string.
  database: {
    engine: 'postgres',
    host: 'postgres',
    // No port: `normaliseTransport` fills in the one the engine listens on, so picking MySQL in the
    // designer moves it to 3306 instead of leaving PostgreSQL's behind as a number somebody has to
    // notice. A port written down by hand always wins.
    database: 'postgres',
    username: 'postgres',
    password: 'postgres',
    ssl: 'disable',
    sslRootCert: '',
    sslCert: '',
    sslKey: '',
    url: '',
    options: {},
  },
  s3: { connect: '' },
  // Where the registry this server *serves* is reachable from the app's side of the boundary — the
  // value that goes into `schema.registry.url`. It is not dialled from here (the routes are in this
  // process), which is exactly why it needs writing down: nothing else would ever notice it was
  // wrong, and the symptom is a deserializer that cannot resolve an id it was handed.
  registry: { url: 'http://localhost:8090/__registry' },
};

/** A fresh transport of `kind`, with the settings that kind needs and nothing else. */
export function blankTransport(kind, key) {
  return { key: key || kind, kind, ...structuredClone(DEFAULT_TRANSPORTS[kind] ?? {}) };
}

/**
 * One transport, filled in — and the one place the old spelling of a database becomes the new one.
 *
 * `postgres` was a kind of its own until the product stopped being the interesting part of it
 * (lib/database.mjs). Every config written before that still says `postgres`, and every one of them
 * means `database` with `engine: "postgres"` — every field it carries already has the name and the
 * value it keeps. So this is a rename applied on read rather than a migration anybody runs, and the
 * first save afterwards writes the new spelling out. Doing it here rather than in a one-shot script
 * matters because a config is hand-editable while the server runs: the file somebody restores from
 * `config/history/` gets the same treatment as the one the designer just saved.
 *
 * Without it the old spelling would not merely stop working, it would silently become an **http**
 * transport — an unknown kind falls back, which is right for a typo and would be quietly wrong here.
 */
function normaliseTransport(raw) {
  // The rename carries an engine with it, which is the only reason `postgres` is not just an alias
  // like the rest: the old spelling said the product in the kind, and the new one says it in a field.
  const said = String(raw.kind ?? '').toLowerCase() === 'postgres' ? { ...raw, engine: raw.engine ?? 'postgres' } : raw;
  const kind = kindNamed(said.kind)?.value ?? 'http';
  const transport = { ...blankTransport(kind, said.key), ...said, kind };
  if (kind !== 'database') return transport;

  // A port is a number wherever it came from — a hand-edited file says `"5432"` as often as not, and
  // a string here is a string in the connection string, which some drivers take and some refuse.
  // Nothing, or zero, means the engine's own port: the commonest case is nobody having an opinion.
  //
  // The engine is left exactly as written, even when it is a name this build has never heard of, for
  // the same reason `normaliseSerde` keeps an unknown format: coercing it to `other` here would turn
  // a typo into a working config that quietly dials nothing, where `validate` can say which word it
  // did not recognise while somebody is still looking at it.
  return {
    ...transport,
    port: Number(transport.port) || defaultPort(transport.engine),
    options: transport.options && typeof transport.options === 'object' && !Array.isArray(transport.options) ? { ...transport.options } : {},
  };
}

// ---------------------------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------------------------

/** `customers` as a heading: what a collection is called when its config only said where it lives. */
const titleCase = (value) =>
  String(value ?? '')
    .split(/[^a-z0-9]+/i)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(' ');

const slug = (value, fallback) => {
  const cleaned = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || fallback;
};

/** A short, stable id for something the user never names — an endpoint, a rule. Derived from what it
 *  is, so re-normalising an unchanged config does not churn every id in the file. */
const idFor = (...parts) => createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 10);

const asArray = (value) => (Array.isArray(value) ? value : value === null || value === undefined ? [] : [value]);

/** Keys have to be unique within their lane — they are how the log, the fault rules, the state files
 *  and the map all point at the same thing. A collision gets a numeric suffix rather than an error:
 *  two services named "Accounts" is a thing a person does, and refusing to load the file over it
 *  would be worse than renaming the second one. */
function uniqueKeys(items, fallback) {
  const seen = new Set();
  return items.map((item, index) => {
    let key = slug(item.key ?? item.name, `${fallback}-${index + 1}`);
    if (seen.has(key)) {
      let n = 2;
      while (seen.has(`${key}-${n}`)) n += 1;
      key = `${key}-${n}`;
    }
    seen.add(key);
    return { ...item, key };
  });
}

/**
 * `/api/customers/{id}/accounts` — the path shape a person types — and everything derived from it.
 *
 * The regex is what the router matches on and what a fault rule targeting exactly this endpoint
 * carries, so the two cannot disagree. A parameter may name its own shape (`{id:uuid}`, `{ref}`,
 * `{rest:*}`) because "any 36 hex-and-dashes" and "anything at all" catch very different sets of
 * wrong calls, and an endpoint that quietly answers a malformed id is a mock teaching the app a
 * lesson the real system would not.
 */
const PARAM_SHAPES = {
  any: '[^/]+',
  uuid: '[0-9a-fA-F-]{36}',
  int: '[0-9]+',
  word: '[\\w-]+',
  '*': '.+',
};

export function compilePath(path) {
  const params = [];
  let source = '^';
  const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const pattern = String(path || '/').trim();
  let rest = pattern.startsWith('/') ? pattern : `/${pattern}`;
  for (;;) {
    const open = rest.indexOf('{');
    if (open === -1) {
      source += literal(rest);
      break;
    }
    const close = rest.indexOf('}', open);
    if (close === -1) {
      source += literal(rest);
      break;
    }
    source += literal(rest.slice(0, open));
    const [rawName, rawShape = 'any'] = rest.slice(open + 1, close).split(':');
    // Case is kept, unlike everywhere else a name is cleaned here: this one is typed back out in an
    // expression (`params.customerId`), so lower-casing it would silently rename the thing the
    // config refers to and leave every reference resolving to nothing.
    const name = rawName.trim().replace(/[^A-Za-z0-9_$]/g, '_') || `p${params.length + 1}`;
    params.push(name);
    source += `(${PARAM_SHAPES[rawShape] ?? rawShape})`;
    rest = rest.slice(close + 1);
  }
  source += '$';
  return { source, params };
}

/** A concrete path matching this shape, for testing *other people's* fault regexes against — the
 *  console lights a hand-written rule against the endpoints it would actually break. */
export function samplePath(path) {
  return String(path || '/').replace(/\{([^}]*)\}/g, (_, inner) => {
    const shape = inner.split(':')[1] ?? 'any';
    if (shape === 'uuid') return '00000000-0000-0000-0000-000000000000';
    if (shape === 'int') return '1';
    return slug(inner.split(':')[0], 'x');
  });
}

/** A path with `{param}` in it reads better in a URL bar than the regex it compiles to, and both are
 *  in the file — this is the one a person copies. */
export function displayPath(path) {
  return String(path || '/').replace(/\{([^}]*):[^}]*\}/g, '{$1}');
}

function normaliseEndpoint(endpoint, serviceKey, index) {
  const path = String(endpoint.path ?? '/').trim() || '/';
  const method = String(endpoint.method ?? 'GET').toUpperCase();
  const compiled = compilePath(path);
  return {
    id: endpoint.id || idFor(serviceKey, method, path),
    enabled: endpoint.enabled !== false,
    method: HTTP_METHODS.includes(method) ? method : 'GET',
    path,
    // Derived, and written back to the file on purpose: the fault rules the console and the API
    // exchange are regexes, and a reader of the config should be able to see the one this endpoint
    // answers to without compiling the path in their head.
    match: compiled.source,
    params: compiled.params,
    sample: samplePath(path),
    // `/api/customers/{id:uuid}` is what you type; `/api/customers/{id}` is what reads well on a
    // card and in the route index. Both are in the file so neither has to be worked out twice.
    display: displayPath(path),
    caller: endpoint.caller ?? '',
    note: endpoint.note ?? '',
    behavior: endpoint.behavior ?? null,
    latencyMs: Number(endpoint.latencyMs ?? 0) || 0,
    idempotency: normaliseIdempotency(endpoint.idempotency),
    rules: asArray(endpoint.rules).map((rule, ruleIndex) => ({
      id: rule.id || idFor(serviceKey, path, 'rule', ruleIndex),
      name: rule.name ?? `rule ${ruleIndex + 1}`,
      enabled: rule.enabled !== false,
      when: asArray(rule.when).filter((clause) => String(clause ?? '').trim()),
      respond: normaliseRespond(rule.respond),
    })),
    respond: normaliseRespond(endpoint.respond),
    index,
    service: serviceKey,
  };
}

/**
 * `null` means "answer every call fresh".
 *
 * Anything else means this endpoint remembers what it answered under a key and answers a repeat with
 * *that*, which is the single most important thing a stateful stand-in does and the one a canned
 * mapping cannot: it is the difference between "the retry was recognised" and "we just did it
 * again". `replayStatus` exists because the two are not always the same answer on the wire — some
 * systems replay the original 201, some answer 200, some 409.
 */
function normaliseIdempotency(idempotency) {
  if (!idempotency) return null;
  const header = String(idempotency.header ?? 'Idempotency-Key');
  return {
    header,
    // Where the remembered answers live inside the service's own state, so they are visible in
    // `data/<service>.json` like everything else rather than in some invisible cache.
    store: idempotency.store ?? 'replies',
    replayStatus: idempotency.replayStatus === null || idempotency.replayStatus === undefined ? null : Number(idempotency.replayStatus),
    countAttempts: idempotency.countAttempts !== false,
  };
}

function normaliseRespond(respond) {
  const source = respond ?? {};
  return {
    // Names computed once for this answer, in the order they are written, before anything is changed
    // or rendered. An object rather than a list because a name is a key, and JSON keeps the order
    // of the ones it was given — which is what lets the second binding be built out of the first.
    let: source.let && typeof source.let === 'object' && !Array.isArray(source.let) ? { ...source.let } : {},
    status: Number(source.status ?? 200),
    contentType: source.contentType ?? 'application/json',
    headers: source.headers && typeof source.headers === 'object' ? { ...source.headers } : {},
    body: source.body === undefined ? null : source.body,
    delayMs: Number(source.delayMs ?? 0) || 0,
    mutate: asArray(source.mutate).map(normaliseMutation).filter(Boolean),
    emit: asArray(source.emit).map(normaliseEmit).filter(Boolean),
  };
}

/**
 * The four things a change can be.
 *
 * There were seven. `increment`, `decimalAdd` and `decimalSubtract` were the other three, and every
 * one of them was `set` with a fixed expression baked in — read the place, do one sum, write it
 * back. Baking it in bought nothing and cost the two things a small vocabulary is *for*: a dropdown
 * of seven where four would do, and a second way to say what `set` already said, so two configs
 * doing the same arithmetic could be written down differently and read as if they differed.
 *
 * A `set` says the sum out loud instead, which is strictly more: `amount(cents(a) + cents(b))` is
 * the general form, `addAmount(a, b)` and `subtractAmount(a, b)` are the same two sums the decimal
 * ops did, and none of them stop at one operand the way an op-per-operation must — the `min()` a
 * partial release needs was already impossible to write as a `decimalSubtract`.
 */
const MUTATION_OPS = ['push', 'merge', 'delete', 'set'];

/**
 * The three retired ops, as the `set` each one always was — a rewrite applied on read.
 *
 * Not a migration anybody runs, for the reason `normaliseTransport` gives about `postgres`: a config
 * is hand-editable while the server runs, and the one somebody restores from `config/history/` has
 * to get the same treatment as the one the designer just saved. The first save afterwards writes the
 * new spelling out.
 *
 * Doing it here rather than nowhere is not tidiness. An unrecognised op falls back to `set`, so a
 * `decimalSubtract` left to that fallback would stop taking 300.00 off a balance and start *making
 * the balance 300.00* — the silent-wrong-answer the whole file exists to prevent.
 *
 * `cents()` reads null as zero, so the decimal rewrites need no guard: they are `safeRead(...) ?? 0`
 * exactly. `increment` counted in plain numbers and defaulted to 1, and says so.
 */
const RETIRED_OPS = {
  decimalAdd: (target, value) => `{{ addAmount(${target}, ${value ?? 'null'}) }}`,
  decimalSubtract: (target, value) => `{{ subtractAmount(${target}, ${value ?? 'null'}) }}`,
  // A bare number stays a bare number — `+ 1` is what nearly every one of these said. Anything
  // else keeps the `?? 1` the old op applied to a value that rendered to nothing.
  increment: (target, value) =>
    `{{ number(${target} ?? 0) + ${value === null ? '1' : /^-?\d+(\.\d+)?$/.test(value) ? value : `number(${value} ?? 1)`} }}`,
};

/**
 * A retired op's `value` — a *template* — as the expression source that says the same thing.
 *
 * A bare `"{{ … }}"` is the expression it contains, and a plain scalar is its own literal. Anything
 * else is a template that interpolates into a string, which is what the rewrite has to reproduce:
 * the pieces joined with `+`, each expression through `text()` so two adjacent numbers concatenate
 * the way rendering them did rather than adding up.
 */
function valueSource(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value !== 'string') return null;
  if (!value.includes('{{')) return JSON.stringify(value);

  const parts = [];
  let at = 0;
  for (const match of value.matchAll(/\{\{([\s\S]+?)\}\}/g)) {
    if (match.index > at) parts.push(JSON.stringify(value.slice(at, match.index)));
    parts.push(`text(${match[1].trim()})`);
    at = match.index + match[0].length;
  }
  if (at < value.length) parts.push(JSON.stringify(value.slice(at)));
  // The whole string was one interpolation: it kept its value's type when it rendered, so it is the
  // expression itself and not `text()` of it — a balance is a decimal string, but a count is a number.
  // Unbracketed, because every place this lands is an argument or the left of `??`, and both of those
  // bind looser than anything an expression can contain.
  if (parts.length === 1 && parts[0].startsWith('text(')) return parts[0].slice(5, -1);
  return parts.join(' + ');
}

function normaliseMutation(mutation) {
  if (!mutation || !mutation.target) return null;
  const retired = RETIRED_OPS[mutation.op];
  const target = String(mutation.target);
  const op = retired ? 'set' : MUTATION_OPS.includes(mutation.op) ? mutation.op : 'set';
  return {
    op,
    target,
    value: retired
      ? retired(target, valueSource(mutation.value))
      : mutation.value === undefined
        ? null
        : mutation.value,
    when: mutation.when ? String(mutation.when) : null,
    // A list to make this change once per element of, and the name that element answers to while it
    // happens. `as` is only meaningful next to `each`, so a mutation without one carries neither.
    each: mutation.each ? String(mutation.each) : null,
    as: mutation.each ? String(mutation.as ?? 'it') || 'it' : null,
    // How long after the answer this change happens. `emit` has had this since the beginning; the
    // systems that answer 202 and finish the work later have to be able to *finish* it.
    afterMs: Number(mutation.afterMs ?? 0) || 0,
  };
}

/**
 * How a message is encoded, wherever it was written down.
 *
 * The same four keys on a channel's `destination` and on an `emit`, normalised in one place so the
 * two cannot drift: they are the same decision about the same thing, and a config that spelled it
 * one way on a channel and another on an emit would be a config nobody could read.
 *
 * Every key defaults to what this server did before formats existed — a JSON value and a string key
 * — so an existing world normalises into these fields and puts byte-identical records on the wire.
 * That is why `CONFIG_VERSION` does not move for this.
 *
 * **An unrecognised format is kept, not corrected.** Everything else here coerces a bad value to a
 * safe one (see `kind` on a channel, `op` on a mutation), and doing that to a format would hide the
 * one mistake worth catching: `"avro"` silently becoming `"json"` is a topic full of documents the
 * consumer cannot read. `validate()` sees what was written and refuses it.
 */
function normaliseSerde(source) {
  const given = source ?? {};
  return {
    format: given.format ? String(given.format) : 'json',
    keyFormat: given.keyFormat ? String(given.keyFormat) : 'string',
    // What the message says it is, for the wires that carry a content type. Null means "whatever the
    // format implies", which is the answer almost every time — see `contentTypeOf` in lib/serde.mjs.
    contentType: given.contentType ? String(given.contentType) : null,
    // Templates, rendered per delivery like everything else. Kafka carries them as record headers,
    // AMQP as message properties; both were unreachable until Slice 0 — see `encodeHeaders` in
    // lib/kafka.mjs for how long they were being passed and dropped.
    headers: given.headers && typeof given.headers === 'object' && !Array.isArray(given.headers) ? { ...given.headers } : {},
    // Which entry in `config.schemas` this message is written against, and what goes in front of the
    // body. Both null by default, and `framingOf` in lib/serde.mjs turns a null framing into whatever
    // the format implies — so `"format": "json-schema"` alone is a complete answer and nobody has to
    // write `"framing": "confluent"` beside it.
    schema: given.schema ? String(given.schema) : null,
    framing: given.framing ? String(given.framing) : null,
  };
}

/**
 * One schema in the catalogue. See lib/schemas.mjs for what a definition may be and how its text is
 * canonicalised before it reaches the registry.
 *
 * `kind` is kept as written for the same reason `format` is — a kind this build cannot read is the
 * one mistake worth refusing at save, and a value coerced to the default is a value `validate()` can
 * no longer see. `subject` defaults to the key: a deserializer resolves by **id** and never asks
 * about a subject, so the subject is a name for humans and for a client that browses, and the name
 * this world already has for it is the right default.
 */
function normaliseSchema(schema) {
  return {
    key: schema.key,
    name: schema.name ?? schema.key,
    kind: schema.kind ? String(schema.kind) : 'json-schema',
    subject: schema.subject ? String(schema.subject) : schema.key,
    definition: schema.definition === undefined ? null : schema.definition,
    // A file in `config/schemas/`, for the definitions too big to read inside a JSON string.
    file: schema.file ? String(schema.file) : null,
    // Which message inside a `.proto` this entry stands for. Unused until protobuf lands; kept in the
    // shape now so a config written against that slice is not a config this one silently drops half of.
    message: schema.message ? String(schema.message) : null,
  };
}

function normaliseEmit(emit) {
  if (!emit) return null;
  return {
    transport: emit.transport ?? null,
    target: String(emit.target ?? ''),
    key: emit.key ?? null,
    afterMs: Number(emit.afterMs ?? 0) || 0,
    payload: emit.payload === undefined ? null : emit.payload,
    when: emit.when ? String(emit.when) : null,
    ...normaliseSerde(emit),
  };
}

/**
 * What a field can be. Exported because `/__admin/config/schema` serves this very list to the
 * designer's type picker: a second copy over there is a picker offering a type this file would
 * quietly turn back into `text` on the next save, which is the drift the inventor catalogue is
 * kept beside its implementations to avoid.
 *
 * `timestamp` is the one that is not a shape of data so much as a promise about it — see
 * `readInstant` in lib/collections.mjs. A record whose date will not parse is refused rather
 * than kept, which is the whole reason the type exists.
 */
export const FIELD_TYPES = ['text', 'number', 'timestamp', 'select', 'checkbox', 'textarea', 'json'];

/**
 * The keys a field owns. Everything else on it is an argument to its `invent`.
 *
 * That is the whole of the syntax: `{ "name": "amount", "invent": "amount", "min": 500, "max": 25000 }`
 * reads as one sentence, and adding an argument to an inventor costs nothing here — no list to keep
 * in step, which is the same bargain `/__admin/config/schema` makes with the designer. The nested
 * form `"invent": { "as": "amount", "min": 500 }` means the same thing, for anyone who prefers the
 * arguments gathered up.
 */
const FIELD_KEYS = new Set(['name', 'label', 'type', 'options', 'default', 'hint', 'width', 'showWhen', 'invent', 'advanced', 'required']);

/**
 * `invent` as `{ as, args }`, from either spelling.
 *
 * Normalised on the way in rather than at send time, so the designer round-trips one shape and
 * `validate()` has something to check the inventor's name against — see lib/invent.mjs.
 */
function normaliseInvent(field) {
  const raw = field.invent;
  if (raw === undefined || raw === null || raw === '' || raw === false) return null;
  const nested = typeof raw === 'object' ? raw : {};
  const as = String((typeof raw === 'string' ? raw : nested.as) ?? '').trim();
  if (!as) return null;

  // `args` is the shape this function *writes*, so it has to be the shape it reads first — a config
  // saved by the designer is a config somebody loads again.
  const args = {};
  const gathered = nested.args && typeof nested.args === 'object' ? nested.args : {};
  for (const [key, value] of Object.entries(gathered)) if (value !== '' && value !== null && value !== undefined) args[key] = value;
  for (const [key, value] of Object.entries(nested)) {
    if (key === 'as' || key === 'args' || key in args) continue;
    if (value === '' || value === null || value === undefined) continue;
    args[key] = value;
  }
  for (const [key, value] of Object.entries(field)) {
    if (FIELD_KEYS.has(key) || key in args) continue;
    if (value === '' || value === null || value === undefined) continue;
    args[key] = value;
  }
  return { as, args };
}

function normaliseField(field, index) {
  // Case is kept, like a path parameter and unlike every other name cleaned here. A field name is
  // typed back out — as `values.customerId` in a template, and as the property name on a record a
  // collection writes — so lower-casing it silently renames the thing it refers to. It did: the
  // deposit channel's `customerId` and `valueDate` and the manual channel's `fillData` arrived at
  // the generator as `customerid`, `valuedate` and `filldata`, which is to say they did not arrive.
  const raw = String(field.name ?? field.label ?? '').trim().replace(/[^A-Za-z0-9_$]/g, '_');
  const name = raw || `field_${index + 1}`;
  const type = FIELD_TYPES.includes(field.type) ? field.type : 'text';
  return {
    name,
    label: field.label ?? name,
    type,
    options: asArray(field.options).map((option) => (typeof option === 'object' ? option : { value: option, label: String(option) })),
    default: field.default === undefined ? (type === 'checkbox' ? false : '') : field.default,
    hint: field.hint ?? '',
    width: field.width ?? '',
    // A field only some of the form's other answers make sense with — the manual channel's agent
    // steps, say. An expression over the panel's own values.
    showWhen: field.showWhen ? String(field.showWhen) : null,
    // How to fill this in when nobody did. Null is the old behaviour and still the common one: a
    // field with a literal default and no `invent` sends that literal, forever.
    invent: normaliseInvent(field),
    // Folded away in the console until somebody asks for it. What a field that invents itself
    // usually is: a knob that exists so it *can* be pinned, not one anybody sets on the way past.
    advanced: field.advanced === true,
    // A field a record is not a record without.
    //
    // The form could always be *left* blank and the server always took it — which is right for the
    // optional half of a record and wrong for the half the app dereferences. `required` is the
    // difference said out loud, and it is said once: the console marks the input, a seed record
    // missing one is a warning at save time rather than a 500 on the first call, and `build` refuses
    // the add instead of writing a half record for somebody to find later.
    //
    // Blank is still allowed to *fill itself*. A required field with a `default` or an `invent` is
    // one nobody has to type — the rule is that the record ends up with a value, not that a person
    // put it there.
    required: field.required === true,
  };
}

/**
 * A named set of records inside a service's state.
 *
 * A service's world is a JSON file, and a JSON file is a poor thing to *add a customer to*. Naming
 * the parts of it that are records — where they live, what identifies one, what fields one has — is
 * what lets the console draw a table with an `add` form over it instead of a textarea, and lets
 * `POST /__admin/state/directory/customers` exist without anybody writing a route for it.
 *
 * It is the same bargain `channels[].fields` already makes, applied to state rather than to a
 * message: declare the shape once and the form comes for free.
 *
 * `shape` is the difference between the two ways a set of records is written down. A `list` is an
 * array whose records carry their own id in a field; a `map` is an object *keyed* by the id, with
 * the record as the value. Both are common and neither can be inferred safely from an empty seed —
 * `[]` and `{}` are the shapes a world starts in, and guessing wrong there would put the first
 * record somewhere the endpoints do not read.
 */
function normaliseCollection(collection, index) {
  // A dotted path within the service's own state — `customers`, or `regions.de.customers`.
  const at = String(collection.at ?? collection.key ?? '');
  // The route and the heading are the path's last segment unless the config says otherwise, which is
  // what they have been in every collection anybody has written. Saying `at` is enough to get all
  // three; naming them apart is for the case a path's last word is already somebody else's route.
  const key = slug(collection.key ?? at.split('.').filter(Boolean).pop() ?? collection.label, `collection-${index + 1}`);
  return {
    key,
    label: collection.label ?? titleCase(key),
    at: at || key,
    shape: collection.shape === 'map' ? 'map' : 'list',
    // On a list, the field that identifies a record. On a map, what to call the key in the form.
    id: collection.id ?? 'id',
    // How to mint one when a record is added without it. A stable derivation beats a random id: a
    // record whose id changed per call would leave the app holding references to rows that moved.
    newId: collection.newId ?? null,
    // The record itself, when it is not simply the form's answers — a set of labels is an array,
    // not an object of fields, and no amount of `fields` describes that.
    value: collection.value === undefined ? null : collection.value,
    columns: asArray(collection.columns).map(String),
    fields: asArray(collection.fields).map(normaliseField),
    readOnly: collection.readOnly === true,
  };
}

function normaliseService(service, index) {
  const key = service.key;
  return {
    key,
    name: service.name ?? key,
    sub: service.sub ?? '',
    enabled: service.enabled !== false,
    // Where the real system lives, read in proxy mode and ignored in mock. Trailing slashes are
    // taken now rather than at the join, because a forward is `uri` + the pathname that arrived and
    // `https://ledger.internal/` + `/api/payments` is a request for `//api/payments`.
    uri: String(service.uri ?? '').trim().replace(/\/+$/, ''),
    behavior: service.behavior ?? null,
    layout: { x: Number(service.layout?.x ?? 766), y: Number(service.layout?.y ?? 30 + index * 72) },
    seed: service.seed && typeof service.seed === 'object' ? service.seed : {},
    collections: asArray(service.collections).map(normaliseCollection),
    endpoints: asArray(service.endpoints).map((endpoint, endpointIndex) => normaliseEndpoint(endpoint, key, endpointIndex)),
  };
}

/**
 * One call a channel makes *before* the delivery, whose answer the delivery is allowed to read.
 *
 * The gap this closes was written down in lib/behaviors.mjs as the thing the engine "cannot yet" do:
 * make a request and read what comes back. Most channels never need it — a document is a template
 * over answered fields and goes down one wire. The ones that do need it are the ones where the app
 * *mints* something first and the delivery has to carry it: an agent upload, where the file id is the
 * app's to choose, is the whole reason this exists.
 *
 * `as` names what the answer binds to, so a later step and the body itself read `{{ slot.body.uploadUrl }}`.
 * `via` names a transport to *dial* rather than to send down — see `sendVia` in lib/transports.mjs
 * for why an S3 endpoint the app signed for is not an endpoint this process can resolve.
 */
function normaliseStep(step, index) {
  return {
    as: String(step?.as ?? `step${index + 1}`).replace(/[^\w]/g, '') || `step${index + 1}`,
    method: String(step?.method ?? 'POST').toUpperCase(),
    url: step?.url ?? '',
    contentType: step?.contentType ?? 'application/json',
    headers: step?.headers && typeof step.headers === 'object' ? { ...step.headers } : {},
    body: step?.body === undefined ? null : step.body,
    // A file out of `config/assets/`, sent as the step's body instead of `body` — the upload half of
    // a presigned flow, where what goes at the signed URL is a document somebody has rather than a
    // string somebody typed. A template, so which file it is can be an answer the form gave. See
    // lib/assets.mjs.
    asset: step?.asset ?? null,
    via: step?.via ?? null,
  };
}

/**
 * The names a delivery already holds, which a derived value may not take.
 *
 * Three lists in one, because a template on a channel reads from three places at once: what the run
 * is (`seed`, `count`, `core`, and the rest of the base scope in `deliver`), what the form answered,
 * and every function an expression can call. A derived value binds beside all of them.
 */
const DELIVERY_NAMES = new Set(['core', 'self', 'channel', 'count', 'seed', 'services', 'values', 'i', 'n', ...Object.keys(standardFunctions)]);

/**
 * One value a delivery works out for itself.
 *
 * The form is what a channel *asks*. This is what it *knows*, and until now the two had to be the
 * same thing: `values` is the only per-delivery namespace a template can read, so a value that is
 * drawn rather than typed — which customer out of the hundred in a collection this document is
 * about — could only be reached by putting a box on the form and inviting somebody to paste a
 * record into it. That box is not a question. Nobody types a customer, the answer is invented every
 * time, and a form asking for one says the opposite of what is true.
 *
 * So: a name and a template, rendered once per delivery and bound into scope under that name, the
 * way a step's answer is bound under its `as`. `{{ customer.firstName }}`, and nothing on the form.
 *
 * Ordered, and each one is rendered in a scope holding the ones above it — a `market` worked out
 * from a `customer` worked out from `values.match` is the case this exists for, and it is three
 * lines here instead of three copies of one ternary in every template that needs it. They are
 * rendered *before* the steps run, so a derived value cannot read a step's answer: that value
 * already has a name, and it is the step's own.
 *
 * Not a replacement for `$let`, which names something inside one template and is the right size for
 * a value one template uses. The difference is reach: a `$let` in the body cannot be read by the
 * message key, by a step, or by the next template along, so a value two of them need written as two
 * `$let`s is not one value shared — it is two draws, free to disagree, and a record keyed by a
 * customer its own document does not name is what that looks like from the outside.
 */
function normaliseDerived(entry, index) {
  return {
    // The rule a step's `as` follows, for the reason it follows it: this is a name typed back out
    // in a template, so what would not parse there cannot be written down here.
    name: String(entry?.name ?? `value${index + 1}`).replace(/[^\w]/g, '') || `value${index + 1}`,
    // Whatever `render` takes — a string with `{{ }}` in it, or a whole object whose leaves are
    // templates. A derived value is allowed to be a record, and most of the useful ones are.
    value: entry?.value === undefined ? null : entry.value,
  };
}

function normaliseChannel(channel, index) {
  const key = channel.key;
  // `custom` is the ad-hoc card: normalised for, never offered, and no kind of wire — it has no
  // shape of its own, so the console renders the raw call form for it.
  const said = String(channel.kind ?? '').trim().toLowerCase();
  const kind = said === 'custom' ? 'custom' : (CHANNEL_KINDS.includes(kindNamed(said)?.value) ? kindNamed(said).value : 'http');
  return {
    key,
    name: channel.name ?? key,
    sub: channel.sub ?? '',
    enabled: channel.enabled !== false,
    kind,
    // The escape hatch card: no shape of its own, so the console renders the raw call form for it
    // rather than a generated document. See `POST /__admin/call`.
    adhoc: channel.adhoc === true,
    generator: channel.generator ?? null,
    layout: { x: Number(channel.layout?.x ?? 24), y: Number(channel.layout?.y ?? 58 + index * 67) },
    request: {
      method: String(channel.request?.method ?? 'POST').toUpperCase(),
      url: channel.request?.url ?? '',
      contentType: channel.request?.contentType ?? 'application/json',
      headers: channel.request?.headers && typeof channel.request.headers === 'object' ? { ...channel.request.headers } : {},
      body: channel.request?.body === undefined ? null : channel.request.body,
      // The whole document as a file out of `config/assets/` — a scan POSTed at an intake endpoint
      // as `application/pdf`, with no JSON around it. A template, like the same key on a part and on
      // a step, so which file it is can be an answer the form gave. See lib/assets.mjs.
      asset: channel.request?.asset ?? null,
      parts: asArray(channel.request?.parts),
      steps: asArray(channel.request?.steps).map(normaliseStep).filter((step) => step.url),
    },
    destination: {
      transport: channel.destination?.transport ?? null,
      target: channel.destination?.target ?? '',
      key: channel.destination?.key ?? null,
      ...normaliseSerde(channel.destination),
    },
    fields: asArray(channel.fields).map(normaliseField),
    // What it works out, beside what it asks. See `normaliseDerived`.
    derived: asArray(channel.derived).map(normaliseDerived),
    defaults: channel.defaults && typeof channel.defaults === 'object' ? { ...channel.defaults } : {},
    maxCount: Number(channel.maxCount ?? 5000) || 5000,
  };
}

/** One config, filled in — the only shape anything downstream ever sees. */
export function normalise(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const base = blankConfig();
  const schemas = uniqueKeys(asArray(raw.schemas), 'schema').map(normaliseSchema);
  const services = uniqueKeys(asArray(raw.services), 'service').map(normaliseService);
  const channels = uniqueKeys(asArray(raw.channels), 'channel').map(normaliseChannel);
  const transports = uniqueKeys(asArray(raw.transports), 'transport').map(normaliseTransport);

  return {
    version: CONFIG_VERSION,
    meta: { ...base.meta, ...(raw.meta ?? {}) },
    server: {
      port: Number(raw.server?.port ?? base.server.port) || base.server.port,
      requestLogLimit: Number(raw.server?.requestLogLimit ?? base.server.requestLogLimit) || base.server.requestLogLimit,
      // How wide a run of one channel goes, when the run itself does not say and no environment
      // overrode it. A property of the world rather than of the process, like the log window is:
      // an app worth pointing at four at a time is worth pointing at four every time anybody here
      // runs it, and that belongs in the document they clone. See `parallelFor` in lib/channels.mjs.
      parallel: Number(raw.server?.parallel ?? base.server.parallel) || base.server.parallel,
      // As the document says it, never as the environment overrode it — see `mode()`. A word this
      // build does not know falls back rather than failing: an unreadable mode should not cost
      // somebody the rest of their config.
      mode: MODES.includes(raw.server?.mode) ? raw.server.mode : base.server.mode,
      // How long a real system gets to answer before proxy mode gives up on it. Read only in proxy
      // mode, and it matters more there than a timeout usually does: this server is in the path of
      // every dependency call in the environment, so a real system that has stopped answering ties
      // up a socket here for as long as this number allows.
      upstreamTimeoutMs: Number(raw.server?.upstreamTimeoutMs ?? base.server.upstreamTimeoutMs) || base.server.upstreamTimeoutMs,
    },
    core: {
      key: 'core',
      name: raw.core?.name ?? base.core.name,
      sub: raw.core?.sub ?? base.core.sub,
      baseUrl: raw.core?.baseUrl ?? base.core.baseUrl,
      openApi: raw.core?.openApi ?? base.core.openApi,
      swaggerUi: raw.core?.swaggerUi ?? base.core.swaggerUi,
      layout: {
        x: Number(raw.core?.layout?.x ?? base.core.layout.x),
        y: Number(raw.core?.layout?.y ?? base.core.layout.y),
        w: Number(raw.core?.layout?.w ?? base.core.layout.w),
        h: Number(raw.core?.layout?.h ?? base.core.layout.h),
      },
    },
    transports,
    schemas,
    services,
    channels,
  };
}

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

/**
 * Something pointed at a transport this server cannot send down.
 *
 * A warning rather than an error, because the transport itself is legitimate — a pack may be using
 * it — and the config is only wrong about *who* may send down it. The message names the alternative
 * rather than just refusing, since "put it on a queue instead" is almost always the answer.
 */
function unsendable(config, key, where, what, at, warnings) {
  if (!key) return;
  const transport = (config.transports ?? []).find((candidate) => candidate.key === key);
  if (!transport || SENDABLE_KINDS.includes(transport.kind)) return;
  at(
    where,
    `${what} over '${key}', which is of kind '${transport.kind}' — nothing can be sent down one of those. ` +
      `That kind is connection detail for a behaviour pack to read; to deliver something, point this ` +
      `at a transport of kind ${SENDABLE_KINDS.join(', ')}.`,
    warnings,
  );
}

/**
 * How a message says it should be encoded, judged before anything is sent.
 *
 * An error rather than a warning for an unknown format, and that is the whole reason `normaliseSerde`
 * keeps what was written instead of coercing it: `save()` refuses a config with errors, so a format
 * this build cannot encode never reaches disk through the designer. A hand-edited file gets the same
 * refusal one layer down, from `encodeValue` in lib/serde.mjs, at the moment it would have sent the
 * wrong bytes.
 *
 * `wire` is the transport kind this message actually goes down, because two of these checks only
 * mean something on a topic.
 */
function serdeProblems(config, spec, wire, where, what, at, warnings) {
  if (!FORMATS.includes(spec.format)) {
    at(where, `${what} is encoded as '${spec.format}', which is not one of ${FORMATS.join(', ')}`);
  }
  if (!KEY_FORMATS.includes(spec.keyFormat)) {
    at(where, `${what} has a key encoded as '${spec.keyFormat}', which is not one of ${KEY_FORMATS.join(', ')}`);
  }
  framingProblems(config, spec, wire, where, what, at, warnings);
  // A tombstone is a record with no value, which on a compacted topic deletes the key. A queue has
  // no compaction and no keys, so the same word there means an empty message somebody will read as a
  // delivery that worked — worth refusing rather than sending nothing and saying it went.
  if (spec.format === 'tombstone' && wire !== 'kafka') {
    at(where, `${what} is a tombstone, which only means something on a compacted Kafka topic — over ${wire} it would send an empty message`);
  }
  if (spec.format === 'tombstone' && spec.contentType) {
    at(where, `${what} is a tombstone, so its content type describes bytes that are never sent`, warnings);
  }
}

/**
 * The schema a message is written against, and whatever goes in front of the body.
 *
 * Everything here is caught at save because none of it can be caught anywhere useful later. A framed
 * record is *accepted by the broker whatever is in those bytes* — the record is bytes and a length,
 * and the broker reads neither the mark nor the body. The failure surfaces in the consumer, as an
 * exception about a registry, describing a config written here.
 *
 * **Two independent reasons a message needs a schema**, and getting them muddled is how a rule ends
 * up wrong: the *format* may encode against one (`avro` — the schema is the parser, so there are no
 * bytes without it), or the *framing* may point at one (`confluent` needs its registry id,
 * `avro-single-object` needs its fingerprint). A message may have either, both, or neither.
 */
function framingProblems(config, spec, wire, where, what, at, warnings) {
  // Against the wire, because a schema format implies a registry prefix on a topic and nothing on
  // a queue — so the registry warning below is right for Kafka and would be noise for SQS.
  const framing = framingOf(spec, wire);
  if (!FRAMINGS.includes(framing)) {
    at(where, `${what} is framed as '${spec.framing}', which is not one of ${FRAMINGS.join(', ')}`);
    return;
  }
  // The marker bytes say "an Avro datum follows" and a reader acts on that, so the framing is not a
  // wrapper that can be put round anything — it is a claim about what is inside it.
  if (framing === 'avro-single-object' && spec.format !== 'avro') {
    at(where, `${what} is framed as 'avro-single-object' but its body is '${spec.format}' — that marker tells the reader an Avro datum follows`);
  }

  const wanted = schemaKindFor(spec.format);
  if (wanted === null && framing === 'none') {
    // A schema named where nothing reads it decides nothing: the body goes out bare, and the entry
    // sits there looking like it is doing something.
    if (spec.schema) {
      at(where, `${what} names schema '${spec.schema}' but nothing reads it — '${spec.format}' encodes without one and the message is not framed`, warnings);
    }
    return;
  }

  if (!spec.schema) {
    at(
      where,
      wanted
        ? `${what} is '${spec.format}' but names no 'schema' — the schema is what turns the payload into bytes, so there is nothing to send without one`
        : `${what} is framed as '${framing}' but names no 'schema' — that is where the mark in front of the body comes from`,
    );
    return;
  }
  const entry = (config.schemas ?? []).find((candidate) => candidate.key === spec.schema);
  if (!entry) {
    const known = (config.schemas ?? []).map((candidate) => candidate.key);
    at(where, `${what} names schema '${spec.schema}', which this world does not define${known.length ? ` — it has ${known.join(', ')}` : ''}`);
    return;
  }
  if (wanted && entry.kind !== wanted) {
    at(where, `${what} is '${spec.format}' but schema '${entry.key}' has kind '${entry.kind}' — the registry stores schema text and does not read it, so this resolves and then fails in the consumer`);
  }
  // A `.proto` holds many messages and the framing carries which one, so a schema that does not say
  // is one where the first message in the file wins by accident. Worth naming while it is a choice.
  if (entry.kind === 'protobuf' && !entry.message) {
    at(where, `${what} is written against '${entry.key}', which names no 'message' — the first message in that .proto is used`, warnings);
  }

  // Only for the framing that carries a registry *id*. Single-object encoding carries the schema's
  // own fingerprint instead and needs nothing running, which is most of the reason to reach for it.
  //
  // A warning, not an error: the bytes are right either way. What is missing is the address the app
  // has to be *told*, and this server cannot tell it — so it names the property and what breaks.
  if (framing === 'confluent' && !(config.transports ?? []).some((transport) => transport.kind === 'registry')) {
    at(
      where,
      `${what} carries a schema id, but no transport of kind 'registry' says where the registry is. ` +
        `The consumer resolves that id against its own 'schema.registry.url' — add one so the address ` +
        `it should be pointed at is written down beside the world it belongs to.`,
      warnings,
    );
  }
}

/**
 * A field that names an inventor nothing provides.
 *
 * A warning rather than an error, and deliberately: the channel still sends, that one field arrives
 * empty, and a typo in `invent` should cost you a value rather than the whole config. The near-miss
 * is quoted because `iban`/`ibna` is the mistake this actually catches.
 */
function checkInvention(fields, where, at, warnings) {
  for (const field of fields ?? []) {
    if (!field.invent) continue;
    if (inventors[field.invent.as]) {
      const known = new Set(inventors[field.invent.as].args.map((arg) => arg.name));
      for (const name of Object.keys(field.invent.args)) {
        if (!known.has(name)) {
          at(where, `Field '${field.name}' passes '${name}' to invent '${field.invent.as}', which takes ${known.size ? [...known].join(', ') : 'no arguments'}`, warnings);
        }
      }
      continue;
    }
    // Three ways a name comes out wrong, and each needs its own test.
    //
    // Sorted letters catch a *transposition*: `ibna` and `iban` are the same multiset, and that is
    // what a typed name mostly gets wrong. A shared prefix catches a name *half-remembered*.
    //
    // And an abbreviation drops letters rather than moving them, so it is a **subsequence** of what
    // it abbreviates — `alnum` of `alphaNumeric`, `fname` of `firstName`, `amt` of `amount`. Neither
    // of the other two sees it: the letters are not the same multiset, and the prefix diverges at
    // the third character, which is exactly where an abbreviation starts leaving things out. That
    // was the whole of what `alnum` got when it stopped being an inventor — a warning with nothing
    // in it, for the one rename anybody was going to hit.
    const letters = (name) => [...name.toLowerCase()].sort().join('');
    const abbreviates = (short, long) => {
      let i = 0;
      for (const ch of long.toLowerCase()) if (i < short.length && short[i].toLowerCase() === ch) i += 1;
      return i === short.length;
    };
    const wanted = field.invent.as;
    const near = inventorNames.filter(
      (name) => letters(name) === letters(wanted)
        // Three, not one: a shorter query is a subsequence of half the list, and a suggestion that
        // names half the list is not one.
        || (wanted.length >= 3 && name.toLowerCase().startsWith(wanted.slice(0, 3).toLowerCase()))
        || (wanted.length >= 3 && abbreviates(wanted, name)),
    );
    at(where, `Field '${field.name}' invents '${field.invent.as}', which is not an inventor${near.length ? ` — did you mean ${near.join(' or ')}?` : ''}`, warnings);
  }
}

/**
 * A part or a step naming a file that `config/assets/` has not got.
 *
 * A warning rather than an error, for the reason a missing behaviour pack gets one: the file may be
 * on the machine this config is *going* to, and refusing to save a document because a colleague's
 * checkout has not got the scan yet would make a config unshareable. What it costs is that delivery,
 * which says the same sentence at send time and names the same part.
 *
 * A name with `{{ }}` in it is not checked at all, and that is not a gap: which file it is, is an
 * answer the form gives, so no name is wrong here until a delivery picks one. The store is read once
 * per validation and handed in — this runs on every keystroke in the designer.
 */
function checkFiles(channel, where, at, warnings, held) {
  const literal = (asset) => {
    const name = String(asset ?? '').trim();
    return !name || name.includes('{{') ? null : name;
  };
  const missing = (name, what, ending) =>
    at(
      where,
      `${what} carries '${name}', which is not in config/assets/. Upload it in the designer, attach it to a send, or ${ending}.`,
      warnings,
    );

  // The channel's own body, before its parts: a file *is* the document here, so there is no JSON
  // half and no `$body` — which is also why a channel declaring both is worth a word. The parts are
  // what a multipart request sends, and the file named beside them would go nowhere.
  if (carries(channel.request)) {
    if (String(channel.request.contentType ?? '').startsWith('multipart/')) {
      at(where, `${channel.name} carries a file and sends multipart, so its parts are the body and that file is never sent. Put the file on a part instead.`, warnings);
    }
    const name = literal(channel.request.asset);
    if (name && !held().has(name)) missing(name, `${channel.name}`, 'that delivery fails saying so');
    else if (name && (channel.request.contentType ?? 'application/json') === 'application/json' && contentTypeFor(name) !== 'application/json') {
      at(where, `${channel.name} sends '${name}' as application/json, so the app will read it as a document rather than a file. That file is ${contentTypeFor(name)}.`, warnings);
    }
  }

  (channel.request.parts ?? []).forEach((part, index) => {
    const what = `Part '${part?.name || index + 1}'`;
    // Both spellings on one part is not an error — the file wins, every delivery, predictably — but
    // it is a value somebody wrote that nothing will ever send.
    if (carries(part) && part.value !== undefined && part.value !== null && part.value !== '') {
      at(where, `${what} carries a file and also holds a value. The file is what gets sent; the value goes nowhere.`, warnings);
    }
    const name = literal(part?.asset);
    if (!name) return;
    if (!held().has(name)) {
      missing(name, what, 'that delivery fails saying so');
      return;
    }
    // The type a part declares is the one that goes on the wire, and the one every part starts life
    // with is `application/json`. A PDF announced as JSON is the mistake attaching a file makes
    // easy: the upload is well-formed, the app parses it, and what it says is that your scan is not
    // valid JSON.
    const declared = part.contentType ?? 'application/json';
    const actual = contentTypeFor(name);
    if (declared === 'application/json' && actual !== 'application/json') {
      at(where, `${what} carries '${name}' but declares application/json, so the app will read it as a document rather than a file. That file is ${actual}.`, warnings);
    }
  });

  for (const step of channel.request.steps) {
    const name = literal(step.asset);
    if (name && !held().has(name)) missing(name, `Step '${step.as}'`, 'the delivery ends at that step saying so');
  }

  // And a file named inside an *expression*: `assetBase64('order.pdf')`, for a payload that carries
  // its document rather than travelling beside one. Same check, same reason — the name is written
  // down in this config, so it can be wrong in this config. The scan itself lives in lib/assets.mjs,
  // because the channel listing offers a slot for every name it finds and the two have to agree.
  for (const named of namedInExpressions(channel.request)) {
    if (!held().has(named)) missing(named, channel.name, 'that delivery fails saying so');
  }
}

/**
 * A derived value that shadows something, or that nothing could read.
 *
 * `derived` binds at the top of the delivery's scope, beside `values`, beside a step's `as` and
 * beside every function an expression can call. That is what makes `{{ customer.firstName }}` read
 * the way it does, and it is also what makes a badly chosen name quietly expensive: a value called
 * `sum` takes `sum()` away from every template on the channel, and one called `values` takes the
 * form away from all of them. Neither fails. They render something else, once, into a document that
 * has already gone out.
 *
 * Errors rather than warnings, which most of what is judged here is not. A warning is a config that
 * runs and probably does not mean what you meant; this is a config whose *other* expressions have
 * stopped meaning what they say, and there is no reading of it that is what anybody wanted.
 */
function checkDerived(channel, where, at, warnings) {
  const seen = new Set();
  const steps = new Set(channel.request.steps.map((step) => step.as));
  for (const entry of channel.derived) {
    if (seen.has(entry.name)) {
      at(where, `Two derived values on ${channel.name} are called '${entry.name}' — the lower one wins, and the one above it is written down for nothing`);
    }
    seen.add(entry.name);
    if (DELIVERY_NAMES.has(entry.name)) {
      const what = Object.hasOwn(standardFunctions, entry.name)
        ? `\`${entry.name}()\` is a function every template here can call`
        : `\`${entry.name}\` is already in scope on every delivery`;
      at(where, `A derived value on ${channel.name} cannot be called '${entry.name}' — ${what}, and this would take it away from the templates that use it. Give it a name of its own.`);
    }
    // A step is bound *after* the derived values, so this one does not shadow: it is shadowed,
    // halfway through the delivery, and the templates above and below the step read two different
    // things through one name. Worse than a collision that at least stays still.
    if (steps.has(entry.name)) {
      at(where, `Derived value '${entry.name}' on ${channel.name} has the name of a step, so everything after that step reads the step's answer under it instead`);
    }
    if (entry.value === null || entry.value === undefined || String(entry.value).trim() === '') {
      at(where, `Derived value '${entry.name}' on ${channel.name} has no template, so it is null everywhere it is read`, warnings);
    }
  }
}

/**
 * A box on the form that nothing sends.
 *
 * `fields` is a promise: this is what the channel asks you before it delivers, so every one of them
 * is a control somebody will reach for. A field no template reads keeps that promise's shape and
 * none of its substance — the box is there, the answer goes into `values`, and `values` is where it
 * stops. Nothing refuses, nothing is logged, and the delivery goes out looking exactly like the one
 * you meant to change.
 *
 * The case this was written for is a **select over the store**: options `order.pdf` and `scan.pdf`,
 * a hint reading "which document this delivery carries", and a part still holding
 * `"asset": "order.pdf"` as a literal. Every delivery carries `order.pdf`, the select spins the
 * choice per delivery from the seed, and the two facts never meet. `"asset": "{{ values.file }}"` is
 * the whole fix, and there is no way to find that out from a run: it succeeds, and what it sends is
 * a document nobody chose.
 *
 * A warning rather than an error, because a field can be written before the template that reads it.
 *
 * **Three things it deliberately does not judge.** A `generator` builds its delivery in JavaScript,
 * where the fields are read by code this cannot see. An `adhoc` channel sends whatever is typed and
 * has no template at all. And a template naming `values` *whole* — `merge($body, values)` — reads
 * every field there is, so the question stops being answerable and the check steps aside rather than
 * guessing. `showWhen` counts as a reader: a field whose only job is to decide whether another one
 * is asked is doing a job.
 */
function checkFieldsRead(channel, where, at, warnings) {
  if (channel.generator || channel.adhoc || !channel.fields?.length) return;
  const read = [
    ...sources(channel.request),
    ...sources(channel.destination),
    // Raw, not through `sources`: a `showWhen` is the expression itself rather than a template with
    // one inside it — see how the console runs it.
    ...channel.fields.map((field) => field.showWhen).filter(Boolean),
    // A derived value reads the form on the form's behalf, and it is the whole reason a field would
    // stop being mentioned in the request: moving `values.match` out of six copies of a ternary and
    // into one derived value must not make the field that feeds it look unread.
    ...sources(channel.derived.map((entry) => entry.value)),
  ].join('\n');

  // `values` on its own, not followed by a `.` or a `[`: the whole bag, read at once.
  if (/\bvalues\b\s*(?![.[\w])/.test(read)) return;

  for (const field of channel.fields) {
    const name = field.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const reads = new RegExp(`\\bvalues\\s*\\.\\s*${name}\\b|\\bvalues\\s*\\[\\s*(['"\`])${name}\\1`);
    if (reads.test(read)) continue;
    at(
      where,
      `Field '${field.name}' is on ${channel.name}'s form and nothing reads it — no template in this channel mentions \`values.${field.name}\`, so answering it changes nothing about what gets sent. Read it where it belongs (a part's \`"asset": "{{ values.${field.name} }}"\`, a value, the body), or drop the field.`,
      warnings,
    );
  }
}

/** Whether this channel, part or step carries a file at all — the same test the sender makes, and
 *  for the same reason: an `asset` of `""` is nothing named, not a file wanted. */
const carries = (owner) => owner?.asset !== undefined && owner?.asset !== null && String(owner.asset).trim() !== '';

/**
 * Everything wrong with this config, as a list a form can put beside the field that caused it.
 *
 * Split into `errors` (the server would not do what the file says) and `warnings` (it would, but
 * probably not what you meant). Saving a config with warnings is allowed and saving one with errors
 * is not — a duplicate route is a coin toss about which handler answers, and finding out at request
 * time is worse than being told here.
 */
export function validate(config) {
  const errors = [];
  const warnings = [];
  const at = (where, message, list = errors) => list.push({ where, message });

  if (!Number.isInteger(config.server.port) || config.server.port < 1 || config.server.port > 65535) {
    at('server.port', `'${config.server.port}' is not a port number`);
  }
  if (!config.core.name?.trim()) at('core.name', 'The core service needs a name — it is the label in the middle of the map');
  if (config.core.baseUrl && !/^https?:\/\//.test(config.core.baseUrl)) {
    at('core.baseUrl', 'Should start with http:// or https:// — this is where deliveries are sent');
  }
  if (!MODES.includes(config.server.mode)) {
    at('server.mode', `'${config.server.mode}' is not a mode — it is one of ${MODES.join(' or ')}`);
  }

  const transportKeys = new Set(config.transports.map((transport) => transport.key));
  const seenRoutes = new Map();
  // Read from disk at most once per validation, and only when a channel actually names a file.
  let heldFiles = null;
  const held = () => (heldFiles ??= new Set(assetNames()));

  // What a transport says about itself, judged before anything that names one. Warnings throughout:
  // every one of these is a config this server will happily load and hold — nothing here is dialled
  // from this process — and the reader of a `database` transport is a behaviour pack that may know
  // something this build does not. Being told beats being refused.
  for (const transport of config.transports) {
    if (transport.kind === 'sqs' || transport.kind === 'sns') {
      const where = `transports.${transport.key}`;
      if (transport.kind === 'sqs' && !SQS_PROTOCOLS.includes(transport.protocol ?? 'json')) {
        at(where, `'${transport.key}' asks for the '${transport.protocol}' protocol, which is not one of ${SQS_PROTOCOLS.join(', ')} — it will send ${SQS_PROTOCOLS[0]}`, warnings);
      }
      if (transport.endpoint && !/^https?:\/\//.test(transport.endpoint)) {
        at(where, `'${transport.key}' has an endpoint of '${transport.endpoint}', which names no scheme — it should start with http:// or https://`, warnings);
      }
      // The one this exists for. A key written down here is a key in a document the team commits,
      // and the field is blank by default precisely so the environment can answer instead. Said as a
      // fact about where it ends up rather than as advice: whoever is pointing this at a sandbox
      // account on purpose has heard it and can carry on.
      if (transport.secretAccessKey) {
        at(
          where,
          `'${transport.key}' carries a secret access key, and this document is the one the team commits. ` +
            `Left blank it is read from AWS_SECRET_ACCESS_KEY in the environment instead.`,
          warnings,
        );
      }
      continue;
    }
    if (transport.kind !== 'database') continue;
    const where = `transports.${transport.key}`;
    // What a pack would get if it asked right now. Empty means there is nothing to give it: an
    // engine with no URL form of its own and nobody having written one down.
    const dialable = connectionUrl(transport);
    if (!knownEngine(transport.engine)) {
      at(
        where,
        `'${transport.key}' is a ${transport.engine ? `'${transport.engine}'` : 'nameless'} database, which is not one of ` +
          `${DATABASE_ENGINES.map((engine) => engine.value).join(', ')}. ` +
          (dialable
            ? `Its 'url' says how to reach it, so that is all a pack needs — set the engine to 'other' to say so on purpose.`
            : `The settings are still written down, but no connection string can be worked out from them: write the whole one in 'url'.`),
        warnings,
      );
    } else if (!dialable) {
      // `other` is the deliberate version of the same gap, and the only field that closes it is the
      // one that says the whole string. Without it there is a database on the map that nothing can
      // reach — a failure a pack reports as `undefined` at its first query, three layers from here.
      at(where, `'${transport.key}' is an engine this build has no URL form for and names no 'url' of its own, so nothing can be dialled from it`, warnings);
    }
    if (transport.ssl && !SSL_MODES.some((mode) => mode.value === transport.ssl)) {
      at(where, `'${transport.key}' asks for SSL mode '${transport.ssl}', which is not one of ${SSL_MODES.map((mode) => mode.value).join(', ')}`, warnings);
    }
    // A certificate is a path inside *this* container, and a pack reading a path that is not mounted
    // gets a TLS error at its first connection rather than a missing file — worth saying which of the
    // two it is while the field is still on screen.
    if (transport.ssl === 'disable' && (transport.sslRootCert || transport.sslCert || transport.sslKey)) {
      at(where, `'${transport.key}' names certificates but has SSL set to 'disable', so none of them is used`, warnings);
    }
  }

  // The catalogue, judged before anything that points at it. One problem per schema rather than a
  // list: the first thing wrong with a definition is usually the only true thing about it, and the
  // second is a consequence being reported as a peer. See lib/schemas.mjs.
  for (const schema of config.schemas) {
    const problem = schemaProblem(schema);
    if (problem) at(`schemas.${schema.key}`, problem);
    // An import that is not in the folder and that nothing here needed: right for this server, and
    // a consumer resolving the schema from the registry will still go looking for it.
    const warning = problem ? null : schemaWarning(schema);
    if (warning) at(`schemas.${schema.key}`, warning, warnings);
  }

  for (const service of config.services) {
    if (!service.endpoints.length) at(`services.${service.key}`, `${service.name} has no endpoints, so nothing reaches it`, warnings);
    // Judged against the document's own mode, not against `mode()`. A config saved as `mock` and run
    // with ANTIPODE_MODE=proxy is a deployment decision made after this file was written, and
    // refusing to save it here would be this server second-guessing an environment it cannot see —
    // so a `uri` is checked whenever one is written down, and *required* only when the document
    // itself asks to proxy. The runtime answers the other case with a 502 that says which service.
    if (service.uri && !/^https?:\/\//.test(service.uri)) {
      at(`services.${service.key}.uri`, `'${service.uri}' names no scheme — it should start with http:// or https://`);
    }
    if (config.server.mode === 'proxy' && service.enabled && !service.uri) {
      at(`services.${service.key}.uri`, `The mode is proxy and ${service.name} has no uri — it is the base-url the app used before it was pointed here`);
    }
    const collectionKeys = new Set();
    for (const collection of service.collections) {
      const where = `services.${service.key}.collections.${collection.key}`;
      if (collectionKeys.has(collection.key)) at(where, `${service.name} has two collections called '${collection.key}'`);
      collectionKeys.add(collection.key);
      if (!collection.at.trim()) at(where, 'Needs a path into the state — which part of it holds these records');
      // A read-only collection is one you look at; having no `add` form is the point of it.
      if (!collection.fields.length && !collection.readOnly) {
        at(where, `'${collection.label}' declares no fields, so nothing can be added through a form`, warnings);
      }
      // `required` is a promise the form makes and a read-only collection has no form to make it —
      // the app writes those records, and this server is in no position to refuse one.
      const demanded = collection.fields.filter((field) => field.required);
      if (collection.readOnly && demanded.length) {
        at(where, `'${collection.label}' is read-only, so ${demanded.map((field) => `'${field.name}'`).join(', ')} being required decides nothing — nothing is added through a form here`, warnings);
      }
      // A seed that cannot make a whole record, said here rather than by the first call that reads
      // one of them. Counted rather than listed: a seed of two hundred customers missing a name is
      // one thing wrong with it, not two hundred.
      const gaps = seedGaps(service, collection, config);
      if (gaps.length) {
        const named = [...new Set(gaps.flatMap((gap) => gap.missing))];
        const subject = gaps.length === 1
          ? `The seed record at '${gaps[0].where}' in '${collection.label}' leaves`
          : `${gaps.length} seed records in '${collection.label}' leave`;
        at(
          where,
          `${subject} ${named.map((name) => `'${name}'`).join(', ')} empty, and ${named.length === 1 ? 'it is required' : 'they are required'}. Fill ${named.length === 1 ? 'it' : 'them'} in, or give the field a default or an invent so a blank fills itself.`,
          warnings,
        );
      }
    }
    for (const endpoint of service.endpoints) {
      const where = `services.${service.key}.endpoints.${endpoint.id}`;
      try {
        new RegExp(endpoint.match);
      } catch (e) {
        at(where, `Path does not compile: ${e.message}`);
      }
      const route = `${endpoint.method} ${endpoint.match}`;
      if (seenRoutes.has(route)) {
        at(where, `${endpoint.method} ${endpoint.path} is already answered by ${seenRoutes.get(route)} — the first one wins and this never runs`);
      } else {
        seenRoutes.set(route, service.name);
      }
      if (endpoint.path.startsWith('/__admin')) at(where, '/__admin is this server\'s own API and cannot be mocked over');
      // A pack belongs in the repository of the service it stands in for and is mounted in here, so
      // a config that names one this checkout cannot see is a config that arrived without its pack.
      // A warning rather than an error: that is exactly what a colleague's first clone looks like,
      // and refusing to save would make the config unshareable. But the endpoint answers 501 until
      // the pack is mounted, and learning that from the 501 is worse than learning it here.
      if (endpoint.behavior && !handlerFor(endpoint.behavior)) {
        at(where, `${endpoint.method} ${endpoint.path} is answered by '${endpoint.behavior}', which no mounted pack publishes — it answers 501 until one does`, warnings);
      }
      for (const emit of endpoint.respond.emit) {
        if (emit.transport && !transportKeys.has(emit.transport)) at(where, `Emits to transport '${emit.transport}', which is not configured`);
        unsendable(config, emit.transport, where, `${endpoint.method} ${endpoint.path} emits`, at, warnings);
        const wire = config.transports.find((transport) => transport.key === emit.transport)?.kind ?? 'http';
        serdeProblems(config, emit, wire, where, `${endpoint.method} ${endpoint.path}'s emit to '${emit.target}'`, at, warnings);
        // A tombstone ignores its payload, so one written next to a body is somebody expecting the
        // body to go — the mistake is silent otherwise, since the record is sent and the queue moves.
        if (emit.format === 'tombstone' && emit.payload !== null) {
          at(where, `${endpoint.method} ${endpoint.path} emits a tombstone to '${emit.target}', so its payload is not sent`, warnings);
        }
        if (emit.keyFormat !== 'string' && !emit.key) {
          at(where, `${endpoint.method} ${endpoint.path} says its emit key is '${emit.keyFormat}' but names no key, so nothing is encoded`, warnings);
        }
      }
    }
  }

  for (const channel of config.channels) {
    const where = `channels.${channel.key}`;
    if (channel.kind === 'http' && !channel.adhoc && !channel.request.url) {
      at(where, `${channel.name} sends over HTTP but has no URL`);
    }
    /**
     * A channel aimed at neither the app nor anything else this document knows about.
     *
     * Going around the app is a legitimate thing to configure — a channel pointed at a mocked
     * system's own path is how you drive that system directly — and the map draws it as an arch
     * over the core rather than through it. But that arch has to land on a card, and an address
     * nothing here claims has none: nothing draws it, no counter buckets it, and the only evidence
     * it is not going where its author thinks is a 404 in the server's terminal.
     *
     * A warning rather than an error, because it is a document that runs. `landingOf` returns
     * `null` for a URL that cannot be resolved until send time, so a channel whose address comes
     * out of a step is not accused of anything here.
     */
    if (!channel.adhoc) {
      const at404 = landingOf(config, channel);
      if (at404 && !at404.service) {
        at(where, `${channel.name} sends to '${at404.url}', which is neither ${config.core.name} nor any system configured here — nothing will answer it`, warnings);
      }
    }
    if (hasDestination(channel) && !channel.destination.target) {
      at(where, `${channel.name} sends over ${labelOf(channel.kind)} but names no ${destinationWord(channel.kind)}`);
    }
    if (channel.destination.transport && !transportKeys.has(channel.destination.transport)) {
      at(where, `Sends over transport '${channel.destination.transport}', which is not configured`);
    }
    // Only the async kinds: an HTTP channel names its own URL and content type on `request` and
    // never reaches `destination` at all, so judging its format would be judging a field nothing reads.
    if (hasDestination(channel)) {
      serdeProblems(config, channel.destination, channel.kind, where, `${channel.name}`, at, warnings);
      if (channel.destination.format === 'tombstone' && channel.request.body !== null) {
        at(where, `${channel.name} sends a tombstone, so the body it renders is not sent`, warnings);
      }
      if (channel.destination.keyFormat !== 'string' && !channel.destination.key) {
        at(where, `${channel.name} says its key is '${channel.destination.keyFormat}' but names no key, so nothing is encoded`, warnings);
      }
    }
    unsendable(config, channel.destination.transport, where, `${channel.name} sends`, at, warnings);
    // A step's `via` is the one place a transport is *dialled* rather than published down, so
    // `unsendable` is the wrong check for it: an `s3` here is the point, not the mistake. What is
    // worth catching is the same typo `destination.transport` gets caught for — a key naming nothing,
    // which silently falls back to the URL's own authority and fails much later, as a 403 from a
    // signature that was fine.
    for (const step of channel.request.steps) {
      if (!step.url) continue;
      if (step.via && !transportKeys.has(step.via)) {
        at(where, `Step '${step.as}' connects via transport '${step.via}', which is not configured`);
      }
    }
    if (channel.generator && !generatorFor(channel.generator)) {
      at(where, `${channel.name} builds its payload with '${channel.generator}', which no mounted pack publishes — sending answers 501 until one does`, warnings);
    }
    // A multipart channel renders a document and then has to say which part carries it. `"$body"` is
    // that sentence, and a channel that has lost it sends the file with none of the fields that
    // describe it — which the app reads as a scan of nothing in particular. Worth checking now that
    // a part can be switched to a file, because the switch takes the part's value with it.
    if (
      String(channel.request.contentType).startsWith('multipart/') &&
      channel.request.body !== null &&
      channel.request.body !== undefined &&
      channel.request.parts.length &&
      !channel.request.parts.some((part) => part?.value === '$body')
    ) {
      at(where, `${channel.name} renders a payload and no part carries it. One of them needs "value": "$body", or the document goes nowhere and only the file arrives.`, warnings);
    }
    checkFiles(channel, where, at, warnings, held);
    checkDerived(channel, where, at, warnings);
    checkFieldsRead(channel, where, at, warnings);
    checkInvention(channel.fields, where, at, warnings);
  }

  if (!config.services.length && !config.channels.length) {
    at('config', 'Nothing is configured yet — open the designer and drop a service on the map', warnings);
  }

  return { ok: errors.length === 0, errors, warnings };
}

// ---------------------------------------------------------------------------------------------
// Loading and saving
// ---------------------------------------------------------------------------------------------

let current = null;
let mtimeMs = 0;
const listeners = new Set();

/** The config, re-read if the file changed underneath us. */
export function config() {
  if (!existsSync(configFile)) {
    current = normalise(blankConfig());
    persist(current, 'created');
    return current;
  }
  const stat = statSync(configFile);
  if (current === null || stat.mtimeMs !== mtimeMs) {
    try {
      const parsed = JSON.parse(readFileSync(configFile, 'utf8'));
      const next = normalise(parsed);
      const changed = current !== null;
      current = next;
      mtimeMs = stat.mtimeMs;
      if (changed) announce('file');
    } catch (e) {
      console.error(`[config] ${configFile} is not valid JSON (${e.message}) — keeping the last good config`);
      if (current === null) current = normalise(blankConfig());
    }
  }
  return current;
}

/**
 * Replace the config on disk and in memory, and tell everything that draws itself from it.
 *
 * Refuses a config with errors: the caller gets them back to show, and the running server keeps
 * answering with the topology it already had. A half-applied config would be the worst of both — the
 * router rebuilt around routes the file no longer describes.
 */
export function save(input, { reason = 'saved', force = false } = {}) {
  const next = normalise(input);
  const verdict = validate(next);
  if (!verdict.ok && !force) return { ok: false, ...verdict };

  next.meta.updatedAt = new Date().toISOString();
  archive();
  persist(next, reason);
  const previousPort = current?.server.port;
  current = next;
  announce(reason, { portChanged: previousPort !== undefined && previousPort !== next.server.port });
  return { ok: true, config: next, ...verdict };
}

function persist(document, reason) {
  mkdirSync(configDir, { recursive: true });
  const tmp = `${configFile}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(document, null, 2)}\n`);
  renameSync(tmp, configFile);
  mtimeMs = statSync(configFile).mtimeMs;
  console.log(`[config] ${reason} — ${document.services.length} service(s), ${document.channels.length} channel(s), port ${document.server.port}`);
}

/** The document about to be replaced, kept under `config/history/`. Nothing here is precious enough
 *  for git and every save is somebody in a hurry, so twenty of them is the right amount of net. */
function archive() {
  if (!existsSync(configFile)) return;
  try {
    mkdirSync(historyDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    writeFileSync(join(historyDir, `antipode-${stamp}.json`), readFileSync(configFile));
    const kept = readdirSync(historyDir).filter((file) => file.endsWith('.json')).sort();
    kept.slice(0, Math.max(0, kept.length - HISTORY_KEPT)).forEach((file) => rmSync(join(historyDir, file), { force: true }));
  } catch (e) {
    console.warn(`[config] could not archive the previous config: ${e.message}`);
  }
}

export function history() {
  if (!existsSync(historyDir)) return [];
  return readdirSync(historyDir)
    .filter((file) => file.endsWith('.json'))
    .sort()
    .reverse()
    .map((file) => ({ file, at: statSync(join(historyDir, file)).mtime.toISOString(), bytes: statSync(join(historyDir, file)).size }));
}

export function readHistory(file) {
  const target = join(historyDir, file.replace(/[^\w.-]/g, ''));
  if (!existsSync(target)) return null;
  return JSON.parse(readFileSync(target, 'utf8'));
}

export function onChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function announce(reason, detail = {}) {
  for (const listener of listeners) {
    try {
      listener(current, { reason, ...detail });
    } catch (e) {
      console.error(`[config] a reload listener threw: ${e.stack}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------------------------

/**
 * Where a loadable world can come from.
 *
 * Two places, because a preset and a behaviour pack are two halves of the same thing. `presets/` is
 * this server's own shelf — `starter`, and whatever you drop beside it. A directory pack carries its
 * world in `preset.json`, so mounting the pack is all it takes for its topology to appear in the
 * list: a product's stand-ins and the config that arranges them travel together, and neither is much
 * use holding the other's hand across two repositories.
 *
 * `presets/` wins a name clash, so a checkout can override a mounted pack's world without editing
 * the mount.
 */
function presetFiles() {
  const found = new Map();
  for (const [key, entry] of packFiles()) {
    const file = join(dirname(entry), 'preset.json');
    if (existsSync(file)) found.set(key, file);
  }
  if (existsSync(presetDir)) {
    for (const file of readdirSync(presetDir).filter((entry) => entry.endsWith('.json'))) {
      found.set(file.replace(/\.json$/, ''), join(presetDir, file));
    }
  }
  return found;
}

/**
 * The world that is not a file.
 *
 * `blankConfig()` is already this server's own answer to "nothing configured", and the dialog that
 * offers to start from a world someone else built is exactly where the offer to start from nobody's
 * belongs — otherwise the way back to an empty map is to delete six services by hand, or to know
 * that deleting `config/antipode.json` does it. Derived rather than shipped as `presets/empty.json`,
 * so a field added to a blank config is in this preset the same day instead of drifting from it. A
 * real `presets/empty.json` still wins, on the rule every other name clash here follows.
 */
const EMPTY_PRESET = {
  key: 'empty',
  name: 'Empty',
  description:
    'Nothing configured: your service on its port, and no systems or channels around it. Start here when the world you need is not one of these \u2014 what you have now is kept under config/history/, so this is not the end of it.',
};

/**
 * The example worlds on offer, as the designer's preset dialog lists them, smallest first.
 *
 * Reading down the shelf is reading up in how much has already been decided for you: nothing, then
 * a shop with four endpoints in it, then the six-system world this server grew up as. Empty is on
 * top because it is the only card that assumes nothing about what you are building, and the one you
 * want when the world you need is not on the shelf at all. A directory pack that ships a large
 * `preset.json` lands at the bottom on its size rather than on the accident of packs being read
 * before `presets/`, and the key breaks a tie so the list does not shuffle between reloads.
 */
export function presets() {
  const shelf = [...presetFiles()].map(([key, file]) => {
    const document = JSON.parse(readFileSync(file, 'utf8'));
    return {
      key,
      name: document.meta?.name ?? key,
      description: document.meta?.description ?? '',
      services: (document.services ?? []).length,
      channels: (document.channels ?? []).length,
    };
  });
  if (!shelf.some((preset) => preset.key === EMPTY_PRESET.key)) shelf.push({ ...EMPTY_PRESET, services: 0, channels: 0 });
  const weight = (preset) => preset.services + preset.channels;
  return shelf.sort((a, b) => weight(a) - weight(b) || a.key.localeCompare(b.key));
}

export function readPreset(key) {
  const wanted = String(key).replace(/[^\w-]/g, '');
  const file = presetFiles().get(wanted);
  if (file) return JSON.parse(readFileSync(file, 'utf8'));
  // Its own meta, not the list entry's: `meta` describes the config you are now editing, and one
  // that says "Empty" would be a document named after the shelf it came off.
  return wanted === EMPTY_PRESET.key ? blankConfig() : null;
}

export { root };
