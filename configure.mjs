/**
 * `/__admin/config` — the API the designer is a front end for.
 *
 * Everything here edits one document, `config/antipode.json`, and every write goes through
 * `config.save`, which normalises, validates and archives before it persists. That is deliberate and
 * it is the reason there are twenty routes rather than one `PUT`: a designer that could only replace
 * the whole document would make dragging a node a read-modify-write race against every other tab
 * open on the same server, and the one thing a config editor must never do is quietly lose the
 * endpoint somebody added while you were moving a card.
 *
 * So the granular routes each read the current document, change one thing in it, and save. The
 * whole-document `PUT` stays for import, export, and for anyone who would rather edit JSON.
 *
 * **A save is not a restart.** Routes are rebuilt in place, so a new endpoint answers on the next
 * request. Only the port cannot change under a running listener, and `POST /__admin/restart` is that
 * one case — it rebinds, it does not exec a new process, so nothing in `data/` is disturbed.
 */

import { json, selfBaseUrl, text } from './lib/http.mjs';
import { sow } from './lib/collections.mjs';
import { checkExpressions, tryEndpoint } from './lib/engine.mjs';
import { checkEncoding, deliver } from './lib/channels.mjs';
import { catalogue } from './lib/behaviors.mjs';
import { inventorCatalogue } from './lib/invent.mjs';
import { lazyCatalogue, lazyFunctions, render, roots, run, sources } from './lib/expr.mjs';
import { functionCatalogue, standardFunctions } from './lib/functions.mjs';
import { encodeJson, marked } from './lib/money.mjs';
import { forgetStore, storeFor } from './lib/store.mjs';
import { FORMATS, FRAMED_KINDS, FRAMINGS, IMPLIED_FRAMINGS, KEY_FORMATS, SCHEMA_FORMATS } from './lib/serde.mjs';
import { SCHEMA_KINDS, schemaFiles } from './lib/schemas.mjs';
import { DATABASE_ENGINES, SSL_MODES } from './lib/database.mjs';
import {
  FIELD_TYPES,
  HTTP_METHODS,
  CHANNEL_KINDS,
  KINDS,
  MODES,
  TRANSPORT_KINDS,
  SENDABLE_KINDS,
  blankConfig,
  blankTransport,
  config,
  history,
  normalise,
  presets,
  readHistory,
  readPreset,
  save,
  validate,
} from './lib/config.mjs';

/**
 * Read the document, change it, save it — the shape every write here has.
 *
 * `change` returns what the route answers with when the save succeeds. `after` is for the writes
 * that also touch something outside the document — `data/<service>.json`, so far — and it runs
 * **after** the save and against the *saved* config rather than the draft. Both halves of that
 * matter: a mutator that had already overwritten a live world before `save` rejected the document
 * would leave the two disagreeing with nothing to say so, and a draft is the config before
 * `normalise` has been over it, which is to say before a field has its `invent` in the shape the
 * thing reading it expects.
 */
function edit(change, reason, after) {
  const draft = structuredClone(config());
  let answer;
  try {
    answer = change(draft);
  } catch (e) {
    return text(400, e.message);
  }
  if (answer && answer.status) return answer; // the mutator refused, with its own response

  const result = save(draft, { reason });
  if (!result.ok) return json(422, { error: 'The config would not be valid', errors: result.errors, warnings: result.warnings });
  after?.(result.config);
  return json(200, { ok: true, warnings: result.warnings, ...(answer ?? {}), config: result.config });
}

const serviceIn = (draft, key) => draft.services.find((service) => service.key === key);
const channelIn = (draft, key) => draft.channels.find((channel) => channel.key === key);

const missing = (what) => {
  const error = new Error(what);
  error.notFound = true;
  throw error;
};

// ---------------------------------------------------------------------------------------------
// What the designer needs to know to draw its forms
// ---------------------------------------------------------------------------------------------

/**
 * The vocabulary, served rather than duplicated.
 *
 * The designer is one HTML file with no build step, and the temptation is to hardcode the method
 * list, the mutation verbs and the function names into it. Then adding a function to
 * `lib/functions.mjs` silently leaves the editor's autocomplete a version behind, which is the exact
 * failure this whole change exists to stop: two copies of the truth, one of them wrong.
 */
const schema = () =>
  json(200, {
    methods: HTTP_METHODS,
    // What `server.mode` may be, so the designer's picker is not a second copy of the list. The
    // environment can overrule the saved value at run time (see `mode` in lib/config.mjs), which is
    // why the panel says so rather than showing the live answer — this is the document's field.
    modes: MODES,
    // The whole table, so a reader gets the label and the destination word with the value rather
    // than holding its own idea of either. The three lists below are still served because they are
    // what the designer's pickers iterate, and all three are derived from this one.
    kinds: KINDS,
    transportKinds: TRANSPORT_KINDS,
    // The subset a channel or an emit can actually deliver over. The rest are connection detail for
    // a behaviour pack — see TRANSPORT_KINDS in lib/config.mjs for why both lists exist.
    sendableKinds: SENDABLE_KINDS,
    // Off the vocabulary rather than written out again — this was the fourth copy of the list, and
    // the one that would have left a new wire unofferable in the designer while the server sent
    // down it perfectly. See CHANNEL_KINDS in lib/config.mjs.
    channelKinds: CHANNEL_KINDS,
    // Which databases a `database` transport may name, the port each one listens on so the designer
    // can move it when the engine changes, and the five things "encrypted" can mean. All three come
    // from lib/database.mjs, which is also the file the designer imports to show what a pack will
    // read — the vocabulary and the thing that uses it stay one file, and the designer holds neither.
    databaseEngines: DATABASE_ENGINES,
    sslModes: SSL_MODES,
    // What each kind starts as, so the designer can fill in the settings of a kind somebody has just
    // switched to without holding its own idea of what those are. `blankTransport` is where a fresh
    // transport of every kind is already decided — this is that function, answered over HTTP.
    transportDefaults: Object.fromEntries(TRANSPORT_KINDS.map((kind) => [kind, blankTransport(kind, '')])),
    // How a message is encoded, and how its key is — the lists `validate` judges a destination and an
    // emit against, served here for the same reason the rest of this object is: a designer holding
    // its own copy would offer a format this build cannot encode, and the refusal would arrive at
    // send time from lib/serde.mjs rather than while somebody was writing it down.
    messageFormats: FORMATS,
    messageKeyFormats: KEY_FORMATS,
    // What goes in *front* of the body, which is a separate question from what the body is — see
    // FRAMINGS in lib/serde.mjs. Served rather than inferred, so a designer offering "confluent" and
    // a server that does not frame cannot happen.
    messageFramings: FRAMINGS,
    // Which formats cannot encode without a schema, and what each one is framed as when nobody says.
    // Both are decisions in lib/serde.mjs, and the designer showing a stale copy of either would be a
    // form that offers a combination the server refuses.
    schemaFormats: SCHEMA_FORMATS,
    impliedFramings: IMPLIED_FRAMINGS,
    // …and on which wires that implication holds. Kafka's consumer reads through a registry; a
    // queue's calls parseFrom itself, so a schema format there is the bare message.
    framedKinds: FRAMED_KINDS,
    // What a `config.schemas` entry may be, and what is already sitting in `config/schemas/` for one
    // to point at. The file list is read per request, like the asset library is: a `.avsc` dropped in
    // with `cp` should be nameable without a restart.
    schemaKinds: SCHEMA_KINDS,
    schemaFiles: schemaFiles(),
    // Four, and there used to be seven. `increment`, `decimalAdd` and `decimalSubtract` were `set`
    // with one sum baked in, so the picker offered three ways of writing what its fourth entry
    // already wrote — and offered them *shorter*, which is the way a vocabulary rots. The sum goes
    // in the value now: `{{ number(state.x ?? 0) + 1 }}`, `{{ addAmount(a, b) }}`,
    // `{{ subtractAmount(a, b) }}`, or `{{ amount(cents(a) - cents(b)) }}` when it is doing more than
    // one thing. Old configs are rewritten into that on read — see RETIRED_OPS in lib/config.mjs.
    mutationOps: [
      { op: 'push', hint: 'append to the array there' },
      { op: 'merge', hint: 'fold these fields into the object there' },
      { op: 'delete', hint: 'remove what is there' },
      { op: 'set', hint: 'write this value at this path — arithmetic included, as an expression' },
    ],
    // Served rather than written twice — see FIELD_TYPES in lib/config.mjs.
    fieldTypes: FIELD_TYPES,
    // What a form field can fill itself in with, and the arguments each one takes. Served for the
    // same reason `functions` is: the designer draws its picker from this, so adding an inventor to
    // lib/invent.mjs cannot leave the editor a version behind.
    inventors: inventorCatalogue(),
    paramShapes: [
      { shape: 'any', hint: 'anything up to the next slash — {id}' },
      { shape: 'uuid', hint: '36 hex-and-dashes — {id:uuid}' },
      { shape: 'int', hint: 'digits — {page:int}' },
      { shape: 'word', hint: 'letters, digits, dash or underscore — {ref:word}' },
      { shape: '*', hint: 'the rest of the path, slashes included — {rest:*}' },
    ],
    scope: [
      { name: 'body', hint: 'the request body, parsed' },
      { name: 'params', hint: 'path parameters by name — params.id' },
      { name: 'query', hint: 'query string parameters' },
      { name: 'headers', hint: 'request headers, lower-cased' },
      { name: 'key', hint: 'the Idempotency-Key header, if there was one' },
      { name: 'state', hint: "this service's own state — data/<service>.json" },
      { name: 'services', hint: "another service's state — services.ledger.accounts" },
      { name: 'core', hint: 'the service under test: core.name, core.baseUrl' },
      { name: 'attempt', hint: 'how many times this idempotency key has been seen' },
    ],
    channelScope: [
      { name: 'values', hint: 'the form answers, invented where they were left blank — values.amount' },
      { name: 'i', hint: 'the delivery number, from 0 — and `n` from 1' },
      { name: 'count', hint: 'how many deliveries this send is making' },
      { name: 'seed', hint: 'the run seed, so a payload can carry the thing that reproduces it' },
      { name: 'services', hint: "a service's state — services.directory.customers" },
      { name: 'core', hint: 'the service under test: core.name, core.baseUrl' },
      { name: 'channel', hint: 'channel.key, channel.name' },
    ],
    // Both halves: the plain functions, and the ones taking a predicate — `filter`, `find`, `map` and
    // the rest live in lib/expr.mjs because they evaluate their second argument once per element, and
    // listing only `standardFunctions` here left them out of the vocabulary entirely.
    functions: [...Object.keys(standardFunctions), ...lazyFunctions].sort(),
    // The same list again, with what each name is for, what it takes, and an example that runs.
    // Both halves, joined here the way the names above are — see `functionCatalogue` in
    // lib/functions.mjs for why the prose sits beside the implementations and not in the browser.
    //
    // Unsorted, and that is the difference between the two lines. `functions` is a flat set to check
    // a name against, so alphabetical is the only order it could want; this one is read by a person,
    // and the order it is written in is `identity, time, text, numbers, money…` — which is an
    // argument about what the vocabulary is for. Sorting it would file `cents` between `ceil` and
    // `chance` and lose the only thing the grouping was carrying.
    functionDocs: [...functionCatalogue(), ...lazyCatalogue()],
    behaviors: catalogue(),
    // What the core's fields hold when nobody has said otherwise, so the designer can show the
    // default in a blanked field as its placeholder rather than writing the string down twice.
    coreDefaults: blankConfig().core,
  });

/**
 * What a *delivery's* expressions can read that a service's cannot.
 *
 * `POST /__admin/config/expression` puts one system's state in scope when the caller names a
 * `service`; this is the same courtesy for the other lane, for a caller that names a `channel`.
 * Without it, half the expressions in a channel body — `pad(1000 + i, 6)`, `n`, `seed` — fail in the
 * one tool built for checking an expression, and fail for a reason that has nothing to do with the
 * expression being checked.
 *
 * Delivery zero of a run of one: a bar claiming a run of two hundred would still only be showing you
 * the first of them. `seed` is the word rather than a random string because this is a rehearsal, and
 * saying so reads better than handing back an id that replays nothing.
 */
const deliveryScope = (live, key) => ({
  i: 0,
  n: 1,
  count: 1,
  seed: 'preview',
  channel: { key, name: live.channels.find((candidate) => candidate.key === key)?.name ?? key },
});

// ---------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------

export const adminRoutes = [
  { method: 'GET', pattern: /^\/__admin\/config$/, handler: () => json(200, config()) },
  {
    method: 'PUT',
    pattern: /^\/__admin\/config$/,
    handler: ({ body }) => {
      if (!body || typeof body !== 'object') return text(400, 'PUT /__admin/config expects the whole config document as JSON');
      const result = save(body, { reason: 'replaced' });
      return result.ok
        ? json(200, { ok: true, warnings: result.warnings, config: result.config })
        : json(422, { error: 'The config would not be valid', errors: result.errors, warnings: result.warnings });
    },
  },
  {
    method: 'POST',
    pattern: /^\/__admin\/config\/validate$/,
    /**
     * Judge a document without loading it — and hand back what normalisation made of it.
     *
     * The document is normalised here already; returning it is what lets a caller diff what it sent
     * against what this server understood, which is the only check that catches a misplaced or
     * misspelled key (they are dropped in silence and still answer `ok:true`). Without it the only
     * way to run that diff was `PUT` and then `GET` — writing a config in order to find out whether
     * it was right, replacing whatever world was loaded, and leaving a `data/<key>.json` behind for
     * every service key in it, correct or not.
     */
    handler: ({ body }) => {
      const document = normalise(body && typeof body === 'object' && Object.keys(body).length ? body : config());
      const verdict = validate(document);
      // Three separate questions, deliberately not merged: `validate` is whether the document is
      // *served*, `checkExpressions` is whether it will *run*, and `checkEncoding` is whether what it
      // renders is something its schema will take. Only the first can refuse a save.
      return json(200, {
        ...verdict,
        expressions: checkExpressions(document),
        encoding: checkEncoding(document),
        config: document,
      });
    },
  },
  { method: 'GET', pattern: /^\/__admin\/config\/schema$/, handler: schema },

  // -- the small pieces, so a drag is one small write --------------------------------------------
  {
    method: 'PUT',
    pattern: /^\/__admin\/config\/core$/,
    handler: ({ body }) => edit((draft) => void Object.assign(draft.core, body ?? {}), 'core updated'),
  },
  {
    method: 'PUT',
    pattern: /^\/__admin\/config\/server$/,
    handler: ({ body }) => edit((draft) => void Object.assign(draft.server, body ?? {}), 'server updated'),
  },
  {
    method: 'PUT',
    pattern: /^\/__admin\/config\/meta$/,
    handler: ({ body }) => edit((draft) => void Object.assign(draft.meta, body ?? {}), 'meta updated'),
  },
  /**
   * Where things sit, and nothing else.
   *
   * Dragging a card fires one of these per drop, so it is deliberately the cheapest write in the
   * file: `{"core":{"x":420,"y":163},"services":{"ledger":{"x":766,"y":120}}}` and no other field is
   * read. A drag that went through the general service update would round-trip the endpoints too,
   * and moving a card would be a chance to lose one.
   */
  {
    method: 'PUT',
    pattern: /^\/__admin\/config\/layout$/,
    handler: ({ body }) =>
      edit((draft) => {
        if (body?.core) Object.assign(draft.core.layout, body.core);
        for (const [key, layout] of Object.entries(body?.services ?? {})) {
          const service = serviceIn(draft, key);
          if (service) Object.assign(service.layout, layout);
        }
        for (const [key, layout] of Object.entries(body?.channels ?? {})) {
          const channel = channelIn(draft, key);
          if (channel) Object.assign(channel.layout, layout);
        }
      }, 'layout moved'),
  },

  // -- services ---------------------------------------------------------------------------------
  {
    method: 'POST',
    pattern: /^\/__admin\/config\/services$/,
    handler: ({ body }) =>
      edit((draft) => {
        const service = { name: 'New service', sub: '', endpoints: [], seed: {}, ...(body ?? {}) };
        draft.services.push(service);
        return { created: service.name };
      }, 'service added'),
  },
  {
    method: 'PUT',
    pattern: /^\/__admin\/config\/services\/([\w-]+)$/,
    handler: ({ params, body }) =>
      edit((draft) => {
        const service = serviceIn(draft, params[0]) ?? missing(`No service '${params[0]}'`);
        Object.assign(service, body ?? {});
      }, `service ${params[0]} updated`),
  },
  {
    method: 'DELETE',
    pattern: /^\/__admin\/config\/services\/([\w-]+)$/,
    handler: ({ params }) =>
      edit((draft) => {
        const before = draft.services.length;
        draft.services = draft.services.filter((service) => service.key !== params[0]);
        if (draft.services.length === before) missing(`No service '${params[0]}'`);
        // The state file stays on disk — deleting a service in the designer should not throw away
        // the world it was standing in for, and putting the service back should find it there.
        forgetStore(params[0]);
        return { removed: params[0] };
      }, `service ${params[0]} removed`),
  },
  /** The starting state, and — because that is what you actually mean when you edit it — the live
   *  state too, unless `apply=false` says otherwise. */
  {
    method: 'PUT',
    pattern: /^\/__admin\/config\/services\/([\w-]+)\/seed$/,
    handler: ({ params, body, query }) =>
      edit(
        (draft) => {
          const service = serviceIn(draft, params[0]) ?? missing(`No service '${params[0]}'`);
          service.seed = body && typeof body === 'object' ? body : {};
          return { seeded: params[0], applied: query.apply !== 'false' };
        },
        `service ${params[0]} seed updated`,
        (saved) => {
          if (query.apply === 'false') return;
          const service = saved.services.find((candidate) => candidate.key === params[0]);
          // Sown, so what lands in `data/` is the world the seed describes rather than the seed —
          // the blanks filled from the fields, the expressions run. It is what a reset would give,
          // which is the only sensible answer to "apply this seed now".
          if (service) storeFor(params[0]).replace(sow(saved, service));
        },
      ),
  },
  /**
   * What that seed would actually make, without writing anything anywhere.
   *
   * The designer's seed form lets a cell say `{{ fullName('DE') }}` and lets a required field say
   * nothing at all, both of which are answered at *reset* time — which is a long way from the box
   * you typed them into, and a poor place to discover that an inventor's name was misspelt. So the
   * draft is sown here and handed straight back. It reads the document only for the core, and the
   * service comes off the request, so a preview reflects the collections and fields as they stand
   * in an unsaved designer rather than as they were last saved.
   */
  {
    method: 'POST',
    pattern: /^\/__admin\/config\/services\/([\w-]+)\/seed\/preview$/,
    handler: ({ params, body }) => {
      const live = config();
      const draft = body?.service && typeof body.service === 'object' ? body.service : live.services.find((candidate) => candidate.key === params[0]);
      if (!draft) return text(404, `No service '${params[0]}'`);
      const service = normalise({ core: live.core, services: [{ ...draft, key: params[0] }] }).services[0];
      try {
        return json(200, { ok: true, world: sow(live, service) });
      } catch (e) {
        // An expression that does not compile is the ordinary case here — this is where somebody
        // finds that out — so it is an answer rather than a 500.
        return json(200, { ok: false, error: e.message });
      }
    },
  },

  // -- endpoints --------------------------------------------------------------------------------
  {
    method: 'POST',
    pattern: /^\/__admin\/config\/services\/([\w-]+)\/endpoints$/,
    handler: ({ params, body }) =>
      edit((draft) => {
        const service = serviceIn(draft, params[0]) ?? missing(`No service '${params[0]}'`);
        service.endpoints.push({ method: 'GET', path: '/api/new', respond: { status: 200, body: {} }, ...(body ?? {}) });
      }, `endpoint added to ${params[0]}`),
  },
  {
    method: 'PUT',
    pattern: /^\/__admin\/config\/services\/([\w-]+)\/endpoints\/([\w-]+)$/,
    handler: ({ params, body }) =>
      edit((draft) => {
        const service = serviceIn(draft, params[0]) ?? missing(`No service '${params[0]}'`);
        const index = service.endpoints.findIndex((endpoint) => endpoint.id === params[1]);
        if (index === -1) missing(`No endpoint '${params[1]}' on ${params[0]}`);
        // Merged onto the existing one and re-normalised on save, so a PUT carrying only `latencyMs`
        // is a change to the latency rather than a request to blank the rest of it.
        service.endpoints[index] = { ...service.endpoints[index], ...(body ?? {}) };
      }, `endpoint ${params[1]} updated`),
  },
  {
    method: 'DELETE',
    pattern: /^\/__admin\/config\/services\/([\w-]+)\/endpoints\/([\w-]+)$/,
    handler: ({ params }) =>
      edit((draft) => {
        const service = serviceIn(draft, params[0]) ?? missing(`No service '${params[0]}'`);
        const before = service.endpoints.length;
        service.endpoints = service.endpoints.filter((endpoint) => endpoint.id !== params[1]);
        if (service.endpoints.length === before) missing(`No endpoint '${params[1]}' on ${params[0]}`);
      }, `endpoint ${params[1]} removed`),
  },
  /** Fire one endpoint at itself and show what it answers — without a socket, a fault rule or a row
   *  in the request log. See `tryEndpoint` for what it deliberately does *not* skip. */
  {
    method: 'POST',
    pattern: /^\/__admin\/config\/services\/([\w-]+)\/endpoints\/([\w-]+)\/try$/,
    handler: async ({ params, body }) => {
      const result = await tryEndpoint(config(), params[0], params[1], body ?? {});
      return json(result.error ? 400 : 200, result);
    },
  },

  // -- channels ---------------------------------------------------------------------------------
  {
    method: 'POST',
    pattern: /^\/__admin\/config\/channels$/,
    handler: ({ body }) =>
      edit((draft) => {
        draft.channels.push({ name: 'New channel', kind: 'http', fields: [], ...(body ?? {}) });
      }, 'channel added'),
  },
  {
    method: 'PUT',
    pattern: /^\/__admin\/config\/channels\/([\w-]+)$/,
    handler: ({ params, body }) =>
      edit((draft) => {
        const channel = channelIn(draft, params[0]) ?? missing(`No channel '${params[0]}'`);
        Object.assign(channel, body ?? {});
      }, `channel ${params[0]} updated`),
  },
  {
    method: 'DELETE',
    pattern: /^\/__admin\/config\/channels\/([\w-]+)$/,
    handler: ({ params }) =>
      edit((draft) => {
        const before = draft.channels.length;
        draft.channels = draft.channels.filter((channel) => channel.key !== params[0]);
        if (draft.channels.length === before) missing(`No channel '${params[0]}'`);
      }, `channel ${params[0]} removed`),
  },

  /**
   * What this channel would send, rendered and handed back — down no wire at all.
   *
   * `POST /__admin/channels/{key}` with `dryRun` has always answered this question, and answers it
   * about the *saved* channel. The body template is the one part of the document nobody gets right
   * first time — a `$let` bound once and read five times, a `chance()` that fires three deliveries in
   * five, a `values.…` naming a field the form does not have — and finding that out meant saving over
   * the world somebody is mid-session in, or sending. So the draft comes off the request the way a
   * seed preview’s service does, and the answer is the same dry run: the payloads, the answers they
   * were rendered from, and the problems, per delivery.
   *
   * **`documents` is the half a dry run could not give the designer.** The payloads travel back
   * through this server’s JSON writer, which unquotes a marked decimal into a number — and
   * `JSON.parse` in a browser then reads `1250.00` as `1250` and prints it back that way. A preview
   * whose whole job is to show what goes on the wire cannot be the one place the scale is lost, so
   * each document is serialised *here*, by the encoder the sender uses, and shown as the text it is.
   *
   * A generator channel is refused rather than run. Every other channel here renders; a pack is a
   * program this process would have to *call* to find out what it makes, and a route promising that
   * nothing happens cannot keep that promise while calling one. The designer offers no preview there
   * either — a channel whose payload is made by code has no body template to preview.
   */
  {
    method: 'POST',
    pattern: /^\/__admin\/config\/channels\/([\w-]+)\/preview$/,
    handler: async ({ params, body }) => {
      const live = config();
      const draft = body?.channel && typeof body.channel === 'object' ? body.channel : live.channels.find((candidate) => candidate.key === params[0]);
      if (!draft) return text(404, `No channel '${params[0]}'`);
      if (draft.generator) {
        return text(409, `Channel '${params[0]}' builds its payload in '${draft.generator}', and a preview may not run a pack — send it with dryRun to see what one makes`);
      }
      // Normalised inside the live document rather than on its own: a channel’s codec resolves
      // against the schemas beside it and its `{{ core.baseUrl }}` against the core, and a draft that
      // never reached `normalise` has no `fields`, no `maxCount` and no `request.steps` for `deliver`
      // to read. Everything else in the world stays as saved — the states these expressions read
      // across at are the live ones, which is what makes a preview worth looking at.
      const channel = normalise({ ...live, channels: [{ ...draft, key: params[0] }] }).channels[0];
      try {
        const answer = await deliver(live, channel, {
          dryRun: true,
          // A handful, whatever the caller asks for. Rendering is cheap and reading is not, and what
          // a `chance()` or an invented field does to a document is visible by the third delivery.
          count: Math.min(Math.max(1, Number(body?.count ?? 3) || 3), 10),
          seed: body?.seed ? String(body.seed) : undefined,
          values: body?.values && typeof body.values === 'object' ? body.values : {},
        });
        if (answer.status !== 200 || !answer.body || typeof answer.body !== 'object') return answer;
        return json(200, {
          ...answer.body,
          documents: (answer.body.payloads ?? []).map((payload) =>
            payload === null || payload === undefined ? null : typeof payload === 'string' ? payload : encodeJson(payload, 2),
          ),
        });
      } catch (e) {
        // A template that will not render is reported per delivery by the dry run itself. What
        // reaches here is the document being wrong in a way that stopped the run before it — a codec
        // naming a schema nothing declares, mostly. An answer rather than a 500: this is where
        // somebody is meant to find that out.
        return json(200, { ok: false, error: e.message });
      }
    },
  },

  // -- transports -------------------------------------------------------------------------------
  {
    method: 'POST',
    pattern: /^\/__admin\/config\/transports$/,
    handler: ({ body }) =>
      edit((draft) => {
        const kind = TRANSPORT_KINDS.includes(body?.kind) ? body.kind : 'http';
        draft.transports.push({ ...blankTransport(kind, body?.key), ...(body ?? {}) });
      }, 'transport added'),
  },
  {
    method: 'PUT',
    pattern: /^\/__admin\/config\/transports\/([\w-]+)$/,
    handler: ({ params, body }) =>
      edit((draft) => {
        const transport = draft.transports.find((candidate) => candidate.key === params[0]) ?? missing(`No transport '${params[0]}'`);
        Object.assign(transport, body ?? {});
      }, `transport ${params[0]} updated`),
  },
  {
    method: 'DELETE',
    pattern: /^\/__admin\/config\/transports\/([\w-]+)$/,
    handler: ({ params }) =>
      edit((draft) => {
        draft.transports = draft.transports.filter((transport) => transport.key !== params[0]);
      }, `transport ${params[0]} removed`),
  },

  // -- schemas ----------------------------------------------------------------------------------
  {
    method: 'POST',
    pattern: /^\/__admin\/config\/schemas$/,
    handler: ({ body }) => edit((draft) => void draft.schemas.push({ kind: 'json-schema', ...(body ?? {}) }), 'schema added'),
  },
  {
    method: 'PUT',
    pattern: /^\/__admin\/config\/schemas\/([\w-]+)$/,
    handler: ({ params, body }) =>
      edit((draft) => {
        const schema = draft.schemas.find((candidate) => candidate.key === params[0]) ?? missing(`No schema '${params[0]}'`);
        Object.assign(schema, body ?? {});
      }, `schema ${params[0]} updated`),
  },
  {
    method: 'DELETE',
    pattern: /^\/__admin\/config\/schemas\/([\w-]+)$/,
    handler: ({ params }) =>
      edit((draft) => {
        draft.schemas = draft.schemas.filter((schema) => schema.key !== params[0]);
      }, `schema ${params[0]} removed`),
  },

  // -- presets and history ----------------------------------------------------------------------
  { method: 'GET', pattern: /^\/__admin\/config\/presets$/, handler: () => json(200, { presets: presets() }) },
  {
    method: 'GET',
    pattern: /^\/__admin\/config\/presets\/([\w-]+)$/,
    handler: ({ params }) => {
      const preset = readPreset(params[0]);
      return preset ? json(200, preset) : text(404, `No preset '${params[0]}'`);
    },
  },
  /**
   * Load a shipped world over this one.
   *
   * `merge=true` keeps what is already configured and adds the preset's services and channels beside
   * it, skipping any whose key is taken. The default replaces, because "apply the Starter preset"
   * usually means "give me that world", and half of two worlds is a topology that answers some calls
   * and not others with no way to tell which.
   */
  {
    method: 'POST',
    pattern: /^\/__admin\/config\/presets\/([\w-]+)\/apply$/,
    handler: ({ params, query, body }) => {
      const preset = readPreset(params[0]);
      if (!preset) return text(404, `No preset '${params[0]}'`);
      const merge = query.merge === 'true' || body?.merge === true;

      const next = merge ? structuredClone(config()) : normalise(preset);
      if (merge) {
        const taken = (list) => new Set(list.map((entry) => entry.key));
        const services = taken(next.services);
        const channels = taken(next.channels);
        const transports = taken(next.transports);
        const schemas = taken(next.schemas);
        next.services.push(...(preset.services ?? []).filter((service) => !services.has(service.key)));
        next.channels.push(...(preset.channels ?? []).filter((channel) => !channels.has(channel.key)));
        next.transports.push(...(preset.transports ?? []).filter((transport) => !transports.has(transport.key)));
        // Merged for the reason transports are: a preset's channel that names a schema arrives with
        // its destination pointing at an entry that would otherwise be left behind, and the merged
        // config would not save.
        next.schemas.push(...(preset.schemas ?? []).filter((schema) => !schemas.has(schema.key)));
      }

      const result = save(next, { reason: `preset ${params[0]} applied` });
      if (!result.ok) return json(422, { error: `Preset '${params[0]}' is not valid`, errors: result.errors });

      // A preset carries the world its services start in, and applying it with the previous world's
      // state files still on disk would leave a topology that does not match its own data.
      if (query.seed !== 'false') result.config.services.forEach((service) => storeFor(service.key).reset());
      return json(200, { ok: true, applied: params[0], merged: merge, seeded: query.seed !== 'false', config: result.config });
    },
  },
  { method: 'GET', pattern: /^\/__admin\/config\/history$/, handler: () => json(200, { history: history() }) },
  {
    method: 'POST',
    pattern: /^\/__admin\/config\/history\/([\w.-]+)\/restore$/,
    handler: ({ params }) => {
      const document = readHistory(params[0]);
      if (!document) return text(404, `No archived config '${params[0]}'`);
      const result = save(document, { reason: `restored ${params[0]}` });
      return result.ok ? json(200, { ok: true, restored: params[0], config: result.config }) : json(422, { error: 'That config is no longer valid', errors: result.errors });
    },
  },

  /**
   * Evaluate one expression against a request you describe — the designer's expression bar.
   *
   * Writing `filter(state.customers, it.lastName == body.lastName)` into a form field and finding out
   * whether it means anything on the next real request is the slow way to learn this language. This
   * is the fast way, and it reads the *live* state, so what it prints is what the endpoint would see.
   *
   * It also says when a name is not a name. `run` answers undefined for a lookup that finds nothing
   * and that renders as null, which is right on a live request and useless here: the failure this bar
   * exists to catch — `service.directory.customers`, singular — is indistinguishable from a lookup
   * that legitimately came up empty. So the roots an expression reads are held against the scope this
   * built, and one that is in neither is said out loud, with what *is* in scope beside it.
   *
   * **A `template` instead of an `expression` asks the same question about a whole value.** A
   * mutation's `value` and a response `body` are not one line of source: they are a bare `"{{ … }}"`
   * as often as not, and an object with interpolations in its leaves the rest of the time. Rendering
   * one here is the same call `lib/engine.mjs` makes — `$if`, `$map` and an optional key included —
   * so the answer is what would be *written*, not a reading of whichever line somebody pasted out of
   * it. Which is the whole reason the designer can now put a `Run` beside a box holding a document.
   */
  {
    method: 'POST',
    pattern: /^\/__admin\/config\/expression$/,
    handler: ({ body }) => {
      // `hasOwnProperty` rather than `??`, because `null` is a template somebody may legitimately be
      // asking about — a mutation whose value has not been written yet renders to exactly that.
      const templated = body !== null && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, 'template');
      const asked = templated ? body.template : String(body?.expression ?? '');
      if (!templated && !asked.trim()) return text(400, 'POST /__admin/config/expression expects {"expression": "..."} or {"template": ...}');
      const live = config();
      const services = Object.fromEntries(live.services.map((service) => [service.key, storeFor(service.key).read()]));
      const channelKey = body?.channel ? String(body.channel) : null;
      // Ordered the way it is read back: the lane's own names first, the world both lanes share last.
      // `Object.keys` is what answers "what is in scope" below, so the order this is written in is the
      // order somebody who mistyped one gets read to them.
      const scope = {
        ...standardFunctions,
        // A request's names, and only when this *is* a request. A delivery has no body, no params and
        // no path — `base` in lib/channels.mjs is the whole of what a channel renders in — so leaving
        // these in scope for a channel would make this bar the one place `body.orderId` in a channel
        // document looks fine, when on the wire it is a silent null. Which is the exact failure the
        // answer below exists to name.
        ...(channelKey
          ? {}
          : {
              body: body?.body ?? {},
              params: body?.params ?? {},
              query: body?.query ?? {},
              headers: body?.headers ?? {},
              key: body?.key ?? null,
              state: body?.service ? (services[body.service] ?? {}) : {},
              // Advertised by `/__admin/config/schema` since there were rules to write, and never
              // actually here — which nothing noticed while an absent name was indistinguishable
              // from one that read null. First sighting, the way the engine counts it.
              attempt: Number(body?.attempt ?? 1),
            }),
        // `values` is *also* a standard function — values({a:1}) is [1] — and a scope key spread
        // after the functions shadows it for good. An endpoint scope has no `values` key, so the
        // function works there and used to fail here, which made the one tool for checking an
        // expression the one place that expression could not be checked. Nothing regresses for a
        // channel: unpassed, `values.amount` reads undefined off the function, which is the same
        // undefined the old empty object gave.
        ...(body?.values ? { values: body.values } : {}),
        // The names a *delivery* has and nothing else does. `service` above puts one system's state
        // in scope; this is the same courtesy for the other lane, and without it half the expressions
        // in a channel body — `pad(1000 + i, 6)`, `n`, `seed` — fail in the one tool for checking an
        // expression, for a reason that has nothing to do with the expression. Delivery zero of a run
        // of one: a bar that claimed a run of two hundred would still only be showing you the first.
        ...(channelKey ? deliveryScope(live, channelKey) : {}),
        // Both lanes, and last: every configured world is reachable from a delivery and from a
        // request, and neither is the name somebody came here to check.
        services,
        core: live.core,
        // Offered to both lanes rather than only to a delivery, because the bar's job is to answer
        // what a name *gives* and `self.baseUrl` gives the same string either way. A request-side
        // expression has no use for it and is not harmed by its being there.
        self: { baseUrl: selfBaseUrl(live) },
      };

      // What this scope offers, read off the scope rather than written down again: a list typed here
      // would be the same drift `/__admin/config/schema` exists to stop one level up, and the ninety
      // functions in front of the names are not what somebody who mistyped `services` needs read back.
      const offers = Object.keys(scope).filter((name) => typeof scope[name] !== 'function');
      // A root name that is not in scope reads as undefined, which renders as null — right on a live
      // request, and the whole problem here: `service.directory.customers`, singular, every letter of
      // it plausible, answers `gives null` in the one tool built to catch that. See `roots`.
      // A structure has no roots of its own — its *interpolations* do, and `sources` is what finds
      // them, wherever in the document they are. A string is left to `roots`, which already knows the
      // difference between one expression and a template made of several.
      const named = typeof asked === 'string' ? roots(asked) : [...new Set(sources(asked).flatMap((one) => roots(one)))];
      const unknown = named.filter((name) => !(name in scope));
      // Except the ones a step would have bound. A channel with `request.steps` renders its body with
      // each step's answer under its `as`, so `slot.body.storageKey` is a name the document is right
      // to read and this bar — which sends nothing and runs no step — has nothing to put there. That
      // is a different sentence from "no such name", and saying the wrong one would send somebody
      // looking for a typo in a name that is correct.
      const steps = channelKey
        ? (live.channels.find((candidate) => candidate.key === channelKey)?.request?.steps ?? []).map((step) => step.as).filter(Boolean)
        : [];
      const pending = unknown.filter((name) => steps.includes(name));
      const nowhere = unknown.filter((name) => !steps.includes(name));
      const quoted = (names) => names.map((name) => `'${name}'`).join(' or ');
      try {
        // `render` for anything holding braces and for every structure; `run` only for the bare
        // expression a one-line bar sends, which has none and is not a template at all.
        const value = typeof asked !== 'string' ? render(asked, scope) : asked.includes('{{') ? render(asked, scope) : run(asked, scope);
        // Indented, and `encodeJson` takes `space` for exactly this kind of caller — see lib/money.mjs.
        // The only reader of this field is a person looking at the designer's expression bar, and an
        // object of nine fields on one line is not a reading of anything. What has to match a
        // delivery is the unquoting below, not the whitespace.
        const text = encodeJson(value === undefined ? null : value, 2);
        const notes = [
          nowhere.length ? `nothing here is called ${quoted(nowhere)}; in scope: ${offers.join(', ')}` : null,
          pending.length ? `${quoted(pending)} is a step's answer — the bar runs no steps, so it has nothing there` : null,
          // The one way that text can still be unreadable, said where somebody is looking at it: a
          // decimal concatenated into a string keeps its marker, because a marker is only unquoted
          // when it is the whole value. See `marked` in lib/money.mjs.
          marked(text) ? 'a decimal joined onto a string keeps its marker — the wire gets this text as it stands' : null,
        ].filter(Boolean);
        return json(200, {
          ok: true,
          value: value === undefined ? null : value,
          // The same value as the **text a delivery would carry**, and the reason is the one the
          // channel preview's `documents` exists for: `decimal(amount(cents('1250.00')))` is a marked
          // string that this server's JSON writer unquotes into `1250.00`, which a reader then parses
          // into `1250` and prints back. A bar that answered `1250` for the sandwich the whole
          // money vocabulary is built around would be teaching the trap it exists to catch.
          text,
          // Everything worth saying about an answer that parsed and ran. One line rather than a
          // field per case, because it is read in a six-inch strip under an input.
          ...(notes.length ? { note: notes.join('; ') } : {}),
          // The names, as names, so a reader can say it differently — and so the designer can colour
          // the reading as the mistake it is rather than as an answer.
          ...(unknown.length ? { unknown } : {}),
          type: Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value,
        });
      } catch (e) {
        return json(200, { ok: false, error: e.message });
      }
    },
  },
];

export { edit };
