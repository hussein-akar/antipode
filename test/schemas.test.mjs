/**
 * The catalogue, and the six things `save()` refuses because nothing downstream could catch them.
 *
 * That is the whole argument for judging any of this at save time. A Confluent-framed record is five
 * bytes and a body, and **the broker reads neither** — it takes the record whatever is in front of
 * it. So a schema that does not exist, a kind that does not match the format, an id that stands for
 * something else: every one of those is a successful delivery here and an exception in somebody
 * else's consumer, phrased as a complaint about a registry. The only place any of it is legible is
 * beside the line that was written wrong.
 *
 * `ANTIPODE_CONFIG_DIR` is set before the imports for the reason lib/schemas.mjs works it out from
 * the environment at module load: a static import would bind the real `config/` and the file cases
 * below would depend on what happens to be in somebody's checkout.
 */

import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

const configDir = mkdtempSync(join(tmpdir(), 'antipode-schemas-'));
mkdirSync(join(configDir, 'schemas'), { recursive: true });
writeFileSync(join(configDir, 'schemas', 'payment.json'), '{\n  "type": "object",\n  "title": "Payment"\n}\n');
process.env.ANTIPODE_CONFIG_DIR = configDir;
process.env.ANTIPODE_DATA_DIR = join(configDir, 'data');

const { definitionText, schemaFiles, schemaProblem, schemaText, SCHEMA_KINDS } = await import('../lib/schemas.mjs');
const { normalise, validate } = await import('../lib/config.mjs');

after(() => rmSync(configDir, { recursive: true, force: true }));

const problems = (world) => {
  const verdict = validate(normalise(world));
  return { errors: verdict.errors.map((entry) => entry.message), warnings: verdict.warnings.map((entry) => entry.message) };
};

/** A world with one Kafka channel, and whatever the caller wants said about its destination. */
const worldWith = (destination, extra = {}) => ({
  transports: [{ key: 'kafka', kind: 'kafka' }],
  channels: [{ key: 'ops', name: 'Operations', kind: 'kafka', destination: { transport: 'kafka', target: 'account-operations', ...destination } }],
  ...extra,
});

const JSON_SCHEMA = { key: 'account-operation', kind: 'json-schema', subject: 'account-operations-value', definition: { type: 'object' } };

// ---------------------------------------------------------------------------------------------

describe('where a definition comes from', () => {
  it('takes it inline, as an object or as text', () => {
    strictEqual(definitionText({ key: 's', definition: { type: 'object' } }), '{"type":"object"}');
    strictEqual(definitionText({ key: 's', definition: '{"type":"object"}' }), '{"type":"object"}');
  });

  it('reads it out of config/schemas/ when the entry names a file', () => {
    ok(schemaFiles().includes('payment.json'));
    strictEqual(schemaText({ key: 's', kind: 'json-schema', file: 'payment.json' }), '{"type":"object","title":"Payment"}');
  });

  it('cannot be talked out of the directory by a name that is a path', () => {
    const problem = schemaProblem({ key: 's', kind: 'json-schema', file: '../../etc/passwd' });
    ok(problem.includes('passwd'), problem);
    ok(problem.includes('not in config/schemas/'), problem);
  });

  it('refuses an entry that says the same thing twice', () => {
    // Not pedantry: one of the two is being ignored and there is no way to tell which from reading it.
    ok(schemaProblem({ key: 's', kind: 'json-schema', file: 'payment.json', definition: { type: 'string' } }).includes('both a file and an inline'));
  });

  it('refuses an entry that says nothing at all', () => {
    ok(schemaProblem({ key: 's', kind: 'json-schema', definition: null }).includes('defines nothing'));
  });

  it('canonicalises the text, which is what makes registration idempotent across a reformat', () => {
    const spaced = schemaText({ key: 's', kind: 'json-schema', definition: JSON.parse('{\n  "type":  "object"\n}') });
    strictEqual(spaced, '{"type":"object"}');
  });

  it('says which schema will not parse rather than leaving a JSON error on its own', () => {
    const problem = schemaProblem({ key: 'account-operation', kind: 'json-schema', definition: '{ not json' });
    ok(problem.startsWith("Schema 'account-operation' is not valid JSON"), problem);
  });

  it('refuses a kind this build cannot read, quoting it', () => {
    ok(!SCHEMA_KINDS.includes('thrift'), 'a kind arrives with its encoder, not before it');
    ok(schemaProblem({ key: 's', kind: 'thrift', definition: 'struct M {}' }).includes("has kind 'thrift'"));
  });
});

describe('normalise', () => {
  it('defaults a subject to the key, because a deserializer resolves by id and never asks', () => {
    const [schema] = normalise({ schemas: [{ key: 'account-operation', definition: { type: 'object' } }] }).schemas;
    strictEqual(schema.subject, 'account-operation');
    strictEqual(schema.kind, 'json-schema');
  });

  it('leaves an unrecognised kind alone so validate() can name it', () => {
    strictEqual(normalise({ schemas: [{ key: 's', kind: 'thrift' }] }).schemas[0].kind, 'thrift');
  });

  it('gives every config a schemas array, and an old one an empty one', () => {
    deepStrictEqual(normalise({}).schemas, []);
    deepStrictEqual(normalise({ services: [], channels: [] }).schemas, []);
  });

  it('leaves a destination that says nothing about framing unframed', () => {
    const [channel] = normalise(worldWith({})).channels;
    strictEqual(channel.destination.format, 'json');
    strictEqual(channel.destination.framing, null);
    strictEqual(channel.destination.schema, null);
  });
});

describe('what save() refuses', () => {
  it('accepts a world whose schema, format and registry all agree', () => {
    const verdict = problems(
      worldWith({ format: 'json-schema', schema: 'account-operation' }, {
        schemas: [JSON_SCHEMA],
        transports: [{ key: 'kafka', kind: 'kafka' }, { key: 'registry', kind: 'registry' }],
      }),
    );
    deepStrictEqual(verdict.errors, []);
    deepStrictEqual(verdict.warnings, []);
  });

  it('refuses a framed message that names no schema', () => {
    const { errors } = problems(worldWith({ format: 'json-schema' }));
    ok(errors.some((message) => message.includes("names no 'schema'")), errors.join(' | '));
  });

  it('refuses a schema key nothing in the catalogue defines, and lists what is there', () => {
    const { errors } = problems(worldWith({ format: 'json-schema', schema: 'payment' }, { schemas: [JSON_SCHEMA] }));
    ok(errors.some((message) => message.includes("does not define") && message.includes('account-operation')), errors.join(' | '));
  });

  it('refuses a schema whose kind disagrees with the format using it', () => {
    // The registry stores schema *text* and does not read it, so this resolves cleanly and then
    // fails in the consumer trying to read a JSON document with an Avro reader.
    const { errors } = problems(
      worldWith({ format: 'json-schema', schema: 'account-operation' }, {
        schemas: [{ key: 'account-operation', kind: 'avro', definition: { type: 'record', name: 'R', fields: [] } }],
      }),
    );
    ok(errors.some((message) => message.includes("but schema 'account-operation' has kind 'avro'")), errors.join(' | '));
  });

  it('refuses a framing it cannot write', () => {
    const { errors } = problems(worldWith({ format: 'json', framing: 'avro-single-object' }));
    ok(errors.some((message) => message.includes("framed as 'avro-single-object'")), errors.join(' | '));
  });

  it('refuses a definition that will not parse, once, at the schema rather than at every user', () => {
    const { errors } = problems(
      worldWith({ format: 'json-schema', schema: 'account-operation' }, {
        schemas: [{ ...JSON_SCHEMA, definition: '{ not json' }],
        transports: [{ key: 'kafka', kind: 'kafka' }, { key: 'registry', kind: 'registry' }],
      }),
    );
    strictEqual(errors.length, 1, errors.join(' | '));
    ok(errors[0].includes('not valid JSON'));
  });
});

describe('what save() only warns about', () => {
  it('names the property and the consequence when nothing says where the registry is', () => {
    const { errors, warnings } = problems(worldWith({ format: 'json-schema', schema: 'account-operation' }, { schemas: [JSON_SCHEMA] }));
    deepStrictEqual(errors, []);
    // A warning because the bytes are right either way. What is missing is an address this server
    // cannot tell the app, so it says the setting the app has to be given.
    ok(warnings.some((message) => message.includes('schema.registry.url')), warnings.join(' | '));
  });

  it('does not ask for a registry on a queue, where a schema format is the bare message', () => {
    // A protobuf on SQS is base64 in the body and parseFrom on the way out; nothing resolves an id,
    // so a warning naming schema.registry.url would be sending somebody to configure the wrong thing.
    const PROTO = { key: 'result', kind: 'protobuf', definition: 'syntax = "proto3"; message Result { string reference = 1; }' };
    const queued = problems({
      transports: [{ key: 'sqs', kind: 'sqs' }],
      channels: [{ key: 'results', name: 'Results', kind: 'sqs', destination: { transport: 'sqs', target: 'payments-results', format: 'protobuf', schema: 'result' } }],
      schemas: [PROTO],
    });
    deepStrictEqual(queued.errors, []);
    ok(!queued.warnings.some((message) => message.includes('schema.registry.url')), queued.warnings.join(' | '));
    // The same message on a topic carries the id, and the warning is right there.
    const topic = problems(worldWith({ format: 'protobuf', schema: 'result' }, { schemas: [PROTO] }));
    ok(topic.warnings.some((message) => message.includes('schema.registry.url')), topic.warnings.join(' | '));
  });

  it('says a schema on a message that reads it nowhere is doing nothing', () => {
    const { warnings } = problems(worldWith({ format: 'json', schema: 'account-operation' }, { schemas: [JSON_SCHEMA] }));
    ok(warnings.some((message) => message.includes('nothing reads it')), warnings.join(' | '));
  });

  it('still says nothing about a world that has no schemas in it at all', () => {
    const { errors, warnings } = problems(worldWith({ format: 'json', keyFormat: 'string', key: '{{ values.id }}' }));
    deepStrictEqual(errors, []);
    deepStrictEqual(warnings, []);
  });
});

describe("an endpoint's emit", () => {
  it('is judged by the same rules as a channel, since it reaches the same encoder', () => {
    const { errors } = problems({
      transports: [{ key: 'kafka', kind: 'kafka' }],
      services: [
        {
          key: 'ledger',
          name: 'Ledger',
          endpoints: [
            {
              method: 'POST',
              path: '/api/payments',
              respond: { emit: [{ transport: 'kafka', target: 'payments', format: 'json-schema', schema: 'nope' }] },
            },
          ],
        },
      ],
    });
    ok(errors.some((message) => message.includes("names schema 'nope'")), errors.join(' | '));
  });
});

// ---------------------------------------------------------------------------------------------

/**
 * The folder is more than a place to put one file. A `.proto` imports a sibling; an `.avsc` names a
 * type another `.avsc` defines; a consumer will want the imports as references. All of that is read
 * off `config/schemas/` without being told, which is what lets somebody copy the service's schema
 * files in and be done.
 */
const { compiledSchema, readImport, removeSchemaFile, schemaFileEntries, schemaFileText, schemaReferences, schemaRoutes, schemaWarning, writeSchemaFile } =
  await import('../lib/schemas.mjs');
const { byId, idFor, versionAt } = await import('../lib/registry.mjs');
const schemasDir = join(configDir, 'schemas');

const MONEY = 'syntax = "proto3"; package acme.common; message Money { string currency = 1; int64 cents = 2; }';
const PAYMENT = 'syntax = "proto3"; package acme; import "common/money.proto"; message Payment { acme.common.Money amount = 1; }';

describe('the other files in the folder', () => {
  writeFileSync(join(schemasDir, 'address.avsc'), JSON.stringify({ type: 'record', name: 'Address', namespace: 'com.shop', fields: [{ name: 'city', type: 'string' }] }));
  writeFileSync(join(schemasDir, 'customer.avsc'), JSON.stringify({ type: 'record', name: 'Customer', namespace: 'com.shop', fields: [{ name: 'home', type: 'Address' }, { name: 'work', type: ['null', 'Address'] }] }));
  mkdirSync(join(schemasDir, 'common'), { recursive: true });
  writeFileSync(join(schemasDir, 'common', 'money.proto'), MONEY);
  writeFileSync(join(schemasDir, 'payment.proto'), PAYMENT);
  writeFileSync(join(schemasDir, 'flat.proto'), 'syntax = "proto3"; package acme; import "some/where/else/money.proto"; message Flat { acme.common.Money m = 1; }');
  writeFileSync(join(schemasDir, 'ping.proto'), 'syntax = "proto3"; import "google/api/annotations.proto"; import "google/protobuf/timestamp.proto"; message Ping { google.protobuf.Timestamp at = 1; }');
  writeFileSync(join(schemasDir, 'lonely.proto'), 'syntax = "proto3"; import "gone.proto"; message Lonely { gone.Thing t = 1; }');

  it('fills an Avro type in from the file beside it, so the registered text is whole', () => {
    const entry = { key: 'customer', kind: 'avro', file: 'customer.avsc' };
    strictEqual(schemaProblem(entry), null);
    const text = JSON.parse(schemaText(entry));
    strictEqual(text.fields[0].type.name, 'Address', 'written in at its first mention');
    deepStrictEqual(text.fields[1].type, ['null', 'Address'], 'and named at the second');
    strictEqual(compiledSchema(entry).encode({ home: { city: 'Lyon' }, work: null }).toString('hex'), '084c796f6e00');
  });

  it('reads a .proto import by its path, or by its last segment when the folder is flat', () => {
    strictEqual(readImport('common/money.proto'), MONEY);
    strictEqual(readImport('some/where/else/money.proto'), MONEY, 'a repository tree copied in flat');
    strictEqual(readImport('../../etc/passwd'), null, 'a path is not a name');
    strictEqual(readImport(''), null);
    strictEqual(schemaProblem({ key: 'payment', kind: 'protobuf', file: 'payment.proto' }), null);
    strictEqual(schemaProblem({ key: 'flat', kind: 'protobuf', file: 'flat.proto' }), null);
  });

  it('names the file when a type comes from an import that is not there', () => {
    const problem = schemaProblem({ key: 'lonely', kind: 'protobuf', file: 'lonely.proto' });
    ok(problem.includes('it imports "gone.proto", which was not found'), problem);
  });

  it('registers what a .proto imports as references, each under the path it was imported by', () => {
    deepStrictEqual(schemaReferences({ key: 'payment', kind: 'protobuf', file: 'payment.proto' }), [
      { name: 'common/money.proto', subject: 'common/money.proto', text: MONEY, references: [] },
    ]);
    const id = idFor({ key: 'payment', kind: 'protobuf', subject: 'payments-value', file: 'payment.proto' });
    deepStrictEqual(byId(id).references, [{ name: 'common/money.proto', subject: 'common/money.proto', version: 1 }]);
    strictEqual(versionAt('common/money.proto', 'latest').schema, MONEY);
    deepStrictEqual(schemaReferences({ key: 'ping', kind: 'protobuf', file: 'ping.proto' }), [], 'nothing for a built-in, and nothing for a file that is not there');
  });

  it('warns about an import that is not in the folder when nothing here needed it, and never about a built-in one', () => {
    const warning = schemaWarning({ key: 'ping', kind: 'protobuf', file: 'ping.proto' });
    ok(warning.includes('"google/api/annotations.proto"'), warning);
    ok(!warning.includes('timestamp'), warning);
    strictEqual(schemaWarning({ key: 'payment', kind: 'protobuf', file: 'payment.proto' }), null);
    const { errors, warnings } = problems({ schemas: [{ key: 'ping', kind: 'protobuf', file: 'ping.proto' }] });
    deepStrictEqual(errors, []);
    ok(warnings.some((message) => message.includes('google/api/annotations.proto')), warnings.join('\n'));
  });
});

describe('putting a file in the folder', () => {
  const route = (method, path) => schemaRoutes.find((candidate) => candidate.method === method && candidate.pattern.test(path));
  const call = (method, path, body = null) => {
    const found = route(method, path);
    ok(found, `no route for ${method} ${path}`);
    return found.handler({ params: found.pattern.exec(path).slice(1), body });
  };

  it('writes it, lists it, reads it back and removes it', () => {
    const written = writeSchemaFile('orders.proto', 'syntax = "proto3"; message Order {}');
    strictEqual(written.name, 'orders.proto');
    ok(schemaFiles().includes('orders.proto'));
    ok(schemaFileEntries().some((entry) => entry.name === 'orders.proto' && entry.bytes > 0));
    strictEqual(schemaFileText('orders.proto'), 'syntax = "proto3"; message Order {}');
    strictEqual(removeSchemaFile('orders.proto'), true);
    strictEqual(removeSchemaFile('orders.proto'), false);
    strictEqual(schemaFileText('orders.proto'), null);
  });

  it('keeps a name inside the folder and refuses nothing at all', () => {
    strictEqual(writeSchemaFile('../../escape.proto', 'syntax = "proto3";').name, 'escape.proto');
    removeSchemaFile('escape.proto');
    ok(/needs a name/.test((() => { try { writeSchemaFile('', 'x'); } catch (e) { return e.message; } })()));
    ok(/is empty/.test((() => { try { writeSchemaFile('blank.proto', ''); } catch (e) { return e.message; } })()));
  });

  it('has the two doors the asset store has: a JSON envelope for the designer, the bytes for curl', () => {
    const posted = call('POST', '/__admin/schemas', { name: 'events.avsc', text: '{"type":"record","name":"E","fields":[]}' });
    strictEqual(posted.status, 201);
    strictEqual(posted.body.file.name, 'events.avsc');
    strictEqual(posted.body.replaced, false);
    const put = call('PUT', '/__admin/schemas/events.avsc', Buffer.from('{"type":"record","name":"E2","fields":[]}'));
    strictEqual(put.status, 200);
    strictEqual(put.body.replaced, true);
    strictEqual(call('GET', '/__admin/schemas/events.avsc').body, '{"type":"record","name":"E2","fields":[]}');
    const listed = call('GET', '/__admin/schemas').body;
    ok(listed.files.some((entry) => entry.name === 'events.avsc'));
    ok(listed.builtIn.includes('google/protobuf/timestamp.proto'), 'says which imports need no file');
    strictEqual(call('DELETE', '/__admin/schemas/events.avsc').status, 204);
    strictEqual(call('GET', '/__admin/schemas/events.avsc').status, 404);
    strictEqual(call('POST', '/__admin/schemas', { name: 'x.proto' }).status, 400);
    strictEqual(call('PUT', '/__admin/schemas/x.proto', null).status, 400);
  });
});
