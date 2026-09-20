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
import { inventorCatalogue, inventRecord } from '../lib/invent.mjs';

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

describe('a field that invents a record of another service', () => {
  const customers = [{ customerId: 'c-1', firstName: 'Anna' }, { customerId: 'c-2', firstName: 'Bruno' }];
  const context = { services: { adenine: { customers } }, ids: { 'adenine.customers': 'customerId' } };
  const one = (name, of, type = 'text') => inventRecord([{ name, type, invent: { as: 'record', args: { of } } }], {}, { record: 'r', seedOf: () => 'r/x', context })[name];
  const ids = customers.map((customer) => customer.customerId);

  it('takes the id when the field is named for it', () => {
    ok(ids.includes(one('customerId', 'adenine.customers')));
  });

  it('takes the collection’s id when the field is named something else', () => {
    ok(ids.includes(one('userId', 'adenine.customers')));
  });

  it('takes the field a longer path names', () => {
    ok(['Anna', 'Bruno'].includes(one('owner', 'adenine.customers.firstName')));
  });

  it('keeps the whole record in a json field, which is what a channel body reads through', () => {
    ok(customers.includes(one('known', 'adenine.customers', 'json')));
  });

  it('takes the key a map filed it under when the record does not carry its id', () => {
    const made = inventRecord([{ name: 'accountId', type: 'text', invent: { as: 'record', args: { of: 'carbonium.accounts' } } }], {}, {
      record: 'r',
      seedOf: () => 'r/x',
      context: { services: { carbonium: { accounts: { 'a-1': { status: 'ACTIVE' } } } }, ids: { 'carbonium.accounts': 'id' } },
    });
    equal(made.accountId, 'a-1');
  });
});

describe('sowing a seed that refers to another service', () => {
  const refer = (key, of) => ({ key, name: key, collections: [{ key: 'items', at: 'items', id: 'id', fields: [{ name: 'id', type: 'text', invent: { as: 'uuid' } }, { name: 'ownerId', type: 'text', invent: { as: 'record', args: { of } } }] }], seed: { items: [{}] } });
  const config = normalise({
    services: [
      { key: 'adenine', name: 'Adenine', collections: [{ key: 'customers', label: 'Customers', at: 'customers', id: 'customerId', fields: [{ name: 'customerId', type: 'text' }] }], seed: { customers: [{ customerId: 'c-1' }, { customerId: 'c-2' }] } },
      refer('carbonium', 'adenine.customers'),
      // Two that name each other: a loop, which has to end rather than overflow.
      refer('left', 'right.items'),
      refer('right', 'left.items'),
    ],
  });
  const service = (key) => config.services.find((entry) => entry.key === key);

  it('hands the record a customer the other service starts with, and the same one on every reset', () => {
    const [account] = sow(config, service('carbonium')).items;
    ok(['c-1', 'c-2'].includes(account.ownerId), JSON.stringify(account));
    deepStrictEqual(sow(config, service('carbonium')), sow(config, service('carbonium')));
  });

  it('ends a loop between two services instead of following it', () => {
    const [left] = sow(config, service('left')).items;
    ok(left.id);
    const [right] = sow(config, service('right')).items;
    ok(right.id);
  });
});

describe('the catalogue the designer draws its argument cells from', () => {
  const argOf = (name, arg) => inventorCatalogue().find((one) => one.name === name).args.find((one) => one.name === arg);

  it('says which argument names a collection rather than holding a value', () => {
    equal(argOf('record', 'of').kind, 'reference');
  });

  // Two inventors have an argument called `of` and only one of them points anywhere. The designer
  // draws a pair of pickers for the kind, not for the name, which is the whole reason it is served.
  it('says nothing of the kind about an argument that is a literal value', () => {
    equal(argOf('sometimes', 'of').kind, undefined);
  });
});

describe('a reference that follows a link the record already has', () => {
  // Three services and the shape that made this necessary: a pot names an account, the account
  // names a customer, and the pot has to claim the customer whose account it actually named.
  const world = (via) => normalise({
    services: [
      {
        key: 'adenine',
        name: 'Adenine',
        collections: [{ key: 'customers', at: 'customers', id: 'customerId', fields: [{ name: 'customerId', type: 'text' }] }],
        seed: { customers: [{ customerId: 'c-1' }, { customerId: 'c-2' }, { customerId: 'c-3' }, { customerId: 'c-4' }] },
      },
      {
        key: 'carbonium',
        name: 'Carbonium',
        collections: [{
          key: 'accounts',
          at: 'accounts',
          id: 'accountId',
          fields: [{ name: 'accountId', type: 'text' }, { name: 'customerId', type: 'text' }],
        }],
        seed: { accounts: [{ accountId: 'a-1', customerId: 'c-1' }, { accountId: 'a-2', customerId: 'c-2' }, { accountId: 'a-3', customerId: 'c-3' }, { accountId: 'a-4', customerId: 'c-4' }] },
      },
      {
        key: 'wolframium',
        name: 'Wolframium',
        collections: [{
          key: 'spaces',
          at: 'spaces',
          id: 'id',
          fields: [
            { name: 'id', type: 'text', invent: { as: 'uuid' } },
            { name: 'accountId', type: 'text', invent: { as: 'record', args: { of: 'carbonium.accounts.accountId' } } },
            { name: 'userId', type: 'text', invent: { as: 'record', args: { of: 'carbonium.accounts.customerId', ...(via ? { via: 'accountId' } : {}) } } },
          ],
        }],
        seed: { spaces: [{}, {}, {}, {}, {}, {}] },
      },
    ],
  });
  const spacesOf = (via) => {
    const config = world(via);
    return sow(config, config.services.find((entry) => entry.key === 'wolframium')).spaces;
  };
  const accountsOf = (via) => {
    const config = world(via);
    return sow(config, config.services.find((entry) => entry.key === 'carbonium')).accounts;
  };
  const owner = (spaces, via) => {
    const accounts = accountsOf(via);
    return spaces.map((space) => accounts.find((account) => account.accountId === space.accountId)?.customerId);
  };

  it('claims the customer who actually owns the account it named', () => {
    const spaces = spacesOf(true);
    deepStrictEqual(spaces.map((space) => space.userId), owner(spaces, true));
  });

  it('is two unrelated draws without it, which is the bug', () => {
    const spaces = spacesOf(false);
    notEqual(JSON.stringify(spaces.map((space) => space.userId)), JSON.stringify(owner(spaces, false)));
  });

  it('gives the same answer on every reset, as every other reference does', () => {
    deepStrictEqual(spacesOf(true), spacesOf(true));
  });

  it('follows the link wherever the field sits, not only when it is declared after it', () => {
    const config = normalise(world(true));
    const spaces = config.services.find((entry) => entry.key === 'wolframium').collections[0];
    spaces.fields.reverse();
    const sown = sow(config, config.services.find((entry) => entry.key === 'wolframium')).spaces;
    const accounts = accountsOf(true);
    deepStrictEqual(
      sown.map((space) => space.userId),
      sown.map((space) => accounts.find((account) => account.accountId === space.accountId)?.customerId),
    );
  });

  // Left out, which is what every inventor with nothing to say leaves behind — see the null guard
  // in `valuesFor`. The point of the test is the other half: it is not quietly somebody else's.
  it('leaves the field out rather than filling it with somebody else when the link names nothing', () => {
    const config = world(true);
    const service = config.services.find((entry) => entry.key === 'wolframium');
    service.seed.spaces = [{ accountId: 'a-nope' }];
    const [space] = sow(config, service).spaces;
    equal(Object.prototype.hasOwnProperty.call(space, 'userId'), false);
    ok(!['c-1', 'c-2', 'c-3', 'c-4'].includes(space.userId));
  });

  it('keeps the account the record was given rather than drawing over it', () => {
    const config = world(true);
    const service = config.services.find((entry) => entry.key === 'wolframium');
    service.seed.spaces = [{ accountId: 'a-3' }];
    const [space] = sow(config, service).spaces;
    equal(space.accountId, 'a-3');
    equal(space.userId, 'c-3');
  });
});
