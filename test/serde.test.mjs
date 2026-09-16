/**
 * What each format puts on the wire, and what each one refuses.
 *
 * The refusals are half the point. Every failure asserted here used to be silent: a base64 field
 * that was not base64 became a short run of nonsense bytes, an object rendered into a text message
 * became the four words `[object Object]`, and a format this build cannot encode became JSON. All
 * three are accepted by the broker and fail somewhere the message no longer exists.
 */

import { deepStrictEqual, strictEqual, throws } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

// Set before the import, not after: `resolveCodec` reaches the registry, which reaches lib/store.mjs,
// which reads this variable once at module load. A static import at the top of the file would bind
// the real `data/` and these tests would hand out ids in somebody's world.
const dataDir = mkdtempSync(join(tmpdir(), 'antipode-serde-'));
process.env.ANTIPODE_DATA_DIR = dataDir;

const { contentTypeOf, encodeKey, encodeValue, framingOf, isBinary, FORMATS, FRAMINGS, KEY_FORMATS, resolveCodec } = await import('../lib/serde.mjs');

after(() => rmSync(dataDir, { recursive: true, force: true }));

const utf8 = (bytes) => bytes.toString('utf8');

describe('encodeValue', () => {
  it('defaults to json, which is what every existing config means', () => {
    strictEqual(utf8(encodeValue(undefined, { a: 1 })), '{"a":1}');
    strictEqual(utf8(encodeValue({}, { a: 1 })), '{"a":1}');
  });

  it('keeps a decimal a JSON number with its scale, as the http and amqp senders always have', () => {
    // The marker comes out of lib/money.mjs and is why this goes through `encodeJson` rather than
    // `JSON.stringify`: 500.00 and 500 are different amounts to a scale-sensitive BigDecimal.
    strictEqual(utf8(encodeValue({ format: 'json' }, { amount: '@@dec:500.00@@' })), '{"amount":500.00}');
  });

  it('passes a rendered string through json untouched, which is what the old line did', () => {
    strictEqual(utf8(encodeValue({ format: 'json' }, 'already-a-document')), 'already-a-document');
  });

  it('sends text as text', () => {
    strictEqual(utf8(encodeValue({ format: 'string' }, 'PO-2214;500.00;EUR')), 'PO-2214;500.00;EUR');
    strictEqual(utf8(encodeValue({ format: 'string' }, 42)), '42');
    strictEqual(utf8(encodeValue({ format: 'string' }, null)), '');
  });

  it('refuses an object as text rather than sending [object Object]', () => {
    throws(() => encodeValue({ format: 'string' }, { a: 1 }), /rendered an object/);
  });

  it('decodes base64 to the bytes it stands for', () => {
    const pdf = Buffer.from('%PDF-1.4 hello');
    deepStrictEqual(encodeValue({ format: 'bytes' }, pdf.toString('base64')), pdf);
  });

  it('ignores whitespace in base64, because a template that wrapped is still base64', () => {
    const bytes = Buffer.from('the quick brown fox jumps over it');
    const wrapped = bytes.toString('base64').replace(/(.{8})/g, '$1\n');
    deepStrictEqual(encodeValue({ format: 'bytes' }, wrapped), bytes);
  });

  it('refuses text that is not base64 instead of decoding most of it', () => {
    // Buffer.from('not base64!', 'base64') returns seven bytes and no error. That is the bug.
    throws(() => encodeValue({ format: 'bytes' }, 'not base64!'), /is not base64/);
  });

  it('is null for a tombstone - a record with no value, not an empty one', () => {
    strictEqual(encodeValue({ format: 'tombstone' }, { ignored: true }), null);
  });

  it('refuses a format it cannot encode rather than quietly sending json', () => {
    throws(() => encodeValue({ format: 'thrift' }, { a: 1 }), /Unknown message format 'thrift'/);
  });
});

describe('encodeKey', () => {
  it('is null when there is no key, which is a topic unkeyed and not the empty string', () => {
    strictEqual(encodeKey({}, null), null);
    strictEqual(encodeKey({}, undefined), null);
  });

  it('is text by default, as every keyed destination has always been', () => {
    strictEqual(utf8(encodeKey({}, 'CUST-1')), 'CUST-1');
    strictEqual(utf8(encodeKey({}, 7)), '7');
  });

  it('can carry a json document or raw bytes', () => {
    strictEqual(utf8(encodeKey({ keyFormat: 'json' }, { id: 'CUST-1' })), '{"id":"CUST-1"}');
    deepStrictEqual(encodeKey({ keyFormat: 'bytes' }, Buffer.from('CUST-1').toString('base64')), Buffer.from('CUST-1'));
  });

  it('refuses an unknown key format', () => {
    throws(() => encodeKey({ keyFormat: 'protobuf' }, 'x'), /Unknown message key format 'protobuf'/);
  });
});

describe('contentTypeOf', () => {
  it('follows the format when the config does not say', () => {
    strictEqual(contentTypeOf({ format: 'json' }), 'application/json');
    strictEqual(contentTypeOf({ format: 'string' }), 'text/plain; charset=utf-8');
    strictEqual(contentTypeOf({ format: 'bytes' }), 'application/octet-stream');
    strictEqual(contentTypeOf(undefined), 'application/json');
  });

  it('lets the config say otherwise, since a csv and an xml are both "string"', () => {
    strictEqual(contentTypeOf({ format: 'string', contentType: 'text/csv' }), 'text/csv');
  });
});

describe('the declared lists', () => {
  it('are what validate() and the designer read, so they stay the source', () => {
    deepStrictEqual(FORMATS, ['json', 'string', 'bytes', 'tombstone', 'json-schema', 'avro', 'protobuf']);
    deepStrictEqual(KEY_FORMATS, ['string', 'json', 'bytes']);
    deepStrictEqual(FRAMINGS, ['none', 'confluent', 'avro-single-object']);
  });
});

// ---------------------------------------------------------------------------------------------
// Framing: what goes in front of the body
// ---------------------------------------------------------------------------------------------

describe('framingOf', () => {
  it('is none for everything that was here before framing was', () => {
    for (const format of ['json', 'string', 'bytes', 'tombstone']) strictEqual(framingOf({ format }), 'none');
    strictEqual(framingOf(undefined), 'none');
  });

  it('is confluent for the schema formats without anybody writing it down twice', () => {
    strictEqual(framingOf({ format: 'json-schema' }), 'confluent');
    strictEqual(framingOf({ format: 'avro' }), 'confluent');
    strictEqual(framingOf({ format: 'protobuf' }), 'confluent');
  });

  it('lets the config say otherwise, since the framing and the body are separate questions', () => {
    strictEqual(framingOf({ format: 'json-schema', framing: 'none' }), 'none');
    strictEqual(framingOf({ format: 'json', framing: 'confluent' }), 'confluent');
  });

  it('implies the registry prefix on a Kafka topic only — a queue’s consumer reads the message itself', () => {
    for (const wire of ['sqs', 'sns', 'amqp', 'http']) {
      strictEqual(framingOf({ format: 'protobuf' }, wire), 'none', wire);
      strictEqual(framingOf({ format: 'avro' }, wire), 'none', wire);
    }
    strictEqual(framingOf({ format: 'protobuf' }, 'kafka'), 'confluent');
    strictEqual(framingOf({ format: 'protobuf' }), 'confluent', 'and Kafka when nobody says which wire');
    strictEqual(framingOf({ format: 'protobuf', framing: 'confluent' }, 'sqs'), 'confluent', 'unless the config says so');
  });
});

describe('what is bytes and what is text', () => {
  it('is decided by the format, never by what the bytes happen to look like', () => {
    strictEqual(isBinary({ format: 'protobuf' }, 'sqs'), true);
    strictEqual(isBinary({ format: 'avro' }, 'sqs'), true);
    strictEqual(isBinary({ format: 'bytes' }, 'sqs'), true);
    strictEqual(isBinary({ format: 'json' }, 'sqs'), false);
    strictEqual(isBinary({ format: 'string' }, 'sqs'), false);
    strictEqual(isBinary(undefined, 'sqs'), false);
  });

  it('counts a framed document as bytes, since the prefix is not text', () => {
    strictEqual(isBinary({ format: 'json-schema' }, 'kafka'), true);
    strictEqual(isBinary({ format: 'json', framing: 'confluent' }, 'sqs'), true);
    strictEqual(isBinary({ format: 'json-schema' }, 'sqs'), false, 'unframed on a queue, a JSON document is text');
  });

  it('is settled on the codec, with the framing, against the wire the message goes down', () => {
    const queued = resolveCodec({ schemas: [] }, { format: 'json' }, 'sqs');
    strictEqual(queued.framing, 'none');
    strictEqual(queued.binary, false);
    const framedJson = resolveCodec({ schemas: [] }, { format: 'json', framing: 'none' }, 'kafka');
    strictEqual(framedJson.binary, false);
  });
});

describe('confluent framing', () => {
  it('is a zero byte and a big-endian int32 in front of the body it would otherwise send', () => {
    const framed = encodeValue({ format: 'json-schema', schemaId: 1 }, { operation: 'DEBIT' });
    strictEqual(framed.subarray(0, 5).toString('hex'), '0000000001');
    strictEqual(framed.subarray(5).toString('utf8'), '{"operation":"DEBIT"}');
  });

  it('writes an id past a byte correctly, which a naive writeUInt8 would not', () => {
    strictEqual(encodeValue({ format: 'json-schema', schemaId: 300 }, {}).subarray(0, 5).toString('hex'), '000000012c');
  });

  it('encodes the body exactly as json does, decimals and all — it is the same encoder', () => {
    const framed = encodeValue({ format: 'json-schema', schemaId: 7 }, { amount: '@@dec:500.00@@' });
    strictEqual(framed.subarray(5).toString('utf8'), '{"amount":500.00}');
  });

  it('frames a plain json body when the config asks for it', () => {
    strictEqual(encodeValue({ format: 'json', framing: 'confluent', schemaId: 2 }, { a: 1 }).subarray(0, 5).toString('hex'), '0000000002');
  });

  it('puts protobuf\'s message index between the id and the body, and nothing else\'s', () => {
    // A .proto holds many messages, so the id alone does not say which one this is. `indexBytes` is
    // set by `resolveCodec` for protobuf and by nothing else — see lib/proto.mjs.
    const indexBytes = Buffer.from([0x04, 0x02, 0x06]);
    const framed = encodeValue({ format: 'string', framing: 'confluent', schemaId: 3, indexBytes }, 'x');
    strictEqual(framed.toString('hex'), '00' + '00000003' + '040206' + '78');
    strictEqual(encodeValue({ format: 'string', framing: 'confluent', schemaId: 3 }, 'x').toString('hex'), '00' + '00000003' + '78');
  });

  it('refuses to frame with no id rather than writing five bytes that mean nothing', () => {
    // Id 0 is one no registry ever assigns, so a zero here is a record the broker accepts and the
    // consumer rejects with a message about the registry, describing a bug that is here.
    throws(() => encodeValue({ format: 'json-schema' }, { a: 1 }), /carries no schema id/);
    throws(() => encodeValue({ format: 'json-schema', schemaId: 0 }, { a: 1 }), /carries no schema id/);
  });

  it('leaves a tombstone alone, because there is no body to put anything in front of', () => {
    strictEqual(encodeValue({ format: 'tombstone', framing: 'confluent', schemaId: 1 }, null), null);
  });

  it('refuses a framing it does not have', () => {
    throws(() => encodeValue({ format: 'json', framing: 'protobuf-index' }, {}), /Unknown message framing 'protobuf-index'/);
  });

  it('writes avro single-object framing from the specification, not from Confluent', () => {
    // 0xC3 0x01, then the schema's own fingerprint — no registry involved, which is most of the
    // reason the framing exists.
    const mark = Buffer.from('0123456789abcdef', 'hex');
    const framed = encodeValue({ format: 'string', framing: 'avro-single-object', fingerprint: mark }, 'x');
    strictEqual(framed.subarray(0, 2).toString('hex'), 'c301');
    deepStrictEqual(framed.subarray(2, 10), mark);
    strictEqual(framed.subarray(10).toString('utf8'), 'x');
  });

  it('refuses to frame a single object with no fingerprint', () => {
    // Over `string`, so the body encodes and only the framing is missing — an `avro` body would fail
    // one step earlier, for the better reason that it has no schema to encode against at all.
    throws(() => encodeValue({ format: 'string', framing: 'avro-single-object' }, 'x'), /carries no schema fingerprint/);
  });

  it('refuses an avro body with no schema before it gets as far as framing it', () => {
    throws(() => encodeValue({ format: 'avro' }, { a: 1 }), /has to name a 'schema'/);
  });
});

describe('resolveCodec', () => {
  const world = {
    schemas: [{ key: 'account-operation', kind: 'json-schema', subject: 'account-operations-value', definition: { type: 'object' } }],
  };

  it('hands an unframed message straight back without touching the registry', () => {
    const spec = { format: 'json', keyFormat: 'string' };
    const codec = resolveCodec(world, spec);
    // Nothing resolved, nothing compiled, no id: the two things settled on it — that it is unframed
    // and that it is text — are what every sender reads next, and cost no lookup.
    deepStrictEqual(codec, { ...spec, framing: 'none', binary: false });
    strictEqual('schemaId' in codec, false);
    strictEqual('compiled' in codec, false);
  });

  it('resolves a named schema to the id the registry gave it', () => {
    const codec = resolveCodec(world, { format: 'json-schema', schema: 'account-operation' });
    strictEqual(Number.isInteger(codec.schemaId) && codec.schemaId > 0, true);
    strictEqual(encodeValue(codec, { a: 1 }).readInt32BE(1), codec.schemaId);
  });

  it('names what the world does have when a message points at a schema it does not', () => {
    throws(() => resolveCodec(world, { format: 'json-schema', schema: 'payment' }), /does not define.*account-operation/s);
  });

  it('says a framed message has to name a schema, since that is where the id comes from', () => {
    throws(() => resolveCodec(world, { format: 'json-schema' }), /has to name a 'schema'/);
  });
});
