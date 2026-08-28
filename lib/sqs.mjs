/**
 * Putting a message on an SQS queue.
 *
 * The same argument as lib/amqp.mjs: half of what these systems do is a callback rather than a
 * response, and a mock that can only answer requests cannot exercise that half at all. On AWS that
 * half is usually a queue, and the app under test is holding a listener against it.
 *
 * Everything about *being* AWS — the credentials, SigV4, sending, reading an error code back — is in
 * lib/aws.mjs and shared with lib/sns.mjs. What is left here is the shape of one request, and the
 * three things SQS does that a config would otherwise get wrong: FIFO ordering, FIFO deduplication,
 * and a body that is a string rather than bytes.
 *
 * **Two wire protocols, because the ecosystem has two.** Modern SQS speaks AWS JSON 1.0 (an
 * `X-Amz-Target` header and a JSON body) and that is what every current SDK sends, so it is the
 * default. The older query protocol — form-encoded `Action=SendMessage` — is still answered by real
 * SQS and is the only one some pinned local stand-ins understand, so a transport can ask for it by
 * name rather than be stuck. Both are signed identically; only the body and the target differ.
 *
 * **A queue is named, not addressed.** A channel's `target` is a queue *name* the way an `amqp`
 * channel's is, and the transport carries the account it lives in — so moving a world from LocalStack
 * to a real account is one object's settings rather than an edit to every channel. A `target` that is
 * already a full queue URL is taken as one, because that is what the AWS console hands you.
 */

import { randomUUID } from 'node:crypto';
import { attributesFrom, bodyOf, clean, credentials, messageIdOf, regionFrom, signedPost } from './aws.mjs';

const SERVICE = 'sqs';
/** The query protocol pins its API version; the JSON one carries it in `X-Amz-Target`. */
const API_VERSION = '2012-11-05';

const defaults = () => ({ ...credentials(), endpoint: process.env.ANTIPODE_SQS_ENDPOINT || '', protocol: 'json' });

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

/** The region to sign for — a real SQS host names it, and that name wins. See `regionFrom`. */
export const regionFor = (queueUrl, configured) => regionFrom(queueUrl, SERVICE, configured);

/**
 * Put `bytes` — already encoded by lib/serde.mjs — on `queue`.
 *
 * Returns what happened rather than throwing, the way every sender in this server does.
 */
export async function sendMessage(queue, bytes, options = {}) {
  const settings = { ...defaults(), ...clean(options) };
  const { accessKeyId, secretAccessKey, sessionToken, protocol, headers, groupId, delaySeconds } = settings;
  const url = queueUrlFor(queue, settings);
  if (!url) return { published: false, error: 'No queue to send to' };
  const region = regionFor(url, settings.region);
  const { payload, text, body } = bodyOf(bytes);

  // A FIFO queue refuses a message with no group, and refuses a *second* message with the same
  // deduplication id inside five minutes. Both matter here rather than in theory: `count: 200` on a
  // channel is two hundred deliveries by design (see lib/channels.mjs), and content-based
  // deduplication would collapse two hundred identical bodies into one accepted message and 199
  // silent drops — the queue would report success for every one of them. A fresh id per message is
  // what makes the count mean what the console says it means.
  const fifo = /\.fifo$/.test(url);
  const attributes = attributesFrom(headers, text);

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
      ? { url, body: queryBody(message), contentType: 'application/x-www-form-urlencoded', amzTarget: null }
      : { url: rootOf(url), body: JSON.stringify(message), contentType: 'application/x-amz-json-1.0', amzTarget: 'AmazonSQS.SendMessage' };

  const sent = await signedPost({ ...wire, region, service: SERVICE, accessKeyId, secretAccessKey, sessionToken });
  if (!sent.ok) {
    console.error(`[sqs] send to ${queue} failed: ${sent.error} ${sent.answer.slice(0, 300)}`);
    return { published: false, error: sent.error, ...(sent.status ? { status: sent.status } : {}) };
  }
  console.log(`[sqs] -> ${queue} ${text ? body.slice(0, 400) : `${payload.length} bytes (base64)`}`);
  // `published: true` said here rather than inferred by the caller, for the reason written out in
  // the kafka branch of lib/transports.mjs: every reader checks this flag, and a sender that returns
  // a result without it has its successful deliveries read as failures.
  return { published: true, messageId: messageIdOf(sent.answer), queueUrl: url, fifo, encoding: text ? 'text' : 'base64' };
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
  // SQS spells this `MessageAttribute.N`; SNS spells the same idea `MessageAttributes.entry.N`, which
  // is exactly the sort of difference that keeps these two files apart rather than merged.
  Object.entries(message.MessageAttributes ?? {}).forEach(([name, value], index) => {
    form.set(`MessageAttribute.${index + 1}.Name`, name);
    form.set(`MessageAttribute.${index + 1}.Value.DataType`, value.DataType);
    form.set(`MessageAttribute.${index + 1}.Value.StringValue`, value.StringValue);
  });
  return form.toString();
}
