/**
 * Configured transports, and one way to send down any of them.
 *
 * A channel or an endpoint's `emit` names a transport by key — `"transport": "rabbit"` — and this
 * resolves that key against `config.transports` and does the sending. The point is that the config
 * says *what* is sent and *where*, and nothing in it says how to talk to a broker: swapping the
 * RabbitMQ a product uses for the one another product uses is a settings change on one object, not a
 * new code path.
 *
 * The three kinds sendable from here are the three this server speaks itself — `lib/kafka.mjs`,
 * `lib/amqp.mjs`, plus plain HTTP through `fetch` — because those are the ones with no dependency
 * behind them. A config may still *declare* a `postgres` or an `s3` transport, which is connection
 * detail rather than something to publish down; `validate()` warns when a channel's destination or an
 * emit points at one, so the mismatch is caught at save time instead of at send time. An unknown kind
 * is an error when it is reached, rather than a silent no-op — a delivery that goes nowhere while the
 * console draws a beam for it is the one failure mode worth an error message.
 *
 * `sendVia` is the exception that earns an `s3` transport its keep: a channel step may *dial* one
 * without publishing down it, which is the only way to PUT at a URL somebody else signed.
 */

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { publishToQueue } from './amqp.mjs';
import { produce } from './kafka.mjs';
import { encodeJson } from './money.mjs';

/** The transport `key` names, or null. `kind` narrows it, so an emit can ask for "the Kafka one". */
export function transportFor(config, key, kind = null) {
  const transports = config.transports ?? [];
  if (key) return transports.find((transport) => transport.key === key) ?? null;
  if (kind) return transports.find((transport) => transport.kind === kind) ?? null;
  return null;
}

/**
 * Send `payload` to `target` down the named transport.
 *
 * Returns what happened rather than throwing: a broker that is down is an ordinary local condition
 * (the app is not running yet, compose has not finished) and the caller — a channel delivery, an
 * endpoint's callback — reports it in the response instead of turning it into a 500.
 */
export async function send(config, { transport: key, kind, target, messageKey, payload, headers, method, url, contentType }) {
  const transport = transportFor(config, key, kind);
  const resolvedKind = transport?.kind ?? kind ?? 'http';

  switch (resolvedKind) {
    case 'kafka': {
      // encodeJson, not JSON.stringify, and not the payload itself: a record's value has to be
      // bytes by the time it reaches `produce`, and a marked decimal (lib/money.mjs) has to survive
      // the trip as a JSON number with its scale kept — `500.00`, not `500`, which a listener
      // parsing into a scale-sensitive BigDecimal reads as a different amount. The amqp and http
      // senders both already do exactly this; only this branch handed the object straight down.
      const value = typeof payload === 'string' ? payload : encodeJson(payload);
      const result = await produce(target, [{ key: messageKey ?? null, value, headers: headers ?? {} }], {
        broker: transport?.brokers,
      });
      // `published: true`, said here rather than inferred from the absence of an error. `produce`
      // throws on a broker that refused and returns the partition and offset when one took the
      // record, so a return *is* the ack — but every caller reads this flag rather than the shape,
      // and the one that was missing it read a successful Kafka delivery as `noAnswer('not
      // published')`: the offset moved, the app consumed the record, and the map drew the arrival as
      // a message the broker never took. The amqp and http branches have always said it.
      return { published: true, transport: transport?.key ?? 'kafka', kind: 'kafka', target, ...result };
    }
    case 'amqp': {
      const result = await publishToQueue(target, payload, {
        baseUrl: transport?.url,
        username: transport?.username,
        password: transport?.password,
        vhost: transport?.vhost,
        exchange: transport?.exchange,
      });
      return { transport: transport?.key ?? 'amqp', kind: 'amqp', target, ...result };
    }
    case 'http': {
      return httpSend({ url: url ?? target, method: method ?? 'POST', headers, payload, contentType, timeoutMs: transport?.timeoutMs });
    }
    default:
      return { published: false, error: `No transport of kind '${resolvedKind}' — known kinds are kafka, amqp and http` };
  }
}

async function httpSend({ url, method, headers, payload, contentType, timeoutMs = 20000 }) {
  if (!url) return { published: false, error: 'No URL to send to' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const isJson = (contentType ?? 'application/json').includes('json');
    const response = await fetch(url, {
      method,
      headers: { 'Content-Type': contentType ?? 'application/json', ...(headers ?? {}) },
      body: payload === null || payload === undefined ? undefined : isJson && typeof payload !== 'string' ? JSON.stringify(payload) : String(payload),
      signal: controller.signal,
    });
    const text = await response.text();
    return { published: true, kind: 'http', target: url, status: response.status, body: text.slice(0, 4000) };
  } catch (e) {
    return { published: false, kind: 'http', target: url, error: e.message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Send at `url`, but *connect* wherever the named transport says — a channel step's `"via"`.
 *
 * The case that needs it, exactly: the app mints a presigned upload URL against its own object-store
 * endpoint, which for an app on the host is `http://localhost:9000`. Inside this container
 * `localhost` is this container, and there is no rewriting our way out of it — SigV4 signs the `host`
 * header, so a swapped host is a broken signature and MinIO answers 403. What *is* allowed is
 * connecting somewhere else while sending the signed `Host`, which is what every reverse proxy in
 * front of an S3 does. An `s3` transport's `connect` is that somewhere else.
 *
 * `node:http` rather than `fetch`, because fetch owns the `Host` header and will not let us set it.
 * Never throws for a status: a 403 from an expired signature is a result the step reports.
 */
export function sendVia(config, key, { url, method = 'PUT', headers = {}, body, contentType }) {
  const transport = transportFor(config, key);
  const target = new URL(url);
  const secure = target.protocol === 'https:';
  const [host, port] = splitAuthority(transport?.connect || target.host, secure ? 443 : 80);
  // A step's body is usually already the bytes — a PDF, an XML document, a string out of the config.
  // An object is the other honest case, and `String(it)` would put the four words `[object Object]` on
  // the wire, so it goes through the same encoder every other sender here uses.
  const bytes = Buffer.isBuffer(body)
    ? body
    : Buffer.from(body === null || body === undefined ? '' : typeof body === 'object' ? encodeJson(body) : String(body));

  return new Promise((resolve) => {
    const call = (secure ? httpsRequest : httpRequest)(
      {
        host,
        port,
        method,
        path: target.pathname + target.search,
        headers: {
          // The authority the URL was signed for, whatever we are actually connected to.
          host: target.host,
          ...(contentType ? { 'content-type': contentType } : {}),
          'content-length': bytes.length,
          ...headers,
        },
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8').slice(0, 4000), via: `${host}:${port}` }),
        );
      },
    );
    // `e.message` is empty for the AggregateError Node raises when every address of a happy-eyeballs
    // connect fails, and the reason is in `errors` — which is exactly this case, a container dialling
    // its own localhost for an object store that is not on it.
    call.on('error', (e) =>
      resolve({
        status: 0,
        error: `${method} ${target.host}${target.pathname} via ${host}:${port} failed: ${
          e.message || e.errors?.map((cause) => cause.message).join('; ') || e.code || String(e)
        }`,
        via: `${host}:${port}`,
      }),
    );
    call.end(bytes);
  });
}

function splitAuthority(authority, fallbackPort) {
  const at = String(authority).lastIndexOf(':');
  return at < 0 ? [authority, fallbackPort] : [authority.slice(0, at), Number(authority.slice(at + 1))];
}
