/**
 * What each format puts on the wire, and what each one refuses.
 *
 * The refusals are half the point. Every failure asserted here used to be silent: a base64 field
 * that was not base64 became a short run of nonsense bytes, an object rendered into a text message
 * became the four words `[object Object]`, and a format this build cannot encode became JSON. All
 * three are accepted by the broker and fail somewhere the message no longer exists.
 */

import { deepStrictEqual, strictEqual, throws } from 'node:assert/strict';
import { describe, it } from 'node:test';
import { contentTypeOf, encodeKey, encodeValue, FORMATS, KEY_FORMATS } from '../lib/serde.mjs';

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
    throws(() => encodeValue({ format: 'avro' }, { a: 1 }), /Unknown message format 'avro'/);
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
    deepStrictEqual(FORMATS, ['json', 'string', 'bytes', 'tombstone']);
    deepStrictEqual(KEY_FORMATS, ['string', 'json', 'bytes']);
  });
});
