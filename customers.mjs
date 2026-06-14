/**
 * The world, under control: read the cast, add to it, give people accounts and labels.
 *
 * Everything here already existed as *state* — a customer is a row in Directory's roster, their
 * accounts are Accounts's, the money is Balances's, a flag is Labels's. What did not exist was a way
 * to put one there on purpose. The gap showed as two habits, both bad: the container regenerated a
 * random cast on every start (so ids meant nothing, and a restart orphaned every case in the app's
 * database), and any customer you actually wanted came from Accounts's auto-provisioning fallback
 * — four accounts at template balances, invented behind your back the first time the app asked.
 *
 * So: `POST /__admin/customers` writes the person into all four systems in one call, and the seed is
 * a small fixed cast instead of a fresh random one. Auto-provisioning stays as the fallback for
 * customers nobody set up (simulate invents them for the label and namesake scenarios), which is
 * what it is good at; it is no longer the only way to get one.
 *
 * `GET /__admin/customers` is the read model behind all of it — one join across the four systems, so
 * "who exists, what do they hold, what does compliance say" is a single request instead of four state
 * dumps and a spreadsheet. The console's id pickers read it.
 */

import { randomUUID } from 'node:crypto';

import { json, text } from './lib/http.mjs';
import { toCents, toDecimal } from './lib/money.mjs';
import { randomPerson } from './lib/people.mjs';
import { storeFor } from './lib/store.mjs';
import { ensureAccount } from './services/balances.mjs';
import { setLabels } from './services/labels.mjs';

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Accounts's own vocabulary (AccountsAccountsClient). Anything else parses to UNKNOWN app-side —
 *  which is a branch worth being able to drive, so this warns rather than refuses. */
const CATEGORIES = [
  'MAIN', 'SUB_WITHOUT_IBAN', 'SUB_WITH_IBAN', 'SPACES', 'FREELANCE', 'SAVINGS', 'INVESTMENT', 'JOINT', 'KIDS',
];
const STATUSES = ['ACTIVE', 'SEIZED', 'BLOCKED', 'CLOSED'];
const LABELS = ['RESTRICTED_FLAG', 'INACTIVE'];

const directory = () => storeFor('directory');
const accounts = () => storeFor('accounts');
const balances = () => storeFor('balances');
const labels = () => storeFor('labels');

// ---------------------------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------------------------

/** One customer as all four systems see them, or null if nobody has heard of them. */
function describe(customerId) {
  const roster = directory().read().customers.find((customer) => customer.customerId === customerId) ?? null;
  const known = accounts().read().customers[customerId] ?? null;
  if (!roster && !known) return null;

  const balances = balances().read().accounts;
  return {
    customerId,
    name: roster ? [roster.firstName, roster.lastName].filter(Boolean).join(' ') : null,
    dateOfBirth: roster?.dateOfBirth ?? null,
    city: roster?.city ?? null,
    zipCode: roster?.zipCode ?? null,
    // A customer Accounts knows but Directory does not cannot be matched from a document at all —
    // worth saying, since it looks like a working customer everywhere else.
    inRoster: Boolean(roster),
    // Accounts first — it is the one the app's account view reads — but the roster answers for a
    // customer Accounts has never heard of, which is exactly who a document can still name.
    legalEntity: known?.legalEntity ?? roster?.legalEntity ?? null,
    labels: labels().read().labels[customerId] ?? [],
    accounts: (known?.accounts ?? []).map((account) => {
      const money = balances[account.accountId];
      return {
        accountId: account.accountId,
        category: account.category,
        status: account.status,
        ...(money
          ? {
              balance: money.balance,
              held: money.held,
              available: toDecimal(Math.max(0, toCents(money.balance) - toCents(money.held))),
            }
          : { balance: null }),
      };
    }),
  };
}

function list({ query }) {
  const limit = Math.min(Number(query.limit || 100), 500);
  const ids = [
    ...directory().read().customers.map((customer) => customer.customerId),
    ...Object.keys(accounts().read().customers),
  ];
  const unique = [...new Set(ids)];
  // Nothing but the world's contents. This briefly also carried the account-opening defaults, to
  // save the console a request — and next to an empty `customers` those numbers read as balances
  // somebody still had, which is the opposite of what a listing should be able to suggest.
  return json(200, {
    total: unique.length,
    customers: unique.slice(0, limit).map(describe).filter(Boolean),
  });
}

/**
 * What an account **would open at** if it were created without a balance — Accounts's templates,
 * falling back to Balances's default for a category no template covers.
 *
 * Its own endpoint because it is configuration, not contents: no money exists until an account does.
 * The console reads it once to show the amount in the balance field, so "leave it blank" is a number on
 * screen rather than a shrug about templates.
 */
function accountDefaults() {
  return json(200, {
    describes: 'what a new account opens at when POST /__admin/customers/{id}/accounts omits a balance',
    byCategory: Object.fromEntries(
      accounts().read().accountTemplates.map((template) => [template.category, template.openingBalance]),
    ),
    fallback: balances().read().defaultBalance,
  });
}

// ---------------------------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------------------------

/**
 * Put an account on the books of both systems that have an opinion about it: Accounts says it
 * exists and what kind it is, Balances says what is in it. Done together, because an account only one
 * of them knows about is the exact inconsistency this server exists to avoid.
 */
function addAccount(customerId, spec, notes) {
  const category = String(spec.category ?? 'MAIN').toUpperCase();
  const status = String(spec.status ?? 'ACTIVE').toUpperCase();
  if (!CATEGORIES.includes(category)) {
    notes.push(`category ${category} is not one Accounts uses — the app will parse it as UNKNOWN and drain it last`);
  }
  if (!STATUSES.includes(status)) {
    notes.push(`status ${status} is not one Accounts uses — the app will parse it as UNKNOWN and keep the account`);
  }

  // Random, not derived from the customer: Accounts's *fallback* derives ids so that inventing the
  // same customer's accounts twice yields the same ids, which matters when nobody wrote them down.
  // These are written down.
  const accountId = spec.accountId ?? randomUUID();
  const balance = toDecimal(toCents(spec.balance ?? templateBalance(category)));

  accounts().write((state) => {
    const customer = state.customers[customerId];
    customer.accounts.push({
      accountId,
      category,
      status,
      ...(status === 'CLOSED' ? { closedAt: new Date().toISOString() } : {}),
    });
  });
  ensureAccount(accountId, balance);
  balances().write((state) => {
    state.accounts[accountId].balance = balance;
  });

  return { accountId, category, status, balance };
}

const templateBalance = (category) =>
  accounts().read().accountTemplates.find((template) => template.category === category)?.openingBalance ??
  balances().read().defaultBalance;

/**
 * Write a person into all four systems that have an opinion about one, and return them as [describe]
 * sees them. **Nothing is required**: every identifying field the request leaves out is invented,
 * so an empty body is a whole, matchable customer.
 *
 * Exported because simulate.mjs needs the same thing: with no seeded roster, a generated document
 * has nobody to name, and inventing a customer who exists on paper but in no system would dead-end
 * every run on NO_MATCH. One code path for "a customer comes into existence", so a simulated one and
 * a deliberate one are the same kind of thing.
 */
export function createCustomer(request) {
  const customerId = request.customerId ?? randomUUID();
  const legalEntity = String(request.legalEntity ?? 'GERMANY').toUpperCase();
  const notes = [];

  // Anything the caller did not mention is invented. Blank means "somebody, I don't care who" — the
  // common case when you want a customer to point a document at, and a poor reason to have to think
  // up a surname. Presence is what counts, not truthiness: an explicit `null` is a *choice* (a
  // document with no first name is how you make a namesake pair ambiguous) and is left alone.
  const invented = randomPerson({ french: legalEntity === 'FRANCE' });
  const field = (name) => (name in request ? request[name] : invented[name]);
  const person = {
    customerId,
    firstName: field('firstName') ?? null,
    lastName: field('lastName') ?? invented.lastName,
    dateOfBirth: field('dateOfBirth') ?? null,
    city: field('city') ?? null,
    zipCode: field('zipCode') ?? null,
    // Directory's roster carries the entity too, not just Accounts's record. The app's automatic
    // matching narrows on it and drops whatever it cannot place, so a roster entry without one is a
    // person no case can ever be linked to — and the two systems disagreeing about someone's entity
    // is the kind of inconsistency this endpoint exists to make impossible.
    legalEntity,
  };
  if (!person.dateOfBirth && !(person.city && person.zipCode)) {
    notes.push(
      'no date of birth and no city+zip: nothing can match this customer from a document (a tracked decision) — ' +
        'which is a fine way to drive NO_MATCH, and a poor way to set up a working customer',
    );
  }
  directory().write((state) => state.customers.push(person));

  accounts().write((state) => {
    state.customers[customerId] = { legalEntity, accounts: [] };
  });

  // Default to the account templates — the same set auto-provisioning would have invented, so the
  // customer works out of the box. `accounts: []` is how to ask for the no-accounts hard-reject.
  const specs = Array.isArray(request.accounts)
    ? request.accounts
    : accounts().read().accountTemplates.map((template) => ({ category: template.category, status: template.status }));
  specs.forEach((spec) => addAccount(customerId, spec, notes));

  if (request.labels) {
    const labels = (Array.isArray(request.labels) ? request.labels : String(request.labels).split(','))
      .map((label) => label.trim().toUpperCase())
      .filter((label) => label && label !== 'NONE');
    const unknown = labels.filter((label) => !LABELS.includes(label));
    if (unknown.length) notes.push(`the app only reads ${LABELS.join(' and ')}; ${unknown.join(', ')} will be ignored`);
    setLabels(customerId, labels);
  }

  console.log(
    `[customers] created customer ${customerId} ` +
      `(${[person.firstName, person.lastName].filter(Boolean).join(' ')}) with ${specs.length} account(s)`,
  );
  // `person` as well as the joined view: a caller that needs the fields back (simulate, writing them
  // onto a document) should not have to take a display name apart to get them.
  return { customer: describe(customerId), person, notes };
}

function create({ body }) {
  const request = body ?? {};
  if (request.customerId && !UUID.test(String(request.customerId))) {
    return text(400, `customerId must be a UUID (got ${JSON.stringify(request.customerId)})`);
  }
  if (request.customerId && describe(request.customerId)) {
    return text(409, `customer ${request.customerId} already exists — add accounts to them instead`);
  }

  const { customer, notes } = createCustomer(request);
  return json(201, { ...customer, ...(notes.length ? { notes } : {}) });
}

function addAccounts({ params, body }) {
  const customerId = params[0];
  const existing = describe(customerId);
  if (!existing) return text(404, `no customer ${customerId} — create them first (POST /__admin/customers)`);
  if (!accounts().read().customers[customerId]) {
    // In the roster but never seen by Accounts: give them a home before adding to it, in the entity
    // the roster already has them in — inventing a second one here would split one customer across
    // two markets, and the app would then match them in one and freeze them in the other.
    const legalEntity = directory().read().customers.find((c) => c.customerId === customerId)?.legalEntity ?? 'GERMANY';
    accounts().write((state) => {
      state.customers[customerId] = { legalEntity, accounts: [] };
    });
  }

  const notes = [];
  const specs = Array.isArray(body) ? body : [body ?? {}];
  const added = specs.map((spec) => addAccount(customerId, spec, notes));
  return json(201, { customerId, added, ...(notes.length ? { notes } : {}), customer: describe(customerId) });
}

function label({ params, body }) {
  const customerId = params[0];
  if (!describe(customerId)) return text(404, `no customer ${customerId}`);

  const raw = body?.labels ?? [];
  const labels = (Array.isArray(raw) ? raw : String(raw).split(','))
    .map((value) => value.trim().toUpperCase())
    .filter((value) => value && value !== 'NONE');
  const unknown = labels.filter((value) => !LABELS.includes(value));

  setLabels(customerId, labels);
  return json(200, {
    customerId,
    labels,
    ...(unknown.length ? { notes: [`the app only reads ${LABELS.join(' and ')}; ${unknown.join(', ')} will be ignored`] } : {}),
  });
}

export const adminRoutes = [
  { method: 'GET', pattern: /^\/__admin\/customers$/, handler: list },
  { method: 'GET', pattern: /^\/__admin\/account-defaults$/, handler: accountDefaults },
  { method: 'POST', pattern: /^\/__admin\/customers$/, handler: create },
  { method: 'GET', pattern: /^\/__admin\/customers\/([0-9a-fA-F-]{36})$/, handler: ({ params }) =>
    describe(params[0]) ? json(200, describe(params[0])) : text(404, `no customer ${params[0]}`) },
  { method: 'POST', pattern: /^\/__admin\/customers\/([0-9a-fA-F-]{36})\/accounts$/, handler: addAccounts },
  { method: 'POST', pattern: /^\/__admin\/customers\/([0-9a-fA-F-]{36})\/labels$/, handler: label },
];
