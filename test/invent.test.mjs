/**
 * A record's blanks, invented as a record.
 *
 * Each field used to draw from a seed of its own, which is what made a seeded customer booked in
 * France come out as Oliver Wilson of Liverpool, postcode `G1 1XW` — a Glasgow postcode, because the
 * city and the postcode were two different addresses with one half of each kept. These pin the two
 * things `inventRecord` now does about that: the locale follows the market the record names, and
 * the parts of one person or one address come from one person or one address.
 */

import { deepStrictEqual, equal, notEqual, ok } from 'node:assert/strict';
import { describe, it } from 'node:test';

import { normalise } from '../lib/config.mjs';
import { sow } from '../lib/collections.mjs';
import { cities, firstNames, lastNames, namedLocale } from '../lib/fake.mjs';
import { inventRecord } from '../lib/invent.mjs';

const field = (name, as, args = {}) => ({ name, invent: as ? { as, args } : null });
const market = field('legalEntity', null);
const customer = [
  field('firstName', 'firstName'),
  field('lastName', 'lastName'),
  field('email', 'email'),
  field('city', 'city'),
  field('zipCode', 'postcode'),
  market,
];

const invent = (fields, values, record = 'adenine/customers/7') =>
  inventRecord(fields, values, { record, seedOf: (one) => `${record}/${one.name}`, context: values });

const pairOf = (locale, city) => cities(locale).find(([name]) => name === city);

describe('a record’s blanks', () => {
  it('follow the market the record names, even when it is declared last', () => {
    for (const [legalEntity, locale] of [['FRANCE', 'fr'], ['GERMANY', 'de'], ['ITALY', 'it'], ['SPAIN', 'es']]) {
      const made = invent(customer, { legalEntity });
      ok(firstNames(locale).includes(made.firstName), `${made.firstName} is not a ${locale} first name`);
      ok(lastNames(locale).includes(made.lastName), `${made.lastName} is not a ${locale} family name`);
      ok(pairOf(locale, made.city), `${made.city} is not a ${locale} city`);
    }
  });

  it('put the postcode with the city it belongs to', () => {
    for (let n = 0; n < 20; n += 1) {
      const made = invent(customer, { legalEntity: 'FRANCE' }, `adenine/customers/${n}`);
      equal(pairOf('fr', made.city)[1], made.zipCode);
    }
  });

  it('write the email for the person the record names', () => {
    const made = invent(customer, { legalEntity: 'GERMANY' });
    ok(made.email.startsWith(`${made.firstName.toLowerCase()}.${made.lastName.toLowerCase()}@`), made.email);
  });

  it('keep an explicit locale over the market', () => {
    const made = invent([field('city', 'city', { locale: 'DE' }), market], { legalEntity: 'FRANCE' });
    ok(pairOf('de', made.city), `${made.city} is not a German city`);
  });

  it('follow a market that was itself invented', () => {
    const fields = [field('city', 'city'), { name: 'legalEntity', invent: { as: 'oneOf', args: { of: 'ITALY' } } }];
    const made = invent(fields, {});
    equal(made.legalEntity, 'ITALY');
    ok(pairOf('it', made.city), `${made.city} is not an Italian city`);
  });

  it('are still two people when a record names two', () => {
    const made = invent([field('debtor', 'fullName'), field('creditor', 'fullName')], { country: 'DE' });
    notEqual(made.debtor, made.creditor);
  });

  it('do not read a name that merely starts like a country as a market', () => {
    equal(namedLocale('Frank'), null);
    equal(namedLocale('Esther'), null);
    equal(namedLocale('FRANCE'), 'fr');
    equal(namedLocale('de-DE'), 'de');
    const made = invent([field('lastName', 'lastName'), field('city', 'city')], { firstName: 'Frank' });
    ok(pairOf('en', made.city), 'with no market named, the default is still the default');
  });

  it('leave an answered field alone', () => {
    deepStrictEqual(Object.keys(invent(customer, { legalEntity: 'FRANCE', firstName: 'Anna', city: 'Lyon' })).sort(), ['email', 'lastName', 'zipCode']);
  });
});

describe('sowing a seed', () => {
  const config = normalise({
    services: [
      {
        key: 'adenine',
        name: 'Adenine',
        collections: [{ key: 'customers', label: 'Customers', at: 'customers', id: 'customerId', fields: customer.map((one) => ({ ...one, type: 'text' })) }],
        seed: { customers: [{ customerId: 'kept', firstName: 'Anna' }, { legalEntity: 'FRANCE' }] },
      },
    ],
  });
  const service = config.services[0];

  it('fills a blank record with somebody from its own market, and the same somebody every time', () => {
    const world = sow(config, service);
    const [typed, blank] = world.customers;
    equal(typed.customerId, 'kept');
    equal(typed.firstName, 'Anna');
    equal(blank.legalEntity, 'FRANCE');
    ok(firstNames('fr').includes(blank.firstName));
    equal(pairOf('fr', blank.city)[1], blank.zipCode);
    ok(blank.customerId);
    deepStrictEqual(sow(config, service), world);
  });
});
