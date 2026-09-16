/**
 * Avro binary, written by hand — a schema compiled once into a tree of writers.
 *
 * `avsc` would be one `npm install`, and that is the trade this repository has already refused twice:
 * a lockfile, an install step and a rebuild on every edit, in a server whose whole shape is a stock
 * `node:22-alpine` with the source mounted. lib/kafka.mjs speaks the Kafka wire protocol for the same
 * reason. Avro binary is a smaller format than that one — no framing, no lengths except where a
 * collection needs them, and every integer a zigzag varint (lib/varint.mjs).
 *
 * **The whole format, in a paragraph.** A record is its fields concatenated, in schema order, with
 * nothing separating them: there are no tags and no lengths, so the schema is not a description of
 * the bytes, it *is* the parser. `null` is zero bytes. A boolean is one. `int` and `long` are zigzag
 * varints; `float` and `double` are 4 and 8 bytes little-endian. `bytes` and `string` are a long
 * length then the content. An array or a map is a block count, then that many items, then a `0`. A
 * union is the zigzag index of the branch, then the branch's value. An enum is the index of the
 * symbol. A `fixed` is exactly its `size` bytes with no length at all.
 *
 * Two consequences worth stating out loud, because they are what make the errors here strict:
 *
 * 1. **There is no way to be wrong loudly.** A field written in the wrong order, or one too few, is
 *    not a corrupt message — it is a *valid* message that decodes into different values. The reader
 *    has no tags to notice with. So every coercion below refuses rather than guesses, and says which
 *    field it was standing on.
 * 2. **A missing field is a real question.** JSON leaves one out; Avro cannot. The schema's `default`
 *    is the answer where there is one, and a hard error where there is not — writing a zero would be
 *    inventing data the config never said.
 *
 * **Decimals fall out of lib/money.mjs.** Avro's `decimal` is a two's-complement big-endian *unscaled*
 * integer plus a scale in the schema, which is the same idea money.mjs already runs on — every amount
 * here is a marked string precisely because `JSON.stringify(1250.00)` loses the scale. `@@dec:1250.00@@`
 * at scale 2 is the unscaled 125000, and the marker travels into this encoder unchanged.
 *
 * **The fingerprint is CRC-64-AVRO over the Parsing Canonical Form**, which is the schema stripped of
 * everything that does not change how bytes are read — docs, defaults, aliases, logical types, even
 * whitespace — so two spellings of the same schema fingerprint the same. It is what the
 * `avro-single-object` framing carries instead of a registry id, and the canonical form is built here
 * rather than by re-printing the schema, because "strip and reorder" is a specification and not a
 * formatting choice.
 */

import { decimalUnscaled } from './money.mjs';
import { varint, varlong } from './varint.mjs';

const PRIMITIVES = ['null', 'boolean', 'int', 'long', 'float', 'double', 'bytes', 'string'];

/** Enough of a value to recognise it in an error, never enough to fill a terminal. */
const preview = (value) => {
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return text === undefined ? String(value) : text.length > 40 ? `${text.slice(0, 40)}…` : text;
};

/** Where in the document this went wrong. Avro has no tags, so the path is the only bearing. */
const fail = (at, said) => {
  throw new Error(`${at || 'the value'} ${said}`);
};

// ---------------------------------------------------------------------------------------------
// Compiling a schema into writers
// ---------------------------------------------------------------------------------------------

const fullNameOf = (name, namespace) => (name.includes('.') || !namespace ? name : `${namespace}.${name}`);

/**
 * A schema, turned into something that writes.
 *
 * Compiled once and kept, because this walk resolves names, works out namespaces, checks that a
 * `fixed` has a size and that an `enum` has symbols — all of which is per-schema work and none of
 * which is per-message work. `schemaProblem` in lib/schemas.mjs calls this at save time, so a `.avsc`
 * that will not compile is refused where it was written.
 */
export function compileAvro(schema) {
  const names = new Map();
  const root = compile(schema, names, null, 'the schema');
  const canonical = canonicalForm(schema);
  return {
    canonical,
    fingerprint: fingerprint64(canonical),
    encode(value) {
      const out = [];
      root.write(value, out, '');
      return Buffer.concat(out);
    },
  };
}

/**
 * The schema with every type it names but does not define filled in from `library`.
 *
 * An `.avsc` written by a team is rarely alone: `Customer` names `com.shop.Address`, and Address is
 * in `address.avsc` beside it, because three records share it. The generated Java class carries the
 * whole thing — `Customer.getClassSchema()` has Address written out inside it, which is what the
 * serializer registers — so that is the form this produces: the first mention of a library type
 * becomes its definition, and every later mention stays a name, which is Avro's own rule for a type
 * used twice. What comes back is self-contained: it compiles, canonicalises and registers with no
 * knowledge of where the pieces came from.
 *
 * `library(fullName)` answers with a definition whose `namespace` is explicit, or null. A name it
 * cannot answer is left as written, so `compile` reports it in the same words as before.
 */
export function expandAvro(schema, library) {
  const defined = new Set();
  const lookup = (name, namespace) => library?.(fullNameOf(name, namespace)) ?? library?.(name) ?? null;
  const known = (name, namespace) => defined.has(fullNameOf(name, namespace)) || defined.has(name);

  const walk = (node, namespace) => {
    if (typeof node === 'string') {
      if (PRIMITIVES.includes(node) || known(node, namespace)) return node;
      const found = lookup(node, namespace);
      return found ? walk(found, null) : node;
    }
    if (Array.isArray(node)) return node.map((branch) => walk(branch, namespace));
    if (!node || typeof node !== 'object') return node;

    const type = node.type;
    if (typeof type !== 'string') return { ...node, type: walk(type, namespace) };
    if (PRIMITIVES.includes(type)) return node;
    const space = node.namespace ?? namespace;
    const full = node.name ? fullNameOf(node.name, space) : null;

    switch (type) {
      case 'record':
      case 'error': {
        if (full) defined.add(full);
        const inner = full && full.includes('.') ? full.slice(0, full.lastIndexOf('.')) : space;
        return { ...node, fields: (node.fields ?? []).map((field) => ({ ...field, type: walk(field.type, inner) })) };
      }
      case 'enum':
      case 'fixed':
        if (full) defined.add(full);
        return node;
      case 'array':
        return { ...node, items: walk(node.items, space) };
      case 'map':
        return { ...node, values: walk(node.values, space) };
      default: {
        // `{"type": "com.shop.Address"}` — a named type used as an object rather than a string.
        if (known(type, namespace)) return node;
        const found = lookup(type, namespace);
        return found ? walk(found, null) : node;
      }
    }
  };
  return walk(schema, null);
}

function compile(schema, names, namespace, at) {
  if (typeof schema === 'string') {
    if (PRIMITIVES.includes(schema)) return primitive(schema, null);
    const known = names.get(fullNameOf(schema, namespace)) ?? names.get(schema);
    if (!known) fail(at, `names type '${schema}', which is not a primitive and has not been defined yet`);
    return known;
  }
  if (Array.isArray(schema)) return union(schema, names, namespace, at);
  if (!schema || typeof schema !== 'object') fail(at, `is ${preview(schema)}, which is not a schema`);

  const type = schema.type;
  // `{"type": {"type": "record", …}}` is legal and appears in generated schemas; so is
  // `{"type": ["null","string"]}` as a field's type. Both are "the type is itself a schema".
  if (typeof type !== 'string') return compile(type, names, namespace, at);

  if (PRIMITIVES.includes(type)) return primitive(type, schema);
  const space = schema.namespace ?? namespace;

  switch (type) {
    case 'record':
    case 'error':
      return record(schema, names, space, at);
    case 'enum':
      return enumeration(schema, names, space, at);
    case 'array':
      return arrayOf(schema, names, space, at);
    case 'map':
      return mapOf(schema, names, space, at);
    case 'fixed':
      return fixed(schema, names, space, at);
    default: {
      // A named type used as `{"type": "com.bank.Money"}` rather than as a bare string.
      const known = names.get(fullNameOf(type, namespace)) ?? names.get(type);
      if (known) return known;
      fail(at, `has type '${type}', which is not an Avro type`);
      return null;
    }
  }
}

// -- the primitives ----------------------------------------------------------------------------

const number = (value, at, what) => {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  if (typeof value === 'bigint') return Number(value);
  return fail(at, `is ${preview(value)}, and this schema says ${what}`);
};

function primitive(type, schema) {
  const logical = schema?.logicalType ? logicalWriter(type, schema) : null;
  if (logical) return logical;
  switch (type) {
    case 'null':
      return {
        kind: 'null',
        write(value, out, at) {
          // Zero bytes — but only for an actual absence. A `null` branch that quietly swallowed a
          // string would drop the field and the reader would never know one had been sent.
          if (value !== null && value !== undefined) fail(at, `is ${preview(value)}, and this schema says null`);
        },
      };
    case 'boolean':
      return {
        kind: 'boolean',
        write(value, out, at) {
          const flag = typeof value === 'boolean' ? value : value === 'true' ? true : value === 'false' ? false : fail(at, `is ${preview(value)}, and this schema says boolean`);
          out.push(Buffer.from([flag ? 1 : 0]));
        },
      };
    case 'int':
      return {
        kind: 'int',
        write(value, out, at) {
          const n = number(value, at, 'int');
          if (!Number.isInteger(n)) fail(at, `is ${preview(value)}, and an Avro int is a whole number`);
          if (n < -2147483648 || n > 2147483647) fail(at, `is ${preview(value)}, which does not fit an Avro int — the schema wants a long`);
          out.push(varint(n));
        },
      };
    case 'long':
      return {
        kind: 'long',
        write(value, out, at) {
          // Through BigInt rather than Number: a timestamp in *micro*seconds is past 2^53, where a
          // double starts rounding, and the value that comes back is off by a few microseconds with
          // nothing to say so.
          const n = typeof value === 'bigint' ? value : BigInt(Math.trunc(number(value, at, 'long')));
          out.push(varlong(n));
        },
      };
    case 'float':
      return {
        kind: 'float',
        write(value, out, at) {
          const buffer = Buffer.alloc(4);
          buffer.writeFloatLE(number(value, at, 'float'));
          out.push(buffer);
        },
      };
    case 'double':
      return {
        kind: 'double',
        write(value, out, at) {
          const buffer = Buffer.alloc(8);
          buffer.writeDoubleLE(number(value, at, 'double'));
          out.push(buffer);
        },
      };
    case 'bytes':
      return {
        kind: 'bytes',
        write(value, out, at) {
          const bytes = bytesOf(value, at);
          out.push(varlong(bytes.length), bytes);
        },
      };
    case 'string':
      return {
        kind: 'string',
        write(value, out, at) {
          if (value === null || value === undefined || typeof value === 'object') {
            fail(at, `is ${preview(value)}, and this schema says string`);
          }
          const bytes = Buffer.from(String(value), 'utf8');
          // The length is in **bytes**, not characters. A name with an umlaut in it is where that
          // difference first shows up, as a reader that runs off the end of the field.
          out.push(varlong(bytes.length), bytes);
        },
      };
    default:
      return fail('the schema', `has primitive '${type}', which does not exist`);
  }
}

/**
 * Base64 in, bytes out, checked — the same rule `format: "bytes"` follows in lib/serde.mjs.
 *
 * `Buffer.from(text, 'base64')` never fails: it drops what it does not recognise and returns the
 * rest, so a sentence becomes a short run of nonsense that Avro is perfectly happy to carry.
 */
function bytesOf(value, at) {
  if (Buffer.isBuffer(value)) return value;
  if (value === null || value === undefined) return Buffer.alloc(0);
  if (typeof value === 'object') fail(at, 'is an object, and this schema says bytes — base64 text is what goes here');
  const text = String(value).replace(/\s+/g, '');
  const bytes = Buffer.from(text, 'base64');
  const unpadded = (candidate) => candidate.replace(/=+$/, '');
  if (unpadded(bytes.toString('base64')) !== unpadded(text)) {
    fail(at, `is ${preview(text)}, which is not base64, and this schema says bytes`);
  }
  return bytes;
}

// -- the complex types -------------------------------------------------------------------------

function record(schema, names, namespace, at) {
  const name = schema.name ?? fail(at, 'is a record with no name');
  const full = fullNameOf(name, namespace);
  const space = name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : namespace;
  const node = { kind: 'record', name: full, fields: [] };
  // Registered *before* the fields are compiled, which is what makes a self-referential type — a
  // linked list, a tree — resolvable rather than an infinite walk.
  names.set(full, node);
  const fields = schema.fields ?? fail(`${at} ('${full}')`, 'is a record with no fields');
  node.fields = fields.map((field) => ({
    name: field.name ?? fail(`${at} ('${full}')`, 'has a field with no name'),
    hasDefault: Object.hasOwn(field, 'default'),
    default: field.default,
    writer: compile(field.type, names, space, `${full}.${field.name}`),
  }));
  node.write = (value, out, where) => {
    if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) {
      fail(where || full, `is ${preview(value)}, and this schema says record ${full}`);
    }
    for (const field of node.fields) {
      const path = where ? `${where}.${field.name}` : field.name;
      let given = value[field.name];
      if (given === undefined) {
        // Avro writes every field or none of them. A default is the schema's own answer for what a
        // missing one means; without one, filling in a zero would be inventing a fact.
        if (!field.hasDefault) fail(path, 'is not in the payload, and the schema gives it no default');
        given = field.default;
      }
      field.writer.write(given, out, path);
    }
  };
  return node;
}

function enumeration(schema, names, namespace, at) {
  const full = fullNameOf(schema.name ?? fail(at, 'is an enum with no name'), namespace);
  const symbols = schema.symbols ?? fail(`${at} ('${full}')`, 'is an enum with no symbols');
  const node = {
    kind: 'enum',
    name: full,
    symbols,
    write(value, out, where) {
      const index = symbols.indexOf(String(value));
      // Named rather than "invalid": an enum mismatch is nearly always a case difference or a symbol
      // the app added, and the list is the answer to both.
      if (index < 0) fail(where || full, `is ${preview(value)}, and ${full} is one of ${symbols.join(', ')}`);
      out.push(varint(index));
    },
  };
  names.set(full, node);
  return node;
}

function arrayOf(schema, names, namespace, at) {
  const items = compile(schema.items ?? fail(at, 'is an array with no items type'), names, namespace, `${at}[]`);
  return {
    kind: 'array',
    write(value, out, where) {
      if (!Array.isArray(value)) fail(where, `is ${preview(value)}, and this schema says array`);
      // One block, then a zero to end it. The format allows many blocks and a negative count with a
      // byte size, which is for a writer that streams; nothing here streams.
      if (value.length) {
        out.push(varlong(value.length));
        value.forEach((item, index) => items.write(item, out, `${where}[${index}]`));
      }
      out.push(varlong(0));
    },
  };
}

function mapOf(schema, names, namespace, at) {
  const values = compile(schema.values ?? fail(at, 'is a map with no values type'), names, namespace, `${at}{}`);
  return {
    kind: 'map',
    write(value, out, where) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) fail(where, `is ${preview(value)}, and this schema says map`);
      const entries = Object.entries(value);
      if (entries.length) {
        out.push(varlong(entries.length));
        for (const [key, item] of entries) {
          const bytes = Buffer.from(key, 'utf8');
          out.push(varlong(bytes.length), bytes);
          values.write(item, out, `${where}.${key}`);
        }
      }
      out.push(varlong(0));
    },
  };
}

function fixed(schema, names, namespace, at) {
  const full = fullNameOf(schema.name ?? fail(at, 'is a fixed with no name'), namespace);
  const size = schema.size;
  if (!Number.isInteger(size) || size < 0) fail(`${at} ('${full}')`, `is a fixed with size ${preview(size)}`);
  const logical = schema.logicalType ? logicalWriter('fixed', { ...schema, size }) : null;
  const node = logical ?? {
    kind: 'fixed',
    name: full,
    size,
    write(value, out, where) {
      const bytes = bytesOf(value, where || full);
      // No length on the wire: the size *is* the schema, so a short value is not a short field, it is
      // the next field being read out of the middle of this one.
      if (bytes.length !== size) fail(where || full, `is ${bytes.length} bytes, and ${full} is exactly ${size}`);
      out.push(bytes);
    },
  };
  node.name = full;
  names.set(full, node);
  return node;
}

/**
 * A union: the branch index, then the branch.
 *
 * The branch is chosen by looking at the value, because that is the only information there is — the
 * config writes a payload, not a tagged one. `null` picks the null branch; everything else takes the
 * first branch that will accept it, which for the overwhelmingly common `["null", X]` is exactly
 * right. Order matters and is the schema author's, which is also how Avro's own JSON encoding
 * resolves ambiguity.
 */
function union(branches, names, namespace, at) {
  const compiled = branches.map((branch, index) => compile(branch, names, namespace, `${at}|${index}`));
  return {
    kind: 'union',
    branches: compiled,
    write(value, out, where) {
      const index = compiled.findIndex((branch) => accepts(branch, value));
      if (index < 0) {
        fail(where, `is ${preview(value)}, and none of the union's branches (${compiled.map(describe).join(', ')}) takes that`);
      }
      out.push(varint(index));
      compiled[index].write(value, out, where);
    },
  };
}

const describe = (node) => node.name ?? node.kind;

/** Would this branch take this value? Deliberately narrow: a loose test picks the wrong branch and
 *  the reader decodes a different type without noticing. */
function accepts(node, value) {
  const absent = value === null || value === undefined;
  switch (node.kind) {
    case 'null':
      return absent;
    case 'boolean':
      return typeof value === 'boolean' || value === 'true' || value === 'false';
    case 'int':
    case 'long':
      return !absent && typeof value !== 'object' && Number.isInteger(Number(value));
    case 'float':
    case 'double':
      return !absent && typeof value !== 'object' && Number.isFinite(Number(value));
    case 'decimal':
      return !absent && typeof value !== 'object';
    case 'string':
    case 'enum':
    case 'bytes':
    case 'fixed':
      return !absent && typeof value !== 'object';
    case 'array':
      return Array.isArray(value);
    case 'map':
    case 'record':
      return !absent && typeof value === 'object' && !Array.isArray(value);
    default:
      return !absent;
  }
}

// ---------------------------------------------------------------------------------------------
// Logical types
// ---------------------------------------------------------------------------------------------

const DAY_MS = 86400000;

/**
 * A logical type is an *annotation on a primitive*, never a type of its own on the wire.
 *
 * Which is why an unknown one falls through to the underlying primitive rather than failing: that is
 * what the specification requires a reader to do, and doing anything else here would refuse a schema
 * a real consumer reads perfectly well.
 */
function logicalWriter(type, schema) {
  const logical = schema.logicalType;
  switch (logical) {
    case 'decimal':
      return decimalWriter(type, schema);
    case 'date':
      return type === 'int' ? { kind: 'int', write: (value, out, at) => out.push(varint(daysOf(value, at))) } : null;
    case 'time-millis':
      return type === 'int' ? { kind: 'int', write: (value, out, at) => out.push(varint(millisOfDay(value, at))) } : null;
    case 'time-micros':
      return type === 'long' ? { kind: 'long', write: (value, out, at) => out.push(varlong(BigInt(millisOfDay(value, at)) * 1000n)) } : null;
    case 'timestamp-millis':
    case 'local-timestamp-millis':
      return type === 'long' ? { kind: 'long', write: (value, out, at) => out.push(varlong(epochMillis(value, at))) } : null;
    case 'timestamp-micros':
    case 'local-timestamp-micros':
      return type === 'long' ? { kind: 'long', write: (value, out, at) => out.push(varlong(epochMillis(value, at) * 1000n)) } : null;
    case 'uuid':
      // No conversion at all — a uuid is a string, and the annotation only tells the reader what to
      // build from it. Worth having anyway so the canonical form and the errors read right.
      return null;
    default:
      return null;
  }
}

/**
 * `decimal`: a two's-complement big-endian **unscaled** integer, with the scale living in the schema.
 *
 * This is the logical type that usually causes trouble and the one this server was already built for.
 * lib/money.mjs exists because `JSON.stringify(1250.00)` is `1250` and a scale-sensitive BigDecimal
 * reads that as a different amount, so every amount here already travels as a marked decimal string
 * with its scale intact. That string is exactly this encoder's input: at scale 2, `1250.00` is the
 * unscaled 125000.
 *
 * A value with *more* fractional digits than the schema's scale is refused rather than rounded.
 * Rounding somebody's money silently is not a thing a stand-in gets to do.
 */
function decimalWriter(type, schema) {
  const scale = Number(schema.scale ?? 0);
  const size = type === 'fixed' ? schema.size : null;
  return {
    kind: 'decimal',
    write(value, out, at) {
      const unscaled = decimalUnscaled(value, scale, at);
      const bytes = twosComplement(unscaled, size);
      if (size === null) out.push(varlong(bytes.length), bytes);
      else out.push(bytes);
    },
  };
}

/**
 * A signed integer as the shortest big-endian two's-complement run that keeps its sign — or padded
 * out to `size` with the sign byte, for a `fixed`.
 *
 * "Shortest that keeps its sign" is the part worth saying: 128 needs two bytes (`0x00 0x80`), because
 * a lone `0x80` is -128. Getting that wrong is a decimal that reads back negative.
 */
function twosComplement(value, size) {
  const negative = value < 0n;
  let bytes = [];
  let v = value;
  if (v === 0n) bytes = [0];
  else {
    while (v !== 0n && v !== -1n) {
      bytes.unshift(Number(v & 0xffn));
      v >>= 8n;
    }
    const top = bytes[0] ?? 0;
    if (!negative && top & 0x80) bytes.unshift(0x00);
    if (negative && !(top & 0x80)) bytes.unshift(0xff);
  }
  if (size === null) return Buffer.from(bytes);
  if (bytes.length > size) throw new Error(`A decimal of ${bytes.length} bytes does not fit a fixed(${size})`);
  return Buffer.concat([Buffer.alloc(size - bytes.length, negative ? 0xff : 0x00), Buffer.from(bytes)]);
}

/** `date`: whole days since 1970-01-01, from a date, an ISO string, or a count of days. */
function daysOf(value, at) {
  if (typeof value === 'number') return Math.trunc(value);
  const text = String(value ?? '').trim();
  if (/^-?\d+$/.test(text)) return Number(text);
  const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00Z` : text);
  if (Number.isNaN(ms)) fail(at, `is ${preview(value)}, and this schema says date — YYYY-MM-DD, or days since epoch`);
  return Math.floor(ms / DAY_MS);
}

/** `time-millis`: milliseconds since midnight, from `HH:MM:SS[.sss]` or a count. */
function millisOfDay(value, at) {
  if (typeof value === 'number') return Math.trunc(value);
  const text = String(value ?? '').trim();
  if (/^\d+$/.test(text)) return Number(text);
  const parts = /^(\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,3}))?$/.exec(text);
  if (!parts) fail(at, `is ${preview(value)}, and this schema says a time of day — HH:MM:SS.sss, or millis since midnight`);
  return (
    Number(parts[1]) * 3600000 + Number(parts[2]) * 60000 + Number(parts[3] ?? 0) * 1000 + Number((parts[4] ?? '').padEnd(3, '0') || 0)
  );
}

/** `timestamp-millis`: milliseconds since the epoch, as a BigInt, from an ISO instant or a count. */
function epochMillis(value, at) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(Math.trunc(value));
  const text = String(value ?? '').trim();
  if (/^-?\d+$/.test(text)) return BigInt(text);
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) fail(at, `is ${preview(value)}, and this schema says a timestamp — an ISO instant, or millis since epoch`);
  return BigInt(ms);
}

// ---------------------------------------------------------------------------------------------
// Parsing Canonical Form, and the fingerprint over it
// ---------------------------------------------------------------------------------------------

/**
 * The schema with everything that does not change how bytes are read taken out of it.
 *
 * Docs, aliases, defaults, logical types, field order within an object, whitespace — all gone; names
 * become fullnames and namespaces disappear into them; a primitive written the long way
 * (`{"type":"int"}`) becomes just `"int"`. It is a specification, not a formatting preference, which
 * is why this builds the string rather than re-printing the schema with a replacer: two writers who
 * both think they are being tidy do not produce the same fingerprint.
 */
export function canonicalForm(schema, namespace = null, names = new Set()) {
  if (typeof schema === 'string') {
    return PRIMITIVES.includes(schema) ? JSON.stringify(schema) : JSON.stringify(fullNameOf(schema, namespace));
  }
  if (Array.isArray(schema)) return `[${schema.map((branch) => canonicalForm(branch, namespace, names)).join(',')}]`;
  if (!schema || typeof schema !== 'object') throw new Error(`Not a schema: ${preview(schema)}`);

  const type = schema.type;
  if (typeof type !== 'string') return canonicalForm(type, namespace, names);
  if (PRIMITIVES.includes(type)) return JSON.stringify(type);

  const space = schema.namespace ?? namespace;
  const full = schema.name ? fullNameOf(schema.name, space) : null;
  const inner = full && full.includes('.') ? full.slice(0, full.lastIndexOf('.')) : space;

  switch (type) {
    case 'record':
    case 'error': {
      // A second mention of a named type is the name alone, which is also what stops a recursive
      // schema from canonicalising forever.
      if (names.has(full)) return JSON.stringify(full);
      names.add(full);
      const fields = (schema.fields ?? [])
        .map((field) => `{"name":${JSON.stringify(field.name)},"type":${canonicalForm(field.type, inner, names)}}`)
        .join(',');
      return `{"name":${JSON.stringify(full)},"type":"record","fields":[${fields}]}`;
    }
    case 'enum':
      if (names.has(full)) return JSON.stringify(full);
      names.add(full);
      return `{"name":${JSON.stringify(full)},"type":"enum","symbols":[${(schema.symbols ?? []).map((symbol) => JSON.stringify(symbol)).join(',')}]}`;
    case 'fixed':
      if (names.has(full)) return JSON.stringify(full);
      names.add(full);
      return `{"name":${JSON.stringify(full)},"type":"fixed","size":${Number(schema.size)}}`;
    case 'array':
      return `{"type":"array","items":${canonicalForm(schema.items, space, names)}}`;
    case 'map':
      return `{"type":"map","values":${canonicalForm(schema.values, space, names)}}`;
    default:
      return JSON.stringify(fullNameOf(type, namespace));
  }
}

/**
 * CRC-64-AVRO — the Rabin fingerprint the specification names, and not any other CRC-64.
 *
 * Same table trick as the CRC-32C in lib/kafka.mjs, in BigInt because 64 bits do not fit a JS number.
 * The empty value doubles as the polynomial, which is how the reference implementation is written.
 */
const EMPTY = 0xc15d213aa4d7a795n;
let table = null;

function crcTable() {
  if (table) return table;
  table = new Array(256);
  for (let i = 0; i < 256; i += 1) {
    let fp = BigInt(i);
    for (let j = 0; j < 8; j += 1) fp = (fp >> 1n) ^ (EMPTY & -(fp & 1n));
    table[i] = fp;
  }
  return table;
}

/** The 8-byte fingerprint of a canonical form, **little-endian** — which is the order single-object
 *  encoding puts it on the wire in, and the one thing about it easiest to get backwards. */
export function fingerprint64(canonical) {
  const lookup = crcTable();
  let fp = EMPTY;
  for (const byte of Buffer.from(canonical, 'utf8')) {
    fp = (fp >> 8n) ^ lookup[Number((fp ^ BigInt(byte)) & 0xffn)];
  }
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(fp & 0xffffffffffffffffn);
  return out;
}
