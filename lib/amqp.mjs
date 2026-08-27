/**
 * Publishing to RabbitMQ over its **HTTP management API**, not the AMQP protocol.
 *
 * Some of what these systems do is a callback, not a response: a fee service answers the request
 * with a bare 202 and only later says CHARGED, over RabbitMQ, to a listener in the app.
 * A mock that can only answer requests cannot exercise that half of the flow at all.
 *
 * RabbitMQ's management plugin — the `rabbitmq:management` image, port 15672, not the 5672 the app
 * itself is bound to — exposes a publish endpoint that `fetch` can drive, so the callback side costs
 * us no dependency, no AMQP client, no build step.
 * It is slower than a real AMQP publish and RabbitMQ's own docs discourage it for production
 * throughput; for a handful of local notifications that trade is entirely fine.
 *
 * Publishing to the default exchange routes by queue name. The queue is declared by the app in its
 * own AMQP configuration, so a notification published while the app is down has nowhere to go and is
 * silently dropped by the broker — `routed: false` in the response tells us that, and we log it
 * rather than pretending it was delivered.
 */

/**
 * The broker to publish to, when nobody says.
 *
 * A configured transport (`config/antipode.json` -> `transports`) passes its own settings in as
 * `options`, which is how a second product's RabbitMQ — different host, different vhost, different
 * credentials — is reached without touching this file. The environment stays the fallback so a
 * checkout with no config still behaves the way it always did.
 */
const defaults = () => ({
  baseUrl: process.env.ANTIPODE_RABBIT_URL || 'http://rabbitmq:15672',
  username: process.env.ANTIPODE_RABBIT_USER || 'myuser',
  password: process.env.ANTIPODE_RABBIT_PASS || 'secret',
  vhost: process.env.ANTIPODE_RABBIT_VHOST || '/',
  exchange: 'amq.default',
});

/**
 * Whether these bytes can travel as text.
 *
 * The management API takes a payload either as a string or as base64, and the choice is not a matter
 * of taste: `payload_encoding: "string"` means the JSON body carries the message, so anything that
 * is not valid UTF-8 is mangled on the way through. Round-tripping the buffer is the check — decode,
 * re-encode, compare — and it is worth making rather than always sending base64, because a message
 * that *is* text stays readable in RabbitMQ's own management UI, which is where somebody looks when
 * the app did not get what they expected.
 */
const isText = (bytes) => Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes);

/**
 * Publish `bytes` — a Buffer, already encoded by lib/serde.mjs — to `queue`.
 *
 * It used to be an object, JSON-encoded here. That made this the second place with an opinion about
 * what a message body is, and the opinion was "JSON", so a queue could not carry a csv line or a
 * scanned document any more than a topic could.
 */
export async function publishToQueue(queue, bytes, options = {}) {
  const { baseUrl, username, password, vhost, exchange, contentType, headers } = { ...defaults(), ...clean(options) };
  const url = `${baseUrl}/api/exchanges/${encodeURIComponent(vhost)}/${encodeURIComponent(exchange)}/publish`;
  const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes === null || bytes === undefined ? '' : String(bytes), 'utf8');
  const text = isText(payload);
  const body = {
    properties: {
      content_type: contentType || 'application/json',
      delivery_mode: 2,
      // Sent because a header-driven listener is the ordinary reason to want one — the same
      // `__TypeId__` a Kafka record carries, a trace id, a routing hint. Empty is omitted rather
      // than sent as `{}`, so a queue nobody set headers for looks exactly as it did before.
      ...(headers && Object.keys(headers).length ? { headers } : {}),
    },
    routing_key: queue,
    payload: text ? payload.toString('utf8') : payload.toString('base64'),
    payload_encoding: text ? 'string' : 'base64',
  };

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      console.error(`[amqp] publish to ${queue} failed: HTTP ${response.status} ${await response.text()}`);
      return { published: false, routed: false };
    }
    const { routed } = await response.json();
    if (!routed) {
      console.warn(`[amqp] published to ${queue} but nothing was listening — is the app running? (message dropped)`);
    } else {
      // The bytes as they went, truncated — not `JSON.stringify` of the buffer, which since this
      // started taking bytes would print a few hundred numbers in a row.
      console.log(`[amqp] -> ${queue} ${text ? payload.toString('utf8').slice(0, 400) : `${payload.length} bytes (base64)`}`);
    }
    return { published: true, routed };
  } catch (e) {
    console.error(`[amqp] publish to ${queue} failed: ${e.message}`);
    return { published: false, routed: false };
  }
}

/** Settings a transport left blank do not override the defaults — an empty string in a form field is
 *  "I did not say", not "connect to nowhere". */
const clean = (options) =>
  Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined && value !== null && value !== ''));
