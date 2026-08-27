/**
 * Protobuf: a proto3 parser and a wire encoder, with no `protoc` and no generated code.
 *
 * This is the largest thing in `lib/` and the one that most looks like it should have been a
 * dependency. It is not, for the reason lib/kafka.mjs and lib/avro.mjs are not — but the argument is
 * stronger here rather than weaker, because the usual Protobuf answer is not "install a library", it
 * is **run a compiler over a file and check the output in**. A mock server whose whole premise is
 * that a world is *configured* cannot have a build step between somebody editing a `.proto` and a
 * message going out. So the `.proto` is read at save time and compiled in memory, and editing it is
 * editing it.
 *
 * **Two halves, and the second is the easy one.**
 *
 * The parser takes proto3 as people write it: `syntax`, `package`, nested `message` and `enum`,
 * `repeated`, `optional`, `oneof`, `map<K,V>`, every scalar, and C++-style name resolution walking
 * outward from the enclosing scope. `import`, `option`, `reserved`, `extend` and `service` are parsed
 * and *ignored* — they say nothing about the bytes — except that an `import` naming a file this
 * server does not have becomes a missing type, reported as one.
 *
 * The encoder is then almost nothing: every field is `(number << 3) | wiretype` as a varint, then the
 * value. Four wire types — varint, 64-bit, length-delimited, 32-bit — and a message is its fields
 * concatenated, length-delimited when nested.
 *
 * **Three things about proto3 that are easy to get wrong and silent when you do:**
 *
 * 1. **A varint here is not zigzagged.** Avro zigzags every integer; Protobuf zigzags `sint32` and
 *    `sint64` and *nothing else*, which is why a negative `int32` costs ten bytes — it is
 *    sign-extended to 64 bits and written straight. Read one with a zigzag reader and you get a
 *    number about twice as large, with nothing to say so.
 * 2. **A default is written by not writing it.** A singular field holding 0, `false`, `""` or an
 *    empty `bytes` is *absent* from the wire, because proto3 gives implicit presence to everything
 *    that is not `optional`, in a `oneof`, or a message. An encoder that writes them produces bytes
 *    a reader decodes to the same values and a byte comparison rejects.
 * 3. **Repeated numeric fields are packed**, into one length-delimited field holding the values
 *    end to end — and repeated strings, bytes and messages are not, so they repeat their tag. The
 *    two are not interchangeable.
 *
 * **The message index is Confluent's, not Protobuf's.** A `.proto` holds many messages, so an id
 * alone does not say which one a record is: the framing carries the path to it through the file's
 * nested message declarations — `[1, 0]` for the first nested message of the second top-level one —
 * as **zigzag** varints, with the overwhelmingly common `[0]` shortened to a single zero byte. That
 * is the one place a zigzag varint appears in a Protobuf message, and it is not part of the message.
 */

import { unsignedVarlong, varlong } from './varint.mjs';

// ---------------------------------------------------------------------------------------------
// Lexing
// ---------------------------------------------------------------------------------------------

const PUNCT = new Set(['{', '}', '(', ')', '[', ']', '<', '>', ';', ',', '=', '.', ':', '/']);

/**
 * Source into tokens, with comments and whitespace gone.
 *
 * Line and column are carried on every token because a parse error in somebody's `.proto` that says
 * only "unexpected }" is a message about this file rather than about theirs.
 */
function lex(source) {
  const tokens = [];
  let at = 0;
  let line = 1;
  let lineStart = 0;
  const text = String(source);

  while (at < text.length) {
    const char = text[at];
    if (char === '\n') {
      line += 1;
      at += 1;
      lineStart = at;
      continue;
    }
    if (/\s/.test(char)) {
      at += 1;
      continue;
    }
    if (char === '/' && text[at + 1] === '/') {
      while (at < text.length && text[at] !== '\n') at += 1;
      continue;
    }
    if (char === '/' && text[at + 1] === '*') {
      const end = text.indexOf('*/', at + 2);
      if (end < 0) throw new Error(`line ${line}: a /* comment is never closed`);
      for (let i = at; i < end; i += 1) if (text[i] === '\n') line += 1;
      at = end + 2;
      continue;
    }
    const column = at - lineStart + 1;
    if (char === '"' || char === "'") {
      const quote = char;
      let value = '';
      at += 1;
      while (at < text.length && text[at] !== quote) {
        if (text[at] === '\\') {
          value += text[at + 1];
          at += 2;
        } else {
          value += text[at];
          at += 1;
        }
      }
      at += 1;
      tokens.push({ kind: 'string', value, line, column });
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      let end = at;
      while (end < text.length && /[A-Za-z0-9_.]/.test(text[end])) end += 1;
      tokens.push({ kind: 'name', value: text.slice(at, end), line, column });
      at = end;
      continue;
    }
    if (/[0-9]/.test(char) || (char === '-' && /[0-9]/.test(text[at + 1] ?? ''))) {
      let end = at + 1;
      while (end < text.length && /[0-9A-Za-z_.+-]/.test(text[end])) end += 1;
      tokens.push({ kind: 'number', value: text.slice(at, end), line, column });
      at = end;
      continue;
    }
    if (PUNCT.has(char)) {
      tokens.push({ kind: 'punct', value: char, line, column });
      at += 1;
      continue;
    }
    throw new Error(`line ${line}, column ${column}: '${char}' has no meaning in a .proto`);
  }
  tokens.push({ kind: 'end', value: '', line, column: 1 });
  return tokens;
}

// ---------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------

const SCALARS = new Set([
  'double', 'float', 'int32', 'int64', 'uint32', 'uint64', 'sint32', 'sint64',
  'fixed32', 'fixed64', 'sfixed32', 'sfixed64', 'bool', 'string', 'bytes',
]);

class Parser {
  constructor(tokens) {
    this.tokens = tokens;
    this.at = 0;
  }

  peek(ahead = 0) { return this.tokens[this.at + ahead]; }
  next() { return this.tokens[this.at++]; }
  is(value) { return this.peek().value === value && this.peek().kind !== 'string'; }

  take(value) {
    if (!this.is(value)) {
      const token = this.peek();
      throw new Error(`line ${token.line}, column ${token.column}: expected '${value}', found '${token.value || 'the end of the file'}'`);
    }
    return this.next();
  }

  name(what) {
    const token = this.peek();
    if (token.kind !== 'name') throw new Error(`line ${token.line}, column ${token.column}: expected ${what}, found '${token.value}'`);
    return this.next().value;
  }

  /** The `= 7` on a field or an enum value, checked here so a missing one is reported on its own line
   *  rather than as a stray semicolon two tokens later. */
  fieldNumber() {
    const token = this.next();
    if (token.kind !== 'number' || !Number.isInteger(Number(token.value))) {
      throw new Error(`line ${token.line}, column ${token.column}: expected a field number, found '${token.value || 'the end of the file'}'`);
    }
    return Number(token.value);
  }

  /** Everything up to the matching close brace, thrown away — a `service`, an `extend`. */
  skipBlock() {
    this.take('{');
    let depth = 1;
    while (depth > 0) {
      const token = this.next();
      if (token.kind === 'end') throw new Error('a block is never closed');
      if (token.value === '{' && token.kind === 'punct') depth += 1;
      if (token.value === '}' && token.kind === 'punct') depth -= 1;
    }
  }

  /** Everything up to the next semicolon — an `option`, a `reserved`, an `import`. */
  skipStatement() {
    while (!this.is(';') && this.peek().kind !== 'end') {
      if (this.is('{')) {
        this.skipBlock();
        continue;
      }
      this.next();
    }
    if (this.is(';')) this.next();
  }

  /** `[packed = true, deprecated = true]` — only `packed` changes the bytes. */
  fieldOptions() {
    const options = {};
    if (!this.is('[')) return options;
    this.take('[');
    while (!this.is(']')) {
      if (this.is('(')) {
        // A custom option, `(foo.bar) = …`. Skipped whole.
        while (!this.is(')')) this.next();
        this.next();
      }
      const key = this.peek().kind === 'name' ? this.next().value : this.next().value;
      if (this.is('=')) {
        this.take('=');
        const token = this.next();
        options[key] = token.value === 'true' ? true : token.value === 'false' ? false : token.value;
      }
      if (this.is(',')) this.take(',');
      if (this.peek().kind === 'end') throw new Error('field options are never closed');
    }
    this.take(']');
    return options;
  }

  file() {
    // proto2 until a `syntax` line says otherwise, which is the specification's own default.
    const result = { syntax: 'proto2', declared: false, package: '', messages: [], enums: [] };
    while (this.peek().kind !== 'end') {
      if (this.is(';')) { this.next(); continue; }
      if (this.is('syntax')) {
        this.take('syntax');
        this.take('=');
        result.syntax = this.next().value;
        result.declared = true;
        this.take(';');
        continue;
      }
      if (this.is('package')) {
        this.take('package');
        result.package = this.name('a package name');
        this.take(';');
        continue;
      }
      if (this.is('import') || this.is('option')) { this.skipStatement(); continue; }
      if (this.is('service') || this.is('extend')) {
        this.next();
        while (!this.is('{')) this.next();
        this.skipBlock();
        continue;
      }
      if (this.is('message')) { result.messages.push(this.message(result.package)); continue; }
      if (this.is('enum')) { result.enums.push(this.enumeration(result.package)); continue; }
      const token = this.peek();
      throw new Error(`line ${token.line}, column ${token.column}: '${token.value}' is not something a .proto file can start a declaration with`);
    }
    return result;
  }

  message(scope) {
    this.take('message');
    const name = this.name('a message name');
    const fullName = scope ? `${scope}.${name}` : name;
    // `nestedOrder` is not the same list as `messages`, and the difference is load-bearing. `protoc`
    // synthesises a `<Field>Entry` message for every `map` field, at the point the field is written,
    // and those occupy positions in the message's nested types alongside the ones somebody declared.
    // Confluent's message index counts positions — so a nested message written after a map field is
    // at index 1, not 0, and getting that wrong sends a record whose framing names a different type.
    const node = { kind: 'message', name, fullName, fields: [], messages: [], nestedOrder: [], enums: [], oneofs: [] };
    this.take('{');
    while (!this.is('}')) {
      if (this.peek().kind === 'end') throw new Error(`message ${fullName} is never closed`);
      if (this.is(';')) { this.next(); continue; }
      if (this.is('option') || this.is('reserved')) { this.skipStatement(); continue; }
      if (this.is('extend')) { this.next(); while (!this.is('{')) this.next(); this.skipBlock(); continue; }
      if (this.is('message')) {
        const nested = this.message(fullName);
        node.messages.push(nested);
        node.nestedOrder.push(nested);
        continue;
      }
      if (this.is('enum')) { node.enums.push(this.enumeration(fullName)); continue; }
      if (this.is('oneof')) { this.oneof(node, fullName); continue; }
      const field = this.field(fullName, null);
      node.fields.push(field);
      // The synthetic entry type this map field just brought into being. Nothing here reads it — it
      // is a placeholder holding the position it takes up.
      if (field.map) node.nestedOrder.push(null);
    }
    this.take('}');
    return node;
  }

  oneof(message, scope) {
    this.take('oneof');
    const name = this.name('a oneof name');
    message.oneofs.push(name);
    this.take('{');
    while (!this.is('}')) {
      if (this.peek().kind === 'end') throw new Error(`oneof ${name} is never closed`);
      if (this.is(';')) { this.next(); continue; }
      if (this.is('option')) { this.skipStatement(); continue; }
      message.fields.push(this.field(scope, name));
    }
    this.take('}');
  }

  field(scope, oneof) {
    let label = 'singular';
    if (this.is('repeated') || this.is('optional') || this.is('required')) label = this.next().value;
    if (this.is('map')) {
      if (label !== 'singular') throw new Error(`a map field cannot be ${label}`);
      return this.mapField(scope, oneof);
    }
    const type = this.name('a field type');
    const name = this.name('a field name');
    this.take('=');
    const number = this.fieldNumber();
    const options = this.fieldOptions();
    this.take(';');
    return { name, number, label: label === 'required' ? 'optional' : label, type, scope, oneof, map: null, options };
  }

  mapField(scope, oneof) {
    this.take('map');
    this.take('<');
    const keyType = this.name('a map key type');
    this.take(',');
    const valueType = this.name('a map value type');
    this.take('>');
    const name = this.name('a field name');
    this.take('=');
    const number = this.fieldNumber();
    const options = this.fieldOptions();
    this.take(';');
    return { name, number, label: 'repeated', type: null, scope, oneof, map: { keyType, valueType }, options };
  }

  enumeration(scope) {
    this.take('enum');
    const name = this.name('an enum name');
    const fullName = scope ? `${scope}.${name}` : name;
    const node = { kind: 'enum', name, fullName, values: [] };
    this.take('{');
    while (!this.is('}')) {
      if (this.peek().kind === 'end') throw new Error(`enum ${fullName} is never closed`);
      if (this.is(';')) { this.next(); continue; }
      if (this.is('option') || this.is('reserved')) { this.skipStatement(); continue; }
      const symbol = this.name('an enum value name');
      this.take('=');
      const number = this.fieldNumber();
      this.fieldOptions();
      this.take(';');
      node.values.push({ name: symbol, number });
    }
    this.take('}');
    return node;
  }
}

/** A `.proto`, as a tree. Exported for the config to list what a file defines. */
export function parseProto(source) {
  const file = new Parser(lex(source)).file();
  if (file.syntax !== 'proto3') {
    // Worth refusing rather than trying, and worth being clear which of the two it is. proto2 and
    // proto3 differ in exactly the way that is invisible: proto2 gives every field explicit presence,
    // so a proto3 encoder would drop each one holding a default and the reader would never know.
    throw new Error(
      file.declared
        ? `this .proto says syntax "${file.syntax}", and this build writes proto3`
        : 'this .proto has no "syntax" line, which makes it proto2, and this build writes proto3',
    );
  }
  return file;
}

// ---------------------------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------------------------

/**
 * Every message and enum in the file, by full name, with the path Confluent's framing needs.
 *
 * The walk counts `nestedOrder` rather than `messages`, so the synthetic entry types `map` fields
 * bring with them take up the positions they really occupy. See the comment in `Parser.message`.
 */
function index(file) {
  const types = new Map();
  const walk = (nested, path) => {
    nested.forEach((message, position) => {
      if (!message) return; // a map field's synthetic entry type: it holds a position and nothing else
      const indexes = [...path, position];
      types.set(message.fullName, { ...message, indexes });
      message.enums.forEach((node) => types.set(node.fullName, node));
      walk(message.nestedOrder, indexes);
    });
  };
  // Top level: a map is always a field of a message, so nothing is synthesised out here.
  walk(file.messages, []);
  file.enums.forEach((node) => types.set(node.fullName, node));
  return types;
}

/**
 * A type name as written, against the scope it was written in.
 *
 * Protobuf resolves like C++: a leading dot is absolute, and anything else is tried against each
 * enclosing scope from the innermost outward. Which means `Money` inside `com.bank.Payment` finds
 * `com.bank.Payment.Money` before `com.bank.Money`, and that ordering is the whole of the rule.
 */
function resolve(types, name, scope) {
  if (name.startsWith('.')) return types.get(name.slice(1)) ?? null;
  let parts = scope ? scope.split('.') : [];
  while (parts.length) {
    const found = types.get(`${parts.join('.')}.${name}`);
    if (found) return found;
    parts = parts.slice(0, -1);
  }
  return types.get(name) ?? null;
}

// ---------------------------------------------------------------------------------------------
// The wire
// ---------------------------------------------------------------------------------------------

const VARINT = 0;
const SIXTY_FOUR = 1;
const LENGTH = 2;
const THIRTY_TWO = 5;

const WIRE_TYPES = {
  double: SIXTY_FOUR, fixed64: SIXTY_FOUR, sfixed64: SIXTY_FOUR,
  float: THIRTY_TWO, fixed32: THIRTY_TWO, sfixed32: THIRTY_TWO,
  string: LENGTH, bytes: LENGTH,
};

const tag = (number, wire) => unsignedVarlong((BigInt(number) << 3n) | BigInt(wire));

const preview = (value) => {
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return text === undefined ? String(value) : text.length > 40 ? `${text.slice(0, 40)}…` : text;
};

const fail = (at, said) => {
  throw new Error(`${at || 'the value'} ${said}`);
};

const integer = (value, at, what) => {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'boolean') return value ? 1n : 0n;
  const text = typeof value === 'number' ? String(value) : String(value ?? '').trim();
  if (!/^-?\d+$/.test(text)) fail(at, `is ${preview(value)}, and this schema says ${what}`);
  return BigInt(text);
};

const real = (value, at, what) => {
  const n = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isFinite(n)) fail(at, `is ${preview(value)}, and this schema says ${what}`);
  return n;
};

/** Base64 in, bytes out, checked — the same rule lib/serde.mjs and lib/avro.mjs follow. */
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

/** One scalar's bytes, without its tag. */
function scalarBytes(type, value, at) {
  switch (type) {
    case 'bool': {
      const flag = typeof value === 'boolean' ? value : value === 'true' ? true : value === 'false' ? false : Number(value) !== 0;
      return Buffer.from([flag ? 1 : 0]);
    }
    // Straight, not zigzagged, and sign-extended to 64 bits — which is why a negative int32 is ten
    // bytes on the wire. This is the difference from Avro that is silent when it is got wrong.
    case 'int32':
    case 'int64':
    case 'uint32':
    case 'uint64':
      return unsignedVarlong(integer(value, at, type));
    case 'sint32':
    case 'sint64':
      // The only zigzag in a Protobuf message. `sint32` exists precisely because the straight
      // encoding above is terrible for negatives.
      return varlong(integer(value, at, type));
    case 'fixed32':
    case 'sfixed32': {
      const buffer = Buffer.alloc(4);
      buffer.writeUInt32LE(Number(BigInt.asUintN(32, integer(value, at, type))));
      return buffer;
    }
    case 'fixed64':
    case 'sfixed64': {
      const buffer = Buffer.alloc(8);
      buffer.writeBigUInt64LE(BigInt.asUintN(64, integer(value, at, type)));
      return buffer;
    }
    case 'float': {
      const buffer = Buffer.alloc(4);
      buffer.writeFloatLE(real(value, at, 'float'));
      return buffer;
    }
    case 'double': {
      const buffer = Buffer.alloc(8);
      buffer.writeDoubleLE(real(value, at, 'double'));
      return buffer;
    }
    case 'string': {
      if (value === null || value === undefined || typeof value === 'object') fail(at, `is ${preview(value)}, and this schema says string`);
      return Buffer.from(String(value), 'utf8');
    }
    case 'bytes':
      return bytesOf(value, at);
    default:
      return fail(at, `has type '${type}', which is not a Protobuf scalar`);
  }
}

/** Is this the value proto3 leaves off the wire entirely? */
function isDefault(field, value) {
  if (value === null || value === undefined) return true;
  if (field.enumOf) return Number(numberOfSymbol(field.enumOf, value, '')) === 0;
  switch (field.type) {
    case 'string':
      return String(value) === '';
    case 'bytes':
      return bytesOf(value, '').length === 0;
    case 'bool':
      return value === false || value === 'false' || Number(value) === 0;
    case 'double':
    case 'float':
      return Number(value) === 0;
    default:
      return /^-?0+$/.test(String(value).trim()) || Number(value) === 0;
  }
}

function numberOfSymbol(node, value, at) {
  if (typeof value === 'number' || /^-?\d+$/.test(String(value).trim())) return BigInt(String(value).trim());
  const found = node.values.find((candidate) => candidate.name === String(value));
  if (!found) fail(at, `is ${preview(value)}, and ${node.fullName} is one of ${node.values.map((v) => v.name).join(', ')}`);
  return BigInt(found.number);
}

// ---------------------------------------------------------------------------------------------
// Compiling a message into writers
// ---------------------------------------------------------------------------------------------

/**
 * A `.proto` and a message name, turned into something that writes.
 *
 * `message` may be omitted, in which case the first top-level message in the file is taken — which is
 * both the convention and, for a one-message file, the only sensible reading. `indexes` on the result
 * is the path Confluent's framing carries; see `messageIndexBytes`.
 */
export function compileProto(source, message = null) {
  const file = parseProto(source);
  const types = index(file);
  const messages = [...types.values()].filter((node) => node.kind === 'message');
  if (!messages.length) throw new Error('this .proto defines no messages');

  const wanted = message
    ? resolve(types, message, file.package) ?? types.get(message) ?? null
    : messages.find((node) => node.indexes.length === 1 && node.indexes[0] === 0);
  if (!wanted || wanted.kind !== 'message') {
    throw new Error(`no message '${message}' in this .proto — it defines ${messages.map((node) => node.fullName).join(', ')}`);
  }

  const compiled = new Map();
  const writer = compileMessage(wanted, types, compiled);
  return {
    message: wanted.fullName,
    messages: messages.map((node) => node.fullName),
    indexes: wanted.indexes,
    indexBytes: messageIndexBytes(wanted.indexes),
    encode(value) {
      const out = [];
      writer(value, out, '');
      return Buffer.concat(out);
    },
  };
}

function compileMessage(node, types, compiled) {
  const known = compiled.get(node.fullName);
  if (known) return (value, out, at) => known.write(value, out, at);
  // Registered before the fields are compiled, so a message that contains itself — a tree, a linked
  // list — resolves rather than walking forever.
  const holder = { write: null };
  compiled.set(node.fullName, holder);

  // Sorted by field number, not declaration order: that is the order every runtime serialises in, and
  // a byte comparison against one of them notices the difference immediately.
  const fields = node.fields
    .map((field) => compileField(field, node, types, compiled))
    .sort((a, b) => a.number - b.number);

  holder.write = (value, out, at) => {
    if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) {
      fail(at || node.fullName, `is ${preview(value)}, and this schema says message ${node.fullName}`);
    }
    for (const field of fields) field.write(value, out, at);
  };
  return (value, out, at) => holder.write(value, out, at);
}

function compileField(field, owner, types, compiled) {
  const path = (at) => (at ? `${at}.${field.name}` : field.name);

  if (field.map) return compileMapField(field, owner, types, compiled, path);

  const scalar = SCALARS.has(field.type);
  const target = scalar ? null : resolve(types, field.type, owner.fullName);
  if (!scalar && !target) {
    throw new Error(`${owner.fullName}.${field.name} has type '${field.type}', which nothing in this .proto defines`);
  }

  const isMessage = target?.kind === 'message';
  const enumOf = target?.kind === 'enum' ? target : null;
  const wire = isMessage ? LENGTH : enumOf ? VARINT : (WIRE_TYPES[field.type] ?? VARINT);
  const submessage = isMessage ? compileMessage(target, types, compiled) : null;

  const one = (value, out, at) => {
    if (isMessage) {
      const body = [];
      submessage(value, body, at);
      const bytes = Buffer.concat(body);
      out.push(tag(field.number, LENGTH), unsignedVarlong(bytes.length), bytes);
      return;
    }
    const bytes = enumOf ? unsignedVarlong(numberOfSymbol(enumOf, value, at)) : scalarBytes(field.type, value, at);
    out.push(tag(field.number, wire));
    if (wire === LENGTH) out.push(unsignedVarlong(bytes.length));
    out.push(bytes);
  };

  if (field.label === 'repeated') {
    // Packed by default for the numeric scalars, and never for strings, bytes or messages — those
    // repeat their tag instead. The two shapes are not interchangeable.
    const packable = !isMessage && field.type !== 'string' && field.type !== 'bytes';
    const packed = packable && field.options.packed !== false && field.options.packed !== 'false';
    return {
      number: field.number,
      write(value, out, at) {
        const where = path(at);
        const given = value[field.name];
        if (given === null || given === undefined) return;
        if (!Array.isArray(given)) fail(where, `is ${preview(given)}, and this field is repeated`);
        if (!given.length) return;
        if (!packed) {
          given.forEach((item, position) => one(item, out, `${where}[${position}]`));
          return;
        }
        const body = [];
        given.forEach((item, position) => {
          const bytes = enumOf ? unsignedVarlong(numberOfSymbol(enumOf, item, `${where}[${position}]`)) : scalarBytes(field.type, item, `${where}[${position}]`);
          body.push(bytes);
        });
        const bytes = Buffer.concat(body);
        out.push(tag(field.number, LENGTH), unsignedVarlong(bytes.length), bytes);
      },
    };
  }

  // Implicit presence — the proto3 rule that catches everybody. A singular scalar holding its default
  // is *absent* from the wire, not written as a zero, so an encoder that writes it produces bytes a
  // reader decodes identically and a byte comparison rejects. A message field, an `optional` field
  // and a `oneof` member all have explicit presence and are written whenever the payload has the key.
  const explicit = isMessage || field.label === 'optional' || field.oneof !== null;
  return {
    number: field.number,
    enumOf,
    write(value, out, at) {
      const given = value[field.name];
      if (given === undefined) return;
      if (given === null) {
        if (isMessage || field.oneof !== null) return;
        return;
      }
      if (!explicit && isDefault({ ...field, enumOf }, given)) return;
      one(given, out, path(at));
    },
  };
}

/**
 * `map<K, V>` — sugar for a repeated message of two fields, and encoded as exactly that.
 *
 * Entry order is the payload's own key order, because there isn't a better answer: the format
 * declares maps unordered and no two runtimes agree on what they emit. Nothing reading one can tell.
 *
 * The one way an entry is *not* an ordinary message is in `write` below — see the comment there.
 */
function compileMapField(field, owner, types, compiled, path) {
  const { keyType, valueType } = field.map;
  const valueIsScalar = SCALARS.has(valueType);
  const target = valueIsScalar ? null : resolve(types, valueType, owner.fullName);
  if (!valueIsScalar && !target) {
    throw new Error(`${owner.fullName}.${field.name} is a map of '${valueType}', which nothing in this .proto defines`);
  }
  const valueEnum = target?.kind === 'enum' ? target : null;
  const valueMessage = target?.kind === 'message' ? compileMessage(target, types, compiled) : null;
  const keyWire = WIRE_TYPES[keyType] ?? VARINT;
  const valueWire = valueMessage ? LENGTH : valueEnum ? VARINT : (WIRE_TYPES[valueType] ?? VARINT);

  return {
    number: field.number,
    write(value, out, at) {
      const where = path(at);
      const given = value[field.name];
      if (given === null || given === undefined) return;
      if (typeof given !== 'object' || Array.isArray(given)) fail(where, `is ${preview(given)}, and this field is a map`);
      for (const [key, item] of Object.entries(given)) {
        const entry = [];
        // Field 1 is the key, field 2 the value — and **both are always written**, even when they
        // hold the default. That is the one place a map entry is not an ordinary proto3 message: an
        // entry with the key left off is an entry claiming the key is 0 or "", and every runtime
        // emits both rather than leave the reader to work out which half was elided. Guarding these
        // with the implicit-presence rule is the mistake the vectors here caught.
        const keyBytes = scalarBytes(keyType, key, `${where} key`);
        entry.push(tag(1, keyWire));
        if (keyWire === LENGTH) entry.push(unsignedVarlong(keyBytes.length));
        entry.push(keyBytes);

        if (valueMessage) {
          const body = [];
          valueMessage(item, body, `${where}.${key}`);
          const bytes = Buffer.concat(body);
          entry.push(tag(2, LENGTH), unsignedVarlong(bytes.length), bytes);
        } else {
          const bytes = valueEnum ? unsignedVarlong(numberOfSymbol(valueEnum, item, `${where}.${key}`)) : scalarBytes(valueType, item, `${where}.${key}`);
          entry.push(tag(2, valueWire));
          if (valueWire === LENGTH) entry.push(unsignedVarlong(bytes.length));
          entry.push(bytes);
        }
        const bytes = Buffer.concat(entry);
        out.push(tag(field.number, LENGTH), unsignedVarlong(bytes.length), bytes);
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Confluent's message index
// ---------------------------------------------------------------------------------------------

/**
 * Which message in the file this record is, as the path through its nested declarations.
 *
 * A `.proto` holds many messages, so a schema id alone does not say which one the bytes are. This
 * goes between the id and the body: the count, then each index, as **zigzag** varints — the one place
 * a zigzag appears anywhere near a Protobuf message, and it is not part of the message.
 *
 * `[0]` — the first top-level message, which is the overwhelmingly common case — is shortened to a
 * single zero byte rather than the count-then-index it would otherwise be. That optimisation is in
 * the format, not an idea of ours, and a reader that only knew the long form would take that byte for
 * a count of zero and then read the body as the index array.
 */
export function messageIndexBytes(indexes) {
  if (indexes.length === 1 && indexes[0] === 0) return Buffer.from([0x00]);
  return Buffer.concat([varlong(indexes.length), ...indexes.map((index) => varlong(index))]);
}
