/**
 * One JSON file per external system, under `data/`, holding that system's whole world.
 *
 * Two properties matter and drive the design:
 *
 * 1. **It is readable and hand-editable while the server runs.** Before every access the file's
 *    mtime is checked and a newer file is re-read, so `vim data/balances.json` (drop a balance to
 *    100.00, mark an account CLOSED) takes effect on the next request — no restart, no admin call.
 * 2. **`seed/` is the committed truth, `data/` is scratch.** `data/` is gitignored and re-created
 *    from `seed/` whenever it is missing or reset, so a run that made a mess is one
 *    `POST /__admin/reset` away from the starting state, and the committed files never churn.
 *
 * Writes go through a temp file + rename so a reader (an editor, another request) never observes a
 * half-written file.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const seedDir = join(root, 'seed');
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

  /** Back to the committed seed (or `{}` for a store with no seed file, e.g. faults). */
  reset() {
    const seedFile = join(seedDir, `${this.name}.json`);
    const seeded = existsSync(seedFile) ? JSON.parse(readFileSync(seedFile, 'utf8')) : {};
    return this.replace(seeded);
  }
}

export function storeFor(name) {
  if (!stores.has(name)) stores.set(name, new Store(name));
  return stores.get(name);
}

export function knownStores() {
  return [...stores.keys()].sort();
}

export { dataDir, seedDir };
