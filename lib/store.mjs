/**
 * One JSON file per external system, under `data/`, holding that system's whole world.
 *
 * Two properties matter and drive the design:
 *
 * 1. **It is readable and hand-editable while the server runs.** Before every access the file's
 *    mtime is checked and a newer file is re-read, so `vim data/balances.json` (drop a balance to
 *    100.00, mark an account CLOSED) takes effect on the next request — no restart, no admin call.
 * 2. **The config is the committed truth, `data/` is scratch.** `data/` is gitignored and re-created
 *    from a service's `seed` whenever it is missing or reset, so a run that made a mess is one
 *    `POST /__admin/reset` away from the starting state, and the config never churns.
 *
 * Writes go through a temp file + rename so a reader (an editor, another request) never observes a
 * half-written file.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dataDir = process.env.ANTIPODE_DATA_DIR || join(root, 'data');

const stores = new Map();

class Store {
  constructor(name) {
    this.name = name;
    this.file = join(dataDir, `${name}.json`);
    this.state = null;
    this.mtimeMs = 0;
  }

  /** Current state, re-read from disk first if the file changed underneath us. */
  read() {
    if (!existsSync(this.file)) this.reset();
    const { mtimeMs } = statSync(this.file);
    if (this.state === null || mtimeMs !== this.mtimeMs) {
      try {
        this.state = JSON.parse(readFileSync(this.file, 'utf8'));
        this.mtimeMs = mtimeMs;
      } catch (e) {
        // A hand-edit mid-save is the common cause. Keep serving the last good state rather than
        // crashing the process the app is mid-call against.
        console.error(`[store] ${this.name}.json is not valid JSON (${e.message}) — keeping the last good state`);
        if (this.state === null) this.state = {};
      }
    }
    return this.state;
  }

  /** Mutate under the current state and persist. The mutator's return value is passed through. */
  write(mutator) {
    const state = this.read();
    const result = mutator(state);
    this.persist();
    return result;
  }

  persist() {
    mkdirSync(dataDir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`);
    renameSync(tmp, this.file);
    this.mtimeMs = statSync(this.file).mtimeMs;
  }

  replace(state) {
    this.state = state;
    this.persist();
    return this.state;
  }

  /** Back to the starting state the provider gives for this store, or an empty world. */
  reset() {
    return this.replace(seedFor(this.name));
  }
}

/**
 * Where a store's starting state comes from — one place, asked once.
 *
 * It used to be a `seed/<name>.json` directory and only that, which was right while the six systems
 * were compiled in. A configured service has no file of its own: its seed is a field in `config/antipode.json`,
 * edited in the designer next to the endpoints it belongs to. The directory lingered as a fallback
 * afterwards, and could never win — `normaliseService` always sets `seed` to an object, so every
 * config-defined service short-circuited it, leaving six committed files that nothing could read.
 * Two sources of truth where one always loses is just the losing one waiting to mislead somebody.
 *
 * So there is one source now, and `server.mjs` installs it: a service's seed comes from the config,
 * and a store that is not a service (`faults`) is answered by whoever owns it. Anything unclaimed
 * starts empty.
 */
let seedProvider = null;

export function setSeedProvider(provider) {
  seedProvider = provider;
}

function seedFor(name) {
  const provided = seedProvider?.(name);
  return provided === undefined || provided === null ? {} : structuredClone(provided);
}

export function storeFor(name) {
  if (!stores.has(name)) stores.set(name, new Store(name));
  return stores.get(name);
}

export function knownStores() {
  return [...stores.keys()].sort();
}

/** Drop a store from the cache — what a service removed from the config needs, so a later service
 *  reusing that key does not inherit the old one's state object. The file on disk is left alone. */
export function forgetStore(name) {
  return stores.delete(name);
}

export { dataDir };
