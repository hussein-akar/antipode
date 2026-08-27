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
