/**
 * What a message *is*, on the way to the wire.
 *
 * Every channel and every `emit` funnels through `send` in lib/transports.mjs, and until this file
 * existed that funnel held one opinion: a payload is a JSON document, and a string is whatever the
 * template happened to render. Which is fine right up to the first consumer that is not deserializing
 * JSON — a listener taking a bare reference, a topic carrying a scanned document, a compacted topic
 * where the interesting message is the one with no value at all. None of those were reachable, and
 * the config had no way to ask for them.
 *
 * So a destination and an `emit` declare a **format**, and this is the one place it is applied —
 * once, for every wire, because "the same body encoded the same way whatever it goes down" is the
 * property that keeps a config readable. `json` is what everything did before and what everything
 * still does when nobody says otherwise:
 *
 *   json         an object through `encodeJson`, so a decimal keeps its scale (lib/money.mjs)
 *   string       text as text — a csv row, an xml document, a bare id
 *   bytes        base64 in, raw bytes out: `assetBase64('order.pdf')` puts a real file on a topic
 *   tombstone    no value at all, which on a compacted topic is a delete
 *   json-schema  the same document, behind the five bytes a Confluent deserializer reads first
 *   avro         Avro binary against a declared schema (lib/avro.mjs) — no dependency, no codegen
 *   protobuf     proto3 against a `.proto` this server parses itself (lib/proto.mjs) — no protoc
 *
 * **Framing is the second axis**, and keeping it separate from the format is what stops this list
 * growing a row per combination. See `FRAMINGS` below; the id those five bytes carry comes from
 * lib/registry.mjs, resolved once per send by `resolveCodec`.
 *
 * **A format that cannot encode what it was handed throws**, naming the way out, rather than encoding
 * something else. That is the whole lesson of `String({})`: four words on the wire, accepted by the
 * broker, and a listener that fails somewhere the message no longer exists. The throw is reported per
 * delivery by the caller (`sendOne` in lib/channels.mjs, `dispatch` in lib/engine.mjs), so one bad
 * payload is one failed row rather than a run that dies.
 *
 * The reverse — bytes back into a value — has no caller yet, because nothing here consumes from a
 * broker: lib/kafka.mjs speaks Metadata and Produce and nothing else. When something does, it belongs
 * in this file beside its opposite rather than wherever the consumer happens to be written.
 */

import { encodeJson } from './money.mjs';
import { idFor } from './registry.mjs';
import { compiledSchema } from './schemas.mjs';

/** What a value may be encoded as. `json` is the default and the one every existing config means. */
export const FORMATS = ['json', 'string', 'bytes', 'tombstone', 'json-schema', 'avro', 'protobuf'];

/** What a key may be encoded as. `string` is the default: a key has always been `String(rendered)`. */
export const KEY_FORMATS = ['string', 'json', 'bytes'];

/**
 * The wrapper the deserializer expects around the body, which is a *separate question* from what the
 * body is.
 *
 * Worth keeping separate because the same JSON document is three different runs of bytes depending
 * on who is reading it: bare to a Jackson listener, and behind five bytes of magic-and-id to a
 * `KafkaJsonSchemaDeserializer`. Nothing about the encoding changes between those; only the wrapper
 * does. Collapsing the two into one `format` list would mean a new entry for every combination the
 * day Avro arrives with two framings of its own.
 *
 *   none                the body, as it is
 *   confluent           0x00, then the schema id as a big-endian int32, then the body
 *   avro-single-object  0xC3 0x01, then the schema's 8-byte fingerprint, little-endian
 *
 * The third one is the reason this is a list and not a boolean. Avro has two framings of its own —
 * Confluent's, which needs a registry, and the specification's own single-object encoding, which
 * carries a fingerprint of the schema instead and needs nothing running at all. Same encoder, same
 * body, two entirely different bytes in front.
 */
export const FRAMINGS = ['none', 'confluent', 'avro-single-object'];

/**
 * What each format is framed as when the config does not say.
 *
 * `json-schema` is the interesting one and the reason this table exists: it is *the same encoder as
 * `json`* — the difference between them is entirely the five bytes in front and the registry entry
 * they point at. Which is exactly why it is a format rather than a flag: `"format": "json-schema"`
 * says what the consumer is, and the framing follows from it without anybody writing it down twice.
 */
const IMPLIED_FRAMING = { 'json-schema': 'confluent', avro: 'confluent', protobuf: 'confluent' };

/**
 * Where that implication holds: the wires whose consumers read through a registry-aware
 * deserializer. That is Kafka, and only Kafka. A queue's consumer — `@SqsListener`, `@RabbitListener`,
 * a webhook handler — is handed the body and calls `parseFrom` on it itself, so a schema format
 * there is the bare message, and five bytes of registry id in front of it is a message nothing can
 * read. A config may still write `"framing": "confluent"` on a queue and mean it.
 */
export const FRAMED_KINDS = ['kafka'];

/** The formats whose bytes are not text, whatever the bytes happen to be — see `isBinary`. */
const BINARY_FORMATS = ['avro', 'protobuf', 'bytes'];

/**
 * Which kind of schema a format is written against — the pairing `validate()` checks.
 *
 * Worth being a table rather than an assumption: `"format": "json-schema"` pointed at an entry of
 * `"kind": "avro"` is a mistake nothing downstream could catch, because the registry stores schema
 * *text* and does not read it. The id would resolve, the consumer would fetch an Avro schema, and it
 * would fail trying to read a JSON document with it.
 *
 * A format **not** in this table encodes without a schema at all — `json`, `string`, `bytes` — which
 * is a different thing from one that has no schema *yet*.
 */
const SCHEMA_KIND_FOR_FORMAT = { 'json-schema': 'json-schema', avro: 'avro', protobuf: 'protobuf' };

export const schemaKindFor = (format) => SCHEMA_KIND_FOR_FORMAT[format] ?? null;

/** The formats that cannot encode without one, for the designer's forms — served rather than
 *  duplicated there, like every other list in this file. */
export const SCHEMA_FORMATS = Object.keys(SCHEMA_KIND_FOR_FORMAT);

/** What each format is framed as when nothing says otherwise, for the designer to *show* rather
 *  than the reader to remember. A copy, so the table above stays this module's. */
export const IMPLIED_FRAMINGS = { ...IMPLIED_FRAMING };

/** How this message is framed: whatever the config said, or what the format implies. */
export const framingOf = (spec, kind = 'kafka') =>
  spec?.framing || (FRAMED_KINDS.includes(kind) ? IMPLIED_FRAMING[spec?.format ?? 'json'] : null) || 'none';

/**
 * Whether the message is bytes rather than text — decided from what it *is*, never from what the
 * bytes look like.
 *
 * The distinction matters on a wire that carries strings, which SQS and SNS are: bytes go base64.
 * A check on the bytes themselves is wrong in exactly the way that is intermittent — a protobuf
 * message of short strings is valid UTF-8 by accident, so `{reference: "PAY-1"}` went out raw and
 * `{reference: "PAY-1", cents: 1250}` went out base64, and the consumer decoding base64 failed on
 * every other delivery. An encoded record, a framed document and an explicit `bytes` body are
 * binary whatever they contain; JSON and a string are text.
 */
export const isBinary = (spec, kind = 'kafka') => BINARY_FORMATS.includes(spec?.format ?? 'json') || framingOf(spec, kind) !== 'none';

const CONTENT_TYPES = {
  json: 'application/json',
  string: 'text/plain; charset=utf-8',
  bytes: 'application/octet-stream',
  tombstone: 'application/octet-stream',
  // Bytes, not a document: a framed body has five bytes in front of the JSON, so anything that reads
  // the content type and then parses would choke on the first one.
  'json-schema': 'application/octet-stream',
  avro: 'application/octet-stream',
  protobuf: 'application/octet-stream',
};

/** What a body of this format says it is, for the wires that carry a content type. */
export const contentTypeFor = (format) => CONTENT_TYPES[format] ?? CONTENT_TYPES.json;

/** Enough of a value to recognise it in an error, and never enough to fill a terminal. */
const preview = (value) => {
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return text.length > 48 ? `${text.slice(0, 48)}…` : text;
};

/**
 * Base64 in, bytes out — and it is checked, which `Buffer.from(text, 'base64')` alone is not.
 *
 * That call never fails. It drops every character it does not recognise and returns whatever is
 * left, so a template that rendered a plain sentence becomes a short run of nonsense bytes, the
 * broker accepts them, and the delivery is reported as a success. Re-encoding and comparing is the
 * only honest check. Padding is the one difference worth forgiving: plenty of encoders omit it, and
 * a run of bytes is the same run of bytes either way.
 */
function base64Bytes(value, what) {
  if (Buffer.isBuffer(value)) return value;
  if (value === null || value === undefined) return Buffer.alloc(0);
  if (typeof value === 'object') {
    throw new Error(`${what} is declared "bytes" but rendered an object — "bytes" wants base64 text, so encode it first`);
  }
  const text = String(value).replace(/\s+/g, '');
  const bytes = Buffer.from(text, 'base64');
  const unpadded = (candidate) => candidate.replace(/=+$/, '');
  if (unpadded(bytes.toString('base64')) !== unpadded(text)) {
    throw new Error(`${what} is declared "bytes" but is not base64 — did you mean "string"? (got ${preview(text)})`);
  }
  return bytes;
}

/**
 * A format this build does not have, said out loud rather than fallen back on.
 *
 * The tempting default is `json` — it is what everything did before, and every other coercion in
 * lib/config.mjs works that way. It would be wrong here for one specific reason: `"format": "avro"`
 * is a thing somebody will write in a hand-edited config before the encoder for it exists, and a
 * silent fall back to JSON is a topic full of documents the consumer cannot read, reported as two
 * hundred successful deliveries. `save()` refuses an unknown format outright (see `validate`); this
 * is the same refusal for the file somebody edited behind its back.
 */
const unknown = (what, value, known) =>
  new Error(`Unknown message ${what} '${value}' — this build encodes ${known.join(', ')}`);

function textOf(value, what) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    throw new Error(`${what} is declared "string" but rendered an object — use "json", or render it to text yourself`);
  }
  return String(value);
}

/**
 * The value, as bytes — or `null` for a tombstone, which is a record with no value rather than a
 * record with an empty one, and the difference is the whole point of it.
 *
 * The `json` branch passes a string straight through instead of quoting it. That is not tidiness: it
 * is what this line did before there were formats, so a config that has been rendering its body to a
 * string all along keeps sending exactly the bytes it has always sent. `string` is where anyone
 * writing that on purpose should say so.
 */
export function encodeValue(spec, payload) {
  const body = encodeBody(spec, payload);
  return body === null ? null : frame(spec, body);
}

/** The body on its own, before anything is put in front of it. */
function encodeBody(spec, payload) {
  const format = spec?.format ?? 'json';
  switch (format) {
    // One branch, because a framed JSON document is a JSON document. What separates them is the five
    // bytes `frame` adds and the registry entry those bytes name, and neither is the encoder's
    // business.
    case 'json':
    case 'json-schema':
      return Buffer.from(typeof payload === 'string' ? payload : encodeJson(payload), 'utf8');
    case 'tombstone':
      return null;
    case 'avro':
    case 'protobuf':
      // The schema is not a description of these bytes, it *is* the parser — a record is its fields
      // concatenated, with nothing between them in Avro and only a tag in Protobuf. So there is no
      // encoding without one, and no partial answer to give: see lib/avro.mjs and lib/proto.mjs.
      if (!spec?.compiled) throw new Error(`A '${format}' message has to name a 'schema' the config defines — the schema is what turns the payload into bytes`);
      return spec.compiled.encode(payload);
    case 'bytes':
      return base64Bytes(payload, 'The message value');
    case 'string':
      return Buffer.from(textOf(payload, 'The message value'), 'utf8');
    default:
      throw unknown('format', format, FORMATS);
  }
}

/**
 * The five bytes a Confluent deserializer reads before it reads anything else.
 *
 * `0x00`, then the schema id as a **big-endian int32** — signed, because that is what the format
 * says even though a registry never hands out a negative one. Protobuf adds a message-index array
 * after this and Avro adds nothing, which is why the framing is written here once rather than inside
 * each encoder.
 *
 * A missing id throws rather than framing a zero. Id 0 is a schema no registry ever assigns, so it
 * would be five bytes that make the record look right, get accepted by the broker, and fail at the
 * consumer as `Schema 0 not found` — a message about the registry, describing a bug that is here.
 */
function frame(spec, body) {
  const framing = framingOf(spec);
  if (framing === 'none') return body;
  if (framing === 'avro-single-object') {
    // Avro's own framing, from the specification rather than from Confluent: two marker bytes and
    // the schema's fingerprint, so the reader can find the schema without anything being *running*.
    // Little-endian, which is the single thing about it easiest to get backwards.
    const mark = spec?.fingerprint;
    if (!Buffer.isBuffer(mark) || mark.length !== 8) {
      throw new Error(`The message is framed as a single object but carries no schema fingerprint — name a 'schema' the config defines`);
    }
    return Buffer.concat([Buffer.from([0xc3, 0x01]), mark, body]);
  }
  if (framing !== 'confluent') throw unknown('framing', framing, FRAMINGS);
  const id = spec?.schemaId;
  if (!Number.isInteger(id) || id < 1) {
    throw new Error(`The message is framed for a schema registry but carries no schema id — name a 'schema' the config defines, or set "framing": "none"`);
  }
  const header = Buffer.alloc(5);
  header.writeUInt8(0, 0);
  header.writeInt32BE(id, 1);
  // Protobuf adds one thing more: a `.proto` holds many messages, so the id alone does not say which
  // one this is. The path to it goes here, between the id and the body — see `messageIndexBytes` in
  // lib/proto.mjs. Every other format goes straight from the id to the body.
  return spec.indexBytes ? Buffer.concat([header, spec.indexBytes, body]) : Buffer.concat([header, body]);
}

/**
 * The spec a delivery is actually encoded with: what the config wrote down, plus the schema id its
 * framing needs.
 *
 * Resolved once per send in `send()` (lib/transports.mjs) rather than inside the encoders, because
 * this is the one step that reaches *outside* the message — it registers the schema and takes an id
 * back — and everything else in this file is a pure function of its arguments. An unframed message,
 * which is every message any existing config sends, returns without touching the registry at all.
 */
export function resolveCodec(config, spec, wire = 'kafka') {
  const format = spec?.format ?? 'json';
  // Settled here, once, against the wire the message goes down: everything after this reads the
  // framing off the codec rather than working it out again, so a queue and a topic cannot disagree
  // about the same destination.
  const framing = framingOf(spec, wire);
  const kind = schemaKindFor(format);
  // Two separate reasons to need a schema, and a message may have either or both: the *format* may
  // encode against one (avro), or the *framing* may point at one (confluent, single-object). A `json`
  // body framed for a registry needs the id but nothing to encode with; a bare `avro` body needs the
  // encoder but no id at all.
  if (kind === null && framing === 'none') return { ...spec, framing, binary: isBinary(spec, wire) };

  const named = spec?.schema;
  if (!named) {
    throw new Error(
      kind
        ? `A '${format}' message has to name a 'schema' the config defines — the schema is what turns the payload into bytes`
        : `A message framed as '${framing}' has to name a 'schema' — that is where the mark in front of it comes from`,
    );
  }
  const entry = (config?.schemas ?? []).find((candidate) => candidate.key === named);
  if (!entry) {
    const known = (config?.schemas ?? []).map((candidate) => candidate.key);
    throw new Error(`The message names schema '${named}', which this world does not define${known.length ? ` — it has ${known.join(', ')}` : ''}`);
  }

  const codec = { ...spec, framing, binary: isBinary(spec, wire) };
  if (kind === 'avro' || kind === 'protobuf') codec.compiled = compiledSchema(entry);
  if (framing === 'confluent') codec.schemaId = idFor(entry);
  if (framing === 'confluent' && kind === 'protobuf') codec.indexBytes = codec.compiled?.indexBytes;
  if (framing === 'avro-single-object') codec.fingerprint = compiledSchema(entry)?.fingerprint;
  return codec;
}

/**
 * The key, as bytes — or `null`, which is a keyed topic's "no key" and not the empty string.
 *
 * A destination with no `key` template has always produced a null key and still does; the caller
 * decides that by passing `null`, and no format here can turn it into anything else.
 */
export function encodeKey(spec, key) {
  if (key === null || key === undefined) return null;
  const format = spec?.keyFormat ?? 'string';
  switch (format) {
    case 'string':
      return Buffer.from(textOf(key, 'The message key'), 'utf8');
    case 'bytes':
      return base64Bytes(key, 'The message key');
    case 'json':
      return Buffer.from(typeof key === 'string' ? key : encodeJson(key), 'utf8');
    default:
      throw unknown('key format', format, KEY_FORMATS);
  }
}

/** What this message says it is: whatever the config wrote down, or what the format implies. */
export const contentTypeOf = (spec) => spec?.contentType || contentTypeFor(spec?.format ?? 'json');

/**
 * Formats whose bytes nobody can read back.
 *
 * Which is the line the request log needs: for `json` and `string` the wire *is* the document and
 * the app's own logs have it, but an Avro or Protobuf record is opaque, and the payload as it stood
 * before encoding is the only readable account of what was sent. See `arriving` in lib/log.mjs.
 */
export const isOpaque = (format) => format === 'avro' || format === 'protobuf' || format === 'json-schema';

/**
 * How this message was encoded, in the few words a log row can carry — `avro · id 7`.
 *
 * Null for the default, and that is the point of it: a world that has never heard of formats should
 * not grow a chip on every row saying `json`. Something is only worth saying when something was
 * chosen.
 */
export function describeCodec(spec) {
  const format = spec?.format ?? 'json';
  const framing = framingOf(spec);
  const keyFormat = spec?.keyFormat ?? 'string';
  if (format === 'json' && framing === 'none' && keyFormat === 'string') return null;
  return {
    format,
    ...(framing === 'none' ? {} : { framing }),
    ...(spec?.schema ? { schema: spec.schema } : {}),
    ...(spec?.schemaId ? { schemaId: spec.schemaId } : {}),
    ...(keyFormat === 'string' ? {} : { keyFormat }),
  };
}
