/**
 * Proxy mode: the request that goes out, and the answer that comes back.
 *
 * Everything here is about *fidelity*, because that is the whole promise of the mode. A stand-in
 * that invents an answer is allowed to be opinionated about shape; a pass-through is not. So these
 * are the places where a proxy quietly changes what it carries and nobody notices for a week: a
 * header that belonged to this hop travelling on to the next one, two `Set-Cookie` lines folded
 * into one malformed string, a charset dropped from a content type, a length describing bytes that
 * were decompressed on the way through.
 *
 * `fetch` is stubbed rather than a server being stood up, the way lib/sqs.mjs is tested — what these
 * assert is the request this module *composes*, and a real socket in between only adds ways for the
 * test to be flaky.
 */

import { deepStrictEqual, match, ok, strictEqual } from 'node:assert/strict';
import { describe, it } from 'node:test';

const { forward } = await import('../lib/forward.mjs');

/** A request as the router hands it over — see the `ctx` built in server.mjs. */
const ctx = (over = {}) => ({
  method: 'GET',
  pathname: '/api/payments',
  search: '',
  headers: {},
  raw: Buffer.alloc(0),
  origin: { clientIp: '10.0.0.9', host: 'antipode:8090', proto: 'http' },
  ...over,
});

/** Stand in for the real system, capture what it was asked, and always put `fetch` back. */
async function against(response, run) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    if (response instanceof Error) throw response;
    return response();
  };
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = real;
  }
}

const answering = (body, headers = {}, status = 200) => () => new Response(body, { status, headers });

describe('where the call goes', () => {
  it('joins the uri to the path and query exactly as they arrived', async () => {
    const { calls } = await against(answering('{}', { 'content-type': 'application/json' }), () =>
      forward({ key: 'ledger', uri: 'https://ledger.real.internal' }, ctx({ pathname: '/api/payments', search: '?page=2&q=a b' })));
    strictEqual(calls[0].url, 'https://ledger.real.internal/api/payments?page=2&q=a b');
  });

  it('keeps a base path in the uri, because that is what the app was calling before', async () => {
    // The rule this module lives by: `uri` is the app's old base-url, whatever was in it. A real
    // system behind a gateway prefix is the case that proves the concatenation needs no cleverness.
    const { calls } = await against(answering('{}'), () =>
      forward({ key: 'ledger', uri: 'https://gateway.internal/ledger-service' }, ctx({ pathname: '/api/payments' })));
    strictEqual(calls[0].url, 'https://gateway.internal/ledger-service/api/payments');
  });

  it('answers 502 without dialling anything when the service has no uri', async () => {
    const { result, calls } = await against(answering('{}'), () => forward({ key: 'ledger', uri: '' }, ctx()));
    strictEqual(result.status, 502);
    strictEqual(calls.length, 0);
    match(result.body, /'ledger' has no uri/);
  });

  it('answers 502 naming the address when the real system does not answer', async () => {
    const { result } = await against(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }), () =>
      forward({ key: 'ledger', uri: 'https://ledger.real.internal' }, ctx()));
    strictEqual(result.status, 502);
    match(result.body, /ledger\.real\.internal\/api\/payments failed: ECONNREFUSED/);
  });
});

describe('what the real system is sent', () => {
  const sending = (headers, over = {}) =>
    against(answering('{}'), () => forward({ key: 'ledger', uri: 'https://ledger.real.internal' }, ctx({ headers, ...over })));

  it('does not pass on the headers that described this hop', async () => {
    const { calls } = await sending({
      connection: 'keep-alive',
      'keep-alive': 'timeout=5',
      'transfer-encoding': 'chunked',
      upgrade: 'websocket',
      te: 'trailers',
      trailer: 'Expires',
      'proxy-authorization': 'Basic zzz',
      host: 'antipode:8090',
      'content-length': '17',
      accept: 'application/json',
    });
    const sent = Object.keys(calls[0].init.headers).map((name) => name.toLowerCase());
    for (const gone of ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'host', 'content-length']) {
      ok(!sent.includes(gone), `${gone} should not travel to the next hop`);
    }
    strictEqual(calls[0].init.headers.accept, 'application/json');
  });

  it('carries the headers the call is actually about', async () => {
    // Authorization is the one that matters: a real system will reject the call without it, and a
    // proxy that helpfully strips credentials is a proxy nobody can use.
    const { calls } = await sending({ authorization: 'Bearer abc', 'idempotency-key': 'k-1' });
    strictEqual(calls[0].init.headers.authorization, 'Bearer abc');
    strictEqual(calls[0].init.headers['idempotency-key'], 'k-1');
  });

  it('appends to x-forwarded-for rather than claiming to be the first hop', async () => {
    const { calls } = await sending({ 'x-forwarded-for': '203.0.113.7' });
    strictEqual(calls[0].init.headers['X-Forwarded-For'], '203.0.113.7, 10.0.0.9');
  });

  it('names itself as the hop when nothing came before it', async () => {
    const { calls } = await sending({});
    strictEqual(calls[0].init.headers['X-Forwarded-For'], '10.0.0.9');
    strictEqual(calls[0].init.headers['X-Forwarded-Host'], 'antipode:8090');
    strictEqual(calls[0].init.headers['X-Forwarded-Proto'], 'http');
  });

  it('does not pass on the encoding the app negotiated with this server', async () => {
    const { calls } = await sending({ 'accept-encoding': 'br' });
    ok(!Object.keys(calls[0].init.headers).some((name) => name.toLowerCase() === 'accept-encoding'));
  });

  it('sends no body at all for a call that arrived without one', async () => {
    // An empty buffer is not the same as no body: one is a GET, the other is a GET with
    // `content-length: 0` on it, and some real systems mind the difference.
    const { calls } = await sending({});
    strictEqual(calls[0].init.body, undefined);
  });

  it('sends the bytes that arrived, not a re-encoding of them', async () => {
    const raw = Buffer.from([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d]);
    const { calls } = await against(answering('{}'), () =>
      forward({ key: 'ledger', uri: 'https://ledger.real.internal' }, ctx({ method: 'POST', raw })));
    ok(Buffer.isBuffer(calls[0].init.body));
    deepStrictEqual([...calls[0].init.body], [...raw]);
  });

  it('does not follow a redirect on the app\'s behalf', async () => {
    // A 302 is an answer the app asked for. Following it here would resolve it against the real
    // system's origin, which is not where the app thinks it is talking.
    const { calls } = await sending({});
    strictEqual(calls[0].init.redirect, 'manual');
  });
});

describe('what comes back', () => {
  const answered = (body, headers, status = 200) =>
    against(answering(body, headers, status), () => forward({ key: 'ledger', uri: 'https://ledger.real.internal' }, ctx()));

  it('keeps the status the real system chose, including a redirect', async () => {
    const { result } = await answered('', { location: 'https://ledger.real.internal/elsewhere' }, 302);
    strictEqual(result.status, 302);
    strictEqual(result.headers.location, 'https://ledger.real.internal/elsewhere');
  });

  it('keeps the whole content type, charset and all', async () => {
    const { result } = await answered('<p>hi</p>', { 'content-type': 'text/html; charset=iso-8859-1' });
    strictEqual(result.contentType, 'text/html; charset=iso-8859-1');
  });

  it('hands the body back as bytes, marked as somebody else\'s', async () => {
    const { result } = await answered('{"balance":"12.50"}', { 'content-type': 'application/json' });
    ok(Buffer.isBuffer(result.body));
    // `raw` is what stops `writeResult` re-serialising it — 12.50 coming back as 12.5 would be this
    // server restyling the very answer somebody is inspecting.
    strictEqual(result.raw, true);
    strictEqual(result.body.toString(), '{"balance":"12.50"}');
  });

  it('does not copy back the headers that describe bytes it has already decoded', async () => {
    const { result } = await answered('{}', {
      'content-type': 'application/json',
      'content-encoding': 'gzip',
      'content-length': '999',
      'transfer-encoding': 'chunked',
      connection: 'close',
    });
    const back = Object.keys(result.headers).map((name) => name.toLowerCase());
    for (const gone of ['content-encoding', 'content-length', 'content-type', 'transfer-encoding', 'connection']) {
      ok(!back.includes(gone), `${gone} is this server's to decide, not the real system's to dictate`);
    }
  });

  it('keeps two cookies as two cookies', async () => {
    // The failure this guards is specific: `Headers.forEach` folds repeats into one comma-joined
    // string, and a cookie's own attributes are comma-tolerant — so the fold is not lossy, it is
    // malformed, and the app silently gets one broken cookie instead of two good ones.
    const headers = new Headers();
    headers.append('set-cookie', 'a=1; Path=/; Expires=Wed, 01 Jan 2031 00:00:00 GMT');
    headers.append('set-cookie', 'b=2; Path=/');
    const { result } = await against(() => new Response('{}', { headers }), () =>
      forward({ key: 'ledger', uri: 'https://ledger.real.internal' }, ctx()));
    deepStrictEqual(result.headers['set-cookie'], ['a=1; Path=/; Expires=Wed, 01 Jan 2031 00:00:00 GMT', 'b=2; Path=/']);
  });

  it('says which system answered and how long it spent out there', async () => {
    const { result } = await answered('{}', { 'content-type': 'application/json' });
    strictEqual(result.upstream.url, 'https://ledger.real.internal/api/payments');
    strictEqual(result.upstream.error, null);
    ok(Number.isInteger(result.upstream.tookMs));
  });
});
