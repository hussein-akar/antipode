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
    ok(!SCHEMA_KINDS.includes('protobuf'), 'protobuf arrives with its encoder, not before it');
    ok(schemaProblem({ key: 's', kind: 'protobuf', definition: 'message M {}' }).includes("has kind 'protobuf'"));
  });
});

describe('normalise', () => {
  it('defaults a subject to the key, because a deserializer resolves by id and never asks', () => {
    const [schema] = normalise({ schemas: [{ key: 'account-operation', definition: { type: 'object' } }] }).schemas;
    strictEqual(schema.subject, 'account-operation');
    strictEqual(schema.kind, 'json-schema');
  });

  it('leaves an unrecognised kind alone so validate() can name it', () => {
    strictEqual(normalise({ schemas: [{ key: 's', kind: 'protobuf' }] }).schemas[0].kind, 'protobuf');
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
