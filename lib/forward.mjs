/**
 * The other half of proxy mode: the call this server makes on the real system, on behalf of the app.
 *
 * In `mock` mode a matched endpoint is answered from the world — rules, state, collections. In
 * `proxy` mode the same match happens and the same service is identified, and then the call goes to
 * that service's `uri` instead. **The match is what names the destination**: an endpoint belongs to
 * exactly one service, and a service carries exactly one real address, so there is nothing to
 * resolve here beyond joining the two.
 *
 * The rule the join follows, and the only one worth remembering:
 *
 *   `uri` is the value the app's base-url property held *before* it was pointed at this server.
 *
 * So a forward is `uri` + the pathname it arrived on + the query string it arrived with, and nothing
 * else. No prefix is stripped, no path is rewritten, no rule is consulted. That holds even when the
 * real system sits behind a gateway path — if the app's property was
 * `https://gateway.internal/accounts`, the whole of that string is the `uri` and the app was already
 * sending paths relative to it, so the concatenation lands where it always did.
 *
 * `fetch` rather than `node:http`, for the same reason lib/channels.mjs uses it: it is in the
 * runtime, it needs no dependency, and the one thing this has to get right — the bytes back,
 * unaltered — it does. What it costs is client certificates, which need an Agent this cannot reach;
 * an environment that requires mTLS to its real systems is not served by this yet, and that is
 * written down rather than discovered.
 */

import { FROM_CHANNEL } from './wiring.mjs';

/**
 * Headers that describe *this* connection rather than the message travelling over it, and so must
 * not be copied onto the next one — RFC 9110 § 7.6.1.
 *
 * `host` and `content-length` are here for a different reason: they are not hop-by-hop, they are
 * simply not ours to set. `fetch` derives both from the URL and the body it is given, and a stale
 * copy of either — the app's `Host: antipode:8090`, or a length measured before anything was decoded
 * — is a header that contradicts the request carrying it.
 */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

/**
 * Response headers this server has to own, whatever the real system said about them.
 *
 * `content-encoding` is the subtle one. The request goes out with `accept-encoding` stripped (see
 * `outbound`), so what comes back is not compressed and a copied `content-encoding: gzip` would be a
 * label on bytes that no longer match it. `content-length` is recomputed by `writeResult` from the
 * buffer it is handed, which is the only number that can be right after decoding. And
 * `content-type` travels on the result's own field instead, because `writeResult` writes that one
 * itself — leaving it here too would put two spellings of the same header in one object and send
 * both.
 */
const NOT_OURS_TO_COPY = new Set(['content-encoding', 'content-length', 'content-type', 'transfer-encoding', 'connection', 'keep-alive']);

/**
 * The request headers to send on, given the ones that arrived.
 *
 * `accept-encoding` is dropped because it is a negotiation the app made with *this* server about
 * this hop, and it is not ours to pass on. Dropping it does not decide what comes back: `fetch`
 * sets its own `gzip, deflate` regardless, and undici transparently decompresses whatever it asked
 * for. That is the useful outcome — every response body reaches the log, the console and anything
 * that later wants to freeze one into a configured endpoint as text a person can read — but it is
 * worth being exact about where it comes from, because it is also why `content-encoding` must not
 * be copied back and why `content-length` has to be measured again: both describe the compressed
 * bytes, and by the time this function returns those bytes no longer exist.
 */
function outbound(headers, { clientIp, host, proto }) {
  const sent = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    // `FROM_CHANNEL` is a note one half of this server left for the other — that this call came
    // straight off a channel rather than out of the app — and it has been read by the time the
    // forward is built. Passing it on would put an Antipode-shaped header on a real system's real
    // request, which is the one thing a proxy in the path must not do.
    if (HOP_BY_HOP.has(lower) || lower === 'accept-encoding' || lower === FROM_CHANNEL) continue;
    // `undefined` for a header Node did not receive, and an array for one that arrived more than
    // once — joined the way the wire would have carried it.
    if (value === undefined) continue;
    sent[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  // Said the way every proxy says it, so the real system can still see who it is answering. Appended
  // rather than replaced: this may not be the first hop.
  const forwardedFor = headers['x-forwarded-for'];
  sent['X-Forwarded-For'] = forwardedFor ? `${forwardedFor}, ${clientIp}` : clientIp;
  sent['X-Forwarded-Host'] = headers['x-forwarded-host'] ?? host;
  sent['X-Forwarded-Proto'] = headers['x-forwarded-proto'] ?? proto;
  return sent;
}

/**
 * The response headers worth passing back — everything the real system said except the framing,
 * which is now `writeResult`'s business.
 *
 * `set-cookie` is pulled out separately and it is not a nicety. It is the one header that may
 * legitimately appear more than once, and `Headers.forEach` folds repeats into a single
 * comma-joined string — which for cookies is not a lossy representation of two headers, it is one
 * malformed one, because a cookie's own attributes are comma-tolerant. `getSetCookie` is the
 * accessor that keeps them apart, and Node's `writeHead` takes the array and writes one line each.
 */
function inbound(headers) {
  const back = {};
  headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (NOT_OURS_TO_COPY.has(lower) || lower === 'set-cookie') return;
    back[name] = value;
  });
  const cookies = headers.getSetCookie?.() ?? [];
  if (cookies.length) back['set-cookie'] = cookies;
  return back;
}

/**
 * Call the real system and hand back what it said.
 *
 * The result is the shape every handler in this server returns, so the router writes it out exactly
 * as it writes an answered one — with `raw` set, because these bytes were composed somewhere else
 * and re-serialising them here would quietly restyle the very answer being inspected. `upstream`
 * rides along for the request log: which system, and how much of the total was spent out there
 * rather than in here.
 *
 * A real system that does not answer is a 502 from *this* server rather than a thrown request, and
 * it says which address failed. The alternative — letting it reach the catch-all in server.mjs — is
 * a 500 that reads like a bug in the mock, which is the one thing it is not.
 */
export async function forward(service, ctx, { timeoutMs = 30000 } = {}) {
  const base = service.uri;
  if (!base) {
    return {
      status: 502,
      body: `Proxy mode is on and '${service.key}' has no uri — set one on the service, or run in mock mode.`,
      contentType: 'text/plain',
      upstream: { url: null, tookMs: 0, error: 'no-uri' },
    };
  }

  const target = `${base}${ctx.pathname}${ctx.search ?? ''}`;
  const started = Date.now();
  try {
    const response = await fetch(target, {
      method: ctx.method,
      headers: outbound(ctx.headers, ctx.origin),
      // GET and HEAD may not carry one, and an empty buffer is not the same as no body: `fetch`
      // rejects the first and sends a `content-length: 0` for the second.
      body: ctx.raw && ctx.raw.length ? ctx.raw : undefined,
      // A redirect is an answer, not a detour. Following it here would hide it from the app that
      // asked — and from the log — and would resolve it against the *real* system's origin, which is
      // not where the app thinks it is talking.
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = Buffer.from(await response.arrayBuffer());
    return {
      status: response.status,
      body,
      // Whole, charset and all. The body comes back as a Buffer, and `writeResult` writes a
      // Buffer's content-type verbatim rather than appending a charset of its own — so a real
      // system answering `text/html; charset=iso-8859-1` is quoted rather than relabelled.
      contentType: response.headers.get('content-type') ?? 'application/octet-stream',
      headers: inbound(response.headers),
      raw: true,
      upstream: { url: target, tookMs: Date.now() - started, error: null },
    };
  } catch (e) {
    const why = e.name === 'TimeoutError' ? `did not answer within ${timeoutMs}ms` : (e.cause?.code ?? e.message);
    return {
      status: 502,
      body: `${ctx.method} ${target} failed: ${why}`,
      contentType: 'text/plain',
      upstream: { url: target, tookMs: Date.now() - started, error: why },
    };
  }
}
