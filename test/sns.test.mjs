/**
 * SNS: a publish, and the three ways it is not a queue.
 *
 * The signature is in test/aws.test.mjs, shared. What is here is what SNS does differently, and each
 * of these is a difference that would go unnoticed until a listener somewhere got nothing: the target
 * is an ARN rather than a URL, the request is addressed to the *service* rather than to the topic,
 * and a message attribute is spelled `MessageAttributes.entry.N` where SQS spells it
 * `MessageAttribute.N` — one word apart, in a form body nothing type-checks.
 */

import { deepStrictEqual, notStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { describe, it } from 'node:test';

const { endpointFor, publish, regionOf, topicArnFor } = await import('../lib/sns.mjs');

const localstack = {
  endpoint: 'http://localstack:4566',
  region: 'us-east-1',
  accountId: '000000000000',
  accessKeyId: 'test',
  secretAccessKey: 'test',
};

describe('which topic', () => {
  it('assembles the ARN from a bare name, which is what a channel writes', () => {
    strictEqual(topicArnFor('order-events', localstack), 'arn:aws:sns:us-east-1:000000000000:order-events');
  });

  it('takes a full ARN as one, because that is what the console and a Terraform output hand you', () => {
    const arn = 'arn:aws:sns:eu-west-1:123456789012:order-events';
    strictEqual(topicArnFor(arn, localstack), arn);
  });

  it('has no ARN for no topic, rather than one ending in a colon', () => {
    strictEqual(topicArnFor('', localstack), '');
    strictEqual(topicArnFor(null, localstack), '');
  });
});

describe('where the publish is addressed', () => {
  it('goes to the endpoint, not to the topic — the ARN travels in the body', async () => {
    const { call } = await captured('order-events', Buffer.from('{}'), localstack);
    strictEqual(call.url, 'http://localstack:4566/');
    strictEqual(new URLSearchParams(call.init.body).get('TopicArn'), 'arn:aws:sns:us-east-1:000000000000:order-events');
  });

  it('derives a real service host from the region when no endpoint is configured', () => {
    strictEqual(endpointFor('arn:aws:sns:eu-west-1:1:t', { endpoint: '', region: 'us-east-1' }), 'https://sns.eu-west-1.amazonaws.com/');
  });

  it('reads the region out of the ARN, since publishing eu-west-1 at us-east-1 is a NotFound about a topic that exists', () => {
    strictEqual(regionOf('arn:aws:sns:ap-south-1:123456789012:t', 'us-east-1'), 'ap-south-1');
    // A topic that is still only a name has no region of its own, so the transport's stands.
    strictEqual(regionOf('order-events', 'eu-central-1'), 'eu-central-1');
  });
});

/** The request itself, without an account: `fetch` is replaced and the call read off what it got. */
async function captured(topic, bytes, options, answer = '<PublishResponse><PublishResult><MessageId>m-1</MessageId></PublishResult></PublishResponse>') {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, text: async () => answer };
  };
  try {
    return { result: await publish(topic, bytes, options), call: calls[0] };
  } finally {
    globalThis.fetch = real;
  }
}

describe('what goes out', () => {
  it('is a form-encoded Publish, which is the only API SNS has ever had', async () => {
    const { result, call } = await captured('order-events', Buffer.from('{"id":"o-1"}'), localstack);
    strictEqual(call.init.headers['content-type'], 'application/x-www-form-urlencoded');
    // No X-Amz-Target: that belongs to the JSON protocol, which SNS does not speak.
    strictEqual(call.init.headers['x-amz-target'], undefined);
    const form = new URLSearchParams(call.init.body);
    strictEqual(form.get('Action'), 'Publish');
    strictEqual(form.get('Version'), '2010-03-31');
    strictEqual(form.get('Message'), '{"id":"o-1"}');
    strictEqual(result.published, true);
    strictEqual(result.messageId, 'm-1');
    strictEqual(result.encoding, 'text');
  });

  it('spells an attribute SNS’s way, not SQS’s', async () => {
    const { call } = await captured('order-events', Buffer.from('{}'), { ...localstack, headers: { __TypeId__: 'OrderPlaced' } });
    const form = new URLSearchParams(call.init.body);
    strictEqual(form.get('MessageAttributes.entry.1.Name'), '__TypeId__');
    strictEqual(form.get('MessageAttributes.entry.1.Value.DataType'), 'String');
    strictEqual(form.get('MessageAttributes.entry.1.Value.StringValue'), 'OrderPlaced');
    // The shape a queue would have taken, and the one nothing here should send.
    strictEqual(form.get('MessageAttribute.1.Name'), null);
  });

  it('base64s an encoded record whatever its bytes look like, when the sender says it is one', async () => {
    const protobuf = Buffer.from('0a055041592d311207534554544c4544', 'hex');
    const { result, call } = await captured('order-events', protobuf, { ...localstack, binary: true });
    const form = new URLSearchParams(call.init.body);
    strictEqual(form.get('Message'), protobuf.toString('base64'));
    strictEqual(form.get('MessageAttributes.entry.1.Name'), 'Content-Transfer-Encoding');
    strictEqual(result.encoding, 'base64');
  });

  it('base64s bytes that are not text and says so, because a topic carries a string too', async () => {
    const avro = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x01, 0xff, 0xfe, 0x02]);
    const { result, call } = await captured('order-events', avro, localstack);
    const form = new URLSearchParams(call.init.body);
    strictEqual(form.get('Message'), avro.toString('base64'));
    strictEqual(form.get('MessageAttributes.entry.1.Name'), 'Content-Transfer-Encoding');
    strictEqual(form.get('MessageAttributes.entry.1.Value.StringValue'), 'base64');
    strictEqual(result.encoding, 'base64');
  });

  it('sends a subject only when one is set, since SNS refuses one over 100 characters', async () => {
    const without = await captured('order-events', Buffer.from('{}'), localstack);
    strictEqual(new URLSearchParams(without.call.init.body).get('Subject'), null);
    const with_ = await captured('order-events', Buffer.from('{}'), { ...localstack, subject: 'An order' });
    strictEqual(new URLSearchParams(with_.call.init.body).get('Subject'), 'An order');
    const long = await captured('order-events', Buffer.from('{}'), { ...localstack, subject: 'x'.repeat(150) });
    strictEqual(new URLSearchParams(long.call.init.body).get('Subject').length, 100);
  });
});

describe('a FIFO topic', () => {
  it('gets a group id, without which SNS refuses the publish', async () => {
    const { call, result } = await captured('order-events.fifo', Buffer.from('{}'), { ...localstack, groupId: 'customer-7' });
    strictEqual(new URLSearchParams(call.init.body).get('MessageGroupId'), 'customer-7');
    strictEqual(result.fifo, true);
  });

  it('mints a fresh deduplication id per publish, so a run of identical bodies is a run', async () => {
    const first = await captured('order-events.fifo', Buffer.from('{"same":"body"}'), localstack);
    const second = await captured('order-events.fifo', Buffer.from('{"same":"body"}'), localstack);
    const idOf = (capture) => new URLSearchParams(capture.call.init.body).get('MessageDeduplicationId');
    ok(idOf(first), 'the first publish carries a deduplication id');
    notStrictEqual(idOf(first), idOf(second));
  });

  it('leaves both fields off a standard topic, which refuses them', async () => {
    const { call } = await captured('order-events', Buffer.from('{}'), { ...localstack, groupId: 'customer-7' });
    const form = new URLSearchParams(call.init.body);
    strictEqual(form.get('MessageGroupId'), null);
    strictEqual(form.get('MessageDeduplicationId'), null);
  });
});

describe('when it does not go', () => {
  it('reports the AWS error code rather than the status', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: false,
      status: 404,
      text: async () => '<ErrorResponse><Error><Code>NotFound</Code><Message>Topic does not exist</Message></Error></ErrorResponse>',
    });
    try {
      const result = await publish('order-events', Buffer.from('{}'), localstack);
      strictEqual(result.published, false);
      strictEqual(result.error, 'NotFound');
      strictEqual(result.status, 404);
    } finally {
      globalThis.fetch = real;
    }
  });

  it('says so rather than throwing when the endpoint is not there at all', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error('fetch failed');
    };
    try {
      deepStrictEqual(await publish('order-events', Buffer.from('{}'), localstack), { published: false, error: 'fetch failed' });
    } finally {
      globalThis.fetch = real;
    }
  });

  it('refuses a publish with no topic to publish to', async () => {
    deepStrictEqual(await publish('', Buffer.from('{}'), localstack), { published: false, error: 'No topic to publish to' });
  });
});

/**
 * The topic is not there yet, so it is made and the publish is sent again — the same conversation
 * lib/sqs.mjs has with a queue, checked the same way: `fetch` answers a script, every call is kept.
 */
describe('a topic that is not there yet', () => {
  const missing = { ok: false, status: 404, text: async () => '<ErrorResponse><Error><Code>NotFound</Code><Message>Topic does not exist</Message></Error></ErrorResponse>' };
  const made = { ok: true, status: 200, text: async () => '<CreateTopicResponse><CreateTopicResult><TopicArn>arn:aws:sns:eu-west-1:123456789012:orders</TopicArn></CreateTopicResult></CreateTopicResponse>' };
  const went = { ok: true, status: 200, text: async () => '<PublishResponse><PublishResult><MessageId>m-1</MessageId></PublishResult></PublishResponse>' };

  async function conversation(answers, topic, options = localstack) {
    const real = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init, form: new URLSearchParams(init.body) });
      return answers[calls.length - 1] ?? went;
    };
    try {
      return { result: await publish(topic, Buffer.from('{}'), options), calls };
    } finally {
      globalThis.fetch = real;
    }
  }

  it('creates the topic, publishes to the ARN the service answered with, and says that it did', async () => {
    const { result, calls } = await conversation([missing, made, went], 'orders');
    strictEqual(calls.length, 3);
    strictEqual(calls[1].form.get('Action'), 'CreateTopic');
    strictEqual(calls[1].form.get('Name'), 'orders');
    strictEqual(calls[2].form.get('Action'), 'Publish');
    // The service's ARN rather than the assembled one: the two differ exactly when the transport's
    // account or region was a guess.
    strictEqual(calls[2].form.get('TopicArn'), 'arn:aws:sns:eu-west-1:123456789012:orders');
    strictEqual(result.published, true);
    strictEqual(result.created, true);
    strictEqual(result.topicArn, 'arn:aws:sns:eu-west-1:123456789012:orders');
  });

  it('declares a .fifo name FIFO', async () => {
    const { calls } = await conversation([missing, made, went], 'orders.fifo');
    strictEqual(calls[1].form.get('Attributes.entry.1.key'), 'FifoTopic');
    strictEqual(calls[1].form.get('Attributes.entry.1.value'), 'true');
  });

  it('keeps the original refusal when the topic cannot be made', async () => {
    const denied = { ok: false, status: 403, text: async () => '<ErrorResponse><Error><Code>AuthorizationError</Code></Error></ErrorResponse>' };
    const { result, calls } = await conversation([missing, denied], 'orders');
    strictEqual(calls.length, 2);
    strictEqual(result.published, false);
    strictEqual(result.error, 'NotFound');
    strictEqual('created' in result, false);
  });
});
