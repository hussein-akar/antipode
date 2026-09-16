/**
 * Publishing to an SNS topic.
 *
 * SQS is the queue and this is the fan-out: one publish, and every subscription gets a copy. It is
 * the AWS shape of the thing a Kafka topic does, and a service under test is usually on the far side
 * of it — subscribed by a queue of its own, or by an HTTPS endpoint. Whichever it is, the way to
 * exercise it is to publish, which is all this does.
 *
 * The credentials, SigV4, sending and error reading are in lib/aws.mjs, shared with lib/sqs.mjs.
 * What is here is the shape of a `Publish`, and the three ways it differs from putting a message on
 * a queue:
 *
 * - **The query protocol, and only that.** SQS grew an AWS JSON 1.0 API and the SDKs moved to it;
 *   SNS never did — its API is form-encoded `Action=Publish` and has been since 2010. So there is no
 *   `protocol` setting on an `sns` transport: a choice with one option is a field that can only be
 *   set wrong.
 * - **The target is an ARN**, not a URL. `arn:aws:sns:{region}:{account}:{topic}` — derived from the
 *   transport when a channel names a bare topic, for the same reason a queue URL is: the region and
 *   the account are already written down one object over, and an ARN is a string nobody should have
 *   to assemble by hand.
 * - **Attributes are spelled differently.** `MessageAttributes.entry.N.Name` here against SQS's
 *   `MessageAttribute.N.Name` — one letter and one word apart, in a form body nothing type-checks.
 *   That difference is most of the argument for two files rather than one with a flag in it.
 *
 * A `.fifo` topic takes a group and a deduplication id exactly as a FIFO queue does, and for exactly
 * the same reason: without a fresh id per message a run of two hundred is one publish and 199 drops
 * the service reports as successes.
 *
 * And a topic that is not there yet is made on the first publish, as a queue is in lib/sqs.mjs.
 * What is *not* made is a subscription: which queue or endpoint the topic feeds is the app's
 * arrangement, and a publish to a topic nobody subscribed to is accepted and goes nowhere.
 */

import { randomUUID } from 'node:crypto';
import { attributesFrom, bodyOf, clean, credentials, messageIdOf, regionFrom, signedPost } from './aws.mjs';

const SERVICE = 'sns';
const API_VERSION = '2010-03-31';

const defaults = () => ({ ...credentials(), endpoint: process.env.ANTIPODE_SNS_ENDPOINT || '' });

/**
 * The topic's ARN, from whatever the config said.
 *
 * A full ARN is taken as one — that is what the AWS console hands you, and what a Terraform output
 * carries. A bare name is assembled from the transport's region and account.
 */
export function topicArnFor(topic, { region, accountId }) {
  const named = String(topic ?? '').trim();
  if (named.startsWith('arn:')) return named;
  if (!named) return '';
  return `arn:aws:sns:${region}:${accountId}:${named}`;
}

/**
 * Where to send the publish, which on SNS is not the topic.
 *
 * The ARN goes in the *body*; the request itself is addressed to the service endpoint. Real SNS has
 * one per region, and the region comes off the ARN when it is a real one — an ARN says which region
 * it belongs to, and publishing an `eu-west-1` topic against the `us-east-1` endpoint is a
 * `NotFound` about a topic that plainly exists.
 */
export const endpointFor = (arn, { endpoint, region }) =>
  endpoint ? `${endpoint.replace(/\/+$/, '')}/` : `https://sns.${regionOf(arn, region)}.amazonaws.com/`;

/** The region an ARN names, or the configured one for a topic that is only a name yet. */
export const regionOf = (arn, configured) => (String(arn ?? '').startsWith('arn:') ? String(arn).split(':')[3] || configured : configured);

/** The region to sign for, once the endpoint is known: a real SNS host names it and that name wins. */
export const regionFor = (arn, endpoint, configured) => regionFrom(endpoint, SERVICE, regionOf(arn, configured));

/**
 * Publish `bytes` — already encoded by lib/serde.mjs — to `topic`.
 *
 * Returns what happened rather than throwing, the way every sender in this server does.
 */
export async function publish(topic, bytes, options = {}) {
  const settings = { ...defaults(), ...clean(options) };
  const { accessKeyId, secretAccessKey, sessionToken, headers, groupId, subject, binary } = settings;
  const arn = topicArnFor(topic, settings);
  if (!arn) return { published: false, error: 'No topic to publish to' };
  const url = endpointFor(arn, settings);
  const region = regionFor(arn, url, settings.region);
  const { payload, text, body } = bodyOf(bytes, { binary: binary === true });

  const fifo = /\.fifo$/.test(arn);
  const form = new URLSearchParams({ Action: 'Publish', Version: API_VERSION, TopicArn: arn, Message: body });
  // The one thing an email subscription shows and nothing else does. Left off unless it is set,
  // because SNS refuses one over 100 characters and an unset field is not an empty one.
  if (subject) form.set('Subject', String(subject).slice(0, 100));
  if (fifo) {
    form.set('MessageGroupId', String(groupId || 'antipode'));
    form.set('MessageDeduplicationId', randomUUID());
  }
  // `MessageAttributes.entry.N` — SNS's spelling, one word away from the one SQS uses.
  Object.entries(attributesFrom(headers, text)).forEach(([name, value], index) => {
    form.set(`MessageAttributes.entry.${index + 1}.Name`, name);
    form.set(`MessageAttributes.entry.${index + 1}.Value.DataType`, value.DataType);
    form.set(`MessageAttributes.entry.${index + 1}.Value.StringValue`, value.StringValue);
  });

  const signing = { region, service: SERVICE, accessKeyId, secretAccessKey, sessionToken };
  const post = (form) => signedPost({ url, body: form.toString(), contentType: 'application/x-www-form-urlencoded', amzTarget: null, ...signing });
  let sent = await post(form);
  let created = false;
  if (!sent.ok && sent.error === 'NotFound') {
    // No such topic, so make it and publish again — see the same step in lib/sqs.mjs. The ARN the
    // service answers with is the one published to, rather than the one assembled above, because
    // the two differ exactly when the transport's account or region is a guess.
    const made = await createTopic(url, { name: nameOf(arn), fifo, ...signing });
    if (made.ok) {
      created = true;
      console.log(`[sns] created topic ${nameOf(arn)}, which did not exist`);
      form.set('TopicArn', made.arn || arn);
      sent = await post(form);
    } else {
      console.error(`[sns] topic ${nameOf(arn)} does not exist and could not be created: ${made.error} ${made.answer.slice(0, 300)}`);
    }
  }
  if (!sent.ok) {
    console.error(`[sns] publish to ${topic} failed: ${sent.error} ${sent.answer.slice(0, 300)}`);
    return { published: false, error: sent.error, ...(sent.status ? { status: sent.status } : {}) };
  }
  console.log(`[sns] -> ${topic} ${text ? body.slice(0, 400) : `${payload.length} bytes (base64)`}`);
  // `published: true` said here rather than inferred by the caller — see the same line in
  // lib/sqs.mjs, and the reason written out in the kafka branch of lib/transports.mjs.
  //
  // What it does *not* say is whether anything was subscribed. SNS accepts a publish to a topic with
  // no subscriptions and answers with a message id, which is the service working as designed and is
  // also the commonest reason a delivery "went" and nothing happened. lib/amqp.mjs can say `routed`
  // because an exchange knows; there is no equivalent answer here to report.
  return { published: true, messageId: messageIdOf(sent.answer), topicArn: form.get('TopicArn'), fifo, encoding: text ? 'text' : 'base64', ...(created ? { created } : {}) };
}

/** The topic's name: the last colon-separated part of its ARN. */
const nameOf = (arn) => String(arn).split(':').pop();

/**
 * `CreateTopic`, which is idempotent on a name that already exists — so a topic that appeared between
 * the publish and this call is not a failure. A `.fifo` name has to be declared FIFO as well as
 * spelled it, and that is the only attribute set: every other one is the team's to decide.
 */
async function createTopic(url, { name, fifo, ...signing }) {
  const form = new URLSearchParams({
    Action: 'CreateTopic',
    Version: API_VERSION,
    Name: name,
    ...(fifo ? { 'Attributes.entry.1.key': 'FifoTopic', 'Attributes.entry.1.value': 'true' } : {}),
  });
  const made = await signedPost({ url, body: form.toString(), contentType: 'application/x-www-form-urlencoded', amzTarget: null, ...signing });
  return { ...made, arn: /<TopicArn>([^<]+)<\/TopicArn>/.exec(made.answer)?.[1] ?? null };
}
