/**
 * What the request log is allowed to keep.
 *
 * This matters more than it looks, and the reason is proxy mode. In mock mode every body in the log
 * was invented by this server; in proxy mode every body is a real system's real answer, held in an
 * in-memory ring buffer that `GET /__admin/requests` serves unauthenticated and the console renders
 * on screen. The tests below are the ones that would let a credential through.
 *
 * The second half is about size, which is the less obvious half of the same problem: the buffer
 * holds `server.requestLogLimit` bodies at once, and a real system that answers with megabytes turns
 * a log window into a memory limit.
 */

import { deepStrictEqual, match, ok, strictEqual } from 'node:assert/strict';
import { describe, it } from 'node:test';

const { DEFAULT_MAX_BYTES, HIDDEN, forLog } = await import('../lib/redact.mjs');

describe('secrets never reach a row', () => {
  it('takes out the values whose names say what they are', () => {
    deepStrictEqual(forLog({ user: 'ada', password: 'hunter2', apiKey: 'sk-live-1', accessToken: 'ey.J' }), {
      user: 'ada',
      password: HIDDEN,
      apiKey: HIDDEN,
      accessToken: HIDDEN,
    });
  });

  it('matches however the name was spelled', () => {
    // One entry in the list has to cover `clientSecret`, `secret` and `secretAccessKey`, because the
    // alternative is a list that is always one naming convention behind the services it sees.
    const out = forLog({ clientSecret: 'a', SECRET: 'b', secretAccessKey: 'c', api_key: 'd', 'X-Api-Key': 'e' });
    deepStrictEqual(Object.values(out), [HIDDEN, HIDDEN, HIDDEN, HIDDEN, HIDDEN]);
  });

  it('reaches them wherever they are nested', () => {
    const out = forLog({ order: { id: 7, payer: { card: { cardNumber: '4111111111111111', last4: '1111' } } } });
    strictEqual(out.order.payer.card.cardNumber, HIDDEN);
    strictEqual(out.order.payer.card.last4, '1111');
    strictEqual(out.order.id, 7);
  });

  it('walks arrays, because a list of credentials is still a list of credentials', () => {
    const out = forLog({ users: [{ name: 'ada', token: 't1' }, { name: 'bob', token: 't2' }] });
    deepStrictEqual(out.users.map((user) => user.token), [HIDDEN, HIDDEN]);
    deepStrictEqual(out.users.map((user) => user.name), ['ada', 'bob']);
  });

  it('leaves the body it was given alone', () => {
    // The row is a copy. Scrubbing in place would take the password out of the object the *request*
    // is still being answered from, which is a redaction that changes the answer.
    const body = { password: 'hunter2' };
    forLog(body);
    strictEqual(body.password, 'hunter2');
  });

  it('says a value was hidden rather than that it was empty', () => {
    // A blank would be indistinguishable from a field the caller genuinely sent empty, and a reader
    // debugging an auth failure needs to know which of those they are looking at.
    strictEqual(forLog({ token: '' }).token, HIDDEN);
  });
});

describe('bytes, which is what proxy mode mostly carries', () => {
  it('describes what it cannot usefully show', () => {
    const pdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0xff, 0xfe]);
    deepStrictEqual(forLog(pdf, { contentType: 'application/pdf' }), { bytes: 6, contentType: 'application/pdf' });
  });

  it('decodes and parses the ones a person would want to read', () => {
    const body = Buffer.from('{"legalEntity":"REAL-LTD","accessToken":"sk-live-1"}');
    deepStrictEqual(forLog(body, { contentType: 'application/json' }), { legalEntity: 'REAL-LTD', accessToken: HIDDEN });
  });

  it('reads the shapes a real system actually answers errors in', () => {
    // `application/problem+json` is what a Spring service rejects a call with, and it is exactly the
    // body somebody is squinting at when they want to know why.
    const body = Buffer.from('{"title":"Insufficient funds","status":409}');
    strictEqual(forLog(body, { contentType: 'application/problem+json' }).title, 'Insufficient funds');
  });

  it('keeps text that is not a document as text', () => {
    strictEqual(forLog(Buffer.from('ACCOUNT_CLOSED'), { contentType: 'text/plain' }), 'ACCOUNT_CLOSED');
  });

  it('treats an unlabelled body as bytes rather than guessing', () => {
    deepStrictEqual(forLog(Buffer.from('anything'), {}), { bytes: 8, contentType: 'application/octet-stream' });
  });

  it('has nothing to say about an empty body', () => {
    strictEqual(forLog(Buffer.alloc(0), { contentType: 'application/json' }), null);
    strictEqual(forLog(null), null);
    strictEqual(forLog(undefined), null);
  });
});

describe('size, which is the other way a log becomes a problem', () => {
  it('previews a large body instead of holding it', () => {
    const big = Buffer.from(JSON.stringify({ note: 'x'.repeat(DEFAULT_MAX_BYTES * 2) }));
    const out = forLog(big, { contentType: 'application/json' });
    strictEqual(out.truncated, true);
    strictEqual(out.bytes, big.length);
    ok(out.preview.length < big.length);
  });

  it('truncates a large document that arrived already parsed', () => {
    const out = forLog({ rows: Array.from({ length: 4000 }, (_, i) => ({ i, name: `row-${i}` })) });
    strictEqual(out.truncated, true);
    ok(out.bytes > DEFAULT_MAX_BYTES);
  });

  it('marks a truncated string so a short row is never read as the whole answer', () => {
    const out = forLog('y'.repeat(DEFAULT_MAX_BYTES + 500));
    match(out, /more characters\]$/);
  });

  it('leaves a body that fits exactly as it was', () => {
    const small = { balance: '12.50', currency: 'EUR' };
    deepStrictEqual(forLog(small), small);
  });

  it('scrubs before it measures, so a truncated row is still redacted', () => {
    // The order matters and it is easy to get backwards: truncating first would leave a preview
    // whose first 8 KB happens to contain the token.
    const out = forLog({ token: 'sk-live-1', filler: 'z'.repeat(DEFAULT_MAX_BYTES * 2) });
    ok(!JSON.stringify(out).includes('sk-live-1'));
  });
});
