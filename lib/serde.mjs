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
 *   json        an object through `encodeJson`, so a decimal keeps its scale (lib/money.mjs)
 *   string      text as text — a csv row, an xml document, a bare id
 *   bytes       base64 in, raw bytes out: `assetBase64('order.pdf')` puts a real file on a topic
 *   tombstone   no value at all, which on a compacted topic is a delete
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

/** What a value may be encoded as. `json` is the default and the one every existing config means. */
export const FORMATS = ['json', 'string', 'bytes', 'tombstone'];

/** What a key may be encoded as. `string` is the default: a key has always been `String(rendered)`. */
export const KEY_FORMATS = ['string', 'json', 'bytes'];

const CONTENT_TYPES = {
  json: 'application/json',
  string: 'text/plain; charset=utf-8',
  bytes: 'application/octet-stream',
  tombstone: 'application/octet-stream',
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
  const format = spec?.format ?? 'json';
  switch (format) {
    case 'json':
      return Buffer.from(typeof payload === 'string' ? payload : encodeJson(payload), 'utf8');
    case 'tombstone':
      return null;
    case 'bytes':
      return base64Bytes(payload, 'The message value');
    case 'string':
      return Buffer.from(textOf(payload, 'The message value'), 'utf8');
    default:
      throw unknown('format', format, FORMATS);
  }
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
