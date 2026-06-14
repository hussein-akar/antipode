/**
 * Publishing to RabbitMQ over its **HTTP management API**, not the AMQP protocol.
 *
 * Some of what these systems do is a callback, not a response: Fees answers a fee request
 * with a bare 202 and only later says CHARGED, over RabbitMQ (`BillingNotificationListener`).
 * A mock that can only answer requests cannot exercise that half of the flow at all.
 *
 * `rabbitmq:management` (already in compose.yaml, port 15672) exposes a publish endpoint, which
 * `fetch` can drive — so the callback side costs us no dependency, no AMQP client, no build step.
 * It is slower than a real AMQP publish and RabbitMQ's own docs discourage it for production
 * throughput; for a handful of local notifications that trade is entirely fine.
 *
 * Publishing to the default exchange routes by queue name. The queue is declared by the app
 * (`BillingAmqpConfiguration.notificationQueue`), so a notification published while the app
 * is down has nowhere to go and is silently dropped by the broker — `routed: false` in the response
 * tells us that, and we log it rather than pretending it was delivered.
 */

import { encodeJson } from './money.mjs';

const baseUrl = process.env.ANTIPODE_RABBIT_URL || 'http://rabbitmq:15672';
const user = process.env.ANTIPODE_RABBIT_USER || 'myuser';
const password = process.env.ANTIPODE_RABBIT_PASS || 'secret';
const vhost = process.env.ANTIPODE_RABBIT_VHOST || '/';

export async function publishToQueue(queue, payload) {
  const url = `${baseUrl}/api/exchanges/${encodeURIComponent(vhost)}/amq.default/publish`;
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
        Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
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
