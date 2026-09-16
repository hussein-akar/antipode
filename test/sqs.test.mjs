/**
 * SQS: the shape of one request, and the three things it does that a config would otherwise get
 * wrong.
 *
 * The signature is not here — it moved to test/aws.test.mjs with the signer, which is the whole
 * point of lib/aws.mjs existing. What is left is what is actually SQS's: that a queue name and a
 * queue URL are both accepted, that a real region beats a configured one, that bytes which are not
 * text become base64 *and say so*, and that a FIFO queue gets a fresh deduplication id per message —
 * without which `count: 200` is one delivery and 199 silent drops.
 */

import { deepStrictEqual, notStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { describe, it } from 'node:test';

const { queueUrlFor, regionFor, sendMessage } = await import('../lib/sqs.mjs');

describe('where a queue is', () => {
  const local = { endpoint: 'http://localstack:4566', region: 'us-east-1', accountId: '000000000000' };

  it('builds the URL from a bare name, which is what a channel writes', () => {
    strictEqual(queueUrlFor('order-events', local), 'http://localstack:4566/000000000000/order-events');
  });

  it('derives a real host from the region when no endpoint is configured', () => {
    strictEqual(
      queueUrlFor('order-events', { endpoint: '', region: 'eu-west-1', accountId: '123456789012' }),
      'https://sqs.eu-west-1.amazonaws.com/123456789012/order-events',
    );
  });

  it('takes a full URL as one, because that is what the AWS console hands you', () => {
    const url = 'https://sqs.ap-south-1.amazonaws.com/123456789012/order-events';
    strictEqual(queueUrlFor(url, local), url);
  });

  it('does not double the slash on an endpoint somebody ended with one', () => {
    strictEqual(queueUrlFor('q', { ...local, endpoint: 'http://localstack:4566/' }), 'http://localstack:4566/000000000000/q');
  });

  it('has no URL for no queue, rather than one pointing at the account root', () => {
    strictEqual(queueUrlFor('', local), '');
    strictEqual(queueUrlFor(null, local), '');
  });
});

describe('which region it signs for', () => {
  it('reads it out of a real SQS host, which overrules whatever was configured', () => {
    // The failure this prevents is the one that reads like a credential problem and is not: a
    // eu-west-1 queue signed as us-east-1 comes back SignatureDoesNotMatch.
    strictEqual(regionFor('https://sqs.eu-west-1.amazonaws.com/123456789012/q', 'us-east-1'), 'eu-west-1');
  });

  it('keeps the configured one for a local endpoint, which names no region', () => {
    strictEqual(regionFor('http://localstack:4566/000000000000/q', 'eu-central-1'), 'eu-central-1');
  });
});

/**
 * The request itself, without a queue: `fetch` is replaced for the duration and the call is read off
 * what it was handed. Nothing here asserts on the signature — the vectors above do that — only on
 * what was in the message.
 */
async function captured(queue, bytes, options, answer = '{"MessageId":"m-1"}') {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, text: async () => answer };
  };
  try {
    const result = await sendMessage(queue, bytes, options);
    return { result, call: calls[0], calls };
  } finally {
    globalThis.fetch = real;
  }
}

const localstack = {
  endpoint: 'http://localstack:4566',
  region: 'us-east-1',
  accountId: '000000000000',
  accessKeyId: 'test',
  secretAccessKey: 'test',
};

describe('what goes on the queue', () => {
  it('sends the body as text, addressed to the endpoint root under the JSON protocol', async () => {
    const { result, call } = await captured('order-events', Buffer.from('{"id":"o-1"}'), localstack);
    strictEqual(call.url, 'http://localstack:4566/');
    strictEqual(call.init.headers['x-amz-target'], 'AmazonSQS.SendMessage');
    strictEqual(call.init.headers['content-type'], 'application/x-amz-json-1.0');
    deepStrictEqual(JSON.parse(call.init.body), {
      QueueUrl: 'http://localstack:4566/000000000000/order-events',
      MessageBody: '{"id":"o-1"}',
    });
    strictEqual(result.published, true);
    strictEqual(result.messageId, 'm-1');
    strictEqual(result.encoding, 'text');
  });

  it('base64s bytes that are not text, and says so on the message rather than leaving it to be guessed', async () => {
    // An Avro record: a byte sequence that is not valid UTF-8. SQS carries a string, so the only
    // honest thing to do is encode it and tell the receiver, or it parses the base64 as the record.
    const avro = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x01, 0xff, 0xfe, 0x02]);
    const { result, call } = await captured('order-events', avro, localstack);
    const sent = JSON.parse(call.init.body);
    strictEqual(sent.MessageBody, avro.toString('base64'));
    deepStrictEqual(sent.MessageAttributes['Content-Transfer-Encoding'], { DataType: 'String', StringValue: 'base64' });
    strictEqual(result.encoding, 'base64');
  });

  it('base64s an encoded record whatever its bytes look like, when the sender says it is one', async () => {
    // "Protobuf on SQS" is base64 in the body and the consumer's own parseFrom on the way out. A
    // message of short strings is valid UTF-8 by accident, and used to go out raw.
    const protobuf = Buffer.from('0a055041592d311207534554544c4544', 'hex');
    const { result, call } = await captured('order-events', protobuf, { ...localstack, binary: true });
    const sent = JSON.parse(call.init.body);
    strictEqual(sent.MessageBody, protobuf.toString('base64'));
    deepStrictEqual(sent.MessageAttributes['Content-Transfer-Encoding'], { DataType: 'String', StringValue: 'base64' });
    strictEqual(result.encoding, 'base64');
    // And a JSON document is still text, because that is what it is.
    const json = await captured('order-events', Buffer.from('{"id":"o-1"}'), { ...localstack, binary: false });
    strictEqual(JSON.parse(json.call.init.body).MessageBody, '{"id":"o-1"}');
  });

  it('carries headers as message attributes, which is how a header-driven listener routes', async () => {
    const { call } = await captured('order-events', Buffer.from('{}'), { ...localstack, headers: { __TypeId__: 'OrderPlaced' } });
    deepStrictEqual(JSON.parse(call.init.body).MessageAttributes, {
      __TypeId__: { DataType: 'String', StringValue: 'OrderPlaced' },
    });
  });

  it('sends no attributes at all when there are none, rather than an empty object', async () => {
    const { call } = await captured('order-events', Buffer.from('{}'), localstack);
    strictEqual('MessageAttributes' in JSON.parse(call.init.body), false);
  });

  it('flattens the same message into form fields under the query protocol', async () => {
    const { call } = await captured(
      'order-events',
      Buffer.from('{"id":"o-1"}'),
      { ...localstack, protocol: 'query', headers: { trace: 'abc' } },
      '<SendMessageResponse><MessageId>m-2</MessageId></SendMessageResponse>',
    );
    // Addressed to the queue itself here, not the root, which is what the older protocol expects.
    strictEqual(call.url, 'http://localstack:4566/000000000000/order-events');
    strictEqual(call.init.headers['content-type'], 'application/x-www-form-urlencoded');
    strictEqual(call.init.headers['x-amz-target'], undefined);
    const form = new URLSearchParams(call.init.body);
    strictEqual(form.get('Action'), 'SendMessage');
    strictEqual(form.get('Version'), '2012-11-05');
    strictEqual(form.get('MessageBody'), '{"id":"o-1"}');
    strictEqual(form.get('MessageAttribute.1.Name'), 'trace');
    strictEqual(form.get('MessageAttribute.1.Value.StringValue'), 'abc');
  });

  it('reads the message id out of the query protocol’s XML too', async () => {
    const { result } = await captured(
      'order-events',
      Buffer.from('{}'),
      { ...localstack, protocol: 'query' },
      '<SendMessageResponse><SendMessageResult><MessageId>m-2</MessageId></SendMessageResult></SendMessageResponse>',
    );
    strictEqual(result.messageId, 'm-2');
  });

  it('holds a message back when the transport asks for a delay, and not when it says zero', async () => {
    const delayed = await captured('order-events', Buffer.from('{}'), { ...localstack, delaySeconds: 10 });
    strictEqual(JSON.parse(delayed.call.init.body).DelaySeconds, 10);
    // The default, and the string a text field writes for it — "0" is truthy, which is exactly how
    // every message would have carried a pointless DelaySeconds.
    for (const off of [0, '0', '']) {
      const { call } = await captured('order-events', Buffer.from('{}'), { ...localstack, delaySeconds: off });
      strictEqual('DelaySeconds' in JSON.parse(call.init.body), false, `delaySeconds: ${JSON.stringify(off)}`);
    }
  });
});

describe('a FIFO queue', () => {
  it('gets a group id, without which SQS refuses the message outright', async () => {
    const { call } = await captured('order-events.fifo', Buffer.from('{}'), { ...localstack, groupId: 'customer-7' });
    strictEqual(JSON.parse(call.init.body).MessageGroupId, 'customer-7');
  });

  it('falls back to a group rather than sending none, since none is a 400 and not a default', async () => {
    const { call } = await captured('order-events.fifo', Buffer.from('{}'), localstack);
    strictEqual(JSON.parse(call.init.body).MessageGroupId, 'antipode');
  });

  it('mints a fresh deduplication id per message, so a run of identical bodies is a run', async () => {
    // The one that matters. SQS deduplicates a repeat within five minutes and reports every drop as
    // a success, so a shared id turns `count: 200` into one delivery and 199 that never existed.
    const first = await captured('order-events.fifo', Buffer.from('{"same":"body"}'), localstack);
    const second = await captured('order-events.fifo', Buffer.from('{"same":"body"}'), localstack);
    const idOf = (capture) => JSON.parse(capture.call.init.body).MessageDeduplicationId;
    ok(idOf(first), 'the first message carries a deduplication id');
    notStrictEqual(idOf(first), idOf(second));
  });

  it('leaves both fields off a standard queue, which refuses them', async () => {
    const { call } = await captured('order-events', Buffer.from('{}'), { ...localstack, groupId: 'customer-7' });
    const sent = JSON.parse(call.init.body);
    strictEqual('MessageGroupId' in sent, false);
    strictEqual('MessageDeduplicationId' in sent, false);
  });
});

describe('when it does not go', () => {
  it('reports the AWS error code rather than the status, because the status says nothing', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: false,
      status: 400,
      text: async () => '{"__type":"com.amazonaws.sqs#QueueDoesNotExist","message":"The specified queue does not exist."}',
    });
    try {
      const result = await sendMessage('order-events', Buffer.from('{}'), localstack);
      strictEqual(result.published, false);
      strictEqual(result.error, 'QueueDoesNotExist');
      strictEqual(result.status, 400);
    } finally {
      globalThis.fetch = real;
    }
  });

  it('digs the same code out of the query protocol’s XML', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: false,
      status: 403,
      text: async () => '<ErrorResponse><Error><Code>SignatureDoesNotMatch</Code></Error></ErrorResponse>',
    });
    try {
      const result = await sendMessage('order-events', Buffer.from('{}'), { ...localstack, protocol: 'query' });
      strictEqual(result.error, 'SignatureDoesNotMatch');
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
      const result = await sendMessage('order-events', Buffer.from('{}'), localstack);
      deepStrictEqual(result, { published: false, error: 'fetch failed' });
    } finally {
      globalThis.fetch = real;
    }
  });

  it('refuses a delivery with no queue to send to', async () => {
    deepStrictEqual(await sendMessage('', Buffer.from('{}'), localstack), { published: false, error: 'No queue to send to' });
  });
});

/**
 * The queue is not there yet — a fresh LocalStack, a name nobody ran `create-queue` for — so it is
 * made and the message is sent again. `fetch` answers a scripted sequence and every call is kept,
 * so what is checked is the conversation: a refusal, a CreateQueue, a send that went.
 */
describe('a queue that is not there yet', () => {
  const missing = { ok: false, status: 400, text: async () => '{"__type":"com.amazonaws.sqs#QueueDoesNotExist","message":"The specified queue does not exist."}' };
  const made = { ok: true, status: 200, text: async () => '{"QueueUrl":"http://localstack:4566/000000000000/order-events"}' };
  const went = { ok: true, status: 200, text: async () => '{"MessageId":"m-1"}' };

  async function conversation(answers, queue, options = localstack) {
    const real = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      return answers[calls.length - 1] ?? went;
    };
    try {
      return { result: await sendMessage(queue, Buffer.from('{}'), options), calls };
    } finally {
      globalThis.fetch = real;
    }
  }

  it('creates the queue and sends again, and says that it did', async () => {
    const { result, calls } = await conversation([missing, made, went], 'order-events');
    strictEqual(calls.length, 3);
    strictEqual(calls[1].init.headers['x-amz-target'], 'AmazonSQS.CreateQueue');
    deepStrictEqual(JSON.parse(calls[1].init.body), { QueueName: 'order-events' });
    strictEqual(calls[2].init.headers['x-amz-target'], 'AmazonSQS.SendMessage');
    strictEqual(result.published, true);
    strictEqual(result.created, true);
    strictEqual(result.messageId, 'm-1');
  });

  it('declares a .fifo name FIFO, since SQS refuses to make a standard queue under that suffix', async () => {
    const { calls } = await conversation([missing, made, went], 'order-events.fifo');
    deepStrictEqual(JSON.parse(calls[1].init.body), { QueueName: 'order-events.fifo', Attributes: { FifoQueue: 'true' } });
  });

  it('speaks the query protocol’s CreateQueue when that is what the transport speaks', async () => {
    const queryMissing = { ok: false, status: 400, text: async () => '<ErrorResponse><Error><Code>AWS.SimpleQueueService.NonExistentQueue</Code></Error></ErrorResponse>' };
    const { result, calls } = await conversation([queryMissing, made, went], 'order-events.fifo', { ...localstack, protocol: 'query' });
    const form = new URLSearchParams(calls[1].init.body);
    strictEqual(form.get('Action'), 'CreateQueue');
    strictEqual(form.get('QueueName'), 'order-events.fifo');
    strictEqual(form.get('Attribute.1.Name'), 'FifoQueue');
    strictEqual(calls[1].url, 'http://localstack:4566/', 'addressed to the endpoint, not to a queue that is not there');
    strictEqual(result.published, true);
  });

  it('keeps the original refusal when the queue cannot be made, rather than reporting the second one', async () => {
    const denied = { ok: false, status: 403, text: async () => '{"__type":"com.amazonaws.sqs#AccessDenied"}' };
    const { result, calls } = await conversation([missing, denied], 'order-events');
    strictEqual(calls.length, 2);
    strictEqual(result.published, false);
    strictEqual(result.error, 'QueueDoesNotExist');
    strictEqual('created' in result, false);
  });

  it('does not try to make a queue for any other refusal', async () => {
    const denied = { ok: false, status: 403, text: async () => '{"__type":"com.amazonaws.sqs#AccessDenied"}' };
    const { result, calls } = await conversation([denied], 'order-events');
    strictEqual(calls.length, 1);
    strictEqual(result.error, 'AccessDenied');
  });
});
