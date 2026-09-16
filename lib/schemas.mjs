/**
 * The schemas a world declares, and where each one's text comes from: `config.schemas`.
 *
 * A schema is a fourth kind of thing in a config, alongside transports, services and channels, and
 * it earns that place for the same reason a transport does — it is named from several places and
 * written down once. A destination says `"schema": "account-operation"`; what that key stands for is
 * here.
 *
 *   { "key": "account-operation", "kind": "json-schema", "subject": "account-operations-value",
 *     "definition": { "type": "object", "properties": { … } } }
 *
 * **Inline or in a file**, exactly as `config/assets/` does it for the bytes a delivery carries, and
 * for the same reason: a JSON Schema of twenty lines belongs in the document, where it is diffed and
 * shared with it, while a `.proto` of four hundred is a file that would otherwise be pasted into a
 * JSON string with every newline escaped. `"file": "payments.proto"` reads it out of
 * `config/schemas/` instead. One of the two, never both — a config that says a thing twice is a
 * config with a stale half.
 *
 * **The text is canonicalised before it is registered**, which is what makes registration idempotent.
 * A registry hands out an id per distinct schema, so "distinct" has to mean something stable: two
 * saves of the same definition that differ only in the designer's indentation must not strand every
 * record already carrying the first id. For the JSON kinds that is a parse and a re-print with no
 * whitespace. Key *order* is deliberately left alone — reordering the fields of a record is a real
 * edit in Avro, and pretending otherwise here would be this file having an opinion about a schema
 * language it does not read.
 *
 * **A file is rarely alone, and the folder is the answer to that.** A `.proto` imports a sibling for
 * the `Money` three services share; an `.avsc` names `com.shop.Address`, which is in `address.avsc`
 * next to it. Both are read from `config/schemas/` without being told: an import resolves to the
 * file it names there, and an Avro type nothing in the document defines is looked up across every
 * `.avsc` in the folder and written into the document at its first mention, which is what the
 * generated class the app serialises with carries anyway. The `google.protobuf` types are built
 * into lib/proto.mjs and need no file at all. So copying the service's schema files into the folder
 * is the whole of what somebody has to do, and `PUT /__admin/schemas/<name>` does the copying for
 * a machine that cannot reach the folder.
 *
 * This module knows nothing about ids. That is lib/registry.mjs, which asks this one for the text it
 * registers and for the sibling files a `.proto` imports, which go in as *references* — and
 * `validate()` in lib/config.mjs asks it what is wrong with an entry, which is why the catalogue is
 * separate from the registry: the config must be judgeable without a store on disk.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { safeName } from './assets.mjs';
import { compileAvro, expandAvro } from './avro.mjs';
import { empty, json, text } from './http.mjs';
import { compileProto, parseProto, WELL_KNOWN_IMPORTS } from './proto.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
// Worked out here rather than imported from lib/config.mjs, for the reason lib/assets.mjs says: the
// config asks this module what is wrong with a schema entry, so it imports this one and this one
// cannot import it back.
const configDir = process.env.ANTIPODE_CONFIG_DIR || join(root, 'config');
export const schemasDir = join(configDir, 'schemas');

/**
 * What kind of schema this build can actually *use*.
 *
 * The same list as `FORMATS` in lib/serde.mjs: a kind is only worth declaring once something can
 * encode against it, and a config naming one this build cannot read is refused at save with the kind
 * quoted, rather than accepted and then failing at the first delivery.
 *
 * The *registry* is a separate matter — a client may register a schema of a kind nothing here encodes,
 * because a registry is a key-value store for schema text and does not read what it holds. See
 * `register` in lib/registry.mjs.
 */
export const SCHEMA_KINDS = ['json-schema', 'avro', 'protobuf'];

/** What Confluent's API calls each kind. `AVRO` is the default there and is left implicit. */
const REGISTRY_TYPES = { 'json-schema': 'JSON', avro: 'AVRO', protobuf: 'PROTOBUF' };

export const registryTypeOf = (kind) => REGISTRY_TYPES[kind] ?? 'JSON';

/** Every file in `config/schemas/`, by name — the same read-the-directory rule `assets()` follows,
 *  so a `.avsc` dropped in with `cp` is one the config can name. */
export function schemaFiles() {
  if (!existsSync(schemasDir)) return [];
  return readdirSync(schemasDir)
    .filter((name) => !name.startsWith('.'))
    .filter((name) => statSync(join(schemasDir, name)).isFile())
    .sort();
}

const fileFor = (name) => {
  const safe = safeName(name);
  return safe ? join(schemasDir, safe) : null;
};

/**
 * The schema's text, exactly as written — from the file it names, or from the definition inline.
 *
 * Throws rather than returning a placeholder, because every caller is about to put this on a topic
 * under an id the consumer will resolve. There is no useful half-answer: a schema that cannot be
 * read is a message that cannot be framed.
 */
export function definitionText(entry) {
  const inline = entry?.definition;
  const hasInline = inline !== null && inline !== undefined && !(typeof inline === 'string' && !inline.trim());
  if (entry?.file) {
    if (hasInline) {
      throw new Error(`Schema '${entry.key}' has both a file and an inline definition — one of the two is being ignored, and it is not obvious which`);
    }
    const path = fileFor(entry.file);
    if (!path || !existsSync(path)) {
      throw new Error(`Schema '${entry.key}' reads '${entry.file}', which is not in config/schemas/`);
    }
    return readFileSync(path, 'utf8');
  }
  if (!hasInline) throw new Error(`Schema '${entry.key}' defines nothing — it needs a 'definition' or a 'file'`);
  return typeof inline === 'string' ? inline : JSON.stringify(inline);
}

/**
 * The text as the registry will hold it: parsed, re-printed, and therefore stable across a save that
 * only moved the whitespace. See the header for why key order is left where the author put it.
 *
 * For Avro it is also *complete*: a type the document names and does not define is filled in from
 * the other files in the folder, so what is registered is what the consumer's generated class
 * expects to find under the id — see `expandAvro` in lib/avro.mjs and `avroLibrary` below.
 */
export function schemaText(entry) {
  const raw = definitionText(entry);
  if (registryTypeOf(entry?.kind) === 'PROTOBUF') return raw.trim();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`Schema '${entry?.key}' is not valid JSON: ${e.message}`);
  }
  return JSON.stringify(entry?.kind === 'avro' ? expandAvro(parsed, avroLibrary()) : parsed);
}

// ---------------------------------------------------------------------------------------------
// The other files in the folder
// ---------------------------------------------------------------------------------------------

/** Every file under the folder, however deep, as a path relative to it — the tree a `.proto`'s
 *  imports are resolved against, and the one every `.avsc` is read from for its named types. */
function allFiles(dir = schemasDir, prefix = '') {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => !name.startsWith('.') && !name.endsWith('.tmp'))
    .sort()
    .flatMap((name) => {
      const at = join(dir, name);
      return statSync(at).isDirectory() ? allFiles(at, `${prefix}${name}/`) : [`${prefix}${name}`];
    });
}

/**
 * A file in the folder, by the path an `import` wrote.
 *
 * Three ways in, tried in order, because there are three ways people copy a tree: whole, so
 * `common/money.proto` is exactly there; flat, so it is `money.proto` at the top; or under a
 * different root, so `acme/common/money.proto` is the folder's `common/money.proto`. The last is
 * the file whose path ends with the most of the import's own segments. Null when nothing matches,
 * which lib/proto.mjs treats as "not an error until a field needs it". Kept inside the folder:
 * `../` in an import path is a path, and a name is not.
 */
export function readImport(path) {
  const asked = String(path ?? '').replace(/^\/+/, '');
  if (!asked) return null;
  const inside = resolve(schemasDir, asked);
  const read = (file) => (existsSync(file) && statSync(file).isFile() ? readFileSync(file, 'utf8') : null);
  if (inside.startsWith(schemasDir + sep)) {
    const exact = read(inside);
    if (exact !== null) return exact;
  }
  const flat = fileFor(basename(asked));
  const top = flat ? read(flat) : null;
  if (top !== null) return top;

  const wanted = asked.split('/');
  const sharedTail = (candidate) => {
    const parts = candidate.split('/');
    let n = 0;
    while (n < parts.length && n < wanted.length && parts[parts.length - 1 - n] === wanted[wanted.length - 1 - n]) n += 1;
    return n;
  };
  const best = allFiles()
    .map((candidate) => ({ candidate, tail: sharedTail(candidate) }))
    .filter((entry) => entry.tail > 0)
    .sort((a, b) => b.tail - a.tail)[0];
  return best ? read(join(schemasDir, best.candidate)) : null;
}

/**
 * Every named type any `.avsc` in the folder declares, by full name, with its namespace made
 * explicit on the copy — so a definition lifted out of one file means the same thing when it is
 * written into another. Built when first asked and not before: a config with no Avro in it never
 * reads the folder. A file that will not parse is skipped rather than fatal here; it is refused
 * where it is named, if it is named.
 */
function avroLibrary() {
  let found = null;
  const build = () => {
    found = new Map();
    for (const name of allFiles()) {
      if (!/\.(avsc|json)$/i.test(name)) continue;
      try {
        collectNamed(JSON.parse(readFileSync(join(schemasDir, name), 'utf8')), null, found);
      } catch {
        // Not JSON, or not a schema: nothing here to name.
      }
    }
    return found;
  };
  return (fullName) => (found ?? build()).get(fullName) ?? null;
}

const NAMED = ['record', 'error', 'enum', 'fixed'];

function collectNamed(node, namespace, found) {
  if (Array.isArray(node)) {
    node.forEach((branch) => collectNamed(branch, namespace, found));
    return;
  }
  if (!node || typeof node !== 'object') return;
  const type = node.type;
  if (typeof type !== 'string') {
    collectNamed(type, namespace, found);
    return;
  }
  const space = node.namespace ?? namespace;
  if (NAMED.includes(type) && node.name) {
    const full = node.name.includes('.') || !space ? node.name : `${space}.${node.name}`;
    const dot = full.lastIndexOf('.');
    const bare = dot < 0 ? full : full.slice(dot + 1);
    const inner = dot < 0 ? null : full.slice(0, dot);
    if (!found.has(full)) found.set(full, { ...node, name: bare, ...(inner ? { namespace: inner } : {}) });
    if (type === 'record' || type === 'error') (node.fields ?? []).forEach((field) => collectNamed(field.type, inner ?? space, found));
    return;
  }
  if (type === 'array') collectNamed(node.items, space, found);
  if (type === 'map') collectNamed(node.values, space, found);
}

/**
 * The sibling files a `.proto` imports, as the registry references its consumer will resolve —
 * each one with its own imports under it, because `common.proto` may import `money.proto` in turn.
 *
 * Well-known imports are left out: every protobuf runtime carries them, and Confluent's
 * deserializer refuses a reference to one. Imports that are not in the folder are left out too —
 * there is no text to register — and `schemaWarning` says so, because the consumer will go looking.
 */
export function schemaReferences(entry) {
  if (entry?.kind !== 'protobuf') return [];
  return referencesOf(schemaText(entry), new Set());
}

function referencesOf(source, seen) {
  let imports;
  try {
    imports = parseProto(source).imports;
  } catch {
    return [];
  }
  return imports
    .filter((path) => !WELL_KNOWN_IMPORTS.includes(path) && !seen.has(path))
    .map((path) => {
      seen.add(path);
      const text = readImport(path);
      return text === null ? null : { name: path, subject: path, text: text.trim(), references: referencesOf(text, seen) };
    })
    .filter(Boolean);
}

/**
 * What is worth saying about an entry that is not wrong: a `.proto` importing a file that is not in
 * the folder, which nothing here needed — but the consumer fetching this schema from the registry
 * will need it, and will fail to parse the schema without it.
 */
export function schemaWarning(entry) {
  if (entry?.kind !== 'protobuf') return null;
  let missing;
  try {
    missing = compiledSchema(entry).missingImports.filter((path) => !WELL_KNOWN_IMPORTS.includes(path));
  } catch {
    return null;
  }
  if (!missing.length) return null;
  return (
    `Schema '${entry.key}' imports ${missing.map((path) => `"${path}"`).join(', ')}, which ${missing.length === 1 ? 'is' : 'are'} not in config/schemas/. ` +
    'Nothing here needs it, but a consumer reading this schema from the registry will — copy it in beside the file and it is registered as a reference.'
  );
}

/**
 * The entry compiled into something that encodes — an `.avsc` turned into a tree of writers by
 * lib/avro.mjs, or a `.proto` parsed and compiled by lib/proto.mjs. Null for `json-schema`, which
 * needs no compiling: a JSON document is already the bytes.
 *
 * Memoised on the entry **object** for the reason `idFor` in lib/registry.mjs is: `normalise` builds
 * fresh entries for every save and every reload, so a schema that changed is a different object and
 * misses, and there is no invalidation rule to get wrong. What it saves is the whole parse — name
 * resolution, namespaces, the canonical form and its fingerprint — which is per-schema work being
 * asked for once per *message* otherwise.
 */
let compiled = new WeakMap();

export function compiledSchema(entry) {
  if (entry?.kind !== 'avro' && entry?.kind !== 'protobuf') return null;
  const known = compiled.get(entry);
  if (known) return known;
  const codec =
    entry.kind === 'avro'
      ? compileAvro(JSON.parse(schemaText(entry)))
      : compileProto(schemaText(entry), entry.message, { read: readImport });
  compiled.set(entry, codec);
  return codec;
}

/**
 * What is wrong with this entry, in a sentence, or null.
 *
 * `validate()` reports one problem per schema rather than a list, on the same principle the rest of
 * that function follows: the first thing wrong with a definition is usually the only true thing
 * about it, and the second is a consequence being reported as a peer.
 */
export function schemaProblem(entry) {
  if (!SCHEMA_KINDS.includes(entry?.kind)) {
    return `Schema '${entry?.key}' has kind '${entry?.kind}', and this build reads ${SCHEMA_KINDS.join(', ')}`;
  }
  try {
    schemaText(entry);
    // Compiled here, at save, and kept — so a `.avsc` that will not parse is refused beside the line
    // that named it rather than at the first delivery down a channel nobody is watching.
    compiledSchema(entry);
  } catch (e) {
    return e.message.startsWith('Schema ') ? e.message : `Schema '${entry.key}' will not compile: ${e.message}`;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Putting a file in the folder
// ---------------------------------------------------------------------------------------------

/** A schema is text somebody wrote; a megabyte of it is a generated one, and still fine. */
export const MAX_SCHEMA_BYTES = 4 * 1024 * 1024;

const entryFor = (name) => {
  const file = fileFor(name);
  if (!file || !existsSync(file)) return null;
  const at = statSync(file);
  return at.isFile() ? { name: safeName(name), bytes: at.size, at: at.mtime.toISOString() } : null;
};

/** Every file in the folder with its size and date — `schemaFiles()` is the names alone. */
export const schemaFileEntries = () => schemaFiles().map(entryFor).filter(Boolean);

/** The text of one file, or null. */
export function schemaFileText(name) {
  const file = fileFor(name);
  if (!file || !existsSync(file)) return null;
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** Written through a temp file and renamed, the way lib/assets.mjs and lib/store.mjs write — a
 *  save that is compiling the file it replaces never reads half of one. */
export function writeSchemaFile(name, contents) {
  const safe = safeName(name);
  if (!safe) throw new Error('A schema file needs a name');
  const buffer = Buffer.isBuffer(contents) ? contents : Buffer.from(String(contents ?? ''), 'utf8');
  if (!buffer.length) throw new Error(`${safe} is empty`);
  if (buffer.length > MAX_SCHEMA_BYTES) throw new Error(`${safe} is ${(buffer.length / 1048576).toFixed(1)} MB, and the limit is ${MAX_SCHEMA_BYTES / 1048576} MB`);
  mkdirSync(schemasDir, { recursive: true });
  const file = join(schemasDir, safe);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, buffer);
  renameSync(tmp, file);
  return entryFor(safe);
}

export function removeSchemaFile(name) {
  const file = fileFor(name);
  if (!file || !existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
}

/**
 * The folder over HTTP, for the two hands that cannot reach it: the designer, which sends the text
 * in a JSON envelope because that is what a browser has, and a terminal on another machine, which
 * has the file — `curl -T orders.proto localhost:8090/__admin/schemas/orders.proto`. The same two
 * doors lib/assets.mjs has, and for the same reasons.
 *
 * Nothing here touches the config. A file is a file until a `schemas` entry names it, which is the
 * designer's next step and a `PUT /__admin/config` for anybody else.
 */
export const schemaRoutes = [
  {
    method: 'GET',
    pattern: /^\/__admin\/schemas$/,
    handler: () => json(200, { files: schemaFileEntries(), dir: schemasDir, builtIn: WELL_KNOWN_IMPORTS, maxBytes: MAX_SCHEMA_BYTES }),
  },
  {
    method: 'POST',
    pattern: /^\/__admin\/schemas$/,
    handler: ({ body }) => {
      const safe = safeName(body?.name);
      if (!safe) return text(400, 'POST /__admin/schemas expects { "name": "orders.proto", "text": "…" }');
      if (typeof body?.text !== 'string') return text(400, `No text for '${safe}' — send it in "text", or PUT the file itself at /__admin/schemas/${encodeURIComponent(safe)}`);
      const replaced = existsSync(join(schemasDir, safe));
      try {
        return json(replaced ? 200 : 201, { file: writeSchemaFile(safe, body.text), replaced });
      } catch (e) {
        return text(413, e.message);
      }
    },
  },
  {
    method: 'PUT',
    pattern: /^\/__admin\/schemas\/([^/]+)$/,
    handler: ({ params, body }) => {
      const safe = safeName(decodeURIComponent(params[0]));
      if (!safe) return text(400, 'That is not a name a file can have here');
      if (!Buffer.isBuffer(body) || !body.length) return text(400, `No text for '${safe}' — send the file as the request body: curl -T ${safe} …/__admin/schemas/${encodeURIComponent(safe)}`);
      const replaced = existsSync(join(schemasDir, safe));
      try {
        return json(replaced ? 200 : 201, { file: writeSchemaFile(safe, body), replaced });
      } catch (e) {
        return text(413, e.message);
      }
    },
  },
  {
    method: 'GET',
    pattern: /^\/__admin\/schemas\/([^/]+)$/,
    handler: ({ params }) => {
      const name = safeName(decodeURIComponent(params[0]));
      const found = schemaFileText(name);
      return found === null ? text(404, `No file '${name}' in ${schemasDir}`) : text(200, found);
    },
  },
  {
    method: 'DELETE',
    pattern: /^\/__admin\/schemas\/([^/]+)$/,
    handler: ({ params }) => {
      const name = safeName(decodeURIComponent(params[0]));
      return removeSchemaFile(name) ? empty(204) : text(404, `No file '${name}' in ${schemasDir}`);
    },
  },
];
