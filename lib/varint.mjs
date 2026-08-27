/**
 * Zigzag varints — the integer encoding two wire formats in this repository reached for separately.
 *
 * Kafka's v2 record batch writes every length and delta as one (lib/kafka.mjs); Avro writes every
 * `int` and `long` as one (lib/avro.mjs). They are not related formats and neither borrowed it from
 * the other — it is simply the obvious way to make small numbers, and small *negative* numbers,
 * cheap. Which is exactly why it lives here rather than twice: two copies of an encoder like this do
 * not disagree loudly. They disagree by one byte, in a message that is accepted and then read wrong.
 *
 * **Zigzag** is what makes -1 one byte instead of ten: the sign moves into the low bit, so the
 * numbers near zero stay near zero. `n -> (n << 1) ^ (n >> width-1)`, giving 0, -1, 1, -2, 2 the
 * codes 0, 1, 2, 3, 4. Then seven bits a byte, high bit set on every byte but the last.
 *
 * Two widths, deliberately kept apart. `varint` is 32-bit and stays in JS integer operations, which
 * is what a record length or an array block count is and what a hot loop wants. `varlong` is 64-bit
 * and goes through BigInt, because a timestamp in milliseconds passed 2^53 in 1970 terms long ago
 * and a double cannot hold one exactly. Avro's `int` and `long` map onto them precisely.
 */

/** A 32-bit signed value: Avro's `int`, and every length inside a Kafka record. */
export function varint(value) {
  return unsignedVarint(((value << 1) ^ (value >> 31)) >>> 0);
}

/** A 64-bit signed value: Avro's `long`, and a Kafka record's timestamp delta. */
export function varlong(value) {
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

/** The same seven-bits-a-byte run without the sign trick, for a value already known non-negative. */
export function unsignedVarint(value) {
  const bytes = [];
  let v = value >>> 0;
  while (v > 0x7f) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}
