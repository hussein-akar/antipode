/**
 * A channel's *steps* go around the app too, and have to say so.
 *
 * test/wiring.test.mjs pins the rule itself — given a URL, whose address is that. This pins the
 * half that has to remember to ask. `sendOne` asks it of the delivery and always has; `runSteps`
 * did not ask it at all, and a step is the one call in a channel most likely to bypass, because
 * the entire purpose of `steps` is to call something *first* and that something is usually one of
 * the systems on the right.
 *
 * What it cost is not cosmetic. `count` in lib/log.mjs excludes a marked row from the core's two
 * numbers, so an unmarked bypassing step credited the app with an outbound call it never made —
 * the same miscount lib/wiring.mjs was written to end, arriving by a door nobody had checked. One
 * `retry` channel, whose step pays and whose delivery retries, moved the core's `OUT` off zero
 * without the app being running at all.
 *
 * `fetch` is stubbed rather than a server stood up: what is being asserted is the request this
 * module *composes*, and the marker is a note between two halves of one process — the wire is not
 * part of the question.
 */

import { ok, strictEqual } from 'node:assert/strict';
import { describe, it } from 'node:test';

import { normalise } from '../lib/config.mjs';
import { deliver } from '../lib/channels.mjs';
import { FROM_CHANNEL } from '../lib/wiring.mjs';

const world = (channel) =>
  normalise({
    version: 1,
    server: { port: 8090 },
    core: { key: 'core', name: 'Your service', baseUrl: 'http://app:8080' },
    services: [
      {
        key: 'ledger',
        name: 'Ledger',
        uri: 'http://ledger.internal:8085',
        endpoints: [
          { method: 'GET', path: '/api/accounts/{accountId}' },
          { method: 'POST', path: '/api/payments' },
        ],
      },
    ],
    channels: [channel],
  });

/** Send one delivery of `channel`, and hand back every request that left, in order. */
async function sending(channel) {
  const config = world(channel);
  const real = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), headers: init?.headers ?? {}, method: init?.method });
    return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    await deliver(config, config.channels[0], { count: 1 });
    return sent;
  } finally {
    globalThis.fetch = real;
  }
}

/** The marker, however the header was cased on the way out. */
const markerOn = (request) =>
  Object.entries(request.headers).find(([name]) => name.toLowerCase() === FROM_CHANNEL)?.[1] ?? null;

describe('a step that goes around the app', () => {
  it('carries the marker, so the core is not credited with a call it never made', async () => {
    const sent = await sending({
      key: 'retry',
      name: 'Retry under one key',
      kind: 'http',
      request: {
        method: 'POST',
        url: 'http://localhost:8090/api/payments',
        contentType: 'application/json',
        body: { amount: '25.00' },
        steps: [{ as: 'first', method: 'POST', url: 'http://localhost:8090/api/payments', contentType: 'application/json', body: { amount: '25.00' } }],
      },
    });

    strictEqual(sent.length, 2, 'the step, then the delivery');
    strictEqual(markerOn(sent[0]), 'retry', 'the step is the one that used to go unmarked');
    strictEqual(markerOn(sent[1]), 'retry', 'and the delivery, which always did');
  });

  it('names the system by its own address just as readily as by a path this server answers', async () => {
    // Two ways to reach the same system, and the rule has to see both — `uri` is where a forward
    // goes, and a step aimed straight at it bypasses exactly as much as one aimed here does.
    const sent = await sending({
      key: 'direct',
      name: 'Straight at the ledger',
      kind: 'http',
      request: {
        method: 'GET',
        url: 'http://app:8080/api/anything',
        steps: [{ as: 'look', method: 'GET', url: 'http://ledger.internal:8085/api/accounts/acc-1' }],
      },
    });
    strictEqual(markerOn(sent[0]), 'direct');
  });
});

describe('the places it must not fire', () => {
  it('leaves a step aimed at the app unmarked, because that one did go through it', async () => {
    const sent = await sending({
      key: 'normal',
      name: 'An ordinary channel',
      kind: 'http',
      request: {
        method: 'POST',
        url: '{{ core.baseUrl }}/api/intake',
        contentType: 'application/json',
        body: {},
        steps: [{ as: 'slot', method: 'POST', url: '{{ core.baseUrl }}/api/files/upload-url' }],
      },
    });
    strictEqual(markerOn(sent[0]), null, 'the step went to the app');
    strictEqual(markerOn(sent[1]), null, 'and so did the delivery');
  });

  it('sends nothing of ours to a stranger, even one whose path looks familiar', async () => {
    // The marker is a note between two halves of this server. An address the document does not name
    // is nobody's business of ours, and a header invented here would arrive at somebody's real S3.
    const sent = await sending({
      key: 'presigned',
      name: 'Upload to a signed URL',
      kind: 'http',
      request: {
        method: 'POST',
        url: 'http://app:8080/api/intake',
        contentType: 'application/json',
        body: {},
        steps: [{ as: 'put', method: 'PUT', url: 'https://objectstore.example.com/api/payments?signature=abc' }],
      },
    });
    strictEqual(markerOn(sent[0]), null);
  });

  it('leaves a step alone when the system it would name is switched off', async () => {
    // `landingFor` skips a disabled service exactly as it skips a disabled endpoint, so there is
    // nobody to name and the marker says nothing. The delivery did still go around the app — it
    // simply arrives at a path this server no longer mounts, and 404s without leaving a row for any
    // counter to read. See test/wiring.test.mjs for the rule this rests on.
    const config = normalise({
      version: 1,
      server: { port: 8090 },
      core: { key: 'core', name: 'Your service', baseUrl: 'http://app:8080' },
      services: [{ key: 'ledger', name: 'Ledger', enabled: false, uri: 'http://ledger.internal:8085', endpoints: [{ method: 'POST', path: '/api/payments' }] }],
      channels: [
        {
          key: 'ch',
          name: 'A channel',
          kind: 'http',
          request: { method: 'GET', url: 'http://app:8080/api/x', steps: [{ as: 'first', method: 'POST', url: 'http://localhost:8090/api/payments' }] },
        },
      ],
    });
    const real = globalThis.fetch;
    const sent = [];
    globalThis.fetch = async (url, init) => {
      sent.push({ url: String(url), headers: init?.headers ?? {} });
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    };
    try {
      await deliver(config, config.channels[0], { count: 1 });
    } finally {
      globalThis.fetch = real;
    }
    strictEqual(markerOn(sent[0]), null);
  });
});

describe('what the core is credited with', () => {
  /** Deliver one, and hand back the inbound row this run left in the log. */
  async function rowFor(config) {
    const { clear, entries } = await import('../lib/log.mjs');
    clear();
    const real = globalThis.fetch;
    globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    try {
      await deliver(config, config.channels[0], { count: 1 });
    } finally {
      globalThis.fetch = real;
    }
    return entries({ limit: 50 }).find((row) => row.direction === 'in');
  }

  const aimedAt = (url, services) =>
    normalise({
      version: 1,
      server: { port: 8090 },
      core: { key: 'core', name: 'Your service', baseUrl: 'http://app:8080' },
      services,
      channels: [{ key: 'ch', name: 'A channel', kind: 'http', request: { method: 'POST', url, contentType: 'application/json', body: {} } }],
    });

  const ledger = (over = {}) => [{ key: 'ledger', name: 'Ledger', uri: 'http://ledger.internal:8085', endpoints: [{ method: 'POST', path: '/api/payments' }], ...over }];

  it('keeps a delivery that reached it', async () => {
    const row = await rowFor(aimedAt('http://app:8080/api/intake', ledger()));
    strictEqual(row.bypassed, undefined, 'this one really did go to the app');
    strictEqual(row.direct, undefined);
  });

  it('disowns one that landed on a system instead', async () => {
    const row = await rowFor(aimedAt('http://localhost:8090/api/payments', ledger()));
    strictEqual(row.bypassed, true);
    strictEqual(row.direct, 'ledger', 'and says which, because a reader of the log wants the name');
  });

  it('disowns one aimed at a system that is switched off, which has no name to give', async () => {
    // The case that started this. `landingFor` will not name a disabled service, so the old code —
    // which read the name and nothing else — counted a 404 in here as a delivery into the app.
    const row = await rowFor(aimedAt('http://localhost:8090/api/payments', ledger({ enabled: false })));
    strictEqual(row.bypassed, true);
    strictEqual(row.direct, undefined);
  });

  it('disowns one aimed at a stranger, which never had a name to give', async () => {
    // Older than the disabled case and wrong for the same reason: not the app is not the app,
    // whether or not this document happens to have a card for where it went.
    const row = await rowFor(aimedAt('https://somewhere.example.com/api/payments', ledger()));
    strictEqual(row.bypassed, true);
    strictEqual(row.direct, undefined);
  });
});

describe('what the marker is for', () => {
  it('is the header lib/log.mjs keys the core’s counters off', () => {
    // Stated here because the connection is the whole point and it lives in three files: the sender
    // sets it, the router reads it onto the row, and `count` excludes a row that has it. A rename in
    // any one of them is a silent return of the miscount.
    strictEqual(FROM_CHANNEL, 'x-antipode-channel');
    ok(FROM_CHANNEL === FROM_CHANNEL.toLowerCase(), 'Node lowercases what arrives, so the constant must already be');
  });
});
