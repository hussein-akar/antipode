/**
 * The four changes a config can make, and the three spellings that no longer exist.
 *
 * `increment`, `decimalAdd` and `decimalSubtract` were `set` with one sum baked in. Retiring them
 * would be free if nothing had ever been written with them, and nothing about this repository is:
 * the shipped config uses two, every history file under `config/` uses them, and an unrecognised op
 * falls back to `set` — so a `decimalSubtract` left unrewritten would stop taking 300.00 off a
 * balance and start *making the balance 300.00*, quietly, on the endpoint whose whole job is being
 * right about money.
 *
 * So the check is not that the rewrite happens. It is that the rewritten expression, evaluated
 * against a real scope, lands on the number the retired op landed on — including the cases the
 * shortcut hid: a place that is not there yet, an amount that renders to nothing, a value that is a
 * literal rather than a template.
 */

import { deepStrictEqual, equal } from 'node:assert/strict';
import { describe, it } from 'node:test';

import { normalise } from '../lib/config.mjs';
import { render } from '../lib/expr.mjs';
import { standardFunctions } from '../lib/functions.mjs';
import { toCents, toDecimal } from '../lib/money.mjs';

/** One endpoint's mutations, through `normalise` and back out. */
const rewritten = (mutate) =>
  normalise({ services: [{ key: 'ledger', endpoints: [{ method: 'POST', path: '/x', respond: { mutate } }] }] })
    .services[0].endpoints[0].respond.mutate;

const one = (mutation) => rewritten([mutation])[0];

/** What the rewritten `set` writes, given the world it is rendered against. */
const written = (mutation, scope) => render(one(mutation).value, { ...standardFunctions, ...scope });

describe('the mutation vocabulary', () => {
  it('is four operations, and set is one of them', () => {
    deepStrictEqual(
      rewritten([{ op: 'push', target: 'state.a' }, { op: 'merge', target: 'state.a' }, { op: 'delete', target: 'state.a' }, { op: 'set', target: 'state.a' }]).map((m) => m.op),
      ['push', 'merge', 'delete', 'set'],
    );
  });

  it('reads a word it does not know as a set, which is why the retired three cannot be left to it', () => {
    equal(one({ op: 'sideways', target: 'state.a', value: 1 }).op, 'set');
    equal(one({ op: 'sideways', target: 'state.a', value: 1 }).value, 1);
  });
});

describe('a config written with the retired arithmetic ops', () => {
  it('takes an amount off a balance, to the cent, as decimalSubtract did', () => {
    const scope = { state: { accounts: { A1: { balance: '1250.00' } } }, body: { accountId: 'A1', amount: '300.00' } };
    const value = written({ op: 'decimalSubtract', target: 'state.accounts[body.accountId].balance', value: '{{ body.amount }}' }, scope);
    equal(value, toDecimal(toCents('1250.00') - toCents('300.00')));
    equal(value, '950.00');
  });

  it('adds one, keeping the two places that make 1250 and 1250.00 different values', () => {
    const scope = { state: { accounts: { A1: { held: '0.10' } } }, body: { accountId: 'A1', amount: '0.20' } };
    equal(written({ op: 'decimalAdd', target: 'state.accounts[body.accountId].held', value: '{{ body.amount }}' }, scope), '0.30');
  });

  it('reads a place that is not there yet as zero, the way safeRead did', () => {
    equal(written({ op: 'decimalAdd', target: 'state.accounts[body.accountId].held', value: '{{ body.amount }}' }, { state: {}, body: { accountId: 'A1', amount: '5.00' } }), '5.00');
    equal(written({ op: 'increment', target: 'state.counters.hits' }, { state: {} }), 1);
  });

  it('reads an amount that renders to nothing as zero, and a count that does as one', () => {
    equal(written({ op: 'decimalSubtract', target: 'state.a', value: '{{ body.amount }}' }, { state: { a: '10.00' }, body: {} }), '10.00');
    equal(written({ op: 'increment', target: 'state.n', value: '{{ body.by }}' }, { state: { n: 5 }, body: {} }), 6);
  });

  it('counts in plain numbers, and a negative value still counts down', () => {
    equal(written({ op: 'increment', target: 'state.surcharges[body.reference].attempts', value: 1 }, { state: { surcharges: { R1: { attempts: 2 } } }, body: { reference: 'R1' } }), 3);
    equal(written({ op: 'increment', target: 'state.items[params.sku].stock', value: '{{ -(body.quantity ?? 1) }}' }, { state: { items: { SKU: { stock: 10 } } }, params: { sku: 'SKU' }, body: { quantity: 3 } }), 7);
  });

  it('takes a value written as a literal rather than a template', () => {
    equal(written({ op: 'decimalAdd', target: 'state.a', value: '250.00' }, { state: { a: '750.00' } }), '1000.00');
  });

  it('rebuilds a value that interpolated into a string, rather than adding its pieces up', () => {
    equal(written({ op: 'decimalSubtract', target: 'state.a', value: '{{ whole }}.{{ part }}' }, { state: { a: '10.00' }, whole: 2, part: '50' }), '7.50');
  });

  it('leaves a number a number, and never writes a float into a balance', () => {
    equal(typeof written({ op: 'increment', target: 'state.n', value: 1 }, { state: { n: 1 } }), 'number');
    equal(typeof written({ op: 'decimalAdd', target: 'state.a', value: '0.10' }, { state: { a: '0.20' } }), 'string');
  });

  it('keeps the guard, the list and the delay it was written with', () => {
    const mutation = one({ op: 'decimalSubtract', target: 'state.a', value: '{{ it.amount }}', when: 'it.open', each: 'state.holds', as: 'it', afterMs: 250 });
    deepStrictEqual(
      { op: mutation.op, when: mutation.when, each: mutation.each, as: mutation.as, afterMs: mutation.afterMs },
      { op: 'set', when: 'it.open', each: 'state.holds', as: 'it', afterMs: 250 },
    );
  });
});
