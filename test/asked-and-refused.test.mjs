/**
 * Two ways a field can be wrong about itself.
 *
 * A `showWhen` used to be the console's alone: it took the question off the form and the seed went
 * on inventing an answer to it, so an account's `closedAt` — shown only when the status is CLOSED —
 * was invented for every account, and twenty-seven open ones carried a close date. And a `text`
 * field holding an instant accepted `2026-13-45T99:99:99Z` without a word, so the first thing that
 * ever complained was whatever tried to parse it, three systems downstream.
 *
 * `ANTIPODE_DATA_DIR` is set before the first import for the reason test/registry.test.mjs gives:
 * lib/store.mjs reads it at module load, and `build` reaches for the live states, so a static import
 * at the top of this file would have these tests writing into somebody's world — which is exactly
 * what they did until this line existed.
 */

import { deepStrictEqual, equal, match, ok } from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.ANTIPODE_DATA_DIR = mkdtempSync(join(tmpdir(), 'antipode-asked-'));

const { normalise, FIELD_TYPES } = await import('../lib/config.mjs');
const { build, sow } = await import('../lib/collections.mjs');
const { checkExpressions } = await import('../lib/engine.mjs');

const world = (fields, records) => {
  const config = normalise({
    services: [{
      key: 'carbonium',
      name: 'Carbonium',
      collections: [{ key: 'accounts', at: 'accounts', id: 'accountId', fields }],
      seed: { accounts: records },
    }],
  });
  return sow(config, config.services[0]).accounts;
};

const ACCOUNT = (showWhen) => [
  { name: 'accountId', type: 'text', invent: { as: 'uuid' } },
  { name: 'status', type: 'select', options: ['OPEN', 'CLOSED'].map((value) => ({ value, label: value })) },
  { name: 'closedAt', type: 'text', showWhen, invent: { as: 'timestamp', args: { minDays: 0, maxDays: 100 } } },
];

describe('a field the form would not ask', () => {
  it('is not invented either', () => {
    const rows = world(ACCOUNT('values.status == "CLOSED"'), [{ status: 'OPEN' }, { status: 'CLOSED' }, { status: 'OPEN' }]);
    equal(rows.filter((r) => r.closedAt).length, 1);
    ok(rows.find((r) => r.status === 'CLOSED').closedAt);
  });

  it('still is when no condition is written, which is every field that had one before', () => {
    const rows = world(ACCOUNT(null), [{ status: 'OPEN' }, { status: 'CLOSED' }]);
    equal(rows.filter((r) => r.closedAt).length, 2);
  });

  // The condition reads the record, so it cannot be judged until the record is there.
  it('judges the condition against answers invented further up the same record', () => {
    const fields = [
      { name: 'accountId', type: 'text', invent: { as: 'uuid' } },
      { name: 'status', type: 'text', invent: { as: 'oneOf', args: { of: 'CLOSED' } } },
      { name: 'closedAt', type: 'text', showWhen: 'values.status == "CLOSED"', invent: { as: 'timestamp' } },
    ];
    const [row] = world(fields, [{}]);
    equal(row.status, 'CLOSED');
    ok(row.closedAt, 'the condition should have seen the status this very record invented');
  });

  it('leaves a value somebody wrote down alone, condition or no condition', () => {
    const [row] = world(ACCOUNT('values.status == "CLOSED"'), [{ status: 'OPEN', closedAt: '2026-01-01T00:00:00.000Z' }]);
    equal(row.closedAt, '2026-01-01T00:00:00.000Z');
  });

  it('asks when the condition will not run, the way the console shows the field', () => {
    const rows = world(ACCOUNT('values.status =='), [{ status: 'OPEN' }]);
    ok(rows[0].closedAt, 'a broken condition should not silently stop a field filling itself in');
  });
});

describe('a condition whose names are not there', () => {
  const problemsFor = (showWhen) => checkExpressions(normalise({
    services: [{ key: 'carbonium', name: 'Carbonium', collections: [{ key: 'accounts', at: 'accounts', id: 'accountId', fields: ACCOUNT(showWhen) }] }],
  }));

  it('is reported, though it parses perfectly', () => {
    const [problem] = problemsFor('status == CLOSED');
    ok(problem, 'a bare name should be a problem');
    match(problem.message, /there is no 'status' or 'CLOSED' here/);
    match(problem.where, /closedAt shown when/);
  });

  it('names both ways of being right, because the fix differs', () => {
    const [problem] = problemsFor('values.status == CLOSED');
    match(problem.message, /'values\.CLOSED'/);
    match(problem.message, /"CLOSED" in quotes/);
  });

  it('says nothing about a condition that reads the answers properly', () => {
    deepStrictEqual(problemsFor('values.status == "CLOSED"'), []);
  });
});

describe('a value the field cannot hold', () => {
  const dated = (value) => world(
    [{ name: 'accountId', type: 'text', invent: { as: 'uuid' } }, { name: 'closedAt', type: 'timestamp' }],
    [{ accountId: 'a-1', closedAt: value }],
  );

  it('is a type the designer can offer', () => {
    ok(FIELD_TYPES.includes('timestamp'));
  });

  it('reads an instant somebody typed, however they wrote it', () => {
    equal(dated('2026-01-02T03:04:05Z')[0].closedAt, '2026-01-02T03:04:05.000Z');
    equal(dated(1767322800000)[0].closedAt, new Date(1767322800000).toISOString());
  });

  // The seed reports it rather than writing it: `gaps` is what the designer's chip counts.
  it('is kept out of the record rather than written through', () => {
    const rows = dated('2026-13-45T99:99:99Z');
    equal(rows[0].closedAt, undefined);
  });

  it('is refused on the way in, where the old answer was to keep it', async () => {
    const config = normalise({
      services: [{ key: 'carbonium', name: 'Carbonium', collections: [{ key: 'accounts', label: 'Accounts', at: 'accounts', id: 'accountId', fields: [{ name: 'accountId', type: 'text' }, { name: 'closedAt', type: 'timestamp' }] }], seed: { accounts: [] } }],
    });
    const service = config.services[0];
    const bad = build(config, service, service.collections[0], { accountId: 'a-1', closedAt: 'not-a-date' });
    equal(bad.refused.length, 1);
    equal(bad.refused[0].name, 'closedAt');
    const good = build(config, service, service.collections[0], { accountId: 'a-1', closedAt: '2026-05-05T05:05:05Z' });
    equal(good.refused.length, 0);
    equal(good.value.closedAt, '2026-05-05T05:05:05.000Z');
  });

  it('refuses a number that is not one, and json that is not json', async () => {
    const config = normalise({
      services: [{ key: 's', name: 'S', collections: [{ key: 'c', label: 'C', at: 'c', id: 'id', fields: [{ name: 'id', type: 'text' }, { name: 'n', type: 'number' }, { name: 'j', type: 'json' }] }], seed: { c: [] } }],
    });
    const service = config.services[0];
    const one = build(config, service, service.collections[0], { id: 'x', n: 'twelve' });
    equal(one.refused[0].name, 'n');
    const two = build(config, service, service.collections[0], { id: 'x', j: '{broken' });
    equal(two.refused[0].name, 'j');
    // And the ordinary answers still pass.
    const fine = build(config, service, service.collections[0], { id: 'x', n: '12', j: '{"a":1}' });
    equal(fine.refused.length, 0);
    equal(fine.value.n, 12);
    deepStrictEqual(fine.value.j, { a: 1 });
  });
});
