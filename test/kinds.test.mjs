/**
 * The table of kinds, and the four questions the rest of the codebase asks it.
 *
 * It replaced four hand-written lists. The failure that arrangement invited was never loud: a kind
 * added to one list and not another is a wire the server sends down and the designer cannot offer,
 * or a channel whose destination is validated and never rehearsed. Nothing throws — a card just
 * quietly does less than it should. So what is worth checking here is not that the table has the
 * right rows, but that everything derived from it stays derived: the lists, the labels, the word for
 * what a channel lands on, and the spellings normalisation is willing to accept.
 *
 * The last of those is the answer to "why is `kind` lowercase". It is lowercase because it is a
 * discriminator — a `case`, an object key, a value in a committed document. What a person *reads* is
 * `label`, and what a person *writes* is anything the aliases cover.
 */

import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  CHANNEL_KINDS,
  DESTINATION_KINDS,
  KINDS,
  SENDABLE_KINDS,
  TRANSPORT_KINDS,
  blankTransport,
  destinationWord,
  hasDestination,
  kindNamed,
  labelOf,
  normalise,
} from '../lib/config.mjs';

const world = (transports = [], channels = []) => normalise({ version: 1, core: { name: 'x' }, transports, channels, services: [] });

describe('the table', () => {
  it('is what every list is derived from, so none of them can fall behind it', () => {
    deepStrictEqual(TRANSPORT_KINDS, KINDS.map((kind) => kind.value));
    deepStrictEqual(SENDABLE_KINDS, KINDS.filter((kind) => kind.sendable).map((kind) => kind.value));
    deepStrictEqual(DESTINATION_KINDS, KINDS.filter((kind) => kind.destination).map((kind) => kind.value));
  });

  it('offers a channel exactly the wires a transport can be sent down — the same set, not a copy', () => {
    deepStrictEqual(CHANNEL_KINDS, SENDABLE_KINDS);
  });

  it('gives every kind a label that is not just its own spelling', () => {
    // The point of the field. `amqp` is not a capitalisation of RabbitMQ, which is why a rule could
    // never have produced this and a column had to.
    strictEqual(labelOf('amqp'), 'RabbitMQ');
    strictEqual(labelOf('sqs'), 'SQS');
    strictEqual(labelOf('http'), 'HTTP');
    for (const kind of KINDS) ok(kind.label, `${kind.value} has a label`);
  });

  it('falls back to the word itself for a kind this build does not know', () => {
    // A config saying something rather than this table having a gap: the designer shows what the
    // document says instead of an empty chip.
    strictEqual(labelOf('kinesis'), 'kinesis');
    strictEqual(labelOf(undefined), '');
  });

  it('gives every kind blank settings, so a kind switched to in the designer is not empty', () => {
    for (const kind of KINDS) {
      const blank = blankTransport(kind.value, 'k');
      strictEqual(blank.kind, kind.value);
    }
  });
});

describe('what a channel lands on', () => {
  it('is a topic or a queue, and which one is not a question about Kafka', () => {
    // This was `kind === 'kafka' ? 'topic' : 'queue'` in three places — true while Kafka was the
    // only topic, and wrong the hour SNS arrived.
    strictEqual(destinationWord('kafka'), 'topic');
    strictEqual(destinationWord('sns'), 'topic');
    strictEqual(destinationWord('amqp'), 'queue');
    strictEqual(destinationWord('sqs'), 'queue');
  });

  it('is nothing at all for a wire whose channel names its own URL', () => {
    strictEqual(destinationWord('http'), null);
    strictEqual(hasDestination({ kind: 'http' }), false);
    strictEqual(hasDestination({ kind: 'sns' }), true);
    strictEqual(hasDestination(undefined), false);
  });

  it('is nothing for an address, which nothing publishes down', () => {
    for (const kind of ['database', 's3', 'registry']) {
      strictEqual(destinationWord(kind), null, kind);
      strictEqual(SENDABLE_KINDS.includes(kind), false, kind);
    }
  });
});

describe('how a kind may be spelled', () => {
  it('takes the label back, so what the designer showed is what a hand-edited file may say', () => {
    strictEqual(kindNamed('SQS')?.value, 'sqs');
    strictEqual(kindNamed('RabbitMQ')?.value, 'amqp');
    strictEqual(kindNamed('Kafka')?.value, 'kafka');
    strictEqual(kindNamed('Database')?.value, 'database');
  });

  it('knows nothing is not something, so a typo still falls back rather than resolving', () => {
    strictEqual(kindNamed('sqz'), null);
    strictEqual(kindNamed(''), null);
    strictEqual(kindNamed(undefined), null);
  });

  it('writes the canonical spelling back out, so the document never carries two of them', () => {
    strictEqual(world([{ key: 'a', kind: 'SQS' }]).transports[0].kind, 'sqs');
    strictEqual(world([{ key: 'a', kind: 'RabbitMQ' }]).transports[0].kind, 'amqp');
    strictEqual(world([], [{ key: 'c', name: 'C', kind: 'SNS', destination: { target: 't' } }]).channels[0].kind, 'sns');
  });

  it('still turns the old postgres spelling into a database that names its engine', () => {
    // The one alias that carries a field with it, which is why it is not just a row in the map.
    const transport = world([{ key: 'db', kind: 'postgres' }]).transports[0];
    strictEqual(transport.kind, 'database');
    strictEqual(transport.engine, 'postgres');
  });

  it('falls back to http for a kind nobody can resolve, rather than keeping a word nothing handles', () => {
    strictEqual(world([{ key: 'a', kind: 'kinesis' }]).transports[0].kind, 'http');
    strictEqual(world([], [{ key: 'c', name: 'C', kind: 'kinesis' }]).channels[0].kind, 'http');
  });

  it('leaves the ad-hoc card alone, which is normalised for and never offered', () => {
    strictEqual(world([], [{ key: 'c', name: 'C', kind: 'custom' }]).channels[0].kind, 'custom');
    strictEqual(CHANNEL_KINDS.includes('custom'), false);
  });
});
