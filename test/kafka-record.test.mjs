/**
 * The v2 record batch, walked back apart.
 *
 * `lib/kafka.mjs` builds these bytes by hand, and a wire format is the one kind of code reading
 * cannot review: every field looks right, and a length one byte out comes back from the broker as a
 * checksum failure that names nothing. So the decoder below is written from the Kafka protocol
 * description rather than from the encoder, and the two are made to agree.
 *
 * What it does *not* check is the CRC-32C, deliberately: reimplementing the checksum here would be
 * the same misreading twice. The broker is the authority on that one, and it says so by refusing the
 * batch - which is exactly what happened throughout this file's first draft.
 *
 * The hand-computed vectors at the bottom are the other half. A zigzag varint is small enough to
 * work out on paper, so the header block is asserted byte for byte rather than round-tripped.
 */

import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { describe, it } from 'node:test';
import { encodeRecordBatch } from '../lib/kafka.mjs';

// ---------------------------------------------------------------------------------------------
// A decoder, from the spec
// ---------------------------------------------------------------------------------------------

class Scan {
  constructor(buffer) {
    this.buffer = buffer;
    this.at = 0;
  }

  int8() { const v = this.buffer.readInt8(this.at); this.at += 1; return v; }
  int16() { const v = this.buffer.readInt16BE(this.at); this.at += 2; return v; }
  int32() { const v = this.buffer.readInt32BE(this.at); this.at += 4; return v; }
  uint32() { const v = this.buffer.readUInt32BE(this.at); this.at += 4; return v; }
  int64() { const v = this.buffer.readBigInt64BE(this.at); this.at += 8; return v; }

  /** Zigzag varint: seven bits a byte, low bit of the assembled number carrying the sign. */
  varint() {
    let shift = 0;
    let raw = 0;
    for (;;) {
      const byte = this.buffer[this.at++];
      raw |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) break;
      shift += 7;
    }
    return (raw >>> 1) ^ -(raw & 1);
  }

  bytes(length) { const v = this.buffer.subarray(this.at, this.at + length); this.at += length; return v; }

  /** A nullable byte field: a zigzag length, then that many bytes - or -1, meaning absent. */
  nullable() {
    const length = this.varint();
    return length < 0 ? null : this.bytes(length);
  }
}

function decodeBatch(buffer) {
  const scan = new Scan(buffer);
  const batch = {
    baseOffset: scan.int64(),
    batchLength: scan.int32(),
    partitionLeaderEpoch: scan.int32(),
    magic: scan.int8(),
    crc: scan.uint32(),
    attributes: scan.int16(),
    lastOffsetDelta: scan.int32(),
    firstTimestamp: scan.int64(),
    maxTimestamp: scan.int64(),
    producerId: scan.int64(),
    producerEpoch: scan.int16(),
    baseSequence: scan.int32(),
  };
  const count = scan.int32();
  batch.records = Array.from({ length: count }, () => {
    const length = scan.varint();
    const ends = scan.at + length;
    const record = {
      attributes: scan.int8(),
      timestampDelta: scan.varint(),
      offsetDelta: scan.varint(),
      key: scan.nullable(),
      value: scan.nullable(),
      headers: Array.from({ length: scan.varint() }, () => ({
        // A header key is a plain length-prefixed string; only its value is nullable.
        key: scan.bytes(scan.varint()).toString('utf8'),
        value: scan.nullable(),
      })),
    };
    strictEqual(scan.at, ends, 'a record read past or short of its own declared length');
    return record;
  });
  batch.consumed = scan.at;
  return batch;
}

const text = (bytes) => (bytes === null ? null : bytes.toString('utf8'));

// ---------------------------------------------------------------------------------------------

describe('encodeRecordBatch', () => {
  it('carries a key, a value and headers, which it silently did not before', () => {
    const batch = decodeBatch(
      encodeRecordBatch([
        { key: Buffer.from('CUST-1'), value: Buffer.from('{"a":1}'), headers: { traceId: 'abc', __TypeId__: 'com.bank.Op' } },
      ]),
    );

    strictEqual(batch.records.length, 1);
    const [record] = batch.records;
    strictEqual(text(record.key), 'CUST-1');
    strictEqual(text(record.value), '{"a":1}');
    deepStrictEqual(
      record.headers.map((header) => [header.key, text(header.value)]),
      [['traceId', 'abc'], ['__TypeId__', 'com.bank.Op']],
    );
  });

  it('keeps a null value a null value, because a tombstone is not an empty message', () => {
    const [record] = decodeBatch(encodeRecordBatch([{ key: Buffer.from('CUST-1'), value: null }])).records;
    strictEqual(record.value, null);
    strictEqual(text(record.key), 'CUST-1');
  });

  it('keeps a null key a null key, which is a topic unkeyed', () => {
    const [record] = decodeBatch(encodeRecordBatch([{ key: null, value: Buffer.from('x') }])).records;
    strictEqual(record.key, null);
  });

  it('keeps a null header value, which is different from an empty one', () => {
    const [record] = decodeBatch(encodeRecordBatch([{ key: null, value: null, headers: { present: null, empty: '' } }])).records;
    deepStrictEqual(record.headers, [
      { key: 'present', value: null },
      { key: 'empty', value: Buffer.alloc(0) },
    ]);
  });

  it('carries bytes that are not text, which is the whole point of the slice', () => {
    // A value that is invalid UTF-8 in three separate ways. Through the old `Buffer.from(value,
    // 'utf8')` on a string this came out as replacement characters and a different length.
    const raw = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x25, 0x50, 0x44, 0x46]);
    const [record] = decodeBatch(encodeRecordBatch([{ key: null, value: raw }])).records;
    deepStrictEqual(record.value, raw);
  });

  it('accepts strings and nulls as well as buffers, since callers pass all three', () => {
    const [record] = decodeBatch(encodeRecordBatch([{ key: 'CUST-1', value: 'plain' }])).records;
    strictEqual(text(record.key), 'CUST-1');
    strictEqual(text(record.value), 'plain');
  });

  it('numbers several records in order and says so in the batch header', () => {
    const batch = decodeBatch(
      encodeRecordBatch([
        { key: null, value: Buffer.from('one') },
        { key: null, value: Buffer.from('two') },
        { key: null, value: Buffer.from('three') },
      ]),
    );
    deepStrictEqual(batch.records.map((record) => record.offsetDelta), [0, 1, 2]);
    strictEqual(batch.lastOffsetDelta, 2);
  });

  it('declares a batchLength that matches the bytes that follow it', () => {
    // The field covers everything after itself. An encoder that counted the wrong fields into it is
    // the classic way to produce a batch the broker rejects with nothing useful to say.
    const bytes = encodeRecordBatch([{ key: Buffer.from('k'), value: Buffer.from('v'), headers: { h: '1' } }]);
    const batch = decodeBatch(bytes);
    strictEqual(batch.batchLength, bytes.length - 12, 'batchLength should cover everything after baseOffset and itself');
    strictEqual(batch.consumed, bytes.length, 'the batch should have no bytes left over');
    strictEqual(batch.magic, 2);
    strictEqual(batch.producerId, -1n);
  });
});

describe('the header block, byte for byte', () => {
  // Worked out by hand rather than round-tripped, so the encoder and the decoder above cannot agree
  // with each other and both be wrong. Zigzag: n -> (n << 1) ^ (n >> 31). So 0 -> 0x00, 1 -> 0x02,
  // -1 -> 0x01, 10 -> 0x14.
  const recordBytesOf = (batch) => {
    const scan = new Scan(batch);
    scan.at = 61; // the fixed batch header, up to and including the int32 record count
    const length = scan.varint();
    return { length, body: scan.bytes(length) };
  };

  it('is a count, then a plain key and a nullable value', () => {
    const { length, body } = recordBytesOf(encodeRecordBatch([{ key: null, value: null, headers: { a: 'b' } }]));
    strictEqual(length, 10);
    strictEqual(body.toString('hex'), '00' + '00' + '00' + '01' + '01' + '02' + '02' + '61' + '02' + '62');
    //                                  attrs  tsΔ   offΔ  key=-1 val=-1 n=1  len=1 'a'  len=1 'b'
  });

  it('writes -1 for a null header value, the same -1 a null record value gets', () => {
    const { length, body } = recordBytesOf(encodeRecordBatch([{ key: null, value: null, headers: { a: null } }]));
    strictEqual(length, 9);
    strictEqual(body.toString('hex'), '00' + '00' + '00' + '01' + '01' + '02' + '02' + '61' + '01');
  });

  it('writes a zero count when there are no headers, as it always did', () => {
    const { length, body } = recordBytesOf(encodeRecordBatch([{ key: null, value: null }]));
    strictEqual(length, 6);
    strictEqual(body.toString('hex'), '000000010100');
  });
});
