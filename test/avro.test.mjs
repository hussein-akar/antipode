/**
 * Avro binary, against bytes this repository did not produce.
 *
 * A binary encoder is the one kind of code that cannot be reviewed by reading it, and Avro is worse
 * than most: **there are no tags and no lengths**. A record is its fields concatenated, so a field
 * written in the wrong order, or one too few, is not a corrupt message — it is a perfectly valid
 * message that decodes into different values. Nothing anywhere notices. A test written by the same
 * person who wrote the encoder, encoding and decoding with the same code, would agree with itself all
 * the way to somebody else's consumer.
 *
 * So `avro-vectors.json` beside this file is the answer key, generated once by **fastavro** in a
 * throwaway virtualenv that was then deleted. It is not a dependency and never was: what is checked
 * in is the hex. Each vector carries the schema, the JSON a config would actually write, the expected
 * bytes, the Parsing Canonical Form and the CRC-64-AVRO fingerprint.
 *
 * One vector is marked `note`, and it is the interesting one. Avro's `decimal` does not require the
 * two's-complement run to be *minimal*, so -128 may be written `80` or `ff80` and a reader
 * sign-extends either. fastavro writes the longer one; Java's `BigInteger.toByteArray()` — which is
 * what `Conversions.DecimalConversion` calls, and therefore what the JVM application on the other end
 * of this mock produces — writes the shorter. lib/avro.mjs matches Java, the vector says so, and the
 * generator asked fastavro to read the shorter form back before recording it.
 */

import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import { canonicalForm, compileAvro, expandAvro, fingerprint64 } from '../lib/avro.mjs';

/**
 * A type defined in another file. The generated class carries the whole thing, so the schema
 * registered under an id has to as well — which is what `expandAvro` produces from the folder.
 */
describe('a type defined in another file', () => {
  const ADDRESS = { type: 'record', name: 'Address', namespace: 'com.shop', fields: [{ name: 'city', type: 'string' }] };
  const library = (name) => (name === 'com.shop.Address' ? ADDRESS : null);
  const customer = (home, work) => ({ type: 'record', name: 'Customer', namespace: 'com.shop', fields: [{ name: 'home', type: home }, { name: 'work', type: work }] });

  it('is written in at its first mention and named at every later one, as Avro itself does', () => {
    const expanded = expandAvro(customer('Address', ['null', 'com.shop.Address']), library);
    deepStrictEqual(expanded.fields[0].type, ADDRESS);
    deepStrictEqual(expanded.fields[1].type, ['null', 'com.shop.Address']);
  });

  it('resolves a bare name against the enclosing namespace, and the object form too', () => {
    const expanded = expandAvro(customer({ type: 'Address' }, 'Address'), library);
    deepStrictEqual(expanded.fields[0].type, ADDRESS);
    strictEqual(expanded.fields[1].type, 'Address');
  });

  it('leaves a name the library does not know alone, so compile reports it as before', () => {
    const expanded = expandAvro(customer('Nope', 'string'), library);
    strictEqual(expanded.fields[0].type, 'Nope');
    throws(() => compileAvro(expanded), /names type 'Nope'/);
  });

  it('does not touch a type the document defines itself, even when the library has one by that name', () => {
    const own = { type: 'record', name: 'Address', namespace: 'com.shop', fields: [{ name: 'street', type: 'string' }] };
    const expanded = expandAvro(customer(own, 'Address'), library);
    deepStrictEqual(expanded.fields[0].type, own);
    strictEqual(expanded.fields[1].type, 'Address');
  });

  it('compiles, canonicalises and encodes as if the definition had been written in by hand', () => {
    const expanded = expandAvro(customer('Address', ['null', 'Address']), library);
    const byHand = customer(ADDRESS, ['null', 'Address']);
    strictEqual(canonicalForm(expanded), canonicalForm(byHand));
    deepStrictEqual(fingerprint64(canonicalForm(expanded)), fingerprint64(canonicalForm(byHand)));
    strictEqual(compileAvro(expanded).encode({ home: { city: 'Lyon' }, work: null }).toString('hex'), '084c796f6e00');
  });

  it('reaches into arrays, maps and unions, and follows what it writes in', () => {
    const line = { type: 'record', name: 'Line', namespace: 'com.shop', fields: [{ name: 'to', type: 'Address' }] };
    const deep = (name) => (name === 'com.shop.Line' ? line : library(name));
    const order = { type: 'record', name: 'Order', namespace: 'com.shop', fields: [{ name: 'lines', type: { type: 'array', items: 'Line' } }, { name: 'tags', type: { type: 'map', values: ['null', 'Address'] } }] };
    const expanded = expandAvro(order, deep);
    deepStrictEqual(expanded.fields[0].type.items.fields[0].type, ADDRESS, 'Line was written in, and Address inside it');
    deepStrictEqual(expanded.fields[1].type.values, ['null', 'Address'], 'named by then');
  });
});

const vectors = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'avro-vectors.json'), 'utf8'));

describe('the golden vectors', () => {
  it('has a full set of them, so a thinned-out file is noticed', () => {
    ok(vectors.length >= 40, `only ${vectors.length} vectors`);
  });

  for (const vector of vectors) {
    it(`encodes ${vector.what} to the bytes fastavro does`, () => {
      const codec = compileAvro(vector.schema);
      strictEqual(codec.encode(vector.given).toString('hex'), vector.hex, vector.note ?? '');
    });
  }

  for (const vector of vectors) {
    it(`fingerprints ${vector.what}'s schema the way the specification says`, () => {
      const codec = compileAvro(vector.schema);
      strictEqual(codec.canonical, vector.canonical);
      // The bytes, in the order single-object encoding puts them on the wire — which is little-endian,
      // and is the one thing about a fingerprint easiest to get backwards.
      strictEqual(codec.fingerprint.toString('hex'), vector.fingerprint);
    });
  }
});

describe('the parsing canonical form', () => {
  it('throws away everything that does not change how bytes are read', () => {
    // doc, aliases, defaults, the logical type, the namespace as a separate attribute, the order the
    // attributes were written in, and every space.
    const stripped = canonicalForm({
      type: 'record',
      name: 'Payment',
      namespace: 'com.bank',
      doc: 'A payment',
      aliases: ['Transfer'],
      fields: [
        { name: 'amount', doc: 'in euros', type: { type: 'bytes', logicalType: 'decimal', precision: 18, scale: 2 } },
        { name: 'note', type: 'string', default: '' },
      ],
    });
    strictEqual(stripped, '{"name":"com.bank.Payment","type":"record","fields":[{"name":"amount","type":"bytes"},{"name":"note","type":"string"}]}');
  });

  it('gives two spellings of the same schema the same fingerprint, which is the whole point', () => {
    const long = { type: 'record', name: 'R', namespace: 'a.b', fields: [{ name: 'f', type: { type: 'int' } }] };
    const short = { type: 'record', name: 'a.b.R', doc: 'different words', fields: [{ name: 'f', type: 'int' }] };
    strictEqual(canonicalForm(long), canonicalForm(short));
    deepStrictEqual(fingerprint64(canonicalForm(long)), fingerprint64(canonicalForm(short)));
  });

  it('names a second mention of a type rather than repeating it', () => {
    const form = canonicalForm({
      type: 'record',
      name: 'Order',
      namespace: 'com.shop',
      fields: [
        { name: 'billing', type: { type: 'record', name: 'Address', fields: [{ name: 'city', type: 'string' }] } },
        { name: 'shipping', type: 'Address' },
      ],
    });
    strictEqual(form.match(/"com.shop.Address"/g).length, 2, 'once as the definition, once as the reference');
    strictEqual(form.match(/"fields"/g).length, 2, 'and the fields are written once');
  });
});

describe('what it refuses, rather than encoding something else', () => {
  const of = (type, extra = {}) => compileAvro({ type: 'record', name: 'R', fields: [{ name: 'f', type, ...extra }] });

  it('a missing field with no default, because Avro writes every field or none', () => {
    throws(() => of('string').encode({}), /is not in the payload, and the schema gives it no default/);
  });

  it('takes the schema\'s default when there is one', () => {
    const codec = compileAvro({ type: 'record', name: 'R', fields: [{ name: 'f', type: 'int', default: 7 }] });
    deepStrictEqual(codec.encode({}), codec.encode({ f: 7 }));
  });

  it('an int that will not fit an int, naming the type that would', () => {
    throws(() => of('int').encode({ f: 3000000000 }), /does not fit an Avro int — the schema wants a long/);
  });

  it('a fraction where the schema says whole', () => {
    throws(() => of('int').encode({ f: 1.5 }), /an Avro int is a whole number/);
  });

  it('an enum symbol nobody declared, listing the ones that exist', () => {
    const codec = compileAvro({
      type: 'record',
      name: 'R',
      fields: [{ name: 'f', type: { type: 'enum', name: 'Op', symbols: ['DEBIT', 'CREDIT'] } }],
    });
    throws(() => codec.encode({ f: 'debit' }), /is debit, and Op is one of DEBIT, CREDIT/);
  });

  it('a value no branch of a union takes', () => {
    throws(() => of(['null', 'int']).encode({ f: 'text' }), /none of the union's branches \(null, int\) takes that/);
  });

  it('text that is not base64 where the schema says bytes', () => {
    throws(() => of('bytes').encode({ f: 'not base64!' }), /is not base64, and this schema says bytes/);
  });

  it('a fixed of the wrong length, since there is no length on the wire to disagree with', () => {
    const codec = compileAvro({
      type: 'record',
      name: 'R',
      fields: [{ name: 'f', type: { type: 'fixed', name: 'Hash', size: 4 } }],
    });
    throws(() => codec.encode({ f: Buffer.from('abc').toString('base64') }), /is 3 bytes, and Hash is exactly 4/);
  });

  it('an amount with more decimal places than the schema allows, rather than rounding it', () => {
    const codec = of({ type: 'bytes', logicalType: 'decimal', precision: 18, scale: 2 });
    throws(() => codec.encode({ f: '12.345' }), /would have to be rounded/);
  });

  it('a null branch quietly given a value, which would drop the field', () => {
    throws(() => of('null').encode({ f: 'oops' }), /is oops, and this schema says null/);
  });

  it('a schema naming a type that does not exist', () => {
    throws(() => compileAvro({ type: 'record', name: 'R', fields: [{ name: 'f', type: 'Nope' }] }), /names type 'Nope'/);
  });

  it('and says which field it was standing on, because Avro has no tags to find it by', () => {
    const codec = compileAvro({
      type: 'record',
      name: 'Order',
      fields: [{ name: 'lines', type: { type: 'array', items: { type: 'record', name: 'Line', fields: [{ name: 'qty', type: 'int' }] } } }],
    });
    throws(() => codec.encode({ lines: [{ qty: 1 }, { qty: 'two' }] }), /lines\[1\]\.qty/);
  });
});

describe('what it accepts, because a config writes JSON', () => {
  const of = (type) => compileAvro({ type: 'record', name: 'R', fields: [{ name: 'f', type }] });

  it('a number written as a string, which is what a rendered template gives', () => {
    deepStrictEqual(of('int').encode({ f: '42' }), of('int').encode({ f: 42 }));
    deepStrictEqual(of('double').encode({ f: '1.5' }), of('double').encode({ f: 1.5 }));
  });

  it('a lib/money.mjs decimal marker, which is the shape an amount already has', () => {
    const codec = of({ type: 'bytes', logicalType: 'decimal', precision: 18, scale: 2 });
    deepStrictEqual(codec.encode({ f: '@@dec:500.00@@' }), codec.encode({ f: '500.00' }));
  });

  it('a date or a timestamp as an ISO string or as a count', () => {
    const date = of({ type: 'int', logicalType: 'date' });
    deepStrictEqual(date.encode({ f: '2026-08-27' }), date.encode({ f: 20692 }));
    const stamp = of({ type: 'long', logicalType: 'timestamp-millis' });
    deepStrictEqual(stamp.encode({ f: '2026-08-27T09:30:00Z' }), stamp.encode({ f: 1787823000000 }));
  });

  it('a timestamp past 2^53 in micros without losing microseconds to a double', () => {
    // 1787823000000000 micros is well past where a JS number stops being exact, which is why the long
    // writer goes through BigInt rather than Number.
    const codec = of({ type: 'long', logicalType: 'timestamp-micros' });
    deepStrictEqual(codec.encode({ f: '2026-08-27T09:30:00Z' }), of('long').encode({ f: 1787823000000000n }));
  });

  it('a recursive schema, which is why a name is registered before its fields are compiled', () => {
    const codec = compileAvro({
      type: 'record',
      name: 'Node',
      fields: [{ name: 'value', type: 'int' }, { name: 'next', type: ['null', 'Node'] }],
    });
    strictEqual(codec.encode({ value: 1, next: { value: 2, next: null } }).toString('hex'), '02' + '02' + '04' + '00');
    //                                                                              value 1 --^     ^     ^     ^-- next: the null branch
    //                                                            next: the Node branch of the union     value 2
  });
});
