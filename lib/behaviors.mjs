/**
 * Behaviour packs: the code a config is allowed to point at.
 *
 * The declarative engine (lib/engine.mjs) reaches a long way — rules, templates, state, idempotency,
 * callbacks — and it does not reach everywhere. Some stand-ins are genuinely programs: a ledger whose
 * available balance is `balance - held` across two other systems, a hold that has to be checked
 * against it and rejected with a sentence, a fee that answers 202 now and publishes CHARGED later.
 * Writing those as a thousand lines of JSON expressions would be a worse artefact than writing them
 * as a hundred lines of JavaScript, and pretending otherwise is how config formats turn into bad
 * programming languages.
 *
 * So a pack is a module under `behaviors/` that publishes **named handlers**, and an endpoint in the
 * config can name one:
 *
 * ```json
 * { "method": "POST", "path": "/api/holds", "behavior": "myservice/holds.hold" }
 * ```
 *
 * The endpoint's *topology* — its path, its latency, where it sits on the map, which faults hit it,
 * what the console says about it — still comes from the config like everything else. Only the answer
 * comes from code. That is the seam: a product with unusual systems ships a pack beside its preset
 * and stays as configurable as one without.
 *
 * Packs are discovered, not registered: every `.mjs` in `behaviors/` is imported at boot, and a file
 * that fails to import is reported and skipped rather than taking the server down with it — a broken
 * pack should cost you its own endpoints and nothing else.
 */

import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const behaviorDir = process.env.ANTIPODE_BEHAVIOR_DIR || join(root, 'behaviors');

/** key -> { key, title, description, handlers, admin, generators, boot } */
const packs = new Map();

export async function loadPacks() {
  packs.clear();
  if (!existsSync(behaviorDir)) return [];
  for (const file of readdirSync(behaviorDir).filter((entry) => entry.endsWith('.mjs')).sort()) {
    try {
      const module = await import(`${join(behaviorDir, file)}?t=${Date.now()}`);
      const key = module.key ?? file.replace(/\.mjs$/, '');
      packs.set(key, {
        key,
        title: module.title ?? key,
        description: module.description ?? '',
        handlers: module.handlers ?? {},
        admin: module.admin ?? [],
        generators: module.generators ?? {},
        boot: module.boot ?? null,
      });
    } catch (e) {
      console.error(`[behaviors] ${file} did not load, so nothing can use it: ${e.message}`);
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
 * The function `"myservice/holds.hold"` names.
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

/** The document generator `"myservice/claim"` names — a channel's payload maker. */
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

/** Give every pack a config to look at, once the config is known. A pack that needs to re-arm timers
 *  across a restart (a fee left waiting for its callback) does it here. */
export async function bootPacks(config) {
  for (const pack of packs.values()) {
    if (!pack.boot) continue;
    try {
      await pack.boot(config);
    } catch (e) {
      console.error(`[behaviors] ${pack.key} failed to boot: ${e.message}`);
    }
  }
}
