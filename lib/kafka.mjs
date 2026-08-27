/**
 * Producing to Kafka over the **wire protocol**, in ~200 lines of `node:net`.
 *
 * The mock server has no dependencies on purpose (stock `node:22-alpine`, source mounted, no install
 * step), and that is what kept the inbound Kafka channel out of reach at all: RabbitMQ has an
 * HTTP management API that `fetch` can drive (lib/amqp.mjs), Kafka has nothing of the sort. Pulling in
 * kafkajs to send a handful of local messages would cost a lockfile, an install step and a rebuild on
 * every edit, for the one thing we need out of a client: append a record to a topic.
 *
 * So this speaks the protocol directly. Two requests, both on non-flexible API versions (v9+ adds
 * tagged fields to every struct and buys us nothing here):
 *
 *   - **Metadata v4** — the first version with `allow_auto_topic_creation`, so a topic nobody has
 *     produced to or subscribed to yet gets created on the spot rather than failing the produce.
 *   - **Produce v3** — the first version taking a v2 record batch, which is what any modern broker
 *     stores anyway.
 *
 * **Single-broker assumption.** We produce to whichever broker we connected to and never follow the
 * leader in the metadata response, and that is what lets this work from inside a container at all: a
 * local single-node broker is usually told to advertise `PLAINTEXT://localhost:9092`, for the app on
 * the host, so a client that *did* follow metadata would be handed that address and connect to its
 * own loopback. The connection we already hold is the leader for every partition of a one-broker
 * cluster, so not looking is both simpler and correct here — and it means nobody has to add a second
 * advertised listener to make this reachable. Against a real multi-broker cluster it would return
 * NOT_LEADER_OR_FOLLOWER, surfaced as-is rather than retried; that is not what this is for.
 */

import { connect as tcpConnect } from 'node:net';

const API_PRODUCE = 0;
const API_METADATA = 3;

// ---------------------------------------------------------------------------------------------
// Encoding / decoding primitives
// ---------------------------------------------------------------------------------------------

class Writer {
  constructor() {
    this.chunks = [];
  }

  raw(buffer) {
    this.chunks.push(buffer);
    return this;
  }

  #fixed(size, write) {
    const b = Buffer.allocUnsafe(size);
    write(b);
    return this.raw(b);
  }

  int8(v) { return this.#fixed(1, (b) => b.writeInt8(v)); }
  int16(v) { return this.#fixed(2, (b) => b.writeInt16BE(v)); }
  int32(v) { return this.#fixed(4, (b) => b.writeInt32BE(v)); }
  uint32(v) { return this.#fixed(4, (b) => b.writeUInt32BE(v)); }
  int64(v) { return this.#fixed(8, (b) => b.writeBigInt64BE(BigInt(v))); }
  boolean(v) { return this.int8(v ? 1 : 0); }

  /** NULLABLE_STRING: int16 length (-1 for null) then UTF-8 bytes. */
  string(value) {
    if (value === null || value === undefined) return this.int16(-1);
    const bytes = Buffer.from(value, 'utf8');
    return this.int16(bytes.length).raw(bytes);
  }

  /** NULLABLE_BYTES: int32 length (-1 for null) then the bytes. */
  bytes(value) {
    if (value === null || value === undefined) return this.int32(-1);
    return this.int32(value.length).raw(value);
  }

  array(items, each) {
    this.int32(items.length);
    items.forEach((item, index) => each(this, item, index));
    return this;
  }

  build() {
    return Buffer.concat(this.chunks);
  }
}

class Reader {
  constructor(buffer) {
    this.buffer = buffer;
    this.offset = 0;
  }

  #take(size, read) {
    const value = read(this.offset);
    this.offset += size;
    return value;
  }

  int8() { return this.#take(1, (o) => this.buffer.readInt8(o)); }
  int16() { return this.#take(2, (o) => this.buffer.readInt16BE(o)); }
  int32() { return this.#take(4, (o) => this.buffer.readInt32BE(o)); }
  int64() { return this.#take(8, (o) => this.buffer.readBigInt64BE(o)); }
  boolean() { return this.int8() !== 0; }

  string() {
    const length = this.int16();
    if (length < 0) return null;
    return this.#take(length, (o) => this.buffer.toString('utf8', o, o + length));
  }

  array(each) {
    const count = this.int32();
    if (count < 0) return [];
    return Array.from({ length: count }, () => each(this));
  }
}

/** Zigzag varint, the record-level integer encoding of a v2 record batch. */
function varint(value) {
  return unsignedVarint(((value << 1) ^ (value >> 31)) >>> 0);
}

function varlong(value) {
  let v = BigInt(value);
  v = (v << 1n) ^ (v >> 63n);
  const bytes = [];
  while (v >= 0x80n) {
    bytes.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function unsignedVarint(value) {
  const bytes = [];
  let v = value >>> 0;
  while (v > 0x7f) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

/** CRC-32C (Castagnoli) — the checksum a v2 record batch carries, and not the one `zlib` computes. */
let crcTable = null;
function crc32c(buffer) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let bit = 0; bit < 8; bit++) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
      crcTable[i] = c;
    }
  }
  let crc = 0xffffffff;
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------------------------
// Record batch (v2)
// ---------------------------------------------------------------------------------------------

/** Whatever we were handed, as bytes: a Buffer is already there, and null stays null. */
function bytesOf(value) {
  if (value === null || value === undefined) return null;
  return Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
}

/** A record's nullable byte fields: a zigzag length, then the bytes — or a lone -1 for absent. */
const lengthPrefixed = (buffer) => (buffer === null ? varint(-1) : Buffer.concat([varint(buffer.length), buffer]));

/**
 * A record's headers, which this file used to write as `varint(0)` and throw away.
 *
 * That was not a missing feature so much as a quiet one: `send` in lib/transports.mjs has always
 * passed `headers` down to `produce`, and `produce` has always dropped them on the floor. Anything
 * that reads a header rather than the body — a `__TypeId__` deciding which class the bytes become, a
 * trace id, a routing hint — was unreachable from a config that looked like it had said so.
 *
 * A header key is a plain (non-nullable) length-prefixed string; a header *value* is nullable, and a
 * null one is a real thing to send rather than an empty one, so it takes the same -1 a null record
 * value does. Both are zigzag varints, like every other length inside a v2 record.
 */
function encodeHeaders(headers) {
  const entries = Array.isArray(headers)
    ? headers.map((entry) => [entry.key, entry.value])
    : Object.entries(headers ?? {});
  return Buffer.concat([
    varint(entries.length),
    ...entries.map(([key, value]) => {
      const name = Buffer.from(String(key), 'utf8');
      return Buffer.concat([varint(name.length), name, lengthPrefixed(bytesOf(value))]);
    }),
  ]);
}

function encodeRecord(record, offsetDelta) {
  // Both nullable, and for different reasons worth keeping apart: a null *key* is an unkeyed record,
  // a null *value* is a tombstone — on a compacted topic, the message that deletes the key.
  const key = bytesOf(record.key);
  const value = bytesOf(record.value);
  const body = new Writer()
    .int8(0) // attributes: unused per-record
    .raw(varlong(0)) // timestampDelta — one batch per call, so every record shares its timestamp
    .raw(varint(offsetDelta))
    .raw(lengthPrefixed(key))
    .raw(lengthPrefixed(value))
    .raw(encodeHeaders(record.headers))
    .build();
  return Buffer.concat([varint(body.length), body]);
}

/**
 * Exported for the vectors in test/, and for nothing else.
 *
 * A wire format is the one kind of code that cannot be reviewed by reading it: every field here is
 * correct-looking, and a batch with a length one byte out comes back from the broker as a checksum
 * failure that names no field. So the batch is assertable from outside - see test/kafka-record.test.mjs,
 * which walks it back apart with a decoder written from the spec rather than from this file.
 */
export function encodeRecordBatch(records) {
  const timestamp = Date.now();
  // Everything from `attributes` on is what the CRC covers, so it is built as one piece.
  const covered = new Writer()
    .int16(0) // attributes: no compression, CreateTime, not transactional
    .int32(records.length - 1) // lastOffsetDelta
    .int64(timestamp) // firstTimestamp
    .int64(timestamp) // maxTimestamp
    .int64(-1) // producerId — not idempotent, not transactional
    .int16(-1) // producerEpoch
    .int32(-1) // baseSequence
    .array(records, (writer, record, index) => writer.raw(encodeRecord(record, index)))
    .build();

  const framing = new Writer()
    .int64(0) // baseOffset — the broker assigns the real one
    .int32(4 + 1 + 4 + covered.length) // batchLength: everything after this field
    .int32(-1) // partitionLeaderEpoch
    .int8(2) // magic
    .uint32(crc32c(covered))
    .build();

  return Buffer.concat([framing, covered]);
}

// ---------------------------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------------------------

const clientId = 'antipode';

/**
 * One request/response exchange at a time over a socket, framed by Kafka's int32 length prefix.
 * Responses are matched to requests by correlation id, which for a strictly sequential caller is
 * belt and braces — but it is two lines, and a mismatch is the kind of bug that otherwise shows up
 * as a nonsense parse much later.
 */
class Connection {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.pending = [];
    this.correlationId = 0;
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('error', (e) => this.#fail(e));
    socket.on('close', () => this.#fail(new Error('connection closed by the broker')));
  }

  #onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const size = this.buffer.readInt32BE(0);
      if (this.buffer.length < 4 + size) return;
      const frame = this.buffer.subarray(4, 4 + size);
      this.buffer = this.buffer.subarray(4 + size);
      const reader = new Reader(frame);
      const correlationId = reader.int32();
      const waiting = this.pending.shift();
      if (!waiting) continue;
      if (waiting.correlationId !== correlationId) {
        waiting.reject(new Error(`Correlation mismatch: expected ${waiting.correlationId}, got ${correlationId}`));
      } else {
        waiting.resolve(reader);
      }
    }
  }

  #fail(error) {
    const waiting = this.pending.splice(0);
    waiting.forEach((entry) => entry.reject(error));
  }

  send(apiKey, apiVersion, writeBody) {
    const correlationId = ++this.correlationId;
    const body = new Writer();
    writeBody(body);
    const request = new Writer()
      .int16(apiKey)
      .int16(apiVersion)
      .int32(correlationId)
      .string(clientId)
      .raw(body.build())
      .build();

    const promise = new Promise((resolve, reject) => this.pending.push({ correlationId, resolve, reject }));
    this.socket.write(Buffer.concat([new Writer().int32(request.length).build(), request]));
    return promise;
  }

  close() {
    this.socket.destroy();
  }
}

function open(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = tcpConnect({ host, port });
    // An *idle* timeout, kept in place after connecting: a broker that accepts the socket and then
    // never answers would otherwise hang this request — and with it the caller's HTTP request —
    // forever. Destroying with an error rejects whatever is pending, via the Connection's handlers.
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error(`Kafka at ${host}:${port} did not respond within ${timeoutMs}ms`)));
    socket.once('connect', () => resolve(new Connection(socket)));
    socket.once('error', reject);
  });
}

// ---------------------------------------------------------------------------------------------
// The two calls we make
// ---------------------------------------------------------------------------------------------

/**
 * Metadata v4, with auto-creation on: the answer is mostly discarded, the side effect is the point.
 *
 * A topic that does not exist yet is created by *this* request, but not in time to be described by
 * its own response — KRaft answers UNKNOWN_TOPIC_OR_PARTITION (and older brokers LEADER_NOT_AVAILABLE)
 * while the creation is still in flight. Both are "ask again", not "no", so the request is repeated
 * until the topic has partitions to produce to. Only the first send after a cold `docker compose up`
 * ever loops.
 */
async function ensureTopic(connection, topic, attempts = 10) {
  for (let attempt = 1; ; attempt++) {
    const partitions = await describeTopic(connection, topic);
    if (partitions > 0) return partitions;
    if (attempt >= attempts) throw new Error(`Kafka topic '${topic}' has no partitions after ${attempts} metadata attempts`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function describeTopic(connection, topic) {
  const reader = await connection.send(API_METADATA, 4, (w) => {
    w.array([topic], (writer, name) => writer.string(name)).boolean(true);
  });
  reader.int32(); // throttle_time_ms
  reader.array((r) => ({ nodeId: r.int32(), host: r.string(), port: r.int32(), rack: r.string() }));
  reader.string(); // cluster_id
  reader.int32(); // controller_id
  const topics = reader.array((r) => ({
    errorCode: r.int16(),
    name: r.string(),
    internal: r.boolean(),
    partitions: r.array((p) => {
      const partition = { errorCode: p.int16(), index: p.int32(), leader: p.int32() };
      p.array((n) => n.int32()); // replicas
      p.array((n) => n.int32()); // isr
      return partition;
    }),
  }));

  const found = topics.find((t) => t.name === topic);
  if (!found) return 0;
  // 3 = UNKNOWN_TOPIC_OR_PARTITION, 5 = LEADER_NOT_AVAILABLE: both mean "being created, ask again".
  if (found.errorCode !== 0 && found.errorCode !== 3 && found.errorCode !== 5) {
    throw new Error(`Kafka metadata for '${topic}' returned error ${found.errorCode}`);
  }
  return found.partitions.length;
}

const PRODUCE_ERRORS = {
  3: 'UNKNOWN_TOPIC_OR_PARTITION — the topic does not exist and could not be auto-created',
  5: 'LEADER_NOT_AVAILABLE — the topic was just created; try again in a moment',
  6: 'NOT_LEADER_OR_FOLLOWER — this broker does not lead the partition (multi-broker cluster?)',
  10: 'MESSAGE_TOO_LARGE',
  87: 'INVALID_RECORD — the broker rejected the batch',
};

/**
 * Append `records` to `topic`, partition 0.
 *
 * A record is `{ key, value, headers }`. Key and value are `Buffer`, string or null — bytes by the
 * time they get here, because a value that had to be a string is a topic that can only carry text,
 * and the encoding decision belongs upstream in lib/serde.mjs rather than in the wire format.
 *
 * Partition 0 rather than a hash of the key: locally there is one partition, and pinning it keeps
 * ordering obvious when several messages are sent in one call.
 */
export async function produce(topic, records, options = {}) {
  const broker = options.broker || process.env.ANTIPODE_KAFKA_BROKER || 'kafka:9092';
  const [host, port] = splitHostPort(broker);
  const timeoutMs = options.timeoutMs || 10000;

  const connection = await open(host, port, timeoutMs);
  try {
    await ensureTopic(connection, topic);

    const reader = await connection.send(API_PRODUCE, 3, (w) => {
      w.string(null) // transactional_id
        .int16(1) // acks: leader only — nothing here needs a full ISR ack
        .int32(timeoutMs)
        .array([topic], (topicWriter, name) => {
          topicWriter.string(name).array([0], (partitionWriter, partition) => {
            partitionWriter.int32(partition).bytes(encodeRecordBatch(records));
          });
        });
    });

    const responses = reader.array((r) => ({
      topic: r.string(),
      partitions: r.array((p) => ({
        index: p.int32(),
        errorCode: p.int16(),
        baseOffset: p.int64(),
        logAppendTime: p.int64(),
      })),
    }));

    const result = responses[0]?.partitions[0];
    if (!result) throw new Error('Kafka produce returned no partition result');
    if (result.errorCode !== 0) {
      throw new Error(`Kafka produce to '${topic}' failed: ${PRODUCE_ERRORS[result.errorCode] ?? `error code ${result.errorCode}`}`);
    }
    console.log(`[kafka] -> ${topic}[${result.index}] ${records.length} record(s) at offset ${result.baseOffset}`);
    return { topic, partition: result.index, baseOffset: Number(result.baseOffset), count: records.length };
  } finally {
    connection.close();
  }
}

function splitHostPort(broker) {
  const index = broker.lastIndexOf(':');
  if (index < 0) return [broker, 9092];
  return [broker.slice(0, index), Number(broker.slice(index + 1))];
}
