/**
 * The runtime that answers a configured endpoint.
 *
 * A behaviour pack is handwritten stand-ins: real state machines, in real JavaScript, for one
 * product's systems. This is the other half — the one that turns an entry in `config/antipode.json`
 * into a route that behaves, without anybody writing a module for it. Most stubs a person needs are
 * "answer this, unless the request says that", and that is what this executes:
 *
 *   **rules**    a list of conditions, first match wins, each with its own answer
 *   **respond**  the answer when no rule claimed the call
 *   **mutate**   what the call changes about the world, run before the body is rendered so the
 *                answer can report it
 *   **emit**     what the call sends somewhere else, now or in ten seconds
 *   **idempotency**  what a *second* call with the same key gets, which is the whole reason this
 *                server exists rather than a folder of canned mappings
 *
 * Everything in those is an expression or a template over the request and the world (lib/expr.mjs),
 * so a config can say `{{ filter(state.customers, it.lastName == body.lastName) }}` and mean it.
 *
 * **An endpoint may opt out entirely.** `"behavior": "mine/documents.upload"` hands the call to a
 * named JavaScript handler from `behaviors/`, for the answers that are not answers so much as work:
 * a file to upload, a database to write, a call to make and wait on. Its *topology* — path, port,
 * latency, faults, where it sits on the map — still comes from the same config as everything else.
 * Declarative where declarative reaches, which is further than it looks (`presets/starter.json` is a
 * whole world with no handler in it); code where it does not; one config either way.
 */

import { randomUUID } from 'node:crypto';

import { empty, json, text } from './http.mjs';
import { proxying } from './config.mjs';
import { forward } from './forward.mjs';
import { assign, remove, render, renderHeaders, roots, run, sources, toList, truthy } from './expr.mjs';
import { standardFunctions } from './functions.mjs';
import { send } from './transports.mjs';
import { storeFor } from './store.mjs';
import { handlerFor, packsUsedBy } from './behaviors.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------
// Building routes
// ---------------------------------------------------------------------------------------------

/**
 * The config's services, in the `{ name, routes }` shape the router already dispatches on.
 *
 * Note what is *not* here: nothing about faults, logging or the request counters. Those belong to the
 * router and apply to every service the same way, configured or handwritten — a configured endpoint
 * that had to remember to log itself would be a second place for that to be wrong.
 */
export function buildServices(config) {
  return config.services
    .filter((service) => service.enabled)
    .map((service) => ({
      key: service.key,
      name: service.key,
      label: service.name,
      sub: service.sub,
      configured: true,
      routes: service.endpoints
        .filter((endpoint) => endpoint.enabled)
        .map((endpoint) => ({
          method: endpoint.method,
          pattern: new RegExp(endpoint.match),
          endpoint,
          // The whole of proxy mode, at the one point where the two answers diverge.
          //
          // Everything before this line is identical in both modes — the same regex matched, the
          // same service identified, the same fault rules consulted by the router above. What
          // changes is only who composes the answer. That is why the switch reads so small here and
          // why it belongs here: `answer` stays about answering, and nothing below it learns that a
          // second mode exists.
          handler: (ctx) =>
            proxying(config)
              ? forward(service, ctx, { timeoutMs: config.server.upstreamTimeoutMs })
              : answer(config, service, endpoint, ctx),
        })),
    }));
}

/** The admin routes contributed by every behaviour pack this config actually uses. A pack nobody
 *  references adds nothing — loading somebody's preset should not leave another product's config
 *  answering `/__admin/fees/...`. */
export function buildBehaviorAdmin(config) {
  return packsUsedBy(config).flatMap((pack) => pack.admin ?? []);
}

// ---------------------------------------------------------------------------------------------
// Answering
// ---------------------------------------------------------------------------------------------

async function answer(config, service, endpoint, ctx) {
  if (endpoint.behavior) {
    const handler = handlerFor(endpoint.behavior);
    if (!handler) return text(501, `Endpoint ${endpoint.method} ${endpoint.path} names behaviour '${endpoint.behavior}', which nothing provides`);
    return handler(ctx, { config, service, endpoint });
  }

  const touched = new Set();
  const scope = scopeFor(config, service, endpoint, ctx, touched);

  const replay = replayed(service, endpoint, scope, ctx, touched);
  if (replay) {
    persist(touched);
    return replay;
  }

  let chosen;
  try {
    chosen = choose(endpoint, scope);
  } catch (e) {
    return text(500, `Rule on ${endpoint.method} ${endpoint.path} did not evaluate: ${e.message}`);
  }

  const wait = endpoint.latencyMs + chosen.respond.delayMs;
  if (wait > 0) await sleep(wait);

  let result;
  let bound = {};
  try {
    bound = bind(chosen.respond.let, scope);
    applyMutations(chosen.respond.mutate, scope, touched, service.key, (mutation) =>
      schedule({ kind: 'change', what: mutation, afterMs: mutation.afterMs }, { config, service, endpoint, ctx, bound }));
    result = compose(chosen.respond, scope);
  } catch (e) {
    persist(touched);
    return text(500, `${endpoint.method} ${endpoint.path} could not be answered: ${e.message}`);
  }

  remember(service, endpoint, scope, ctx, result, touched);
  persist(touched);

  await emit(config, chosen.respond.emit, scope, { config, service, endpoint, ctx, bound });
  return result;
}

/**
 * The world, as one endpoint's expressions see it.
 *
 * `state` is this service's own file, live — a mutation writes into the very object the store will
 * persist, so there is no copy to keep in step. `services` is every *other* service's, because the
 * interesting mocks are the ones that agree with each other: a hold placed here has to be missing
 * from the balance read over there, and a config that could not reach across would have to fake that
 * agreement twice.
 */
function scopeFor(config, service, endpoint, ctx, touched) {
  const state = stateOf(service.key, touched, false);
  const services = {};
  for (const other of config.services) {
    Object.defineProperty(services, other.key, {
      enumerable: true,
      // Lazily, and marked dirty only when something actually reaches for it: a scope that
      // materialised every service's file on every request would rewrite six files per call.
      get: () => stateOf(other.key, touched, false),
    });
  }

  const named = {};
  endpoint.params.forEach((name, index) => {
    named[name] = ctx.params[index];
  });

  return {
    ...standardFunctions,
    method: endpoint.method,
    path: endpoint.path,
    params: { ...named, ...ctx.params },
    query: ctx.query ?? {},
    body: ctx.body ?? {},
    headers: ctx.headers ?? {},
    header: (name) => ctx.headers?.[String(name).toLowerCase()] ?? null,
    key: ctx.idempotencyKey ?? null,
    state,
    services,
    core: config.core,
    self: { key: service.key, name: service.name, sub: service.sub },
    env: process.env,
  };
}

function stateOf(key, touched, dirty) {
  const store = storeFor(key);
  const state = store.read();
  if (dirty) touched.add(store);
  return state;
}

/** The first rule whose conditions all hold, or the endpoint's own answer. Conditions are ANDed
 *  because that is what a list of them reads as; an OR is one expression with `||` in it. */
function choose(endpoint, scope) {
  for (const rule of endpoint.rules) {
    if (!rule.enabled) continue;
    if (rule.when.every((clause) => truthy(run(clause, scope)))) return { rule, respond: rule.respond };
  }
  return { rule: null, respond: endpoint.respond };
}

function compose(respond, scope) {
  const status = Number(render(String(respond.status), scope)) || 200;
  if (respond.body === null || respond.body === undefined) return { ...empty(status), headers: renderHeaders(respond.headers, scope) };

  const body = render(respond.body, scope);
  const contentType = respond.contentType || 'application/json';
  const headers = renderHeaders(respond.headers, scope);
  if (contentType.includes('json')) return { ...json(status, body), headers };
  return { status, body: typeof body === 'string' ? body : JSON.stringify(body), contentType, headers };
}

/**
 * A change that happens later, against the world as it is *then*.
 *
 * The request is over by the time this runs, so the scope is built again rather than kept: a store
 * re-reads its file whenever the mtime moves (lib/store.mjs), so the `state` object this call held
 * may have been replaced by a hand-edit, a reset, or another service's write — and writing into the
 * old one would land in an object nothing persists. What *is* carried across is the request itself
 * and the names this answer worked out, so `state.fees[feeReference].status` means the same fee in
 * ten seconds that it meant when the 202 went out.
 *
 * `when` is judged here rather than at the time of the call, which is the useful half: "charge it,
 * unless somebody already did" is a guard about the world when the timer fires and a tautology
 * about the world when it was set.
 *
 * The timer is `unref`'d, so a pending change never holds the process open — and it dies with the
 * process, exactly as a delayed `emit` does. A world that has to survive a restart with work still
 * outstanding needs something durable, which this is not.
 */
function schedule(what, { config, service, endpoint, ctx, bound }) {
  const record = {
    id: randomUUID(),
    dueAt: new Date(Date.now() + what.afterMs).toISOString(),
    service: service.key,
    endpoint: endpoint.id,
    // The change or the message itself, not a pointer at the slot it came from. It is a promise made
    // by the config as it was when the call was answered, and a config edited in the meantime should
    // not be able to make a *different* change to somebody's fee ten seconds later. The endpoint is
    // looked up rather than stored, because that is the world the promise is about: if it has left
    // the config, so has the promise.
    kind: what.kind,
    change: what.kind === 'change' ? what.what : null,
    emit: what.kind === 'emit' ? what.what : null,
    ctx: { params: ctx.params ?? [], query: ctx.query ?? {}, body: ctx.body ?? null, headers: ctx.headers ?? {}, idempotencyKey: ctx.idempotencyKey ?? null },
    bound,
  };
  pending().write((state) => {
    state.changes = [...(state.changes ?? []), record];
  });
  arm(record, { config, service, endpoint });
}

/**
 * The timer itself, shared by the call that made the promise and the boot that inherits it.
 *
 * Both kinds are built the same way: a scope made *now* rather than kept from the request, the
 * request and the `let` names carried across, `when` judged here, and the record struck off however
 * it turned out — a promise retried at every boot because it failed once is worse than a promise
 * broken loudly.
 */
function arm(record, { config, service, endpoint }) {
  const wait = Math.max(0, Date.parse(record.dueAt) - Date.now());
  const at = `${service.key} ${endpoint.method} ${endpoint.path}`;
  const what = record.emit ?? record.change;
  setTimeout(() => {
    const touched = new Set();
    const scope = Object.assign(scopeFor(config, service, endpoint, record.ctx, touched), record.bound ?? {});

    if (record.emit) {
      const declined = what.when && !truthy(run(what.when, scope));
      const done = declined ? Promise.resolve() : dispatch(config, what, scope, at);
      done
        .then(() => { if (!declined) console.log(`[${service.key}] sent to ${what.target} — ${what.afterMs}ms after ${at}`); })
        .catch((e) => console.error(`[emit] ${at} failed ${what.afterMs}ms later: ${e.message}`))
        .finally(() => forget(record.id));
      return;
    }

    try {
      applyEach(what, scope, touched, service.key);
      persist(touched);
      console.log(`[${service.key}] ${what.op} ${what.target} — ${what.afterMs}ms after ${at}`);
    } catch (e) {
      console.error(`[mutate] ${at} could not ${what.op} ${what.target} ${what.afterMs}ms later: ${e.message}`);
    } finally {
      forget(record.id);
    }
  }, wait).unref();
}

/**
 * Where the promises live between the answer and the timer.
 *
 * `data/pending.json`, beside the worlds rather than inside one: what a mock still owes is the
 * mock's own bookkeeping and not something an app reads out of a system's state. It is scratch like
 * the rest of `data/` — a reset drops it, because a world starting again cannot still owe money on
 * the last one.
 */
const pending = () => storeFor('pending');

function forget(id) {
  pending().write((state) => {
    state.changes = (state.changes ?? []).filter((entry) => entry.id !== id);
  });
}

/**
 * The changes a previous process promised and did not live to make.
 *
 * A `setTimeout` dies with the process, so a fee that answers 202 and charges itself ten seconds
 * later used to be a fee that stayed `REQUESTED` for ever if you restarted in between — and the app
 * on the other side kept waiting for a confirmation that was never coming. The handwritten pack
 * solved this in `boot()`, by reading its own state and re-arming; a config had nowhere to keep the
 * fact that it owed anything.
 *
 * Overdue work fires at once rather than being dropped: it *was* due, the guard on it is the config
 * author's own `when`, and a mock that quietly forgets is the thing this exists to stop.
 */
export function armPending(config) {
  const state = pending().read();
  const changes = state.changes ?? [];
  if (!changes.length) return { armed: 0, dropped: 0 };

  const kept = [];
  for (const record of changes) {
    const service = config.services.find((entry) => entry.key === record.service);
    const endpoint = service?.endpoints.find((entry) => entry.id === record.endpoint);
    if (!service || !endpoint) {
      console.warn(`[pending] dropping a change for ${record.service} — the endpoint it belonged to is no longer configured`);
      continue;
    }
    if (!record.emit && !record.change) {
      console.warn(`[pending] dropping a record for ${record.service} — it is neither a change nor a message`);
      continue;
    }
    kept.push(record);
    arm(record, { config, service, endpoint });
  }
  if (kept.length !== changes.length) pending().write((live) => { live.changes = kept; });
  const overdue = kept.filter((record) => Date.parse(record.dueAt) <= Date.now()).length;
  console.log(`  pending: re-armed ${kept.length} change${kept.length === 1 ? '' : 's'}${overdue ? ` (${overdue} already due)` : ''}`);
  return { armed: kept.length, dropped: changes.length - kept.length };
}

/** Drop what is owed — everything, or one system's worth. Reset means the world starts again. */
export function forgetPending(serviceKey = null) {
  pending().write((state) => {
    state.changes = serviceKey ? (state.changes ?? []).filter((entry) => entry.service !== serviceKey) : [];
  });
}

/**
 * Names this answer computes once, before it changes anything or renders a word.
 *
 * Every expression in a config is evaluated where it stands, which is right for reading the world
 * and wrong for minting something: `uuid()` in a mutation's target and `uuid()` in the body are two
 * different uuids, so a payment could be *written down* under one reference and *answered* with
 * another. Deriving the value from the request — `derived("payment", key)` — dodges it only while
 * there is something to derive from, and a call with no idempotency key has nothing.
 *
 * So a respond may name things first, and everything after it — the mutations, the body, the emits —
 * sees the same value under that name. Bindings are rendered in order and each sees the ones before
 * it, exactly as `{"$let": …}` works inside a template; this is the same idea one level up, where
 * the writes can reach it.
 *
 * A name the scope already has is refused rather than shadowed. `state` or `body` would break every
 * expression after it in ways that read like the config is lying, and `sum` or `now` would break
 * them quietly — a loud failure on the one call that named it wrong is the cheaper of the two.
 */
function bind(bindings, scope) {
  const bound = {};
  for (const [name, template] of Object.entries(bindings ?? {})) {
    if (name in scope) throw new Error(`'${name}' is already part of the world, so a name given here cannot be called that`);
    bound[name] = render(template, scope);
    scope[name] = bound[name];
  }
  // Handed back as well as bound, because a change that happens later has to mean the same
  // `paymentReference` this answer already put on the wire — see `schedule` in `answer`.
  return bound;
}

// ---------------------------------------------------------------------------------------------
// Mutation
// ---------------------------------------------------------------------------------------------

/**
 * What the call changed, applied in order.
 *
 * Order is the contract: `push` then `set` on the thing just pushed is a normal pair, and running
 * them as a set would make the second one a coin toss. A change with an `afterMs` leaves that order
 * on purpose — it is scheduled in its turn and applied on its own timer, against the world as it is
 * then (see `schedule`). Every target is resolved against the same
 * scope the response is rendered from, and rendering happens *after* these, so an answer that says
 * "here is the balance now" is true.
 *
 * **`each` makes one change per element of a list.** A response template could always *build* a list
 * — `{"$map": …}` — and a config could never *write one down*: mutations were one target each, so a
 * world where the number of things is a number in the config could only be written by repeating the
 * mutation that many times, by hand. Opening a customer's accounts is the case that named this: a
 * service invents them from `accountTemplates` and registers each with the ledger, so four
 * hand-written mutations agreed with a four-template config and quietly disagreed with a
 * five-template one — the fifth account existed in one system and not the other, which is precisely
 * the bug a stand-in is there to make impossible.
 *
 * The element is in scope under `as` (`it` by default) with its index in `i`, exactly as `$map`
 * hands them to a template, and the target is an expression like any other — so the place written to
 * can differ per element, which is the whole point.
 */
function applyMutations(mutations, scope, touched, ownKey, schedule) {
  for (const mutation of mutations) {
    if (mutation.afterMs > 0) {
      schedule(mutation);
      continue;
    }
    applyEach(mutation, scope, touched, ownKey);
  }
}

/** One change, once — or once per element of `each`. */
function applyEach(mutation, scope, touched, ownKey) {
  if (!mutation.each) {
    applyMutation(mutation, scope, touched, ownKey);
    return;
  }
  const items = toList(run(mutation.each, scope));
  // `when` is judged per element rather than once for the list: "for each of these, if it is
  // still open, close it" is the shape people write, and a guard that could only accept or
  // reject the whole list would leave them filtering it in the `each` expression instead.
  items.forEach((item, index) => applyMutation(mutation, { ...scope, [mutation.as ?? 'it']: item, i: index }, touched, ownKey));
}

function applyMutation(mutation, scope, touched, ownKey) {
  if (mutation.when && !truthy(run(mutation.when, scope))) return;
  markDirty(mutation.target, scope, touched, ownKey);
  const value = mutation.value === null || mutation.value === undefined ? null : render(mutation.value, scope);

  switch (mutation.op) {
    case 'set':
      assign(mutation.target, scope, value);
      break;
    case 'push': {
      const existing = safeRead(mutation.target, scope);
      const array = Array.isArray(existing) ? existing : [];
      array.push(value);
      assign(mutation.target, scope, array);
      break;
    }
    case 'merge': {
      const existing = safeRead(mutation.target, scope);
      assign(mutation.target, scope, { ...(existing && typeof existing === 'object' ? existing : {}), ...(value ?? {}) });
      break;
    }
    case 'delete':
      remove(mutation.target, scope);
      break;
    // There is no arithmetic op, and there used to be three. A sum is a `set` whose value says the
    // sum — `{{ subtractAmount(state.accounts[id].balance, body.amount) }}` — which reads the place
    // through the same expressions everything else reads it through, and keeps money off floats the
    // same way (lib/money.mjs) because those are the same functions a body renders with. The value
    // is rendered above, *before* anything is written, so a target on both sides is the old value.
    default:
      throw new Error(`Unknown mutation '${mutation.op}'`);
  }
}

const safeRead = (target, scope) => {
  try {
    return run(target, scope);
  } catch {
    return undefined;
  }
};

/** Which file this mutation is going to dirty, read off the front of its target. `state.x` is our
 *  own; `services.ledger.x` is Ledger's; anything else writes into the scope and touches no file. */
function markDirty(target, scope, touched, ownKey) {
  const trimmed = String(target).trim();
  if (trimmed.startsWith('state')) {
    touched.add(storeFor(ownKey));
    return;
  }
  const other = trimmed.match(/^services\s*[.[]\s*['"]?([\w-]+)/);
  if (other) {
    // Reading it through the scope first is what materialises the store — the getter is lazy.
    void scope.services[other[1]];
    touched.add(storeFor(other[1]));
  }
}

const persist = (touched) => touched.forEach((store) => store.persist());

// ---------------------------------------------------------------------------------------------
// Idempotency
// ---------------------------------------------------------------------------------------------

/**
 * The answer this key already got, if it got one.
 *
 * This is the single most valuable thing a configured endpoint can be given, and the reason is in
 * the README: a stub that answers the second call exactly like the first cannot show you the
 * difference between "the retry was recognised" and "we just did it again". Here the second call
 * gets *the first call's own body* — the same reference, the same id — and `attempts` counts how
 * many times it was asked, in the service's state file where you can read it.
 */
function replayed(service, endpoint, scope, ctx, touched) {
  const rule = endpoint.idempotency;
  if (!rule) return null;
  const key = headerValue(ctx, rule.header);
  if (!key) return null;

  const state = stateOf(service.key, touched, false);
  const prior = state[rule.store]?.[key];
  if (!prior) return null;

  if (rule.countAttempts) {
    touched.add(storeFor(service.key));
    prior.attempts = (prior.attempts ?? 1) + 1;
    prior.lastAt = new Date().toISOString();
  }
  scope.attempt = prior.attempts ?? 1;
  console.log(`[${service.key}] replayed ${endpoint.method} ${endpoint.path} for ${rule.header} ${key} — attempt ${prior.attempts ?? 1}, nothing done twice`);

  const status = rule.replayStatus ?? prior.status;
  if (prior.body === null || prior.body === undefined) return empty(status);
  return { status, body: prior.body, contentType: prior.contentType ?? 'application/json' };
}

function remember(service, endpoint, scope, ctx, result, touched) {
  const rule = endpoint.idempotency;
  if (!rule) return;
  const key = headerValue(ctx, rule.header);
  if (!key) return;
  const state = stateOf(service.key, touched, true);
  const replies = state[rule.store] ?? (state[rule.store] = {});
  replies[key] = {
    status: result.status,
    contentType: result.contentType ?? null,
    body: result.body ?? null,
    at: new Date().toISOString(),
    attempts: 1,
  };
}

const headerValue = (ctx, header) => ctx.headers?.[String(header).toLowerCase()] ?? null;

// ---------------------------------------------------------------------------------------------
// Emitting
// ---------------------------------------------------------------------------------------------

/**
 * What this call sends somewhere that is not the response.
 *
 * The systems worth mocking are not all request/response: a fee request answers 202 and says
 * `CHARGED` ten seconds later on a queue, and a stub that can only fill in a response body cannot
 * exercise the listener that half of the flow lives in. `afterMs` is how long later.
 *
 * An immediate emit is awaited, so a broker that is down is in the log *before* the response goes
 * out. A delayed one is written down and armed like a delayed change (see `schedule`): rendered
 * against the world as it is when it goes rather than the world that answered the call, `when`
 * judged then, and re-armed at boot if the process did not live long enough to send it. A message
 * that a restart swallowed is the same lie as a state change a restart swallowed, and worse for
 * being invisible from the app's side.
 *
 * What that costs is a message sent twice if the process dies between the send and the record being
 * struck off. For a stand-in that is the right way round: the app under test has to cope with a
 * duplicate anyway, and a delivery that never arrives is the thing nobody notices until the
 * integration is in production.
 */
async function emit(config, emits, scope, where) {
  const at = `${where.service.key} ${where.endpoint.method} ${where.endpoint.path}`;
  for (const one of emits) {
    if (one.afterMs > 0) {
      schedule({ kind: 'emit', what: one, afterMs: one.afterMs }, where);
      continue;
    }
    if (one.when && !truthy(run(one.when, scope))) continue;
    await dispatch(config, one, scope, at);
  }
}

/** One message, rendered and sent. Failure is a log line, never an exception at the caller. */
async function dispatch(config, one, scope, at) {
  try {
    const payload = render(one.payload, scope);
    const target = String(render(String(one.target), scope) ?? '');
    // No `String(...)` around the key any more: what the key format does with the rendered value is
    // `encodeKey`'s decision now (lib/serde.mjs), and a `json` or `bytes` key needs the value rather
    // than its spelling. The default is still `string`, so the ordinary emit sends the same bytes —
    // except one: a key template over a field that is not there used to send the literal text
    // `undefined` as a partition key, and now sends no key, which is what it meant.
    const messageKey = one.key ? render(String(one.key), scope) : null;
    const result = await send(config, {
      transport: one.transport,
      target,
      messageKey,
      payload,
      serde: one,
      headers: renderHeaders(one.headers, scope),
    });
    if (result.published === false) console.warn(`[emit] ${at} -> ${target}: ${result.error ?? 'not published'}`);
    return result;
  } catch (e) {
    console.error(`[emit] ${at} failed: ${e.message}`);
    return { published: false, error: e.message };
  }
}

// ---------------------------------------------------------------------------------------------
// Checking a config without running it
// ---------------------------------------------------------------------------------------------

/**
 * Every expression in this config, parsed but not run — what `POST /__admin/config/validate` answers
 * with, and so what the designer's chip counts after every edit. Not what a save runs: `save` judges
 * a document with `validate` alone, and a config whose expressions will not parse is still a config
 * somebody is allowed to write down and come back to.
 *
 * A syntax error in a rule is otherwise found at request time, as a 500 on the one call that
 * exercised it, possibly days later. Parsing costs nothing and finds all of them at once. What it
 * cannot find is a *lookup* that will be empty, which is deliberate: `body.order.amount` is not
 * wrong until a request arrives without one, and refusing to save it would make half the useful
 * configs unwritable.
 */
export function checkExpressions(config) {
  const problems = [];
  const checkAll = (value, where) => {
    for (const source of sources(value)) {
      try {
        run(source, { ...standardFunctions, __probe: true });
      } catch (e) {
        if (e instanceof SyntaxError) problems.push({ where, source: source.trim(), message: e.message });
      }
    }
  };
  // For a problem that is not a syntax error: an expression that parses and still cannot mean what
  // it says. `checkFields` is the only one so far, and it is the reason this exists at all.
  const report = (problem) => problems.push(problem);

  for (const service of config.services) {
    for (const collection of service.collections) checkFields(collection.fields, `${service.key} · ${collection.key}`, checkAll, report);
    for (const endpoint of service.endpoints) {
      const at = `${service.key} · ${endpoint.method} ${endpoint.path}`;
      endpoint.rules.forEach((rule) => {
        rule.when.forEach((clause) => checkAll(`{{${clause}}}`, `${at} · when (${rule.name})`));
        checkOutcome(rule.respond, `${at} · ${rule.name}`, checkAll);
      });
      checkOutcome(endpoint.respond, at, checkAll);
    }
  }
  for (const channel of config.channels) checkChannel(channel, checkAll, report);
  return problems;
}

/**
 * Everything a channel renders per delivery.
 *
 * The list is the `render` calls in lib/channels.mjs and nothing else: the document and where it is
 * sent, the headers and the parts it is sent as, and each step's own three. It had two of them for a
 * long time — body and url — which covered the half of a channel that existed when it was written.
 *
 * Checked whatever `kind` says, the way the URL always has been. A topic expression parked on a
 * channel somebody switched to `http` is still an expression written down in this document, and the
 * day it is switched back is a bad day to discover it does not parse.
 *
 * The steps are the ones that earn this most. A step is made *before* the document, so a typo in the
 * second of three fails a delivery whose first has already minted something outside this process —
 * and unlike the body, which a dry run will render for you, a dry run deliberately does not touch
 * them. Parsing costs nothing and says which step and which part of it.
 */
function checkChannel(channel, checkAll, report) {
  const at = channel.key;
  // First, because everything under them reads them: a derived value that will not parse is a
  // channel where the body, the URL and every step are rendering against a name that is missing,
  // and the three complaints that follow are all the same one.
  (channel.derived ?? []).forEach((entry) => checkAll(entry.value, `${at} · ${entry.name}`));
  checkAll(channel.request.body, `${at} · body`);
  checkAll(channel.request.asset, `${at} · file`);
  checkAll(channel.request.url, `${at} · url`);
  Object.entries(channel.request.headers ?? {}).forEach(([name, value]) => checkAll(String(value), `${at} · header ${name}`));
  // `"$body"` is a sentinel meaning "the rendered document goes here", not a template — it carries no
  // `{{ }}`, so it walks past without needing to be said.
  channel.request.parts.forEach((part, index) => {
    const which = part?.name || `part ${index + 1}`;
    checkAll(part?.filename, `${at} · ${which} filename`);
    checkAll(part?.value, `${at} · ${which}`);
    // Which file this part carries is a template too — `{{ values.scan }}` over a field that picks
    // one — so a typo in it is the same kind of mistake as a typo in the filename beside it.
    checkAll(part?.asset, `${at} · ${which} file`);
  });
  checkAll(channel.destination.target, `${at} · destination`);
  checkAll(channel.destination.key, `${at} · message key`);
  // The headers a *message* carries, which is not the same list as the request headers above: those
  // belong to an HTTP delivery, these ride on a record or a queued message. Both are rendered per
  // delivery, so both are parsed here.
  Object.entries(channel.destination.headers ?? {}).forEach(([name, value]) => checkAll(String(value), `${at} · message header ${name}`));
  channel.request.steps.forEach((step) => {
    const stepAt = `${at} · step ${step.as}`;
    checkAll(step.url, `${stepAt} url`);
    checkAll(step.body, `${stepAt} body`);
    checkAll(step.asset, `${stepAt} file`);
    Object.entries(step.headers ?? {}).forEach(([name, value]) => checkAll(String(value), `${stepAt} header ${name}`));
  });
  checkFields(channel.fields, at, checkAll, report);
}

/**
 * A form's own expressions: `showWhen`, and nothing else on a field is one.
 *
 * Worth parsing here for the reason the rest of this is: a condition that will not evaluate is found
 * in the browser otherwise, as a field that quietly stays visible, which is the failure the console
 * deliberately chooses over hiding a question nobody could then answer. A count in the designer's
 * chip is the difference between a typo and a mystery.
 *
 * And parsing is not enough for this one. `status == CLOSED` parses perfectly and is *always true*:
 * a `showWhen` is run against `{ values }` and nothing else, so both `status` and `CLOSED` are names
 * of nothing, and nothing equals nothing. A condition written that way never hid a field and never
 * said so — the whole of what it did was cost you the question you thought you had asked. So the
 * names are checked too: `values` is the one a form has, and a bare word is the mistake worth
 * naming rather than the convenience worth allowing.
 */
function checkFields(fields, at, checkAll, report) {
  for (const field of fields ?? []) {
    if (!field.showWhen) continue;
    const where = `${at} · ${field.name} shown when`;
    checkAll(`{{${field.showWhen}}}`, where);
    const strangers = roots(field.showWhen).filter((name) => name !== 'values');
    if (!strangers.length) continue;
    const named = strangers.map((name) => `'${name}'`).join(' or ');
    report({
      where,
      source: field.showWhen,
      // Both ways of being right, because the bare word is either half of a comparison and the fix
      // differs: `status` wanted `values.status`, `CLOSED` wanted quoting. And then the symptom,
      // which is the part worth printing — a word it does not know reads as *nothing*, so the
      // condition still runs, still parses, and answers a question nobody asked.
      message: `a shown-when reads the form's answers and nothing else — there is no ${named} here. A field is 'values.${strangers[0]}'; a fixed value is "${strangers[0]}" in quotes. An unknown name reads as nothing, and a comparison against nothing is not the question you meant.`,
    });
  }
}

function checkOutcome(respond, at, checkAll) {
  Object.entries(respond.let ?? {}).forEach(([name, template]) => checkAll(template, `${at} · let ${name}`));
  checkAll(respond.body, `${at} · body`);
  respond.mutate.forEach((mutation) => {
    checkAll(mutation.value, `${at} · ${mutation.op} ${mutation.target}`);
    if (mutation.when) checkAll(`{{${mutation.when}}}`, `${at} · ${mutation.op} when`);
    if (mutation.each) checkAll(`{{${mutation.each}}}`, `${at} · ${mutation.op} each`);
  });
  respond.emit.forEach((one) => {
    checkAll(one.payload, `${at} · emit ${one.target}`);
    if (one.when) checkAll(`{{${one.when}}}`, `${at} · emit when`);
    Object.entries(one.headers ?? {}).forEach(([name, value]) => checkAll(String(value), `${at} · emit header ${name}`));
  });
}

/**
 * Run one endpoint against a made-up request without a socket in sight — the designer's "try it".
 *
 * It goes through the same `answer` as a real call, mutations and all, on purpose: a dry run that
 * skipped the writes would answer differently from the endpoint it claims to be testing, which is
 * the one thing a test button must not do. What it skips is the router — no fault rules, no request
 * log, no counters — so trying an endpoint does not move the numbers on the map.
 */
export async function tryEndpoint(config, serviceKey, endpointId, request = {}) {
  const service = config.services.find((candidate) => candidate.key === serviceKey);
  if (!service) return { error: `No service '${serviceKey}'` };
  const endpoint = service.endpoints.find((candidate) => candidate.id === endpointId);
  if (!endpoint) return { error: `No endpoint '${endpointId}' on ${serviceKey}` };

  const path = request.path ?? endpoint.sample;
  const match = new RegExp(endpoint.match).exec(path);
  if (!match) return { error: `'${path}' does not match ${endpoint.match}` };

  const headers = Object.fromEntries(Object.entries(request.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
  const started = Date.now();
  const result = await answer(config, service, endpoint, {
    params: match.slice(1),
    query: request.query ?? {},
    body: request.body ?? null,
    headers,
    idempotencyKey: headers['idempotency-key'] ?? null,
  });
  return {
    path,
    status: result.status,
    contentType: result.contentType ?? null,
    body: result.body ?? null,
    tookMs: Date.now() - started,
  };
}
