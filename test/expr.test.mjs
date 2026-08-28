/**
 * The names an expression reads, and the three things that look like names and are not.
 *
 * `run` answers undefined for a lookup that finds nothing, which renders as null — right on a live
 * request, and useless in the designer's expression bar, where `service.directory.customers`
 * (singular) reads `null` and nothing says the reason is that there is no `service`. So the bar's
 * route holds `roots` against the scope it built and names what is in neither.
 *
 * Which makes a false positive expensive: told a correct name does not exist, somebody goes looking
 * for a typo in the one thing that was right. The three ways a regex over the source gets that wrong
 * are what most of this file is about — a property, an object key, and a name the call binds.
 */

import { deepStrictEqual } from 'node:assert/strict';
import { describe, it } from 'node:test';

import { roots, run } from '../lib/expr.mjs';

describe('roots', () => {
  it('names what would be looked up in the scope', () => {
    deepStrictEqual(roots('service.directory.customers'), ['service']);
    deepStrictEqual(roots('services.directory.customers'), ['services']);
    deepStrictEqual(roots('body.lastName == query.name'), ['body', 'query']);
  });

  it('reads a property as a property, however deep and however written', () => {
    // `a.b` holds `b` as a literal; only the brackets hold an expression, and only that is a lookup.
    deepStrictEqual(roots('body.a.b.c'), ['body']);
    deepStrictEqual(roots("body['a']"), ['body']);
    deepStrictEqual(roots('body[query.which]'), ['body', 'query']);
  });

  it('reads an object key as text, because that is what the grammar makes of it', () => {
    // `iban` here is a key and also a function: the one on the right of the colon is the lookup.
    deepStrictEqual(roots('{ iban: iban("DE"), city: values.city }'), ['iban', 'values']);
  });

  it('leaves out the names a predicate binds, and only inside the predicate', () => {
    deepStrictEqual(roots('filter(services.x.y, it.legalEntity == "GERMANY")'), ['services']);
    deepStrictEqual(roots('map(a, it.b + i)'), ['a']);
    // `it` outside a predicate is a name like any other, and reads null exactly as one.
    deepStrictEqual(roots('it.b + filter(a, it.c)'), ['it', 'a']);
  });

  it('leaves out a lazy function’s own name, which is never looked up', () => {
    // `filter` and the seven with it are recognised at the call site — see [LAZY] — so a caller
    // testing what it put in scope would otherwise be told the language is missing from it.
    deepStrictEqual(roots('count(filter(services.x.y, it.z))'), ['services']);
    // Used as a value rather than called, it *is* a lookup: `count` is a delivery's own name.
    deepStrictEqual(roots('"of " + count'), ['count']);
  });

  it('names a standard function, since that is a name in scope like the rest', () => {
    deepStrictEqual(roots('pad(1000 + i, 6)'), ['pad', 'i']);
  });

  it('reads a template through its interpolations', () => {
    deepStrictEqual(roots('{{ pad(i, 6) }}'), ['pad', 'i']);
    deepStrictEqual(roots('"ORD-{{ pad(i, 6) }} of {{ count }}"'), ['pad', 'i', 'count']);
  });

  it('reaches every branch, both sides and every element', () => {
    deepStrictEqual(roots('chance(0.6) ? state.x : other.y'), ['chance', 'state', 'other']);
    deepStrictEqual(roots('!exists(body.city) || trim(body.city) == ""'), ['exists', 'body', 'trim']);
    deepStrictEqual(roots('[a, -b, c ?? d]'), ['a', 'b', 'c', 'd']);
  });

  it('says nothing about a source that will not parse', () => {
    // Half-typed is the normal state of an expression being edited, and `check` is what answers why.
    deepStrictEqual(roots('filter(a, '), []);
    deepStrictEqual(roots(''), []);
  });

  it('names each one once', () => {
    deepStrictEqual(roots('body.a + body.b + body.c'), ['body']);
  });
});

/**
 * The two words that are operators between values and fields after a dot.
 *
 * `in` and `matches` are spelled as words, so the tokenizer hands back the same token whether they
 * are being used as an operator or as the name of a property — and after a `.` only one of those
 * readings is possible. Directory answers `{ "matches": [ … ] }`, which is a shape this repository
 * ships and could not read.
 */
describe('word operators as property names', () => {
  it('reads one after a dot', () => {
    const scope = { found: { body: { matches: [{ customerId: 'abc' }] } }, row: { in: 'DE' } };
    deepStrictEqual(run('found.body.matches[0].customerId', scope), 'abc');
    deepStrictEqual(run('row.in', scope), 'DE');
  });

  it('still reads one between two values', () => {
    deepStrictEqual(run('"DE" in ["DE", "FR"]', {}), true);
    deepStrictEqual(run('"AT" in ["DE", "FR"]', {}), false);
    deepStrictEqual(run('"PO-4821" matches "^PO-"', {}), true);
  });

  it('names the root of a chain that ends in one', () => {
    deepStrictEqual(roots('found.body.matches'), ['found']);
  });
});
