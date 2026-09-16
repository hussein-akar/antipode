/**
 * The half of AWS that SQS and SNS have in common: who you are, how a request is signed, and how to
 * read what came back.
 *
 * It exists because the second AWS service arrived. One of them could keep its signer to itself; two
 * copies of SigV4 is two places for a canonical request to drift, and the drift is invisible — a
 * request signs, the far end answers `SignatureDoesNotMatch`, and nothing in either file looks wrong.
 * So the signature lives here, is tested here against AWS's published vectors, and lib/sqs.mjs and
 * lib/sns.mjs are left holding only what actually differs between them, which is the shape of one
 * request.
 *
 * Neither of them installs anything. Both services are HTTP APIs and nothing else, so the whole
 * client is a signed `fetch`; what that costs is the sixty lines of HMAC below, and what it saves is
 * an SDK to keep up with forever. The trade is the same one lib/kafka.mjs makes by speaking the wire
 * protocol by hand, for the same reason.
 */

import { createHash, createHmac } from 'node:crypto';

/**
 * Who to be, when the transport does not say.
 *
 * The AWS-standard variables are read at all — and read after this server's own — because anybody
 * pointing Antipode at a real account already has them exported. Asking them to copy the same two
 * strings into `ANTIPODE_`-prefixed twins would be a second place for a credential to go stale, and
 * a config field is the *worst* of the three: that document is the one the team commits.
 *
 * The fallbacks are what a local stand-in takes, which is anything.
 */
export const credentials = () => ({
  region: process.env.ANTIPODE_SQS_REGION || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1',
  accountId: process.env.ANTIPODE_SQS_ACCOUNT || '000000000000',
  accessKeyId: process.env.ANTIPODE_SQS_KEY || process.env.AWS_ACCESS_KEY_ID || 'test',
  secretAccessKey: process.env.ANTIPODE_SQS_SECRET || process.env.AWS_SECRET_ACCESS_KEY || 'test',
  sessionToken: process.env.ANTIPODE_SQS_TOKEN || process.env.AWS_SESSION_TOKEN || '',
});

const hash = (value) => createHash('sha256').update(value).digest('hex');
const hmac = (key, value) => createHmac('sha256', key).update(value, 'utf8').digest();

/**
 * The four-step key derivation: date, region, service, and the constant that ends every chain.
 *
 * `service` is a parameter rather than a constant, and exported with it, for one reason: AWS
 * publishes worked examples of this derivation and every one of them is for some *other* service. A
 * signature is either byte-for-byte right or it is worthless, and "the request went through" is not
 * a check anybody can run without an account — so the published vector is the only real test there
 * is, and a hardcoded service would have put it out of reach.
 */
export function signingKey(secret, date, region, service) {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, date), region), service), 'aws4_request');
}

/** Sign one request the way SigV4 says, and hand back the headers it earns. */
export function signedHeaders({ method, url, body, region, service, accessKeyId, secretAccessKey, sessionToken, headers = {}, now = new Date() }) {
  const target = new URL(url);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const payloadHash = hash(body ?? '');

  // The host header is not ours to write — `fetch` sets it — but it is signed, so it has to be in
  // the canonical request with exactly the value that will go on the wire. A default port is absent
  // from `URL.host`, which is what the receiver sees too.
  //
  // `x-amz-content-sha256` is deliberately *not* here. S3 requires it; neither of these services
  // does, no SDK sends it on a queue or a topic call, and every extra signed header is one more
  // thing that has to survive a proxy between here and the endpoint unchanged.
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
 * Sign it, send it, and say what came back — the whole of what both senders do with the network.
 *
 * Never throws: an endpoint that is not up yet is an ordinary local condition (LocalStack still
 * booting, compose not finished) and the caller reports it on the delivery rather than turning it
 * into a 500. `ok` is the flag every reader checks, so it is stated rather than left to be inferred
 * from the absence of an error.
 */
export async function signedPost({ url, body, contentType, amzTarget, region, service, accessKeyId, secretAccessKey, sessionToken }) {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: signedHeaders({
        method: 'POST',
        url,
        body,
        region,
        service,
        accessKeyId,
        secretAccessKey,
        sessionToken,
        headers: { 'content-type': contentType, ...(amzTarget ? { 'x-amz-target': amzTarget } : {}) },
      }),
      body,
    });
    const answer = await response.text();
    // The AWS error *code* rather than the status, because the two statuses these services use say
    // almost nothing and the code says the whole thing: `NonExistentQueue` is a name to fix,
    // `SignatureDoesNotMatch` is a region or a secret, `AccessDenied` is a policy.
    if (!response.ok) return { ok: false, status: response.status, error: errorCodeOf(answer) ?? `HTTP ${response.status}`, answer };
    return { ok: true, status: response.status, answer };
  } catch (e) {
    return { ok: false, status: 0, error: e.message, answer: '' };
  }
}

/** `{"__type":"…#NonExistentQueue"}` from the JSON protocol, `<Code>…</Code>` from the query one. */
export function errorCodeOf(answer) {
  try {
    const type = JSON.parse(answer)?.__type;
    if (type) return String(type).split('#').pop();
  } catch {
    // Not JSON, so it is the query protocol's XML — fall through.
  }
  return /<Code>([^<]+)<\/Code>/.exec(answer)?.[1] ?? null;
}

/** The id the service minted, out of whichever shape answered. Absent is not an error: it is a
 *  stand-in that does not mint one, and the message is still where it was sent. */
export function messageIdOf(answer) {
  try {
    return JSON.parse(answer)?.MessageId ?? null;
  } catch {
    return /<MessageId>([^<]+)<\/MessageId>/.exec(answer)?.[1] ?? null;
  }
}

/**
 * The region to sign for, read out of a real AWS host.
 *
 * It overrules whatever was configured, and has to: signing `eu-west-1` traffic as `us-east-1` comes
 * back `SignatureDoesNotMatch`, which reads like a credential problem and is not one. A local
 * endpoint names no region, so the transport's stands.
 */
export const regionFrom = (url, service, configured) =>
  new RegExp(`^https?://${service}\\.([a-z0-9-]+)\\.amazonaws\\.com`, 'i').exec(url ?? '')?.[1] ?? configured;

/**
 * Whether these bytes can travel as text.
 *
 * Neither service carries bytes. An SQS `MessageBody` and an SNS `Message` are both strings the
 * service validates as XML-safe UTF-8, so an Avro record down either has nowhere to be except
 * base64 — and the receiver has to be told, or it decodes the base64 text as though it were the
 * record. It is told with a message attribute; see `BASE64_ATTRIBUTE`.
 */
export const isText = (bytes) => {
  if (!bytes.length) return true;
  // U+FFFD is what a bad byte decodes to, and it re-encodes to itself — so a payload that is exactly
  // a replacement character would pass the equality check while still having been mangled.
  return Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes) && !bytes.toString('utf8').includes('�');
};

/**
 * Said out loud rather than left for the reader to work out, because a base64 body that arrives
 * looking like text is the failure that costs an afternoon: the listener parses it, gets a string of
 * A-Za-z0-9, and reports a schema error against a record that was encoded perfectly.
 */
export const BASE64_ATTRIBUTE = { DataType: 'String', StringValue: 'base64' };

/** A header the config set, as the message attribute shape both services take. */
export const attributesFrom = (headers, text) => ({
  ...Object.fromEntries(Object.entries(headers ?? {}).map(([name, value]) => [name, { DataType: 'String', StringValue: String(value) }])),
  ...(text ? {} : { 'Content-Transfer-Encoding': BASE64_ATTRIBUTE }),
});

/**
 * Whatever `bytes` is, as a Buffer, and whether it goes as text.
 *
 * `binary` is the sender saying what the message *is* — an Avro record, a protobuf message, a
 * framed document — and it settles the question before the bytes are looked at. Without it the
 * bytes are inspected, which is the right fallback for a JSON body and the wrong rule for an
 * encoded one: a protobuf of short strings is valid UTF-8 by accident and went out raw, and the
 * consumer's base64 decode failed on every message that happened to look like text. See
 * `isBinary` in lib/serde.mjs.
 */
export function bodyOf(bytes, { binary = false } = {}) {
  const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes === null || bytes === undefined ? '' : String(bytes), 'utf8');
  const text = !binary && isText(payload);
  return { payload, text, body: text ? payload.toString('utf8') : payload.toString('base64') };
}

/** Settings a transport left blank do not override the defaults — an empty string in a form field is
 *  "I did not say", not "connect to nowhere". The same rule as lib/amqp.mjs. */
export const clean = (options) =>
  Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined && value !== null && value !== ''));
