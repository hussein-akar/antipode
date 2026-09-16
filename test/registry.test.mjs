/**
 * The registry, and the one property everything else rests on: an id means the same thing tomorrow.
 *
 * A schema id is four bytes in front of a record that is already on a topic. Nothing about it is
 * self-describing — it is a number, and the only thing that makes it correct is that the registry
 * still answers the same way when it is asked. So the test that matters here is not "register
 * returns 1"; it is the one that throws the module away, re-imports it against the same directory,
 * and asks again.
 *
 * `ANTIPODE_DATA_DIR` is set before the first import on purpose: lib/store.mjs reads it at module
 * load, so a static import at the top of this file would bind the real `data/` and these tests would
 * write into somebody's world.
 */

import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

const dataDir = mkdtempSync(join(tmpdir(), 'antipode-registry-'));
process.env.ANTIPODE_DATA_DIR = dataDir;

const { byId, idFor, lookup, register, registryRoutes, resetRegistry, snapshot, subjectNames, syncSchemas, versionAt, versionsOf } =
  await import('../lib/registry.mjs');

after(() => rmSync(dataDir, { recursive: true, force: true }));

const ACCOUNT = JSON.stringify({ type: 'object', properties: { customerId: { type: 'string' } } });
const PAYMENT = JSON.stringify({ type: 'object', properties: { amount: { type: 'string' } } });

const route = (method, pattern) => registryRoutes.find((candidate) => candidate.method === method && candidate.pattern.test(pattern));

/** Call a route the way server.mjs does: match the path, hand the captures to the handler. */
function call(method, path, body = null) {
  const found = route(method, path);
  ok(found, `no route for ${method} ${path}`);
  const params = found.pattern.exec(path).slice(1);
  const result = found.handler({ params, body, req: { url: path } });
  return { status: result.status, body: JSON.parse(result.body) };
}

describe('register', () => {
  it('hands out sequential ids from 1, which is what the wire format says they are', () => {
    resetRegistry();
    strictEqual(register('account-operations-value', ACCOUNT, 'JSON').id, 1);
    strictEqual(register('payments-value', PAYMENT, 'JSON').id, 2);
  });

  it('is idempotent on an identical schema, so a save that changed nothing strands nothing', () => {
    resetRegistry();
    const first = register('account-operations-value', ACCOUNT, 'JSON');
    const again = register('account-operations-value', ACCOUNT, 'JSON');
    deepStrictEqual(again, first);
    deepStrictEqual(versionsOf('account-operations-value'), [1]);
  });

  it('gives one schema the same id under a second subject, as Confluent does', () => {
    resetRegistry();
    const first = register('a-value', ACCOUNT, 'JSON');
    const second = register('b-value', ACCOUNT, 'JSON');
    strictEqual(second.id, first.id);
    strictEqual(second.version, 1, 'a subject that has never seen it starts at version 1');
    deepStrictEqual(subjectNames(), ['a-value', 'b-value']);
  });

  it('adds a version when the subject gets a different schema', () => {
    resetRegistry();
    register('account-operations-value', ACCOUNT, 'JSON');
    const next = register('account-operations-value', PAYMENT, 'JSON');
    strictEqual(next.version, 2);
    deepStrictEqual(versionsOf('account-operations-value'), [1, 2]);
    strictEqual(versionAt('account-operations-value', 'latest').schema, PAYMENT);
    strictEqual(versionAt('account-operations-value', 1).schema, ACCOUNT);
  });

  it('tells two schemas apart by their type as well as their text', () => {
    // The same string read as JSON Schema and as Avro is two different schemas, and handing both the
    // same id would hand one consumer the other's.
    resetRegistry();
    const asJson = register('s', '{"type":"string"}', 'JSON');
    const asAvro = register('s', '{"type":"string"}', 'AVRO');
    ok(asJson.id !== asAvro.id);
  });

  it('does not leak the fingerprint it dedupes on into what a client reads', () => {
    resetRegistry();
    const { id } = register('s', ACCOUNT, 'JSON');
    deepStrictEqual(Object.keys(call('GET', `/__registry/schemas/ids/${id}`).body).sort(), ['schema', 'schemaType']);
  });
});

describe('the ids, across a restart', () => {
  it('are the same ones, because a topic still holds records stamped with them', async () => {
    resetRegistry();
    const first = register('account-operations-value', ACCOUNT, 'JSON');
    register('payments-value', PAYMENT, 'JSON');

    ok(existsSync(join(dataDir, 'registry.json')), 'the registry should be on disk, not in memory');

    // A fresh module graph: a new lib/store.mjs with an empty cache, which has no choice but to read
    // the file back. This is the failure the whole design exists to stop — a registry that renumbers
    // on boot answers id 1 with the wrong schema and the app decodes garbage that parses.
    const restarted = await import('../lib/registry.mjs?restart=1');
    strictEqual(restarted.byId(first.id).schema, ACCOUNT);
    strictEqual(restarted.register('account-operations-value', ACCOUNT, 'JSON').id, first.id);
    strictEqual(restarted.register('third-value', '{"type":"boolean"}', 'JSON').id, 3, 'and the next id carries on rather than colliding');
  });
});

describe('syncSchemas', () => {
  it('registers a config catalogue in declaration order, so the first schema is id 1', () => {
    resetRegistry();
    const registered = syncSchemas([
      { key: 'account-operation', kind: 'json-schema', subject: 'account-operations-value', definition: { type: 'object' } },
      { key: 'payment', kind: 'json-schema', subject: 'payments-value', definition: { type: 'string' } },
    ]);
    deepStrictEqual(registered.map((entry) => [entry.key, entry.id]), [['account-operation', 1], ['payment', 2]]);
  });

  it('skips a schema it cannot read rather than refusing to start', () => {
    resetRegistry();
    const registered = syncSchemas([
      { key: 'broken', kind: 'json-schema', definition: null },
      { key: 'fine', kind: 'json-schema', subject: 'fine-value', definition: { type: 'object' } },
    ]);
    deepStrictEqual(registered.map((entry) => entry.key), ['fine']);
  });

  it('is not disturbed by whitespace, which is the whole point of canonicalising the text', () => {
    resetRegistry();
    const [{ id }] = syncSchemas([{ key: 's', kind: 'json-schema', subject: 's', definition: { type: 'object', title: 'A' } }]);
    // The same schema, written out by hand with different spacing and re-entered.
    const [again] = syncSchemas([{ key: 's', kind: 'json-schema', subject: 's', definition: JSON.parse('{\n  "type": "object",\n  "title": "A"\n}') }]);
    strictEqual(again.id, id);
  });
});

describe('idFor', () => {
  it('registers a config entry on first use and remembers it after', () => {
    resetRegistry();
    const entry = { key: 'account-operation', kind: 'json-schema', subject: 'account-operations-value', definition: { type: 'object' } };
    strictEqual(idFor(entry), 1);
    strictEqual(idFor(entry), 1);
    strictEqual(snapshot().schemas.length, 1, 'and does not register a second copy of itself');
  });

  it('gives a re-normalised entry the id it already had rather than a new one', () => {
    resetRegistry();
    const definition = { type: 'object', properties: { a: { type: 'string' } } };
    const first = idFor({ key: 's', kind: 'json-schema', subject: 's', definition });
    // A save rebuilds every entry object, so the memo misses and the store has to answer.
    const second = idFor({ key: 's', kind: 'json-schema', subject: 's', definition });
    strictEqual(second, first);
  });
});

describe('the API a deserializer speaks', () => {
  it('answers GET /schemas/ids/{id} — the only call that matters on the read side', () => {
    resetRegistry();
    const { id } = register('account-operations-value', ACCOUNT, 'JSON');
    const answer = call('GET', `/__registry/schemas/ids/${id}`);
    strictEqual(answer.status, 200);
    strictEqual(answer.body.schema, ACCOUNT);
    strictEqual(answer.body.schemaType, 'JSON');
  });

  it('leaves schemaType out for Avro, which is the default there and what clients expect', () => {
    resetRegistry();
    const { id } = register('s', '{"type":"string"}', 'AVRO');
    strictEqual('schemaType' in call('GET', `/__registry/schemas/ids/${id}`).body, false);
  });

  it('answers an unknown id with Confluent\'s own error code, not a sentence', () => {
    // 40403 is what the Java client reads to decide "not found" from "the registry is broken". A
    // plain 404 with prose in it is a client that retries forever.
    resetRegistry();
    const answer = call('GET', '/__registry/schemas/ids/99');
    strictEqual(answer.status, 404);
    strictEqual(answer.body.error_code, 40403);
  });

  it('registers over POST /subjects/{s}/versions and answers with the id alone', () => {
    resetRegistry();
    const answer = call('POST', '/__registry/subjects/account-operations-value/versions', { schema: ACCOUNT, schemaType: 'JSON' });
    strictEqual(answer.status, 200);
    deepStrictEqual(Object.keys(answer.body), ['id']);
    strictEqual(byId(answer.body.id).schema, ACCOUNT);
  });

  it('takes a schema handed to it as an object, because that is what a curl looks like', () => {
    resetRegistry();
    const answer = call('POST', '/__registry/subjects/s/versions', { schema: { type: 'string' }, schemaType: 'JSON' });
    strictEqual(byId(answer.body.id).schema, '{"type":"string"}');
  });

  it('refuses a registration with no schema in it', () => {
    resetRegistry();
    strictEqual(call('POST', '/__registry/subjects/s/versions', { nothing: true }).status, 422);
  });

  it('looks a schema up by body without registering it — the question a producer asks first', () => {
    resetRegistry();
    register('s', ACCOUNT, 'JSON');
    strictEqual(call('POST', '/__registry/subjects/s', { schema: ACCOUNT, schemaType: 'JSON' }).body.id, 1);
    // Not found is a 404 here on purpose: a client handed an id from a question would never register.
    const missing = call('POST', '/__registry/subjects/s', { schema: PAYMENT, schemaType: 'JSON' });
    strictEqual(missing.status, 404);
    strictEqual(missing.body.error_code, 40403);
    strictEqual(lookup('s', PAYMENT, 'JSON'), null);
  });

  it('lists subjects and versions, and says 40401 for a subject nobody registered', () => {
    resetRegistry();
    register('a-value', ACCOUNT, 'JSON');
    deepStrictEqual(call('GET', '/__registry/subjects').body, ['a-value']);
    deepStrictEqual(call('GET', '/__registry/subjects/a-value/versions').body, [1]);
    strictEqual(call('GET', '/__registry/subjects/nope/versions').body.error_code, 40401);
  });

  it('answers /versions/latest, which is how a browsing client finds the current one', () => {
    resetRegistry();
    register('a-value', ACCOUNT, 'JSON');
    register('a-value', PAYMENT, 'JSON');
    const answer = call('GET', '/__registry/subjects/a-value/versions/latest');
    strictEqual(answer.body.version, 2);
    strictEqual(answer.body.schema, PAYMENT);
    strictEqual(call('GET', '/__registry/subjects/a-value/versions/9').body.error_code, 40402);
  });

  it('says compatibility is NONE and means it — a mock world enforces no evolution rules', () => {
    strictEqual(call('GET', '/__registry/config').body.compatibilityLevel, 'NONE');
    strictEqual(call('PUT', '/__registry/config', { compatibility: 'FULL' }).body.compatibility, 'NONE');
    strictEqual(call('POST', '/__registry/compatibility/subjects/a-value/versions/latest', { schema: PAYMENT }).body.is_compatible, true);
  });

  it('speaks the registry media type, which is what the Java client asks for', () => {
    const found = route('GET', '/__registry/subjects');
    strictEqual(found.handler({ params: [] }).contentType, 'application/vnd.schemaregistry.v1+json');
  });
});

describe('resetRegistry', () => {
  it('empties the file as well as the memory, and starts again at 1', () => {
    register('a-value', ACCOUNT, 'JSON');
    resetRegistry();
    strictEqual(subjectNames().length, 0);
    strictEqual(JSON.parse(readFileSync(join(dataDir, 'registry.json'), 'utf8')).nextId, 1);
    strictEqual(register('a-value', ACCOUNT, 'JSON').id, 1);
  });
});

/**
 * References: the sibling files a `.proto` imports, registered under their own subjects and named
 * on the schema that imports them — which is how Confluent's deserializer finds `common/money.proto`
 * when it parses the schema it fetched by id.
 */
describe('references', () => {
  const MONEY = 'syntax = "proto3"; package acme.common; message Money { string currency = 1; }';
  const PAYMENT = 'syntax = "proto3"; package acme; import "common/money.proto"; message Payment { acme.common.Money amount = 1; }';
  let money;
  let plain;
  let referenced;

  it('makes the same text over different references a different schema, and none the same as before', () => {
    resetRegistry();
    money = register('common/money.proto', MONEY, 'PROTOBUF');
    plain = register('payments-value', PAYMENT, 'PROTOBUF');
    referenced = register('payments-value', PAYMENT, 'PROTOBUF', [{ name: 'common/money.proto', subject: 'common/money.proto', version: money.version }]);
    ok(plain.id !== referenced.id, 'a schema over a different common.proto is a different schema');
    strictEqual(register('payments-value', PAYMENT, 'PROTOBUF').id, plain.id, 'and no references is still what it was');
    strictEqual(register('payments-value', PAYMENT, 'PROTOBUF', [{ name: 'common/money.proto', subject: 'common/money.proto', version: 1 }]).id, referenced.id);
  });

  it('answers them beside the schema wherever a consumer asks, and only when there are some', () => {
    const expected = [{ name: 'common/money.proto', subject: 'common/money.proto', version: 1 }];
    deepStrictEqual(call('GET', `/__registry/schemas/ids/${referenced.id}`).body.references, expected);
    strictEqual('references' in call('GET', `/__registry/schemas/ids/${plain.id}`).body, false);
    deepStrictEqual(call('GET', '/__registry/subjects/payments-value/versions/latest').body.references, expected);
    deepStrictEqual(versionAt('payments-value', 'latest').references, expected);
    strictEqual('references' in versionAt('common/money.proto', 'latest'), false);
  });

  it('takes them in a registration body and finds them in a lookup, as a client sends them', () => {
    const references = [{ name: 'common/money.proto', subject: 'common/money.proto', version: 1 }];
    strictEqual(call('POST', '/__registry/subjects/payments-value/versions', { schema: PAYMENT, schemaType: 'PROTOBUF', references }).body.id, referenced.id);
    strictEqual(call('POST', '/__registry/subjects/payments-value', { schema: PAYMENT, schemaType: 'PROTOBUF', references }).body.id, referenced.id);
    strictEqual(call('POST', '/__registry/subjects/payments-value', { schema: PAYMENT, schemaType: 'PROTOBUF' }).body.id, plain.id);
    deepStrictEqual(lookup('payments-value', PAYMENT, 'PROTOBUF', references).references, references);
  });
});
