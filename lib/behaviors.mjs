/**
 * Behaviour packs: the code a config is allowed to point at.
 *
 * This header used to name three things a config could not do — a ledger whose available balance is
 * `balance - held` across two other systems, a hold checked against it and rejected with a sentence,
 * a fee that answers 202 now and publishes CHARGED later — and all three are
 * config now. What a pack is for is narrower than it was and worth
 * saying exactly: **whatever is not an answer.** Acting on the world outside this process (a real
 * database, a rendered PDF), making the traffic that comes *in* (a document generator), admin routes
 * a product brings with it, and an answer that has to call something else on the way — the engine can
 * send a message and change the world, and an *endpoint* still cannot make a request and read what
 * comes back.
 *
 * A **channel** can, since `request.steps` (lib/channels.mjs): an ordered list of calls whose answers
 * the delivery reads, which is what took the presigned upload back out of this file and put it in the
 * config where the rest of that channel already lived.
 *
 * A pack is a module under `behaviors/` that publishes **named handlers**, and an endpoint in the
 * config can name one:
 *
 * ```json
 * { "method": "POST", "path": "/api/documents", "behavior": "mine/documents.upload" }
 * ```
 *
 * The endpoint's *topology* — its path, its latency, where it sits on the map, which faults hit it,
 * what the console says about it — still comes from the config like everything else. Only the answer
 * comes from code. That is the seam: a product with unusual systems ships a pack beside its preset
 * and stays as configurable as one without.
 *
 * ## What a pack is handed, and what it hands back
 *
 * Written down here because this is the file that says what a pack *is*, and an author reading it
 * needs the signature before anything else. All four kinds return the same thing: a result object
 * from `lib/http.mjs` — `json(status, body)`, `text`, `html`, `empty(status)`, or `passthrough` for
 * bytes composed somewhere else. `{ status, body, contentType }` by hand does just as well.
 *
 * ```js
 * handlers = { 'documents.upload': (ctx, { config, service, endpoint }) => json(201, { … }) }
 * generators = { statement: ({ config, channel, options }) => json(200, { … }) }
 * admin = [{ method: 'POST', pattern: /^\/__admin\/mine\/reset$/, handler: (ctx) => empty(204) }]
 * boot = (config) => { … }
 * ```
 *
 * `ctx` is `{ req, body, headers, idempotencyKey, query, params }`, and two things about it are worth
 * knowing before they cost you an afternoon:
 *
 *   **`params` is positional.** It is the regex's capture groups in order, not the names the path
 *   declares — `ctx.params[0]`, never `ctx.params.accountId`. An expression in a config *does* read
 *   them by name, because `scopeFor` zips them against `endpoint.params` first, and the second
 *   argument hands a pack the same list to zip: `ctx.params[endpoint.params.indexOf('accountId')]`.
 *
 *   **`req` is not always there.** A real call carries the Node request object; the designer's "try
 *   it" (`tryEndpoint`, lib/engine.mjs) builds a context without a socket behind it and leaves `req`
 *   undefined. Read the parsed fields — `body`, `headers`, `query` — and a handler stays testable
 *   from the drawer that exists to test it.
 *
 * A generator's `options` is what the send was asked for: `count`, `dryRun`, `seed`, `values`.
 * An admin route's handler gets the same `ctx`, with `params` from its own pattern.
 *
 * Packs are discovered, not registered: everything in `behaviors/` is imported at boot, and one that
 * fails to import is reported and skipped rather than taking the server down with it — a broken pack
 * should cost you its own endpoints and nothing else.
 *
 * A pack is **either a file or a directory**:
 *
 * ```
 * behaviors/mine.mjs            a handful of handlers, nothing else to carry
 * behaviors/mine/index.mjs      a pack with its own modules, its own lib, its own preset.json
 * ```
 *
 * The directory form is what lets a product keep its stand-ins in *its own* repository and mount
 * them here — the mock for a service belongs beside that service, not inside the mock server, which
 * has no business shipping somebody else's ledger. What it costs is one line of compose:
 *
 * ```yaml
 * volumes:
 *   - './antipode-pack:/app/behaviors/mine'
 * ```
 *
 * Mounted rather than pointed at, because a pack imports this server's own `lib/` — `../../lib/store.mjs`
 * from a directory pack — which is one directory up from where the pack lands, inside the image. A
 * path that resolved only when two checkouts happened to sit next to each other would not be a seam,
 * it would be a coincidence. (Against a checkout rather than the image, mount that too: add
 * `- '../antipode:/app'` above and the same relative import still resolves.)
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
export const behaviorDir = process.env.ANTIPODE_BEHAVIOR_DIR || join(root, 'behaviors');

/**
 * Every pack on disk, as `[key, entry file]`.
 *
 * A directory without an `index.mjs` is not an error and not a pack: `data/`-style leftovers, an
 * editor's dot-directory and a half-moved checkout all look like one, and refusing to boot over any
 * of them would be worse than ignoring them.
 */
export function packFiles() {
  if (!existsSync(behaviorDir)) return [];
  const found = [];
  for (const entry of readdirSync(behaviorDir).sort()) {
    if (entry.startsWith('.')) continue;
    const path = join(behaviorDir, entry);
    if (entry.endsWith('.mjs')) found.push([entry.replace(/\.mjs$/, ''), path]);
    else if (statSync(path).isDirectory() && existsSync(join(path, 'index.mjs'))) found.push([entry, join(path, 'index.mjs')]);
  }
  return found;
}

/** key -> { key, dir, title, description, handlers, admin, generators, boot } */
const packs = new Map();

export async function loadPacks() {
  packs.clear();
  for (const [name, file] of packFiles()) {
    try {
      // Once per process, so the specifier is the plain file URL. It used to carry a `?t=` stamp
      // to defeat the module cache, which promised a reload nothing ever asks for: this runs at
      // boot and only at boot — a config change re-runs `bootPacks`, never this — so the stamp
      // bought a fresh copy of a module that had never been loaded before. Editing a pack's code
      // is a restart, the same bargain `lib/` keeps. `pathToFileURL` because an absolute Windows
      // path is not a valid specifier on its own.
      const module = await import(pathToFileURL(file).href);
      const key = module.key ?? name;
      packs.set(key, {
        dir: dirname(file),
        key,
        title: module.title ?? key,
        description: module.description ?? '',
        handlers: module.handlers ?? {},
        admin: module.admin ?? [],
        generators: module.generators ?? {},
        boot: module.boot ?? null,
      });
    } catch (e) {
      console.error(`[behaviors] ${name} did not load, so nothing can use it: ${e.message}`);
    }
  }
  const total = [...packs.values()].reduce((sum, pack) => sum + Object.keys(pack.handlers).length, 0);
  console.log(`  packs:   ${[...packs.keys()].join(', ') || 'none'} (${total} handler${total === 1 ? '' : 's'})`);
  return [...packs.values()];
}

const split = (reference) => {
  const at = String(reference ?? '').indexOf('/');
  return at === -1 ? [null, String(reference ?? '')] : [reference.slice(0, at), reference.slice(at + 1)];
};

/**
 * The function `"mine/ledger.hold"` names.
 *
 * A bare name with no pack is looked up in every pack, which is a convenience with a rule attached:
 * it only answers when exactly one pack has it. Two packs with a `search` handler and a config that
 * says `search` is a question with no right answer, and picking one alphabetically would be a bug
 * that only shows up when somebody installs a second pack.
 */
export function handlerFor(reference) {
  const [packKey, name] = split(reference);
  if (packKey) return packs.get(packKey)?.handlers?.[name] ?? null;
  const found = [...packs.values()].filter((pack) => pack.handlers[name]);
  if (found.length !== 1) return null;
  return found[0].handlers[name];
}

/** The document generator `"mine/statement"` names — a channel's payload maker. */
export function generatorFor(reference) {
  const [packKey, name] = split(reference);
  if (packKey) return packs.get(packKey)?.generators?.[name] ?? null;
  const found = [...packs.values()].filter((pack) => pack.generators[name]);
  return found.length === 1 ? found[0].generators[name] : null;
}

/** The packs this config actually mentions — see `buildBehaviorAdmin` for why that matters. */
export function packsUsedBy(config) {
  const referenced = new Set();
  const note = (reference) => {
    if (!reference) return;
    const [packKey, name] = split(reference);
    if (packKey) {
      referenced.add(packKey);
      return;
    }
    for (const pack of packs.values()) if (pack.handlers[name] || pack.generators[name]) referenced.add(pack.key);
  };

  for (const service of config.services ?? []) {
    // `service.behavior` answers nothing. No request consults it — `answer()` looks at the
    // *endpoint* — and it is read here for the one job it has: naming a pack a config depends on
    // without pointing every endpoint at it. A pack whose real work is an admin route and a `boot`
    // (a clock to wind back, timers to re-arm) has no handler for an endpoint to name, and would
    // otherwise be a pack this config uses and never mounts.
    note(service.behavior);
    for (const endpoint of service.endpoints ?? []) note(endpoint.behavior);
  }
  for (const channel of config.channels ?? []) note(channel.generator);
  return [...referenced].map((key) => packs.get(key)).filter(Boolean);
}

/** Everything on offer, for the designer's behaviour picker. */
export function catalogue() {
  return [...packs.values()].map((pack) => ({
    key: pack.key,
    title: pack.title,
    description: pack.description,
    handlers: Object.keys(pack.handlers).map((name) => ({ reference: `${pack.key}/${name}`, name })),
    generators: Object.keys(pack.generators).map((name) => ({ reference: `${pack.key}/${name}`, name })),
    adminRoutes: pack.admin.length,
  }));
}

/**
 * Give the packs *this config uses* something to look at, once the config is known. A pack that needs
 * to re-arm timers across a restart (a fee left waiting for its callback) does it here.
 *
 * `packsUsedBy` rather than every pack that happens to be on disk, and for the same reason its admin
 * routes go through it: a pack nobody pointed at should cost nothing. Booting all of them meant a
 * blank config still armed a mounted pack's notification timers, which read its store, which wrote
 * `data/fees.json` into a world that had never heard of a fee service.
 */
export async function bootPacks(config) {
  for (const pack of packsUsedBy(config)) {
    if (!pack.boot) continue;
    try {
      await pack.boot(config);
    } catch (e) {
      console.error(`[behaviors] ${pack.key} failed to boot: ${e.message}`);
    }
  }
}
