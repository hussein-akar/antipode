/**
 * Request/response plumbing. Node's built-in http only — no framework, see README.md.
 *
 * This module is **imported by behaviour packs**, which live in other repositories and are mounted
 * into `behaviors/` — `../../../lib/http.mjs` from a pack's own service module. What it exports is
 * therefore a published surface, not an internal one: nothing here is unused merely because this
 * repository has stopped calling it, and a grep that only sees this checkout will say otherwise.
 */

import { createHash, randomUUID } from 'node:crypto';
import { encodeJson } from './money.mjs';

/**
 * The bytes of a request, unread.
 *
 * `readBody` decodes UTF-8 and parses JSON, which is what every route here wants and the one thing
 * an upload cannot survive: a PDF read as text loses every byte over 0x7F. One caller —
 * `PUT /__admin/assets/<name>`, see lib/assets.mjs — and it is spelled separately rather than
 * guessed from a content type, because guessing would put a second meaning on every request body in
 * this server to serve one route.
 */
export async function readBytes(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/**
 * Those bytes as a document, if they are one.
 *
 * Split out of `readBody` because the router now needs *both* halves of what that function used to
 * do in one step: the bytes, so a call in proxy mode can be sent on to the real system exactly as it
 * arrived, and the parsed document, so a rule's `when` can still read `body.amount`. Reading the
 * request twice is not an option — a stream is consumed once — so it is read once, kept, and parsed
 * from what was kept.
 */
export function parseBody(buffer) {
  if (!buffer || buffer.length === 0) return null;
  const text = buffer.toString('utf8');
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { __unparseable: text };
  }
}

export async function readBody(req) {
  return parseBody(await readBytes(req));
}

/**
 * Where this server answers, as a URL it can dial itself.
 *
 * Loopback, and that is the point rather than a shortcut. The only caller is this process making a
 * request of *itself* — a channel aimed at one of the systems on the right instead of at the app —
 * and `localhost` is that address from inside a container exactly as it is on a laptop. Writing the
 * address the outside world reaches this server by (`host.docker.internal`, a compose alias, a
 * published port) would send the call out of the process and back in through the front door, which
 * works until somebody stops publishing the port and is a detour even while it works.
 *
 * The port is the one actually **bound**, not the one the document asked for: `ANTIPODE_PORT` wins
 * over `server.port`, and a self-call aimed at a port nobody is listening on is the precise bug this
 * exists to remove. `server.mjs` says so at every bind, including a rebind onto a new port. Before
 * the first one — a pack loaded standalone, a test — the document's own answer is the best available,
 * and it is what this used to have to guess.
 */
let boundPort = null;

export const setBoundPort = (port) => void (boundPort = Number(port) || null);

/** The port this server is actually on: bound if it has bound, else what the document asked for. */
export const selfPort = (config) => boundPort ?? (Number(config?.server?.port) || 8090);

export const selfBaseUrl = (config) => `http://localhost:${selfPort(config)}`;

/** A handler result: JSON body, decimal markers unquoted (see money.decimal). */
export const json = (status, body) => ({ status, body, contentType: 'application/json' });

/** A handler result: plain text. Used for business rejections — an app that stores the raw response
 *  body as the rejection reason on a durable, audited domain event reads a sentence far better there
 *  than a JSON envelope. */
export const text = (status, body) => ({ status, body, contentType: 'text/plain' });

/** A handler result: an HTML page (the admin console, and nothing else). */
export const html = (status, body) => ({ status, body, contentType: 'text/html' });

/** A handler result with no body (202/204). */
export const empty = (status) => ({ status, body: null });

/**
 * A handler result this server did not compose: another server's status, bytes and content type,
 * forwarded as they came.
 *
 * The one caller is the proxied custom call (`POST /__admin/call`), and byte fidelity is the point
 * of it — re-serialising the app's JSON would quietly restyle the answer being inspected, and
 * `12.50` would come back `12.5`.
 */
export const passthrough = (status, body, contentType) => ({ status, body, contentType, raw: true });

/** A handler result that is bytes rather than text: a file out of `config/assets/`, served for the
 *  designer to preview and for anyone who wants to see what a delivery would carry. `writeResult`
 *  writes a Buffer body as it stands — stringifying one is how a PDF becomes question marks. */
export const bytes = (status, buffer, contentType) => ({ status, body: buffer, contentType, raw: true });

/**
 * `cors` is the CORS headers the answer carries: open by default, because the mock routes are what a
 * frontend in the browser calls cross-origin, and narrower for the operator's routes, where
 * lib/guard.mjs decides who may read the answer. A parameter rather than a lookup here so that a
 * behaviour pack calling this the way it always has gets the answer it always got.
 */
export function writeResult(res, result, cors = corsHeaders()) {
  const { status, body, contentType, headers } = result;
  // What the answer said about itself, under what this server has to say about framing it.
  //
  // These used to be dropped on the floor. `compose` in lib/engine.mjs has always rendered an
  // endpoint's `respond.headers` and handed them over on the result, and nothing here ever read
  // them — so a configured `Location` or `ETag` was computed on every call and went nowhere. Proxy
  // mode needs the same channel for a real system's headers, so the fix and the feature are one
  // line, and the fix is the older of the two.
  const declared = headers ?? {};
  if (body === null || body === undefined) {
    res.writeHead(status, { ...declared, ...cors });
    res.end();
    return '';
  }
  // `raw` is a body from somewhere else, written out as it arrived — see passthrough().
  const payload = Buffer.isBuffer(body) ? body : contentType === 'application/json' && !result.raw ? encodeJson(body) : String(body);
  res.writeHead(status, {
    ...declared,
    // A charset on `application/pdf` is a lie about bytes that have no encoding, so bytes are
    // served as the type they are and nothing else — see bytes(). A forwarded answer arrives as a
    // Buffer for exactly that reason, and carries the real system's whole content-type, charset
    // included, rather than a re-derived one.
    'Content-Type': Buffer.isBuffer(body) ? contentType : `${contentType}; charset=utf-8`,
    // Measured here and never copied. A forwarded response was decoded on the way in, so whatever
    // length the real system declared describes bytes that no longer exist.
    'Content-Length': Buffer.byteLength(payload),
    ...cors,
  });
  res.end(payload);
  // What the log records. Bytes are not a response anybody reads back in the request log, and a
  // 2 MB file turned into a string to be truncated there is 2 MB spent on nothing.
  return Buffer.isBuffer(payload) ? '' : payload;
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
  };
}

/**
 * A UUID derived from its inputs rather than random: the same customer always gets the same account
 * ids, across restarts and resets. Auto-provisioned data is only useful if it is stable — an id that
 * changed per call would leave the app holding references to accounts that no longer exist.
 */
export function derivedUuid(...parts) {
  const digest = createHash('sha1').update(parts.join('|')).digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50; // version 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

/** External-reference style, for the systems that mint one: PREFIX-A1B2C3D4E5. */
export function reference(prefix) {
  return `${prefix}-${randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase()}`;
}

/** Now, as an ISO string. Used by every pack that timestamps a record it just wrote — one spelling of
 *  it, so two systems in one world cannot disagree about what `placedAt` looks like. */
export const nowIso = () => new Date().toISOString();
