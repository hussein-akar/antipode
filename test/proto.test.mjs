/**
 * proto3, against bytes protoc produced.
 *
 * Protobuf is more forgiving than Avro to read back — every field carries a tag — and far less
 * forgiving to *write*. Three of its rules are invisible when broken, in the sense that the bytes are
 * accepted, decode without error, and are simply not the bytes anybody else writes:
 *
 *   - a varint here is **not** zigzagged, except `sint32`/`sint64`
 *   - a singular field holding its default is **absent**, not written as a zero
 *   - repeated *numeric* fields are packed into one field; repeated strings and messages are not
 *
 * So `proto-vectors.json` beside this file is the answer key: the `.proto`, and for each case the
 * message, the JSON a config would write, and the hex `protoc` plus the official Python runtime
 * produced — generated once in a throwaway virtualenv that was then deleted. It also carries the
 * message-index prefixes, taken from **Confluent's own serializer** (`SchemaId.id_to_bytes`), because
 * that framing is a convention rather than a format and there is nothing to derive it from.
 *
 * Two of these vectors were written after they caught something. Map entries write their key and
 * value **even when both hold the default** — the one place a map entry is not an ordinary proto3
 * message. And `protoc` synthesises a nested `<Field>Entry` type for every `map` field, at the source
 * position of the field, which takes up a slot in the message index: `Payment.Nested` is at `[1, 3]`
 * in this file, not `[1, 0]`.
 */

import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import { compileProto, messageIndexBytes, parseProto } from '../lib/proto.mjs';

const { proto, cases, indexes } = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'proto-vectors.json'), 'utf8'));

describe('the golden vectors', () => {
  it('has a full set of them, so a thinned-out file is noticed', () => {
    ok(cases.length >= 25, `only ${cases.length} wire vectors`);
    ok(indexes.length >= 5, `only ${indexes.length} index vectors`);
  });

  for (const vector of cases) {
    it(`encodes ${vector.what} to the bytes protoc does`, () => {
      strictEqual(compileProto(proto, vector.message).encode(vector.given).toString('hex'), vector.hex);
    });
  }
});

describe("Confluent's message index", () => {
  for (const vector of indexes) {
    it(`puts ${vector.message} at ${JSON.stringify(vector.indexes)}`, () => {
      const codec = compileProto(proto, vector.message);
      deepStrictEqual(codec.indexes, vector.indexes);
      // The whole prefix as the serializer writes it: magic byte, the id big-endian, then the index.
      const prefix = Buffer.concat([Buffer.alloc(5), codec.indexBytes]);
      prefix.writeInt32BE(1, 1);
      strictEqual(prefix.toString('hex'), vector.prefixHex);
    });
  }

  it('shortens the first message to a single zero byte, which is in the format', () => {
    // A reader that only knew the long form would take this for a count of zero and then read the
    // body as the index array.
    deepStrictEqual(messageIndexBytes([0]), Buffer.from([0x00]));
  });

  it('writes the count and then the path, as zigzag varints', () => {
    deepStrictEqual(messageIndexBytes([1]), Buffer.from([0x02, 0x02]));
    deepStrictEqual(messageIndexBytes([1, 0]), Buffer.from([0x04, 0x02, 0x00]));
  });
});

describe('the parser', () => {
  it('reads a file with everything in it that says nothing about the bytes', () => {
    const file = parseProto(proto);
    strictEqual(file.package, 'com.bank');
    deepStrictEqual(file.messages.map((message) => message.name), ['Money', 'Payment', 'Envelope', 'Tree']);
    deepStrictEqual(file.enums.map((node) => node.name), ['Currency']);
  });

  it('refuses proto2, rather than writing proto3 bytes for it', () => {
    // The two differ in exactly the way that is invisible: proto2 has explicit presence everywhere, so
    // a proto3 encoder would drop every field holding a default and the reader would never know.
    throws(() => parseProto('message M { optional string a = 1; }'), /no "syntax" line, which makes it proto2/);
    throws(() => parseProto('syntax = "proto2";\nmessage M {}'), /says syntax "proto2"/);
  });

  it('survives both comment styles, an unterminated one aside', () => {
    const file = parseProto('syntax = "proto3";\n// one\n/* two\n   three */\nmessage M { string a = 1; } // trailing');
    strictEqual(file.messages.length, 1);
    throws(() => parseProto('syntax = "proto3";\n/* never closed\nmessage M {}'), /never closed/);
  });

  it('names the line when a .proto will not parse, since it is somebody else\'s file', () => {
    throws(() => parseProto('syntax = "proto3";\n\nmessage M {\n  string a = ;\n}'), /line 4.*expected a field number/);
  });

  it('resolves a type name against the enclosing scope first, as protobuf does', () => {
    // `Money` inside `com.bank.Outer` finds `com.bank.Outer.Money` before `com.bank.Money` — that
    // ordering is the whole of the rule, and picking the outer one silently encodes a different shape.
    const codec = compileProto(
      `syntax = "proto3"; package com.bank;
       message Money { string outer = 1; }
       message Outer {
         message Money { string inner = 1; }
         Money m = 1;
       }`,
      'com.bank.Outer',
    );
    strictEqual(codec.encode({ m: { inner: 'x' } }).toString('hex'), '0a030a0178');
  });

  it('takes the first message when none is named, and says what it has when one is wrong', () => {
    strictEqual(compileProto('syntax = "proto3"; message A {} message B {}').message, 'A');
    throws(() => compileProto('syntax = "proto3"; message A {}', 'Nope'), /it defines A/);
  });

  it('refuses a field whose type nothing defines', () => {
    throws(() => compileProto('syntax = "proto3"; message A { Missing m = 1; }'), /type 'Missing', which nothing in this .proto defines/);
  });
});

/**
 * A `.proto` somebody actually uses imports things. The bytes here are hand-assembled from the
 * vectors above — an imported message is an ordinary message — so what these check is that the
 * import was followed, that a missing one is named, and that the well-known types take the JSON
 * shape the protobuf JSON mapping gives them rather than their fields.
 */
describe('imports, and the well-known types', () => {
  const reading = (files) => ({ read: (path) => files[path] ?? null });
  const MONEY = 'syntax = "proto3"; package acme.common; message Money { string currency = 1; int64 cents = 2; }';

  it('keeps the import paths, public and weak included', () => {
    deepStrictEqual(parseProto('syntax = "proto3"; import public "a.proto"; import weak "b.proto"; import "c.proto";').imports, ['a.proto', 'b.proto', 'c.proto']);
  });

  it('follows an import to the file the read hook answers with', () => {
    const codec = compileProto(
      'syntax = "proto3"; package acme; import "common/money.proto"; message Payment { acme.common.Money amount = 1; }',
      null,
      reading({ 'common/money.proto': MONEY }),
    );
    // Money{currency: "EUR", cents: 1250} is 0a 03 455552 10 e209; Payment wraps it as field 1.
    strictEqual(codec.encode({ amount: { currency: 'EUR', cents: 1250 } }).toString('hex'), '0a080a0345555210e209');
    deepStrictEqual(codec.imports, ['common/money.proto']);
    deepStrictEqual(codec.missingImports, []);
  });

  it('follows an import’s own imports, since common.proto imports money.proto in turn', () => {
    const codec = compileProto(
      'syntax = "proto3"; package acme; import "common.proto"; message Payment { acme.common.Line line = 1; }',
      null,
      reading({
        'common.proto': 'syntax = "proto3"; package acme.common; import "money.proto"; message Line { Money price = 1; }',
        'money.proto': MONEY,
      }),
    );
    strictEqual(codec.encode({ line: { price: { currency: 'EUR', cents: 1250 } } }).toString('hex'), '0a0a0a080a0345555210e209');
  });

  it('lists an import it could not read, and names it only when a field needs it', () => {
    // A gRPC service imports google/api/annotations.proto for options this encoder never reads;
    // that is not a reason to refuse the file.
    const harmless = compileProto('syntax = "proto3"; import "google/api/annotations.proto"; message A { string a = 1; }', null, reading({}));
    deepStrictEqual(harmless.missingImports, ['google/api/annotations.proto']);
    strictEqual(harmless.encode({ a: 'x' }).toString('hex'), '0a0178');
    throws(
      () => compileProto('syntax = "proto3"; import "common.proto"; message A { acme.common.Money m = 1; }', null, reading({})),
      /which nothing in this \.proto defines — it imports "common\.proto", which was not found/,
    );
  });

  it('refuses an import that will not parse, naming the file rather than the line alone', () => {
    throws(
      () => compileProto('syntax = "proto3"; import "bad.proto"; message A {}', null, reading({ 'bad.proto': 'syntax = "proto3"; message {' })),
      /"bad\.proto", which this \.proto imports, will not parse/,
    );
  });

  it('chooses the message and counts the index within this file, never an import’s', () => {
    const codec = compileProto('syntax = "proto3"; import "other.proto"; message Mine { string a = 1; }', null, reading({ 'other.proto': 'syntax = "proto3"; message Theirs {}' }));
    strictEqual(codec.message, 'Mine');
    deepStrictEqual(codec.messages, ['Mine']);
    deepStrictEqual(codec.indexes, [0]);
    throws(() => compileProto('syntax = "proto3"; import "other.proto"; message Mine {}', 'Theirs', reading({ 'other.proto': 'syntax = "proto3"; message Theirs {}' })), /no message 'Theirs'/);
  });

  const using = (path, type) => compileProto(`syntax = "proto3"; import "${path}"; message E { ${type} v = 1; }`);

  it('writes a Timestamp from the RFC 3339 string a template renders, to the nanosecond', () => {
    const codec = using('google/protobuf/timestamp.proto', 'google.protobuf.Timestamp');
    // Timestamp{seconds: 1, nanos: 500000000}: 08 01 10 80cab5ee01, wrapped as field 1.
    strictEqual(codec.encode({ v: '1970-01-01T00:00:01.5Z' }).toString('hex'), '0a0808011080cab5ee01');
    strictEqual(codec.encode({ v: '1970-01-01T00:00:01.500000000Z' }).toString('hex'), '0a0808011080cab5ee01');
    strictEqual(codec.encode({ v: { seconds: 1, nanos: 500000000 } }).toString('hex'), '0a0808011080cab5ee01', 'the message form passes through');
    strictEqual(codec.encode({ v: '1970-01-01T01:00:01Z' }).toString('hex'), codec.encode({ v: '1970-01-01T02:00:01+01:00' }).toString('hex'), 'an offset is honoured');
    throws(() => codec.encode({ v: 1700000000 }), /RFC 3339/);
    throws(() => codec.encode({ v: 'yesterday' }), /RFC 3339/);
  });

  it('writes a Duration from the seconds-with-an-s string, sign and all', () => {
    const codec = using('google/protobuf/duration.proto', 'google.protobuf.Duration');
    strictEqual(codec.encode({ v: '90s' }).toString('hex'), '0a02085a');
    strictEqual(codec.encode({ v: '-1.5s' }).toString('hex'), codec.encode({ v: { seconds: -1, nanos: -500000000 } }).toString('hex'));
    throws(() => codec.encode({ v: '90' }), /with an s on the end/);
  });

  it('takes a wrapper as the bare value, present even when it is the default', () => {
    const codec = using('google/protobuf/wrappers.proto', 'google.protobuf.StringValue');
    strictEqual(codec.encode({ v: 'hi' }).toString('hex'), '0a040a026869');
    strictEqual(codec.encode({ v: { value: 'hi' } }).toString('hex'), '0a040a026869');
    // An empty StringValue is a present message with its default value left off the wire — which
    // is exactly what a wrapper is for, and not the same bytes as no field at all.
    strictEqual(codec.encode({ v: '' }).toString('hex'), '0a00');
    strictEqual(codec.encode({}).toString('hex'), '');
  });

  it('takes a Struct as the JSON object itself, nesting and nulls included', () => {
    const codec = using('google/protobuf/struct.proto', 'google.protobuf.Struct');
    // Struct{fields: {"a": Value{number_value: 1.0}}} — the double is 8 bytes of 1.0.
    strictEqual(codec.encode({ v: { a: 1 } }).toString('hex'), '0a100a0e0a0161120911000000000000f03f');
    // Value{null_value: NULL_VALUE} is written, being in a oneof: 08 00.
    strictEqual(codec.encode({ v: { a: null } }).toString('hex'), '0a090a070a016112020800');
    // A nested object and a list go through the same three messages recursively.
    const nested = codec.encode({ v: { o: { b: true }, l: ['x'] } });
    ok(nested.length > 10, 'nested structures encode');
    throws(() => codec.encode({ v: [1, 2] }), /is a JSON object/);
  });

  it('takes an Empty as nothing, and a FieldMask as the comma-separated camelCase paths', () => {
    strictEqual(using('google/protobuf/empty.proto', 'google.protobuf.Empty').encode({ v: {} }).toString('hex'), '0a00');
    const mask = using('google/protobuf/field_mask.proto', 'google.protobuf.FieldMask');
    strictEqual(mask.encode({ v: 'fooBar,baz' }).toString('hex'), '0a0e0a07666f6f5f6261720a0362617a');
    strictEqual(mask.encode({ v: ['foo_bar', 'baz'] }).toString('hex'), '0a0e0a07666f6f5f6261720a0362617a');
  });

  it('refuses an Any written with @type, since it cannot pack one, and says how to write it', () => {
    const codec = using('google/protobuf/any.proto', 'google.protobuf.Any');
    throws(() => codec.encode({ v: { '@type': 'type.googleapis.com/x', a: 1 } }), /type_url/);
    // Any{type_url: "t", value: 0x01}: 0a 01 74, then 12 01 01 — six bytes, wrapped as field 1.
    strictEqual(codec.encode({ v: { type_url: 't', value: 'AQ==' } }).toString('hex'), '0a060a0174120101');
  });
});

describe('what it refuses, rather than encoding something else', () => {
  const codec = (body, message) => compileProto(`syntax = "proto3"; package t; ${body}`, message);

  it('an enum symbol nobody declared, listing the ones that exist', () => {
    const c = codec('enum E { ZERO = 0; ONE = 1; } message M { E e = 1; }', 't.M');
    throws(() => c.encode({ e: 'TWO' }), /is TWO, and t.E is one of ZERO, ONE/);
  });

  it('a repeated field given something that is not a list', () => {
    const c = codec('message M { repeated string a = 1; }', 't.M');
    throws(() => c.encode({ a: 'one' }), /and this field is repeated/);
  });

  it('a map given a list', () => {
    const c = codec('message M { map<string, string> a = 1; }', 't.M');
    throws(() => c.encode({ a: ['one'] }), /and this field is a map/);
  });

  it('text that is not base64 where the schema says bytes', () => {
    const c = codec('message M { bytes a = 1; }', 't.M');
    throws(() => c.encode({ a: 'not base64!' }), /is not base64, and this schema says bytes/);
  });

  it('and says which field it was standing on', () => {
    const c = codec('message Line { int32 qty = 1; } message M { repeated Line lines = 1; }', 't.M');
    throws(() => c.encode({ lines: [{ qty: 1 }, { qty: 'two' }] }), /lines\[1\]\.qty/);
  });
});

describe('what it accepts, because a config writes JSON', () => {
  const codec = (body) => compileProto(`syntax = "proto3"; package t; ${body}`, 't.M');

  it('a number written as a string, which is what a rendered template gives', () => {
    const c = codec('message M { int32 a = 1; }');
    deepStrictEqual(c.encode({ a: '42' }), c.encode({ a: 42 }));
  });

  it('a uint64 past 2^53, which a double could not hold', () => {
    const c = codec('message M { uint64 a = 1; }');
    strictEqual(c.encode({ a: '18446744073709551615' }).toString('hex'), '08ffffffffffffffffff01');
  });

  it('an enum by number as well as by name', () => {
    const c = codec('enum E { ZERO = 0; ONE = 1; } message M { E e = 1; }');
    deepStrictEqual(c.encode({ e: 1 }), c.encode({ e: 'ONE' }));
  });

  it('a message that contains itself', () => {
    const c = codec('message M { string label = 1; repeated M children = 2; }');
    strictEqual(c.encode({ label: 'a', children: [{ label: 'b' }] }).toString('hex'), '0a0161' + '1203' + '0a0162');
  });
});
