/**
 * SigV4, and the one thing about AWS that cannot be checked by looking.
 *
 * Everything else lib/aws.mjs does is legible — a base64 fallback, an error code dug out of two
 * shapes — and would be caught by anybody reading the request. The signature is not. It is a hex
 * string that is either exactly right or worthless, the failure is a `403 SignatureDoesNotMatch`
 * that names nothing, and there is no AWS account in CI to find that out against. So the first two
 * tests here are AWS's own published vectors, run against this implementation: the derived signing
 * key from the docs, and `get-vanilla` from the SigV4 test suite, byte for byte.
 *
 * That is why `signingKey` and `signedHeaders` take a `service` at all. Every worked example AWS
 * publishes is for some *other* service — `iam`, or the literal `service` — so a constant inside the
 * module would have made the only real check in the world unrunnable. Two services use this file
 * now, which settles the question a different way.
 */

import { deepStrictEqual, match, strictEqual } from 'node:assert/strict';
import { describe, it } from 'node:test';

const { attributesFrom, bodyOf, clean, errorCodeOf, isText, messageIdOf, regionFrom, signedHeaders, signingKey } =
  await import('../lib/aws.mjs');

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
      service: 'sqs',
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
      service: 'sqs',
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: AWS_EXAMPLE_SECRET,
      now: new Date('2015-08-30T12:36:00Z'),
    });
    strictEqual(headers['X-Amz-Content-Sha256'], undefined);
    match(headers.Authorization, /SignedHeaders=host;x-amz-date,/);
  });
});


describe('reading what came back', () => {
  it('digs the error code out of the JSON protocol’s shape', () => {
    strictEqual(errorCodeOf('{"__type":"com.amazonaws.sqs#QueueDoesNotExist","message":"nope"}'), 'QueueDoesNotExist');
  });

  it('and out of the query protocol’s XML', () => {
    strictEqual(errorCodeOf('<ErrorResponse><Error><Code>SignatureDoesNotMatch</Code></Error></ErrorResponse>'), 'SignatureDoesNotMatch');
  });

  it('has no code for an answer that is neither, rather than a fragment of one', () => {
    strictEqual(errorCodeOf('502 Bad Gateway'), null);
  });

  it('finds the message id in either shape', () => {
    strictEqual(messageIdOf('{"MessageId":"m-1"}'), 'm-1');
    strictEqual(messageIdOf('<PublishResponse><PublishResult><MessageId>m-2</MessageId></PublishResult></PublishResponse>'), 'm-2');
    // A stand-in that mints none is not a failure: the message is still where it was sent.
    strictEqual(messageIdOf('<PublishResponse/>'), null);
  });
});

describe('a region read off a real host', () => {
  it('overrules whatever was configured, for either service', () => {
    // The failure this prevents is the one that reads like a credential problem and is not: an
    // eu-west-1 endpoint signed as us-east-1 comes back SignatureDoesNotMatch.
    strictEqual(regionFrom('https://sqs.eu-west-1.amazonaws.com/1/q', 'sqs', 'us-east-1'), 'eu-west-1');
    strictEqual(regionFrom('https://sns.ap-south-1.amazonaws.com/', 'sns', 'us-east-1'), 'ap-south-1');
  });

  it('keeps the configured one for a local endpoint, which names no region', () => {
    strictEqual(regionFrom('http://localstack:4566/', 'sqs', 'eu-central-1'), 'eu-central-1');
    strictEqual(regionFrom('http://localstack:4566/', 'sns', 'eu-central-1'), 'eu-central-1');
  });
});

describe('a body that has to travel as text', () => {
  it('sends text as text', () => {
    const { text, body } = bodyOf(Buffer.from('{"id":"o-1"}'));
    strictEqual(text, true);
    strictEqual(body, '{"id":"o-1"}');
  });

  it('base64s bytes that are not valid UTF-8, because neither service carries bytes', () => {
    const avro = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x01, 0xff, 0xfe, 0x02]);
    const { text, body } = bodyOf(avro);
    strictEqual(text, false);
    strictEqual(body, avro.toString('base64'));
  });

  it('treats an empty payload as text, not as bytes nobody can decode', () => {
    strictEqual(isText(Buffer.alloc(0)), true);
  });

  it('base64s what the sender says is binary, even when the bytes happen to read as text', () => {
    // A protobuf of short strings: 0a 05 "PAY-1" — every byte valid UTF-8, none of it text. Left to
    // the bytes, this went out raw and the next message, with a varint in it, went out base64.
    const protobuf = Buffer.from('0a055041592d31', 'hex');
    strictEqual(bodyOf(protobuf).text, true, 'the bytes alone say text');
    const { text, body } = bodyOf(protobuf, { binary: true });
    strictEqual(text, false);
    strictEqual(body, protobuf.toString('base64'));
    strictEqual(bodyOf(Buffer.from('{"id":1}'), { binary: false }).text, true);
  });

  it('says which it was, so a listener is not left to guess at a string of A-Za-z0-9', () => {
    deepStrictEqual(attributesFrom({}, false), { 'Content-Transfer-Encoding': { DataType: 'String', StringValue: 'base64' } });
    deepStrictEqual(attributesFrom({}, true), {});
    deepStrictEqual(attributesFrom({ trace: 'abc' }, true), { trace: { DataType: 'String', StringValue: 'abc' } });
  });
});

describe('a setting left blank', () => {
  it('does not override a default — an empty field is "I did not say"', () => {
    deepStrictEqual(clean({ region: '', accountId: null, endpoint: undefined, protocol: 'query' }), { protocol: 'query' });
  });

  it('keeps a zero, which is a value somebody chose', () => {
    deepStrictEqual(clean({ delaySeconds: 0 }), { delaySeconds: 0 });
  });
});
