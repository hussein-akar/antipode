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
 * detail for a behaviour pack to read rather than something to publish down; `validate()` warns when
 * a channel or an emit points at one, so the mismatch is caught at save time instead of at send time.
 * An unknown kind is an error when it is reached, rather than a silent no-op — a delivery that goes
 * nowhere while the console draws a beam for it is the one failure mode worth an error message.
 */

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
      return { transport: transport?.key ?? 'kafka', kind: 'kafka', target, ...result };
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
