/**
 * The files a delivery carries, on disk beside the config: `config/assets/`.
 *
 * A multipart part and a step's body have always been **templates** — a string in
 * `config/antipode.json`, rendered per delivery and put on the wire as UTF-8. That is the right
 * shape for the JSON half of an upload and it cannot hold the other half. JSON has no byte string;
 * `render` reads the `{{` in a compressed stream as an expression; and every byte over 0x7F comes
 * out of `Buffer.from(text)` as U+FFFD. Which is why the PDF in every example here is a
 * hand-written, uncompressed, pure-ASCII one — the largest real document that survives that trip —
 * and why a channel that had to carry a scan somebody actually had could not be written at all.
 *
 * So the bytes live here and the document names them: `"asset": "order.pdf"` on a part or on a
 * step. A directory rather than base64 in the config, for three reasons:
 *
 *   - the config is read whole by the designer, written whole by every save, and *copied* whole
 *     into `config/history/` on each one. A 2 MB scan is 2.7 MB of base64 twenty times over.
 *   - a file is not a setting. Nothing about it is edited in a form, diffed, or merged, and the one
 *     thing anybody does to it is replace it.
 *   - the name is a **template**, so which file a delivery carries can be an answer the form gives:
 *     `"asset": "{{ values.scan }}"` over a field that invents `oneOf` sends two hundred deliveries
 *     carrying a spread of real documents, reproducibly from the run seed. That is the whole point
 *     of the store — one file, uploaded once, would have been a smaller change.
 *
 * Gitignored, like `config/antipode.json` and `data/`: what a team keeps in here is their own world,
 * and a repository that shipped somebody's scans would be shipping their documents to everyone.
 * A **preset** therefore cannot carry one — a preset is a single JSON file — which is why the
 * shipped worlds still hold their PDF inline as text, and why that spelling keeps working.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bytes as rawBytes, empty, json, text } from './http.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
// The same directory `lib/config.mjs` names, worked out here rather than imported from there:
// `validate()` asks this module which files exist, so the config imports this one and this one
// cannot import the config back.
const configDir = process.env.ANTIPODE_CONFIG_DIR || join(root, 'config');
export const assetsDir = join(configDir, 'assets');

/**
 * The ceiling on one file.
 *
 * Not a property of the disk — of everything a file passes through on the way to a delivery. It is
 * read into memory whole, base64'd through a JSON request when the designer uploads it, and held in
 * a multipart body beside the payload. 25 MB is far past the scans, statements and camera JPEGs
 * this exists for, and well short of the point where any of that stops being free.
 */
export const MAX_BYTES = 25 * 1024 * 1024;

/**
 * What a file is, guessed from its name.
 *
 * A guess, and nothing depends on it being right: the **part** declares the content type that goes
 * on the wire. This is what the designer fills that box in with when you attach a file, and what
 * the library lists — a sensible default, offered once, and yours to overwrite.
 */
const TYPES = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.xml': 'text/xml',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.html': 'text/html',
  '.zip': 'application/zip',
  '.eml': 'message/rfc822',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

export const contentTypeFor = (name) => TYPES[extname(String(name ?? '')).toLowerCase()] ?? 'application/octet-stream';

/**
 * A name that is a file *in this directory* and cannot be one anywhere else.
 *
 * `basename` first, so `../../etc/passwd` is `passwd` and a name is never a path. The leading dots
 * go because a file called `.gitignore` is not a document anybody uploaded on purpose, and the
 * listing hides dotfiles anyway — a name that survives here is one that can be found again.
 */
export function safeName(name) {
  const bare = basename(String(name ?? '').trim())
    .replace(/[^\w.\- ]+/g, '-')
    .replace(/^[.\-\s]+/, '')
    .trim();
  return bare.slice(0, 120);
}

const fileFor = (name) => {
  const safe = safeName(name);
  return safe ? join(assetsDir, safe) : null;
};

const entryFor = (name) => {
  const file = fileFor(name);
  if (!file || !existsSync(file)) return null;
  const at = statSync(file);
  if (!at.isFile()) return null;
  return { name: safeName(name), contentType: contentTypeFor(name), bytes: at.size, at: at.mtime.toISOString() };
};

/** Every file in the store, by name. Read from the directory rather than from an index beside it:
 *  a file dropped in with `cp` is a file this server can send, same as the state files under
 *  `data/` are editable by hand — and an index is a second copy of the truth to keep in step. */
export function assets() {
  if (!existsSync(assetsDir)) return [];
  return readdirSync(assetsDir)
    .filter((name) => !name.startsWith('.') && !name.endsWith('.tmp'))
    .map(entryFor)
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export const assetNames = () => assets().map((entry) => entry.name);

/** One file's record, or null. */
export const assetEntry = (name) => entryFor(name);

/** One file's bytes, or null when nothing of that name is here. */
export function assetBytes(name) {
  const file = fileFor(name);
  if (!file || !existsSync(file)) return null;
  try {
    return readFileSync(file);
  } catch {
    return null;
  }
}

/** Written through a temp file and renamed, so a delivery reading the file it is replacing never
 *  sees half of one — the same rule `lib/store.mjs` writes state under. */
export function writeAsset(name, buffer) {
  const safe = safeName(name);
  if (!safe) throw new Error('A file needs a name');
  const inMb = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;
  if (buffer.length > MAX_BYTES) throw new Error(`${safe} is ${inMb(buffer.length)}, and the limit is ${inMb(MAX_BYTES)}`);
  mkdirSync(assetsDir, { recursive: true });
  const file = join(assetsDir, safe);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, buffer);
  renameSync(tmp, file);
  return entryFor(safe);
}

export function removeAsset(name) {
  const file = fileFor(name);
  if (!file || !existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
}

// ---------------------------------------------------------------------------------------------
// The admin API
// ---------------------------------------------------------------------------------------------

/**
 * Two ways in, because there are two callers with different hands.
 *
 * `POST /__admin/assets` takes `{ name, base64 }`, which is what the designer can send: a browser
 * reads a file as a data URL and the admin API is JSON the whole way down, so a JSON envelope costs
 * a third more bytes over localhost and no new plumbing anywhere.
 *
 * `PUT /__admin/assets/<name>` takes the bytes themselves, which is what a terminal and a CI script
 * have: `curl -T order.pdf localhost:8090/__admin/assets/order.pdf`. It is the one route in this
 * server whose body is not a document — see the note in `server.mjs` where it is read.
 */
export const assetRoutes = [
  {
    method: 'GET',
    pattern: /^\/__admin\/assets$/,
    handler: () => json(200, { assets: assets(), dir: assetsDir, maxBytes: MAX_BYTES }),
  },
  {
    method: 'POST',
    pattern: /^\/__admin\/assets$/,
    handler: ({ body }) => {
      const safe = safeName(body?.name);
      if (!safe) return text(400, 'POST /__admin/assets expects { "name": "order.pdf", "base64": "…" }');
      if (typeof body?.base64 !== 'string') return text(400, `No bytes for '${safe}' — send them as base64 in "base64", or PUT the file itself at /__admin/assets/${encodeURIComponent(safe)}`);
      const replaced = existsSync(join(assetsDir, safe));
      try {
        return json(replaced ? 200 : 201, { asset: writeAsset(safe, Buffer.from(body.base64, 'base64')), replaced });
      } catch (e) {
        return text(413, e.message);
      }
    },
  },
  {
    method: 'PUT',
    pattern: /^\/__admin\/assets\/([^/]+)$/,
    handler: ({ params, body }) => {
      const safe = safeName(decodeURIComponent(params[0]));
      if (!safe) return text(400, 'That is not a name a file can have here');
      if (!Buffer.isBuffer(body) || !body.length) return text(400, `No bytes for '${safe}' — send the file as the request body: curl -T ${safe} …/__admin/assets/${encodeURIComponent(safe)}`);
      const replaced = existsSync(join(assetsDir, safe));
      try {
        return json(replaced ? 200 : 201, { asset: writeAsset(safe, body), replaced });
      } catch (e) {
        return text(413, e.message);
      }
    },
  },
  {
    method: 'GET',
    pattern: /^\/__admin\/assets\/([^/]+)$/,
    handler: ({ params }) => {
      const name = safeName(decodeURIComponent(params[0]));
      const found = assetBytes(name);
      return found ? rawBytes(200, found, contentTypeFor(name)) : text(404, `No file '${name}' in ${assetsDir}`);
    },
  },
  {
    method: 'DELETE',
    pattern: /^\/__admin\/assets\/([^/]+)$/,
    handler: ({ params }) => {
      const name = safeName(decodeURIComponent(params[0]));
      return removeAsset(name) ? empty(204) : text(404, `No file '${name}' in ${assetsDir}`);
    },
  },
];
