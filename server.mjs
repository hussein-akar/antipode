/**
 * A stateful stand-in for every external system your service calls, on one port — and for the
 * channels that call *it*.
 *
 * It replaces the sort of canned-mapping stub (WireMock and friends) that a local environment
 * usually gets, and the reason is in the difference between a canned answer and a state machine: the
 * systems a real service integrates with *remember* things, and almost every hard decision in a
 * codebase that talks to them is about what happens when you call one of them **twice**. A stub that
 * answers the second call exactly like the first cannot show you the difference between "the retry
 * was recognised" and "we just did it again", which is the only question those designs exist to
 * answer. So this keeps state, in a JSON file per system that you can read, edit while it runs, and
 * reset.
 *
 * **Nothing about any one product is compiled in.** The topology — the core service, the systems
 * around it, their endpoints, their seed state, the channels, where each sits on the map — is
 * `config/antipode.json`, and this server builds its router from it on boot and again whenever it
 * changes. Open `/__admin/designer` to drag it together, or edit the file; both write the same
 * document. `presets/starter.json` is one such world, shipped as the example to load first.
 *
 * Layout:
 *   config/     the topology, and the last twenty versions of it under `history/`
 *   presets/    worlds you can load whole
 *   behaviors/  named JavaScript handlers a config can point at, for logic no config should hold
 *   lib/        the engine, the expression language, the transports, the store
 *   data/       live state, gitignored — created from each service's `seed`, safe to edit or delete
 *
 * No dependencies, deliberately: it runs on a stock `node:22-alpine` with the source mounted, so
 * there is no install step, no lockfile, and nothing to keep up to date. See README.md for how it is
 * used; GET /__admin lists the admin API.
 */

import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { adminRoutes as configRoutes } from './configure.mjs';

import { assetRoutes } from './lib/assets.mjs';
import { schemaRoutes } from './lib/schemas.mjs';
import { bootPacks, loadPacks, packsUsedBy } from './lib/behaviors.mjs';
import { channelRoutes } from './lib/channels.mjs';
import { collectionRoutes, sow } from './lib/collections.mjs';
import { config, configFile, mode, onChange } from './lib/config.mjs';
import { armPending, buildBehaviorAdmin, buildServices, forgetPending } from './lib/engine.mjs';
import { empty, html, json, parseBody, passthrough, readBytes, setBoundPort, text, writeResult } from './lib/http.mjs';
import { allowedHosts, askedBy, isOperatorPath, operatorCors, refusal } from './lib/guard.mjs';
import { EMPTY_REGISTRY, REGISTRY_PATH, registryAdminRoutes, registryRoutes, syncSchemas } from './lib/registry.mjs';
import { clear, entries, push, setWindow, stats } from './lib/log.mjs';
import { FROM_CHANNEL } from './lib/wiring.mjs';
import { forLog } from './lib/redact.mjs';
import { dataDir, forgetStore, knownStores, setSeedProvider, storeFor } from './lib/store.mjs';

const here = dirname(fileURLToPath(import.meta.url));
/** This server's own pages, read from disk per request so editing them needs no restart. */
const pages = {
  console: join(here, 'console.html'),
  designer: join(here, 'designer.html'),
  // Not a page — the skill that writes a config by reading a service's source. Served because the
  // place it has to run is the *service's* repository, and the thing a team has in front of them is
  // this container: `curl localhost:8090/__admin/skill -o .claude/skills/antipode-config/SKILL.md`.
  skill: join(here, 'skill', 'antipode-config', 'SKILL.md'),
  // The excerpts that file tells the reader to open before writing anything. They have to be served
  // too: the skill is installed as *one file* into a repository that is not this one, so `examples/`
  // beside it is a directory nobody who followed the install has. Same argument as
  // `/__admin/config/schema` — what the skill reads comes from the build it is talking to.
  skillExamples: join(here, 'skill', 'antipode-config', 'examples'),
};

/**
 * The expression language, served to the console as a module.
 *
 * A field's `showWhen` is judged in the browser, because it is judged again on every keystroke and a
 * round trip per character is a form that lags behind the person filling it in. The one thing worse
 * than not judging it there would be judging it *differently* there — a second parser, written to
 * look like this one, agreeing with it until the day it did not. lib/expr.mjs imports nothing, so
 * there is no second parser: the console runs the same file this server answers requests with.
 */
const exprModule = join(here, 'lib', 'expr.mjs');

/**
 * How a database transport becomes a connection string, served to the designer for the same reason.
 *
 * The panel shows the URL a behaviour pack will be handed, which is the only way to see what
 * `verify-full` or an `options` entry actually does to it. Working that out in the browser would be
 * a second builder to keep in step with lib/database.mjs — so the browser runs that file instead.
 * It imports nothing, which is what makes that possible.
 */
const databaseModule = join(here, 'lib', 'database.mjs');

/**
 * Which channels go around the app instead of into it, served to both pages for the third time the
 * same argument has been made on this file.
 *
 * The map draws a channel into the core and the core out to a system, and that is an assumption
 * rather than a reading: a channel pointed at a mocked system's own path never touches the app. The
 * console has to draw that, the designer has to redraw it on every keystroke of the URL being
 * typed, and the log has to count it — three readers, so the rule is one file all three run rather
 * than one file and two imitations of it. lib/wiring.mjs imports nothing, which is what lets the
 * browser have it.
 */
const wiringModule = join(here, 'lib', 'wiring.mjs');

const faults = () => storeFor('faults');
/** An empty rule book. Faults are the one store that is not a service, so nothing in the config
 *  describes its starting state and this file — the only one that reads or writes it — says so. */
const NO_FAULTS = { nextId: 1, rules: [] };

/**
 * The router, rebuilt from the config rather than written down.
 *
 * `services` is what a request is matched against; `admin` is the fixed API plus whatever the
 * behaviour packs this config uses bring with them. Both are replaced wholesale on a config change —
 * a request in flight keeps the arrays it started with, and the next one gets the new topology.
 */
let services = [];
let adminRoutes = [];

function rebuild(live = config()) {
  services = buildServices(live);
  // How far back the request log can see is derived from the config like everything else here, so a
  // document that asks for a bigger window gets one without a restart.
  setWindow(live.server.requestLogLimit);
  adminRoutes = [...coreAdmin, ...assetRoutes, ...schemaRoutes, ...channelRoutes(config), ...collectionRoutes(config), ...configRoutes, ...registryAdminRoutes, ...buildBehaviorAdmin(live)];
  // Every schema the document declares gets its id now rather than at the first delivery, so the ids
  // follow the order they are written in and a world's first schema is 1. Registration is idempotent
  // on identical text, so a save that moved a card re-registers nothing. See lib/registry.mjs.
  syncSchemas(live.schemas);
  // A service that has left the config keeps its file but loses its cached state object, so a later
  // service reusing the key does not inherit a world it never asked for.
  //
  // `registry` is excluded beside `faults` and `pending` for a stronger reason than either: it is the
  // one store that must outlive the config, because the ids in it are already on somebody's topic.
  const configured = new Set(live.services.map((service) => service.key));
  knownStores()
    .filter((name) => !['faults', 'pending', 'registry'].includes(name) && !configured.has(name))
    .forEach(forgetStore);
  return live;
}

// ---------------------------------------------------------------------------------------------
// Admin API
// ---------------------------------------------------------------------------------------------

const coreAdmin = [
  { method: 'GET', pattern: /^\/__admin\/?$/, handler: () => text(200, index()) },
  // The admin API with buttons on it. Also served from `/`, which is what a browser pointed at this
  // port asks for.
  { method: 'GET', pattern: /^\/__admin\/console$/, handler: () => html(200, readFileSync(pages.console, 'utf8')) },
  // The topology with hands on it: drag the map, name the systems, write their endpoints.
  { method: 'GET', pattern: /^\/__admin\/designer$/, handler: () => html(200, readFileSync(pages.designer, 'utf8')) },
  // Not a page either — the console imports this. See `exprModule`.
  { method: 'GET', pattern: /^\/__admin\/expr\.mjs$/, handler: () => passthrough(200, readFileSync(exprModule, 'utf8'), 'application/javascript') },
  { method: 'GET', pattern: /^\/__admin\/database\.mjs$/, handler: () => passthrough(200, readFileSync(databaseModule, 'utf8'), 'application/javascript') },
  { method: 'GET', pattern: /^\/__admin\/wiring\.mjs$/, handler: () => passthrough(200, readFileSync(wiringModule, 'utf8'), 'application/javascript') },
  {
    method: 'GET',
    pattern: /^\/__admin\/skill$/,
    handler: () =>
      existsSync(pages.skill)
        ? text(200, readFileSync(pages.skill, 'utf8'))
        : text(404, 'This image was built without skill/antipode-config/SKILL.md'),
  },
  // The index is `examples/README.md` itself rather than a listing built here, because it says what
  // each file is *for*, which is the half a reader chooses on. One list, in one place: a seventh
  // example added to that table is served the moment it lands, and nothing else has a count in it.
  {
    method: 'GET',
    pattern: /^\/__admin\/skill\/examples$/,
    handler: () => {
      const index = join(pages.skillExamples, 'README.md');
      return existsSync(index) ? text(200, readFileSync(index, 'utf8')) : text(404, 'This image was built without skill/antipode-config/examples/');
    },
  },
  // The name is matched, not joined blind: no slash and no dot but the one before `json` can get
  // through this pattern, so there is no path to walk out of the directory with.
  {
    method: 'GET',
    pattern: /^\/__admin\/skill\/examples\/([\w-]+\.json)$/,
    handler: ({ params }) => {
      const file = join(pages.skillExamples, params[0]);
      return existsSync(file)
        ? passthrough(200, readFileSync(file, 'utf8'), 'application/json')
        : text(404, `No example called ${params[0]} — GET /__admin/skill/examples lists them`);
    },
  },
  {
    method: 'GET',
    pattern: /^\/__admin\/health$/,
    handler: () => {
      const live = config();
      return json(200, {
        status: 'UP',
        core: live.core.name,
        port: live.server.port,
        // What this instance does with a call, and where each system's calls go when that is
        // 'proxy'. Answered here rather than only drawn on the map, because the reader who most
        // needs it is a CI log or somebody on a terminal, and neither has a browser.
        mode: mode(live),
        services: live.services.map((service) => (mode(live) === 'proxy' ? { key: service.key, uri: service.uri || null } : service.key)),
        channels: live.channels.map((channel) => channel.key),
        packs: packsUsedBy(live).map((pack) => pack.key),
      });
    },
  },

  {
    method: 'GET',
    pattern: /^\/__admin\/state$/,
    handler: () => json(200, Object.fromEntries(config().services.map((service) => [service.key, storeFor(service.key).read()]))),
  },
  { method: 'GET', pattern: /^\/__admin\/state\/([\w-]+)$/, handler: ({ params }) => withSystem(params[0], (store) => json(200, store.read())) },
  {
    method: 'PUT',
    pattern: /^\/__admin\/state\/([\w-]+)$/,
    handler: ({ params, body }) =>
      withSystem(params[0], (store) =>
        body && typeof body === 'object' ? json(200, store.replace(body)) : text(400, 'PUT /__admin/state expects a JSON object'),
      ),
  },

  {
    method: 'POST',
    pattern: /^\/__admin\/reset$/,
    handler: () => {
      const keys = config().services.map((service) => service.key);
      keys.forEach((key) => storeFor(key).reset());
      faults().reset();
      // A world starting again cannot still owe the last one a charge in ten seconds.
      forgetPending();
      return json(200, { reset: keys });
    },
  },
  {
    method: 'POST',
    pattern: /^\/__admin\/reset\/([\w-]+)$/,
    handler: ({ params }) => withSystem(params[0], (store) => { forgetPending(params[0]); return json(200, store.reset()); }),
  },

  {
    method: 'GET',
    pattern: /^\/__admin\/requests$/,
    handler: ({ query }) =>
      // `since` is for a reader that is *following* the log rather than looking at it: give me
      // everything after the last one I saw. Polling for "the newest 60" quietly loses whatever
      // arrived beyond 60 between two polls, which is exactly what a burst is.
      json(200, entries({ since: Number(query.since || 0), service: query.service ?? null, limit: Number(query.limit || 50) })),
  },
  // The numbers alone, for a reader that wants them exact: the log answers *what* was called and
  // this answers *how many*, and only the second one survives the burst that rolls the first.
  { method: 'GET', pattern: /^\/__admin\/stats$/, handler: () => json(200, stats()) },
  {
    method: 'DELETE',
    pattern: /^\/__admin\/requests$/,
    handler: () => {
      clear();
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

  /**
   * Rebind on a new port.
   *
   * Every other config change takes effect on the next request — the router is rebuilt in place, so
   * a new endpoint is live the moment it is saved. A port cannot change under a listener that is
   * already bound to one, and this is that single case. It closes and re-listens in the same
   * process: nothing in `data/` is disturbed, no timers are lost, and a client watching the console
   * reconnects to the port it was told about.
   */
  {
    method: 'POST',
    pattern: /^\/__admin\/restart$/,
    handler: () => {
      const wanted = config().server.port;
      if (wanted === bound) return json(200, { restarted: false, port: bound, note: 'already listening there' });

      // Answered *before* the rebind, and this is not a nicety: the answer travels on a connection
      // that the rebind has to close, so a handler that waited for `rebind` to finish would be
      // waiting on the socket it is about to be written to. It hung, every time.
      const from = bound;
      setTimeout(() => {
        rebind(wanted).catch((e) => console.error(`[antipode] could not bind ${wanted}: ${e.message} — still on ${bound}`));
      }, 50);
      return json(202, { restarting: true, from, port: wanted, url: `http://localhost:${wanted}/` });
    },
  },
];

/** Store lookup for the `{system}` admin paths. A name we don't recognise is a 404, not a new empty
 *  store: `storeFor` would happily create `data/typo.json` and then serve it forever. */
function withSystem(name, handler) {
  const keys = config().services.map((service) => service.key);
  if (!keys.includes(name)) return text(404, `Unknown system '${name}'. Configured: ${keys.join(', ') || 'none'}`);
  return handler(storeFor(name));
}

function index() {
  const live = config();
  const proxied = mode(live) === 'proxy';
  const lines = [
    proxied
      ? `Antipode — passing ${live.core.name}'s calls through to the real systems`
      : `Antipode — the world ${live.core.name} thinks is real`,
    '',
    `Core:    ${live.core.name} at ${live.core.baseUrl}`,
    `Mode:    ${mode(live)}${proxied ? '  (matched calls go to each system\'s uri)' : '  (matched calls are answered from the world)'}`,
    `Config:  ${configFile}`,
    '',
    proxied ? 'Systems it forwards to:' : 'Systems it calls:',
    ...(live.services.length
      ? live.services.flatMap((service) =>
          service.endpoints.map(
            (endpoint) =>
              `  ${endpoint.method.padEnd(6)} ${endpoint.display}   (${service.key})${proxied ? ` -> ${service.uri || 'NO URI SET'}` : ''}`,
          ),
        )
      : ['  (none configured — open /__admin/designer)']),
    '',
    'Channels that call it:',
    ...(live.channels.length
      ? live.channels.map((channel) => `  POST   /__admin/channels/${channel.key.padEnd(18)} ${channel.kind}`)
      : ['  (none configured)']),
    '',
    'Schema registry:',
    `  GET    ${REGISTRY_PATH}/schemas/ids/{id}   (point schema.registry.url here)`,
    ...(live.schemas.length
      ? live.schemas.map((schema) => `  ${schema.key.padEnd(24)} ${schema.kind} as subject '${schema.subject}'`)
      : ['  (no schemas declared — nothing is framed for a registry)']),
    '',
    'Admin:',
    ...adminRoutes.map((route) => `  ${route.method.padEnd(6)} ${String(route.pattern).slice(1, -1).replace(/\\/g, '')}`),
    '',
    `State files: ${dataDir}`,
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------
// Fault injection — the power and clock buttons on the console's cards
// ---------------------------------------------------------------------------------------------

/**
 * The first rule matching this call, with its `times` budget spent.
 *
 * A rule with only `delayMs` is latency, not failure: the handler still runs afterwards, which is
 * how you drive a response-timeout (and the bounded retry behind it) against a call that does
 * eventually succeed — the ambiguous-timeout case idempotency keys exist for.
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
  const url = new URL(req.url, `http://localhost:${bound}`);
  const pathname = url.pathname;
  const method = req.method.toUpperCase();
  const started = Date.now();

  // The operator's half answers the operator, not whichever website the browser has open: see
  // lib/guard.mjs. Before the body is read, because a request about to be refused has nothing in it
  // worth waiting for. Every answer below carries this request's CORS headers, which for the
  // operator's routes depend on who asked.
  const asked = askedBy(req);
  const operator = isOperatorPath(pathname);
  const cors = operator ? operatorCors(asked, ALLOWED_HOSTS) : undefined;
  const write = (result) => writeResult(res, result, cors);
  if (operator) {
    const why = refusal(asked, ALLOWED_HOSTS);
    if (why) {
      console.warn(`[antipode] refused ${method} ${pathname}: ${why.split('\n')[0]}`);
      return write(text(403, why));
    }
  }

  if (method === 'OPTIONS') return write(empty(204));

  // `PUT /__admin/assets/<name>` and `PUT /__admin/schemas/<name>` are the two requests in this
  // server whose body is not a document but a file: `curl -T order.pdf …`, `curl -T orders.proto …`.
  // Every other route wants UTF-8 and JSON, which is the one thing a PDF does not survive and a
  // `.proto` is not — so the exceptions are named here rather than guessed from a content type,
  // which would put a second meaning on every body in the server to serve two routes. See
  // lib/assets.mjs and lib/schemas.mjs.
  const uploading = method === 'PUT' && (pathname.startsWith('/__admin/assets/') || pathname.startsWith('/__admin/schemas/'));
  // Read once, kept as bytes, parsed from what was kept.
  //
  // It used to be one or the other: `readBytes` for the single route whose body is a file, and
  // `readBody` — which decodes UTF-8 and parses JSON — for everything else. Proxy mode needs both at
  // once. The bytes are what gets sent on to the real system, and they have to be the bytes that
  // arrived: a PDF read as text loses every byte over 0x7F, and a proxy that corrupts what it
  // carries is worse than no proxy. The parsed document is what a rule's `when` reads. A stream is
  // consumed once, so it is consumed here and both views are taken from the buffer.
  const raw = await readBytes(req);
  const body = uploading ? raw : parseBody(raw);
  const idempotencyKey = req.headers['idempotency-key'] ?? null;
  const query = Object.fromEntries(url.searchParams);
  const ctx = {
    req,
    body,
    raw,
    headers: req.headers,
    idempotencyKey,
    query,
    params: [],
    // What a forward is built from — see lib/forward.mjs. On the context rather than dug out of
    // `req` there, so the forwarder never has to know it is being handed a Node request object.
    method,
    pathname,
    search: url.search,
    origin: {
      clientIp: req.socket?.remoteAddress ?? '',
      host: req.headers.host ?? '',
      // This server terminates plaintext. When it learns to terminate TLS this becomes a question
      // worth asking rather than a constant.
      proto: 'http',
    },
  };

  if (pathname === '/') return write(html(200, readFileSync(pages.console, 'utf8')));
  if (pathname === '/designer') return write(html(200, readFileSync(pages.designer, 'utf8')));

  // The schema registry, on its own mount rather than under `/__admin` — it is an API a *client*
  // speaks, not an operator one, and the app's `schema.registry.url` has to be able to point at it.
  // Logged like a call to any other system, because watching a deserializer resolve an id is exactly
  // what the request log is for: `GET /__registry/schemas/ids/1` next to the record that carried it.
  if (pathname.startsWith(REGISTRY_PATH)) {
    const matched = resolve(registryRoutes, method, pathname);
    if (!matched) return write(text(404, `No registry route for ${method} ${pathname}`));
    const result = await matched.route.handler({ ...ctx, params: matched.params });
    const responseBody = write(result);
    record({ service: 'registry', method, pathname, idempotencyKey, body, contentType: req.headers['content-type'], result, responseBody, fault: null, started });
    return undefined;
  }

  if (pathname.startsWith('/__admin')) {
    const matched = resolve(adminRoutes, method, pathname);
    if (!matched) return write(text(404, `No admin route for ${method} ${pathname}\n\n${index()}`));
    // No inbound row here: a delivery is logged by the code that makes it, at the moment it makes
    // it, so that what the app does in answer cannot be logged ahead of it — see lib/log.mjs.
    write(await matched.route.handler({ ...ctx, params: matched.params }));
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

    const responseBody = write(result);
    // Who made this call. Absent for every call the app makes, which is the ordinary case and the
    // one the map's out-wire was drawn for; set when a channel sent the delivery straight here
    // instead of through the app — see `FROM_CHANNEL` in lib/wiring.mjs.
    record({ service: service.name, method, pathname, idempotencyKey, body, contentType: req.headers['content-type'], result, responseBody, fault, started, via: req.headers[FROM_CHANNEL] ?? null });
    return undefined;
  }

  console.warn(`[antipode] unmatched ${method} ${pathname} — no configured service claims this path`);
  return write(text(404, `No mock route for ${method} ${pathname}\nSee GET /__admin for what is configured, or /__admin/designer to configure it.`));
}

function record({ service, method, pathname, idempotencyKey, body, contentType, result, responseBody, fault, started, via = null }) {
  const took = Date.now() - started;
  // Where the answer came from, on every row, because in proxy mode it is the first thing anybody
  // wants to know and the last thing they can infer. `upstream` also carries how much of `tookMs`
  // was spent out there rather than in here — the number that says whether a slow call is the real
  // system being slow or this server being in the way.
  const upstream = result.upstream ?? null;
  push({
    service,
    direction: 'out',
    // The channel this call came from, on a row that would otherwise read exactly like one the app
    // made. It is what lets the map fly the dot down the wire the call actually took, and what lets
    // the core's counters leave out traffic that never reached it — see `count` in lib/log.mjs.
    ...(via ? { via: String(via) } : {}),
    method,
    path: pathname,
    status: result.status,
    idempotencyKey,
    origin: upstream ? 'upstream' : 'model',
    upstream,
    // Everything on a row goes through lib/redact.mjs, in both modes. In proxy mode these are a real
    // system's real bodies; in mock mode a field called `password` was never worth keeping either.
    request: forLog(body, { contentType }),
    // A forwarded answer was written out as a Buffer, and `writeResult` returns nothing to log for
    // one — so the bytes themselves are handed over here, with the content type that says whether
    // they are worth decoding.
    response:
      result.raw && Buffer.isBuffer(result.body)
        ? forLog(result.body, { contentType: result.contentType })
        : forLog(responseBody ? tryParse(responseBody) : null),
    fault: fault?.id ?? null,
    tookMs: took,
    started,
  });
  const key = idempotencyKey ? ` key=${idempotencyKey}` : '';
  const injected = fault ? ` (fault ${fault.id})` : '';
  const sent = upstream?.url ? ` -> ${upstream.url} ${upstream.tookMs}ms` : '';
  console.log(`[${service}] ${method} ${pathname} -> ${result.status}${key}${injected}${sent} ${took}ms`);
}

const tryParse = (value) => {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

// ---------------------------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------------------------

/** The hostnames, besides this machine's own, that the operator's half answers on — see lib/guard.mjs. */
const ALLOWED_HOSTS = allowedHosts();

const server = createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error(`[antipode] ${req.method} ${req.url} blew up: ${e.stack}`);
    // A 500 is the honest answer, and it is also the one most adapters treat as retryable — a bug in
    // this mock should look like an outage, not like a business rejection.
    if (!res.headersSent) {
      const pathname = String(req.url ?? '').split('?')[0];
      writeResult(res, text(500, `Mock server error: ${e.message}`), isOperatorPath(pathname) ? operatorCors(askedBy(req), ALLOWED_HOSTS) : undefined);
    }
  });
});

let bound = null;

/**
 * Bind `port`, letting go of the one we are on.
 *
 * `server.close` waits for every open connection, and HTTP keep-alive means "open" includes every
 * client that is merely *idle* — a browser with the console up holds one indefinitely. So the idle
 * ones are dropped straight away and anything still mid-request gets a second to finish before it is
 * dropped too. Without that this waits forever on a page nobody is even looking at.
 */
const rebind = (port) =>
  new Promise((resolve, reject) => {
    const onError = (e) => {
      server.off('error', onError);
      reject(e);
    };
    server.once('error', onError);
    const listen = () => {
      server.listen(port, () => {
        server.off('error', onError);
        bound = port;
        // Said here rather than read from the config, because this is the only line that knows which
        // port was actually taken — `ANTIPODE_PORT` overrules the document, and a rebind moves it
        // again. `self.baseUrl` in a channel is dialled against this. See lib/http.mjs.
        setBoundPort(port);
        announce();
        resolve(port);
      });
    };
    if (bound === null) return listen();

    let settled = false;
    server.close(() => {
      if (settled) return;
      settled = true;
      clearTimeout(grace);
      listen();
    });
    server.closeIdleConnections?.();
    const grace = setTimeout(() => server.closeAllConnections?.(), 1000).unref();
    return undefined;
  });

function announce() {
  const live = config();
  console.log(`Antipode listening on http://localhost:${bound}`);
  console.log(`  core:    ${live.core.name} at ${live.core.baseUrl}`);
  console.log(`  systems: ${live.services.map((service) => service.key).join(', ') || 'none configured'}`);
  console.log(`  channels:${live.channels.length ? ` ${live.channels.map((channel) => channel.key).join(', ')}` : ' none configured'}`);
  if (live.schemas.length) {
    console.log(`  schemas: ${live.schemas.map((schema) => schema.key).join(', ')}  ·  registry: http://localhost:${bound}${REGISTRY_PATH}`);
  }
  console.log(`  state:   ${dataDir}${existsSync(dataDir) ? '' : ' (creating)'}  · stores: ${knownStores().join(', ') || 'none yet'}`);
  console.log(`  config:  ${configFile}`);
  if (ALLOWED_HOSTS.length) console.log(`  hosts:   the console and admin API also answer on ${ALLOWED_HOSTS.join(', ')}`);
  console.log(`  admin:   GET /__admin  ·  console: http://localhost:${bound}/  ·  designer: http://localhost:${bound}/__admin/designer`);
}

// Where every store's starting state comes from — see lib/store.mjs. Installed before anything reads
// a store, because the first read is what creates `data/<name>.json` from it. A service's seed lives
// in the config beside its endpoints; `faults` is not a service, so it is answered here.
setSeedProvider((name) => {
  if (name === 'faults') return NO_FAULTS;
  // What the engine still owes: delayed changes that outlived the process that promised them.
  if (name === 'pending') return { changes: [] };
  // Not a service either — the schema registry this server serves. Empty rather than seeded from the
  // config, because ids are handed out in order and `syncSchemas` is what does the handing.
  if (name === 'registry') return EMPTY_REGISTRY;
  const live = config();
  const service = live.services.find((candidate) => candidate.key === name);
  // Sown rather than copied: a seed is a world with the blanks still in it until the fields it
  // declares get their turn at them. See `sow` in lib/collections.mjs for what that means and for
  // why it is the same fifty customers on every reset.
  return service ? sow(live, service) : null;
});

mkdirSync(dataDir, { recursive: true });
await loadPacks();
const live = rebuild(config());
live.services.forEach((service) => storeFor(service.key).read()); // materialise data/ from the seeds on boot
faults().read();
await bootPacks(live);
// Last, because a change that fires the moment it is re-armed should find the routes and the packs
// already there.
armPending(live);

/**
 * A config change is a rebuild, not a restart.
 *
 * The listener fires for a designer save *and* for a hand-edit of the file, because both go through
 * `lib/config.mjs`. Routes, stores and the pack list are all derived, so re-deriving them is the
 * whole of it — and a request that arrived a millisecond earlier finishes against the topology it
 * started with rather than half of each.
 */
onChange((next, detail) => {
  rebuild(next);
  next.services.forEach((service) => storeFor(service.key).read());
  bootPacks(next).catch((e) => console.error(`[antipode] packs did not re-boot: ${e.message}`));
  console.log(`[antipode] reloaded (${detail.reason}) — ${next.services.length} system(s), ${next.channels.length} channel(s)`);
  if (detail.portChanged) {
    console.log(`[antipode] the configured port is now ${next.server.port} — POST /__admin/restart to move onto it`);
  }
});

// The environment still wins, so a container can be pointed at a different port without editing the
// config it mounts.
await rebind(Number(process.env.ANTIPODE_PORT) || config().server.port);
