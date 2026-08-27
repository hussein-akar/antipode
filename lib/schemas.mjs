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
 * This module knows nothing about ids or HTTP. That is lib/registry.mjs, which asks this one for the
 * text it registers — and `validate()` in lib/config.mjs asks it what is wrong with an entry, which
 * is why the catalogue is separate from the registry: the config must be judgeable without a store
 * on disk.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { safeName } from './assets.mjs';
import { compileAvro } from './avro.mjs';
import { compileProto } from './proto.mjs';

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
 */
export function schemaText(entry) {
  const raw = definitionText(entry);
  if (registryTypeOf(entry?.kind) === 'PROTOBUF') return raw.trim();
  try {
    return JSON.stringify(JSON.parse(raw));
  } catch (e) {
    throw new Error(`Schema '${entry?.key}' is not valid JSON: ${e.message}`);
  }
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
      : compileProto(schemaText(entry), entry.message);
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
