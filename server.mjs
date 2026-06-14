/**
 * MyService's stand-in for every external system it calls, on one port.
 *
 * Replaces the WireMock instance that used to play these systems from canned mappings. The reason is
 * in the difference between a canned answer and a state machine: the systems MyService integrates
 * with *remember* things, and almost every hard decision in this codebase — a tracked decision8's bounded retries,
 * a tracked decision0's staged freeze attempts, the payout reconciler — is about what happens when we call one of
 * them **twice**. A stub that answers the second call exactly like the first cannot show you the
 * difference between "the retry was recognised" and "we just did it again", which is the only
 * question those designs exist to answer. So this keeps state, in a JSON file per system that you
 * can read, edit while it runs, and reset.
 *
 * Layout:
 *   services/   one module per external system: its routes and its rules
 *   seed/       committed starting state, one file per system
 *   data/       live state, gitignored — created from seed/, safe to edit or delete
 *
 * No dependencies, deliberately: it runs on a stock `node:22-alpine` with the source mounted, so
 * there is no install step, no lockfile, and nothing to keep up to date. See README.md for the
 * admin API and the flows worth driving through it.
 */

import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as directory from './services/directory.mjs';
import * as balances from './services/balances.mjs';
import * as accounts from './services/accounts.mjs';
import * as fees from './services/fees.mjs';
import * as labels from './services/labels.mjs';
import * as holds from './services/holds.mjs';

import { adminRoutes as customerRoutes } from './customers.mjs';
import { adminRoutes as rewindRoutes } from './rewind.mjs';
import { adminRoutes as simulateRoutes } from './simulate.mjs';

import { empty, html, json, readBody, text, writeResult } from './lib/http.mjs';
import { dataDir, knownStores, storeFor } from './lib/store.mjs';

const services = [directory, balances, accounts, fees, labels, holds];
/** Jarfish: this server's own console. Named, because "the console" is what every project has one of. */
const jarfishFile = join(dirname(fileURLToPath(import.meta.url)), 'jarfish.html');
const port = Number(process.env.ORB_PORT || 8090);
const requestLogLimit = Number(process.env.ORB_REQUEST_LOG_LIMIT || 500);
const requestLog = [];
let sequence = 0;
/**
 * Counts that outlive the log's window.
 *
 * The log is the last 500 calls, which is the right size for *reading*. It is the wrong thing to
 * count from: 100 documents through one channel is 100 deliveries plus every call the app makes
 * answering them, so the burst rolls the log clean past its own beginning and a reader adding up
 * rows reports the tail of it as the whole. These are incremented once per call and never trimmed,
 * so `×100` is `×100` however fast it happened. `DELETE /__admin/requests` is the reset for both.
 */
const counters = { in: 0, out: 0, services: {} };

const faults = () => storeFor('faults');

// ---------------------------------------------------------------------------------------------
// Admin API
// ---------------------------------------------------------------------------------------------

const adminRoutes = [
  { method: 'GET', pattern: /^\/__admin\/?$/, handler: () => text(200, index()) },
  // The admin API with buttons on it (jarfish.html). Read from disk per request, like everything
  // else here, so editing the page needs no restart. Also served from `/`, which is what a browser
  // pointed at this port asks for.
  { method: 'GET', pattern: /^\/__admin\/jarfish$/, handler: () => html(200, readFileSync(jarfishFile, 'utf8')) },
  { method: 'GET', pattern: /^\/__admin\/health$/, handler: () => json(200, { status: 'UP', services: services.map((s) => s.name) }) },

  {
    method: 'GET',
    pattern: /^\/__admin\/state$/,
    handler: () => json(200, Object.fromEntries(services.map((s) => [s.name, storeFor(s.name).read()]))),
  },
  { method: 'GET', pattern: /^\/__admin\/state\/([a-z]+)$/, handler: ({ params }) => withSystem(params[0], (store) => json(200, store.read())) },
  {
    method: 'PUT',
    pattern: /^\/__admin\/state\/([a-z]+)$/,
    handler: ({ params, body }) =>
      withSystem(params[0], (store) =>
        body && typeof body === 'object' ? json(200, store.replace(body)) : text(400, 'PUT /__admin/state expects a JSON object'),
      ),
  },

  {
    method: 'POST',
    pattern: /^\/__admin\/reset$/,
    handler: () => {
      services.forEach((s) => storeFor(s.name).reset());
      faults().reset();
      return json(200, { reset: services.map((s) => s.name) });
    },
  },
  { method: 'POST', pattern: /^\/__admin\/reset\/([a-z]+)$/, handler: ({ params }) => withSystem(params[0], (store) => json(200, store.reset())) },

  {
    method: 'GET',
    pattern: /^\/__admin\/requests$/,
    handler: ({ query }) => {
      // `since` is for a reader that is *following* the log rather than looking at it: give me
      // everything after the last one I saw. Polling for "the newest 60" quietly loses whatever
      // arrived beyond 60 between two polls, which is exactly what a burst is.
      const since = Number(query.since || 0);
      const filtered = requestLog.filter(
        (entry) => entry.seq > since && (!query.service || entry.service === query.service),
      );
      return json(200, filtered.slice(-Number(query.limit || 50)));
    },
  },
  // The numbers alone, for a reader that wants them exact: the log answers *what* was called and
  // this answers *how many*, and only the second one survives the burst that rolls the first.
  {
    method: 'GET',
    pattern: /^\/__admin\/stats$/,
    handler: () => json(200, { seq: sequence, ...counters }),
  },
  {
    method: 'DELETE',
    pattern: /^\/__admin\/requests$/,
    handler: () => {
      requestLog.length = 0;
      counters.in = 0;
      counters.out = 0;
      counters.services = {};
      return empty(204);
    },
  },

  { method: 'GET', pattern: /^\/__admin\/faults$/, handler: () => json(200, faults().read()) },
  {
    method: 'POST',
    pattern: /^\/__admin\/faults$/,
    handler: ({ body }) =>
      json(201, faults().write((state) => {
        const rule = { id: `fault-${state.nextId++}`, ...body };
        state.rules.push(rule);
        return rule;
      })),
  },
  {
    method: 'DELETE',
    pattern: /^\/__admin\/faults$/,
    handler: () => {
      faults().reset();
      return empty(204);
    },
  },
  // One rule, by id — what "bring that system back up" is, when the rules beside it were somebody
  // else's deliberate narrowing and clearing the lot would take those with it.
  {
    method: 'DELETE',
    pattern: /^\/__admin\/faults\/([\w-]+)$/,
    handler: ({ params }) => {
      const removed = faults().write((state) => {
        const before = state.rules.length;
        state.rules = state.rules.filter((rule) => rule.id !== params[0]);
        return before - state.rules.length;
      });
      return removed ? empty(204) : text(404, `No fault rule '${params[0]}'`);
    },
  },

  ...services.flatMap((service) => service.admin ?? []),

  // The other direction: not a system we answer, but the three channels that call *us* — see
  // simulate.mjs. `GET /__admin/simulate` documents itself.
  ...simulateRoutes,

  // The world itself: who exists, what they hold, what compliance says. Spans four systems, so it
  // belongs to none of them — see customers.mjs.
  ...customerRoutes,

  // Not a system at all: the app's own clock, wound back. See rewind.mjs for why that lives here.
  ...rewindRoutes,
];

/** Store lookup for the `{system}` admin paths. A name we don't recognise is a 404, not a new empty
 *  store: `storeFor` would happily create `data/typo.json` and then serve it forever. */
function withSystem(name, handler) {
  if (!services.some((service) => service.name === name)) {
    return text(404, `Unknown system '${name}'. Known: ${services.map((s) => s.name).join(', ')}`);
  }
  return handler(storeFor(name));
}

function index() {
  const lines = [
    'Orb — every external system MyService calls, and the channels that call it',
    '',
    'Systems:',
    ...services.flatMap((service) =>
      service.routes.map((route) => `  ${route.method.padEnd(6)} ${String(route.pattern).slice(1, -1).replace(/\\/g, '')}   (${service.name})`),
    ),
    '',
    'Admin:',
    ...adminRoutes.map((route) => `  ${route.method.padEnd(6)} ${String(route.pattern).slice(1, -1).replace(/\\/g, '')}`),
    '',
    `State files: ${dataDir}`,
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------
// Fault injection — see README.md
// ---------------------------------------------------------------------------------------------

/**
 * The first rule matching this call, with its `times` budget spent.
 *
 * A rule with only `delayMs` is latency, not failure: the handler still runs afterwards, which is
 * how you drive a response-timeout (and the bounded retry behind it) against a call that does
 * eventually succeed — the ambiguous-timeout case the idempotency keys exist for.
 */
function faultFor(service, method, pathname) {
  const state = faults().read();
  const rule = state.rules.find(
    (candidate) =>
      (!candidate.service || candidate.service === service) &&
      (!candidate.method || candidate.method.toUpperCase() === method) &&
      (!candidate.path || new RegExp(candidate.path).test(pathname)) &&
      (candidate.times === undefined || candidate.times > 0),
  );
  if (!rule) return null;
  if (rule.times !== undefined) {
    faults().write((s) => {
      const live = s.rules.find((candidate) => candidate.id === rule.id);
      if (live) live.times -= 1;
      s.rules = s.rules.filter((candidate) => candidate.times === undefined || candidate.times > 0);
    });
  }
  return rule;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------------------------

function resolve(routes, method, pathname) {
  for (const route of routes) {
    if (route.method !== method) continue;
    const match = route.pattern.exec(pathname);
    if (match) return { route, params: match.slice(1) };
  }
  return null;
}

async function handle(req, res) {
  const url = new URL(req.url, `http://localhost:${port}`);
  const pathname = url.pathname;
  const method = req.method.toUpperCase();
  const started = Date.now();

  if (method === 'OPTIONS') return writeResult(res, empty(204));

  const body = await readBody(req);
  const idempotencyKey = req.headers['idempotency-key'] ?? null;
  const query = Object.fromEntries(url.searchParams);
  const ctx = { req, body, headers: req.headers, idempotencyKey, query, params: [] };

  if (pathname === '/') return writeResult(res, html(200, readFileSync(jarfishFile, 'utf8')));

  if (pathname.startsWith('/__admin')) {
    const matched = resolve(adminRoutes, method, pathname);
    if (!matched) return writeResult(res, text(404, `No admin route for ${method} ${pathname}\n\n${index()}`));
    const result = await matched.route.handler({ ...ctx, params: matched.params });
    const responseBody = writeResult(res, result);
    recordInbound({ pathname, method, result, responseBody, started });
    return undefined;
  }

  for (const service of services) {
    const matched = resolve(service.routes, method, pathname);
    if (!matched) continue;

    const fault = faultFor(service.name, method, pathname);
    if (fault?.delayMs) await sleep(fault.delayMs);

    const result = fault?.status
      ? { status: fault.status, body: fault.body ?? `Injected fault ${fault.id}`, contentType: fault.contentType ?? 'text/plain' }
      : await matched.route.handler({ ...ctx, params: matched.params });

    const responseBody = writeResult(res, result);
    record({ service: service.name, method, pathname, idempotencyKey, body, result, responseBody, fault, started });
    return undefined;
  }

  console.warn(`[orb] unmatched ${method} ${pathname} — no service claims this path`);
  return writeResult(res, text(404, `No mock route for ${method} ${pathname}\nSee GET /__admin for what is mocked.`));
}

function record({ service, method, pathname, idempotencyKey, body, result, responseBody, fault, started }) {
  const took = Date.now() - started;
  push({
    service,
    direction: 'out',
    method,
    path: pathname,
    status: result.status,
    idempotencyKey,
    request: body,
    response: responseBody ? tryParse(responseBody) : null,
    fault: fault?.id ?? null,
    tookMs: took,
    started,
  });
  const key = idempotencyKey ? ` key=${idempotencyKey}` : '';
  const injected = fault ? ` (fault ${fault.id})` : '';
  console.log(`[${service}] ${method} ${pathname} -> ${result.status}${key}${injected} ${took}ms`);
}

/**
 * The other direction, in the same log.
 *
 * `GET /__admin/requests` used to answer only "what did the app call us for", which is half a
 * picture: a document pushed through Scan intake is the same kind of fact — one delivery, over one
 * transport, with a time and an outcome — pointing the other way, and nothing recorded it. So a
 * simulate call lands here too, marked `direction: "in"`, and **one entry per delivery, not per
 * request**: `count=3` is three documents through three channels, and a reader that drew one would
 * be under-counting the traffic it is watching. Bodies are left off — a simulation echoes the whole
 * document back, and 500 of those is not a log, it is a heap.
 */
function recordInbound({ pathname, method, result, responseBody, started }) {
  const channels = deliveredChannels(pathname, result, responseBody ? tryParse(responseBody) : null);
  const took = Date.now() - started;
  // A proxied custom call *is* the call it made, so the row names that rather than the envelope it
  // arrived in: three of them would otherwise read as three identical `POST /__admin/call`s.
  const made = result.delivered ?? null;
  channels.forEach((channel) =>
    push({
      service: channel,
      direction: 'in',
      method: made?.method ?? method,
      path: made?.path ?? pathname,
      status: result.status,
      tookMs: took,
      started,
    }),
  );
}

const SIMULATED_DOCUMENTS = /^\/__admin\/simulate\/(claims?|scan-intake|queue-intake|partner-feed|manual)$/;
const SIMULATED_FEED = /^\/__admin\/simulate\/(deposits?|hold-release)$/;
const PROXIED_CALL = /^\/__admin\/call$/;

/** Which channels this admin call actually pushed something through — none, for the rest of them. */
function deliveredChannels(pathname, result, parsed) {
  // The custom call is a delivery too, and `delivered` is the only thing that says so: its status
  // is the app's, so a 502 from the app and a 502 from a call that never left look identical here.
  if (PROXIED_CALL.test(pathname)) return result.delivered ? ['custom'] : [];
  if (SIMULATED_FEED.test(pathname)) {
    // Each record is its own Kafka delivery, with its own offset and so its own idempotency key.
    return result.status < 400 ? new Array(Number(parsed?.count) || 1).fill('deposit') : [];
  }
  if (!SIMULATED_DOCUMENTS.test(pathname)) return [];
  // `ok` is null for a dry run: nothing was delivered, so nothing arrived.
  return (Array.isArray(parsed?.results) ? parsed.results : []).filter((entry) => entry.ok === true).map((entry) => entry.channel);
}

/**
 * One entry, with the sequence number a reader dedupes on. Two deliveries of the same simulate call
 * are identical in every other field — same instant, same path, same outcome — so a fingerprint
 * would silently collapse them into one.
 */
function push({ started, ...entry }) {
  requestLog.push({ seq: (sequence += 1), at: new Date(started).toISOString(), ...entry });
  if (requestLog.length > requestLogLimit) requestLog.splice(0, requestLog.length - requestLogLimit);
  const bucket = counters.services[entry.service] ?? (counters.services[entry.service] = { in: 0, out: 0 });
  bucket[entry.direction] += 1;
  counters[entry.direction] += 1;
}

const tryParse = (value) => {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

// ---------------------------------------------------------------------------------------------

mkdirSync(dataDir, { recursive: true });
services.forEach((service) => storeFor(service.name).read()); // materialise data/ from seed/ on boot
faults().read();
fees.armPendingNotifications();

createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error(`[orb] ${req.method} ${req.url} blew up: ${e.stack}`);
    // A 500 is the honest answer, and it is also the one the adapters treat as retryable — a bug in
    // this mock should look like an outage, not like a business rejection.
    if (!res.headersSent) writeResult(res, text(500, `Mock server error: ${e.message}`));
  });
}).listen(port, () => {
  console.log(`Orb listening on http://localhost:${port}`);
  console.log(`  systems: ${services.map((s) => s.name).join(', ')}`);
  console.log(`  state:   ${dataDir}${existsSync(dataDir) ? '' : ' (creating)'}  · stores: ${knownStores().join(', ')}`);
  console.log(`  admin:   GET /__admin  ·  jarfish: http://localhost:${port}/`);
});
