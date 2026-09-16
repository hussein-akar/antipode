/**
 * Configured transports, and one way to send down any of them.
 *
 * A channel or an endpoint's `emit` names a transport by key — `"transport": "rabbit"` — and this
 * resolves that key against `config.transports` and does the sending. The point is that the config
 * says *what* is sent and *where*, and nothing in it says how to talk to a broker: swapping the
 * RabbitMQ a product uses for the one another product uses is a settings change on one object, not a
 * new code path.
 *
 * The kinds sendable from here are the ones this server speaks itself — `lib/kafka.mjs`,
 * `lib/amqp.mjs`, `lib/sqs.mjs`, `lib/sns.mjs`, plus plain HTTP through `fetch` — because those are
 * the ones with no dependency behind them. Three of the four brokers are reached over an HTTP API
 * rather than a binary protocol, which is why they cost nothing: RabbitMQ's management plugin, and
 * the two AWS services, which have no other kind of API. A config may still *declare* a `database` or an `s3` transport, which is
 * connection detail rather than something to publish down; `validate()` warns when a channel's
 * destination or an emit points at one, so the mismatch is caught at save time instead of at send
 * time. An unknown kind is an error when it is reached, rather than a silent no-op — a delivery that
 * goes nowhere while the console draws a beam for it is the one failure mode worth an error message.
 *
 * `sendVia` is the exception that earns an `s3` transport its keep: a channel step may *dial* one
 * without publishing down it, which is the only way to PUT at a URL somebody else signed.
 */

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { publishToQueue } from './amqp.mjs';
import { produce } from './kafka.mjs';
import { encodeJson } from './money.mjs';
import { publish } from './sns.mjs';
import { sendMessage } from './sqs.mjs';
import { SENDABLE_KINDS } from './config.mjs';
import { contentTypeOf, describeCodec, encodeKey, encodeValue, resolveCodec } from './serde.mjs';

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
export async function send(config, { transport: key, kind, target, messageKey, payload, serde, headers, method, url, contentType }) {
  const transport = transportFor(config, key, kind);
  const resolvedKind = transport?.kind ?? kind ?? 'http';
  // What the message is, plus the one thing that cannot be worked out from the message alone: the
  // registry id its framing puts in front of the body. Resolved here, once, before any wire is
  // chosen — a schema-framed document is the same bytes down a topic and down a queue, and a
  // resolution that lived inside the kafka branch would quietly make that untrue. An unframed
  // message, which is every message any config wrote before this existed, comes straight back.
  // The wire goes in because the framing a schema format implies depends on it: a registry prefix
  // on a Kafka topic, and the bare message on a queue — see FRAMED_KINDS in lib/serde.mjs.
  const codec = resolveCodec(config, serde, resolvedKind);

  switch (resolvedKind) {
    case 'kafka': {
      // The encoding lives in lib/serde.mjs and not here, which is the point of that file: this
      // branch used to be the one place a payload became bytes, and what it decided — `encodeJson`
      // unless it was already a string — was the whole of what a topic could carry. Key and value
      // are encoded separately because they genuinely differ: a key is text on almost every topic
      // and the value is whatever the consumer deserializes.
      const value = encodeValue(codec, payload);
      const result = await produce(
        target,
        [{ key: encodeKey(codec, messageKey), value, headers: headers ?? {} }],
        { broker: transport?.brokers },
      );
      // `published: true`, said here rather than inferred from the absence of an error. `produce`
      // throws on a broker that refused and returns the partition and offset when one took the
      // record, so a return *is* the ack — but every caller reads this flag rather than the shape,
      // and the one that was missing it read a successful Kafka delivery as `noAnswer('not
      // published')`: the offset moved, the app consumed the record, and the map drew the arrival as
      // a message the broker never took. The amqp and http branches have always said it.
      // `codec` and `bytes` on the result rather than left for the caller to work out: the encoding
      // happened here, and the caller's own log row is where it has to be said. See `settle.detail`
      // in lib/log.mjs. Null when nothing was chosen, so an ordinary JSON world says nothing new.
      return { published: true, transport: transport?.key ?? 'kafka', kind: 'kafka', target, ...result, ...encoded(codec, value) };
    }
    case 'amqp': {
      const body = encodeValue(codec, payload);
      const result = await publishToQueue(target, body, {
        baseUrl: transport?.url,
        username: transport?.username,
        password: transport?.password,
        vhost: transport?.vhost,
        exchange: transport?.exchange,
        contentType: contentTypeOf(codec),
        headers,
      });
      return { transport: transport?.key ?? 'amqp', kind: 'amqp', target, ...result, ...encoded(codec, body) };
    }
    case 'sqs': {
      const body = encodeValue(codec, payload);
      const result = await sendMessage(target, body, {
        endpoint: transport?.endpoint,
        region: transport?.region,
        accountId: transport?.accountId,
        accessKeyId: transport?.accessKeyId,
        secretAccessKey: transport?.secretAccessKey,
        sessionToken: transport?.sessionToken,
        protocol: transport?.protocol,
        delaySeconds: transport?.delaySeconds,
        // An encoded record travels base64 in the body, which is what a consumer expecting
        // "protobuf on SQS" decodes — said from the format, not guessed from the bytes.
        binary: codec.binary === true,
        // The same rendered value a topic would use as its record key. On a standard queue SQS has
        // no notion of one, so it is only read on a FIFO queue — where it becomes the group id, and
        // therefore the thing that decides what is ordered against what. That is the honest mapping:
        // a Kafka key picks a partition and a group id picks an ordering, and both are "the field
        // that says which stream this belongs to".
        groupId: messageKey === null || messageKey === undefined ? '' : String(messageKey),
        headers,
      });
      return { transport: transport?.key ?? 'sqs', kind: 'sqs', target, ...result, ...encoded(codec, body) };
    }
    case 'sns': {
      const body = encodeValue(codec, payload);
      const result = await publish(target, body, {
        endpoint: transport?.endpoint,
        region: transport?.region,
        accountId: transport?.accountId,
        accessKeyId: transport?.accessKeyId,
        secretAccessKey: transport?.secretAccessKey,
        sessionToken: transport?.sessionToken,
        subject: transport?.subject,
        binary: codec.binary === true,
        // The same rendered value a topic key or a FIFO queue's group would carry, and read here for
        // the same reason: on a `.fifo` topic it is what decides what is ordered against what.
        groupId: messageKey === null || messageKey === undefined ? '' : String(messageKey),
        headers,
      });
      return { transport: transport?.key ?? 'sns', kind: 'sns', target, ...result, ...encoded(codec, body) };
    }
    case 'http': {
      return httpSend({
        url: url ?? target,
        method: method ?? 'POST',
        headers,
        payload,
        serde: codec,
        contentType: contentType ?? contentTypeOf(codec),
        timeoutMs: transport?.timeoutMs,
      });
    }
    default:
      return { published: false, error: `No transport of kind '${resolvedKind}' — known kinds are ${SENDABLE_KINDS.join(', ')}` };
  }
}

/** What the encoding was, and how much of it there was, for the row that records this delivery. */
function encoded(codec, bytes) {
  const described = describeCodec(codec);
  return described ? { codec: described, bytes: bytes === null ? 0 : bytes.length } : {};
}

async function httpSend({ url, method, headers, payload, serde, contentType, timeoutMs = 20000 }) {
  if (!url) return { published: false, error: 'No URL to send to' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // Through the same encoder as the other two, which this branch was not. It read the content type
    // and called `JSON.stringify` — so an `emit` posting a marked decimal (lib/money.mjs) put
    // `"@@dec:500.00@@"` on the wire, a quoted string where the receiver expected a number, while the
    // same object down a queue arrived correctly. The comment in the kafka branch above claimed this
    // one already did the right thing; it did not.
    const body = payload === null || payload === undefined ? undefined : encodeValue(serde, payload);
    const response = await fetch(url, {
      method,
      headers: { 'Content-Type': contentType ?? 'application/json', ...(headers ?? {}) },
      body,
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
