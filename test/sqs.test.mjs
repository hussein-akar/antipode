/**
 * SQS, and the one thing about it that cannot be checked by looking: the signature.
 *
 * Everything else this module does is legible — a URL built from three fields, a form body, a base64
 * fallback — and would be caught by anybody reading the request. SigV4 is not. It is a hex string
 * that is either exactly right or worthless, the failure is a `403 SignatureDoesNotMatch` that names
 * nothing, and there is no queue in CI to find out against. So the first two tests here are AWS's own
 * published vectors, run against this implementation: the derived signing key from the docs, and
 * `get-vanilla` from the SigV4 test suite, byte for byte.
 *
 * That is why `signingKey` and `signedHeaders` take a `service` at all. Every worked example AWS
 * publishes is for some *other* service — `iam`, or the literal `service` — so a constant `sqs`
 * inside the module would have made the only real check in the world unrunnable.
 *
 * The rest holds the decisions that are easy to undo by accident: that a queue name and a queue URL
 * are both accepted, that a real region beats a configured one, that bytes which are not text become
 * base64 *and say so*, and that a FIFO queue gets a fresh deduplication id per message — without
 * which `count: 200` is one delivery and 199 silent drops.
 */

import { deepStrictEqual, match, notStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { describe, it } from 'node:test';

const { queueUrlFor, regionFor, sendMessage, signedHeaders, signingKey } = await import('../lib/sqs.mjs');

const AWS_EXAMPLE_SECRET = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';

describe('SigV4, against AWS’s published vectors', () => {
  it('derives the signing key the docs derive', () => {
    strictEqual(
      signingKey(AWS_EXAMPLE_SECRET, '20150830', 'us-east-1', 'iam').toString('hex'),
      'c4afb1cc5771d871763a393e44b703571b55cc28424d1a5e86da6ed3c154a4b9',
    );
  });

  it('signs get-vanilla from the SigV4 test suite byte for byte', () => {
    const headers = signedHeaders({
      method: 'GET',
      url: 'https://example.amazonaws.com/',
      body: '',
      region: 'us-east-1',
      service: 'service',
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: AWS_EXAMPLE_SECRET,
      now: new Date('2015-08-30T12:36:00Z'),
    });
    strictEqual(
      headers.Authorization,
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, ' +
        'SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    );
  });

  it('signs the session token when there is one, because a temporary credential is refused without it', () => {
    const headers = signedHeaders({
      method: 'POST',
      url: 'https://sqs.eu-west-1.amazonaws.com/',
      body: '{}',
      region: 'eu-west-1',
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: AWS_EXAMPLE_SECRET,
      sessionToken: 'a-temporary-token',
      now: new Date('2015-08-30T12:36:00Z'),
    });
    strictEqual(headers['X-Amz-Security-Token'], 'a-temporary-token');
    match(headers.Authorization, /SignedHeaders=host;x-amz-date;x-amz-security-token/);
  });

  it('does not sign x-amz-content-sha256, which is S3’s requirement and not this one', () => {
    const headers = signedHeaders({
      method: 'POST',
      url: 'https://sqs.eu-west-1.amazonaws.com/',
      body: '{}',
      region: 'eu-west-1',
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: AWS_EXAMPLE_SECRET,
      now: new Date('2015-08-30T12:36:00Z'),
    });
    strictEqual(headers['X-Amz-Content-Sha256'], undefined);
    match(headers.Authorization, /SignedHeaders=host;x-amz-date,/);
  });
});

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
