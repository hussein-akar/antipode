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

import { encodeJson } from './money.mjs';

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

export async function publishToQueue(queue, payload, options = {}) {
  const { baseUrl, username, password, vhost, exchange } = { ...defaults(), ...clean(options) };
  const url = `${baseUrl}/api/exchanges/${encodeURIComponent(vhost)}/${encodeURIComponent(exchange)}/publish`;
  const body = {
    properties: { content_type: 'application/json', delivery_mode: 2 },
    routing_key: queue,
    // encodeJson, not JSON.stringify: a marked decimal (lib/money.mjs) has to reach the app as a
    // JSON number with its scale intact, here exactly as it does in an HTTP response body.
    payload: encodeJson(payload),
    payload_encoding: 'string',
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
      console.log(`[amqp] -> ${queue} ${JSON.stringify(payload)}`);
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
