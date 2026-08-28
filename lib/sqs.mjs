/**
 * Publishing to Amazon SQS — over its HTTP API, signed here, with nothing installed.
 *
 * The same argument as lib/amqp.mjs: half of what these systems do is a callback rather than a
 * response, and a mock that can only answer requests cannot exercise that half at all. On AWS that
 * half is usually a queue, and the app under test is holding a listener against it.
 *
 * SQS is an HTTP API, so the whole client is a signed `fetch` — no SDK, no build step, no transitive
 * dependency tree measured in hundreds of packages. What it costs instead is **SigV4**, written out
 * below, and that is a fair trade: the signature is sixty lines of HMAC that never change, whereas
 * the SDK is a version to keep up with forever. It signs the same way against real SQS, LocalStack
 * and ElasticMQ, which is the point — the thing you develop against and the thing you deploy against
 * take the same bytes.
 *
 * **Two wire protocols, because the ecosystem has two.** Modern SQS speaks AWS JSON 1.0 (an
 * `X-Amz-Target` header and a JSON body) and that is what every current SDK sends, so it is the
 * default. The older query protocol — form-encoded `Action=SendMessage` — is still answered by real
 * SQS and is the only one some pinned local stand-ins understand, so a transport can ask for it by
 * name rather than by being stuck. Both are signed identically; only the body and the target differ.
 *
 * **A queue is named, not addressed.** A channel's `target` is a queue *name* the way an `amqp`
 * channel's is, and the transport carries the account it lives in — so moving a world from LocalStack
 * to a real account is one object's settings rather than an edit to every channel. A `target` that is
 * already a full queue URL is taken as one, because that is what the AWS console hands you.
 */

import { createHash, createHmac, randomUUID } from 'node:crypto';

const SERVICE = 'sqs';
/** The query protocol pins its API version; the JSON one carries it in `X-Amz-Target`. */
const API_VERSION = '2012-11-05';

/**
 * The account to publish into, when nobody says.
 *
 * The AWS-standard variables are read *after* this server's own, and read at all, because anybody
 * pointing Antipode at a real account already has them exported — asking them to copy the same two
 * strings into `ANTIPODE_`-prefixed twins would be a second place for a credential to go stale. The
 * defaults are LocalStack's: a fake account, a fake key, and the endpoint it listens on.
 */
const defaults = () => ({
  endpoint: process.env.ANTIPODE_SQS_ENDPOINT || '',
  region: process.env.ANTIPODE_SQS_REGION || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1',
  accountId: process.env.ANTIPODE_SQS_ACCOUNT || '000000000000',
  accessKeyId: process.env.ANTIPODE_SQS_KEY || process.env.AWS_ACCESS_KEY_ID || 'test',
  secretAccessKey: process.env.ANTIPODE_SQS_SECRET || process.env.AWS_SECRET_ACCESS_KEY || 'test',
  sessionToken: process.env.ANTIPODE_SQS_TOKEN || process.env.AWS_SESSION_TOKEN || '',
  protocol: 'json',
});

/**
 * Whether these bytes can travel as text — the same round-trip check lib/amqp.mjs makes, and made
 * for a sharper reason here.
 *
 * A queue message on SQS **is a string**, not bytes: the field is `MessageBody` and the service
 * validates it as XML-safe UTF-8. So an Avro record down a queue has nowhere to be except base64,
 * and the receiver has to be told, or it decodes the base64 text as though it were the record. It is
 * told with a message attribute — see `encodingAttribute`.
 */
const isText = (bytes) => {
  if (!bytes.length) return true;
  const round = Buffer.from(bytes.toString('utf8'), 'utf8');
  // U+FFFD is what a bad byte decodes to, and it re-encodes to itself — so a payload that is exactly
  // a replacement character would pass the equality check while still having been mangled.
  return round.equals(bytes) && !bytes.toString('utf8').includes('�');
};

/**
 * Said out loud rather than left for the reader to work out, because a base64 body that arrives
 * looking like text is the failure that costs an afternoon: the listener parses it, gets a string of
 * A-Za-z0-9, and reports a schema error against a record that was encoded perfectly.
 */
const encodingAttribute = { DataType: 'String', StringValue: 'base64' };

/**
 * The queue's URL, from whatever the config said.
 *
 * Three shapes reach here and all three are somebody being reasonable: the full URL off the AWS
 * console, a bare name against a configured endpoint (LocalStack, ElasticMQ), and a bare name
 * against real SQS, whose host is a function of the region. The last is the one worth deriving
 * rather than making people write out — `https://sqs.eu-west-1.amazonaws.com/…` is a string nobody
 * should have to get right by hand when the region is already on the transport.
 */
export function queueUrlFor(queue, { endpoint, region, accountId }) {
  const named = String(queue ?? '').trim();
  if (/^https?:\/\//i.test(named)) return named;
  if (!named) return '';
  const base = endpoint ? endpoint.replace(/\/+$/, '') : `https://sqs.${region}.amazonaws.com`;
  return `${base}/${accountId}/${named}`;
}

/**
 * The region to sign for.
 *
 * A real SQS host names it, and that name beats anything configured — signing `eu-west-1` traffic as
 * `us-east-1` fails with `SignatureDoesNotMatch`, which reads like a credential problem and is not
 * one. A local endpoint names no region, so the transport's stands.
 */
export function regionFor(queueUrl, configured) {
  const found = /^https?:\/\/sqs\.([a-z0-9-]+)\.amazonaws\.com/i.exec(queueUrl ?? '');
  return found ? found[1] : configured;
}

const hash = (value) => createHash('sha256').update(value).digest('hex');
const hmac = (key, value) => createHmac('sha256', key).update(value, 'utf8').digest();

/**
 * The four-step key derivation: date, region, service, and the constant that ends every chain.
 *
 * `service` is a parameter rather than the constant at the top of this file, and exported with it,
 * for one reason: AWS publishes worked examples of this derivation and every one of them is for some
 * *other* service. A signature is either byte-for-byte right or it is worthless, and "the request
 * went through" is not a check you can run without a queue — so the only real test available is the
 * published vector, and a hardcoded `sqs` here would have put it out of reach.
 */
export function signingKey(secret, date, region, service = SERVICE) {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, date), region), service), 'aws4_request');
}

/** Sign one request the way SigV4 says, and hand back the headers it earns. */
export function signedHeaders({
  method,
  url,
  body,
  region,
  accessKeyId,
  secretAccessKey,
  sessionToken,
  service = SERVICE,
  headers = {},
  now = new Date(),
}) {
  const target = new URL(url);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const payloadHash = hash(body ?? '');

  // The host header is not ours to write — `fetch` sets it — but it is signed, so it has to be in
  // the canonical request with exactly the value that will go on the wire. A default port is absent
  // from `URL.host`, which is what the receiver sees too.
  //
  // `x-amz-content-sha256` is deliberately *not* here. S3 requires it; SQS does not, no SDK sends it
  // on a queue call, and every extra signed header is one more thing that has to survive a proxy
  // between here and the endpoint unchanged.
  const all = {
    ...headers,
    host: target.host,
    'x-amz-date': amzDate,
    ...(sessionToken ? { 'x-amz-security-token': sessionToken } : {}),
  };
  const names = Object.keys(all)
    .map((name) => name.toLowerCase())
    .sort();
  const canonicalHeaders = names.map((name) => `${name}:${String(all[nameOf(all, name)]).trim().replace(/\s+/g, ' ')}\n`).join('');
  const signedList = names.join(';');

  // The query string is canonicalised even though nothing here sends one, because a URL that grows a
  // parameter later would otherwise start failing to sign for no visible reason.
  const query = [...target.searchParams.entries()]
    .map(([key, value]) => [encodeRfc3986(key), encodeRfc3986(value)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');

  const canonical = [method, target.pathname || '/', query, canonicalHeaders, signedList, payloadHash].join('\n');
  const scope = `${date}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, hash(canonical)].join('\n');
  const signature = createHmac('sha256', signingKey(secretAccessKey, date, region, service)).update(toSign, 'utf8').digest('hex');

  return {
    ...headers,
    'X-Amz-Date': amzDate,
    ...(sessionToken ? { 'X-Amz-Security-Token': sessionToken } : {}),
    Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedList}, Signature=${signature}`,
  };
}

/** The original spelling of a header we lowercased to sort it. */
const nameOf = (all, lower) => Object.keys(all).find((name) => name.toLowerCase() === lower);

/** SigV4 encodes to RFC 3986, where `encodeURIComponent` leaves `!*'()` alone and a `/` in a path stays. */
const encodeRfc3986 = (value) =>
  encodeURIComponent(value).replace(/[!*'()]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * Put `bytes` — already encoded by lib/serde.mjs — on `queue`.
 *
 * Returns what happened rather than throwing, the way every sender in this server does: a queue that
 * is not there yet, or a LocalStack that has not finished booting, is an ordinary local condition and
 * the console reports it on the delivery instead of turning it into a 500.
 */
export async function sendMessage(queue, bytes, options = {}) {
  const settings = { ...defaults(), ...clean(options) };
  const { accountId, accessKeyId, secretAccessKey, sessionToken, protocol, headers, groupId, delaySeconds } = settings;
  const url = queueUrlFor(queue, settings);
  if (!url) return { published: false, error: 'No queue to send to' };
  const region = regionFor(url, settings.region);

  const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes === null || bytes === undefined ? '' : String(bytes), 'utf8');
  const text = isText(payload);
  const body = text ? payload.toString('utf8') : payload.toString('base64');

  // A FIFO queue refuses a message with no group, and refuses a *second* message with the same
  // deduplication id inside five minutes. Both matter here rather than in theory: `count: 200` on a
  // channel is two hundred deliveries by design (see lib/channels.mjs), and content-based
  // deduplication would collapse two hundred identical bodies into one accepted message and 199
  // silent drops — the queue would report success for every one of them. A fresh id per message is
  // what makes the count mean what the console says it means.
  const fifo = /\.fifo$/.test(url);
  const attributes = {
    ...Object.fromEntries(
      Object.entries(headers ?? {}).map(([name, value]) => [name, { DataType: 'String', StringValue: String(value) }]),
    ),
    ...(text ? {} : { 'Content-Transfer-Encoding': encodingAttribute }),
  };

  const message = {
    QueueUrl: url,
    MessageBody: body,
    ...(Object.keys(attributes).length ? { MessageAttributes: attributes } : {}),
    // `Number` first, because every transport setting comes off a text field: the string "0" is
    // truthy, and the untouched default would have sent `DelaySeconds` on every message.
    ...(Number(delaySeconds) > 0 ? { DelaySeconds: Number(delaySeconds) } : {}),
    ...(fifo ? { MessageGroupId: String(groupId || 'antipode'), MessageDeduplicationId: randomUUID() } : {}),
  };

  const wire =
    protocol === 'query'
      ? { url, body: queryBody(message), contentType: 'application/x-www-form-urlencoded', target: null }
      : { url: rootOf(url), body: JSON.stringify(message), contentType: 'application/x-amz-json-1.0', target: `AmazonSQS.SendMessage` };

  try {
    const response = await fetch(wire.url, {
      method: 'POST',
      headers: signedHeaders({
        method: 'POST',
        url: wire.url,
        body: wire.body,
        region,
        accessKeyId,
        secretAccessKey,
        sessionToken,
        headers: { 'content-type': wire.contentType, ...(wire.target ? { 'x-amz-target': wire.target } : {}) },
      }),
      body: wire.body,
    });
    const answer = await response.text();
    if (!response.ok) {
      // The AWS error *code* rather than the status, because the two statuses SQS uses say almost
      // nothing and the code says the whole thing: `NonExistentQueue` is a name to fix,
      // `SignatureDoesNotMatch` is a region or a secret, `AccessDenied` is a policy. It is dug out of
      // either protocol's error shape, and falls back to the body when it is neither.
      const why = errorCodeOf(answer) ?? `HTTP ${response.status}`;
      console.error(`[sqs] send to ${queue} failed: ${why} ${answer.slice(0, 300)}`);
      return { published: false, error: why, status: response.status };
    }
    const messageId = messageIdOf(answer);
    console.log(`[sqs] -> ${queue} ${text ? body.slice(0, 400) : `${payload.length} bytes (base64)`}`);
    // `published: true` said here rather than inferred by the caller, for the reason written out in
    // the kafka branch of lib/transports.mjs: every reader checks this flag, and a sender that
    // returns a result without it has its successful deliveries read as failures.
    return { published: true, messageId, queueUrl: url, fifo, encoding: text ? 'text' : 'base64' };
  } catch (e) {
    console.error(`[sqs] send to ${queue} failed: ${e.message}`);
    return { published: false, error: e.message };
  }
}

/** The endpoint a JSON-protocol call is addressed to: the host the queue is on, and nothing else. */
const rootOf = (queueUrl) => new URL(queueUrl).origin + '/';

/** The same message, flattened into the form fields the query protocol names them by. */
function queryBody(message) {
  const form = new URLSearchParams({ Action: 'SendMessage', Version: API_VERSION, QueueUrl: message.QueueUrl, MessageBody: message.MessageBody });
  if (message.DelaySeconds) form.set('DelaySeconds', String(message.DelaySeconds));
  if (message.MessageGroupId) form.set('MessageGroupId', message.MessageGroupId);
  if (message.MessageDeduplicationId) form.set('MessageDeduplicationId', message.MessageDeduplicationId);
  // One-based, and the index is the whole of what ties the three parts of an attribute together.
  Object.entries(message.MessageAttributes ?? {}).forEach(([name, value], index) => {
    form.set(`MessageAttribute.${index + 1}.Name`, name);
    form.set(`MessageAttribute.${index + 1}.Value.DataType`, value.DataType);
    form.set(`MessageAttribute.${index + 1}.Value.StringValue`, value.StringValue);
  });
  return form.toString();
}

/** `{"__type":"…#NonExistentQueue"}` from the JSON protocol, `<Code>…</Code>` from the query one. */
function errorCodeOf(answer) {
  try {
    const type = JSON.parse(answer)?.__type;
    if (type) return String(type).split('#').pop();
  } catch {
    // Not JSON, so it is the query protocol's XML — fall through.
  }
  return /<Code>([^<]+)<\/Code>/.exec(answer)?.[1] ?? null;
}

/** The id the queue minted, out of whichever shape answered. Absent is not an error: it is a stand-in
 *  that does not mint one, and the message is still on the queue. */
const messageIdOf = (answer) => {
  try {
    return JSON.parse(answer)?.MessageId ?? null;
  } catch {
    return /<MessageId>([^<]+)<\/MessageId>/.exec(answer)?.[1] ?? null;
  }
};

/** Settings a transport left blank do not override the defaults — an empty string in a form field is
 *  "I did not say", not "connect to nowhere". The same rule as lib/amqp.mjs. */
const clean = (options) =>
  Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined && value !== null && value !== ''));
