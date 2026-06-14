/**
 * **Inbound** simulation: publishing order documents *into* MyService, the way Scan intake, Queue intake
 * and Partner feed do.
 *
 * The rest of this server plays the systems MyService *calls*. Nothing played the systems that call
 * **it**, so the three automated intake channels — the front door of the whole product — could only be
 * driven locally by hand-writing a payload and finding a way to put it on a topic or a queue. That is
 * enough friction that in practice only Scan intake (a Swagger form) ever got exercised, and the two async
 * channels were tested by their integration tests alone.
 *
 * ```
 * POST /__admin/simulate/orders   {"channel":"queue-orders","count":3}
 * ```
 *
 * Each channel is driven over its **real** transport, so what runs is the actual listener, its actual
 * deserialization and its actual idempotency guard — not a shortcut into the use case:
 *
 * | channel           | market  | transport                                             |
 * |-------------------|---------|-------------------------------------------------------|
 * | `scan-orders`           | GERMANY | REST multipart to the app (`data` + `file`)           |
 * | `queue-orders`       | GERMANY | Kafka, file inline as base64 (lib/kafka.mjs)          |
 * | `partner-feed` | FRANCE  | RabbitMQ, one message per document, sharing a batchId |
 *
 * **Generated documents are consistent with the rest of this server's state.** The customer on a
 * document is drawn from the live Directory roster (`data/directory.json`), so the order resolves to a
 * real customer, whose accounts Accounts invents and Stock funds — one call reaches a registered,
 * decided order with money behind it. Random data alone could not do that: under Directory's
 * default `strict` mode an invented name is a genuine `NoMatch`, so every simulated document would
 * dead-end in manual review and the happy path would stay as unreachable as before.
 *
 * Which is also why `scenario` exists rather than only randomness — the dead ends are worth reaching
 * **on purpose**, and each one is a different context's decision:
 *
 * - `complete` — passes `OrderSubmission.validate`, matches one customer: through to a order.
 * - `incomplete` — required fields dropped: intake's submit rule collects the defects and the document
 *   dead-ends `RECEIVED` with `INCOMPLETE_DATA`, raising `ManualReviewRequested` (a tracked decision7).
 * - `unknown-customer` — a last name in Directory's `neverMatchLastNames`: the order *does* register, and
 *   the **eligibility decision** dead-ends on `NO_MATCH` (Round 22/a tracked decision moved the match there).
 * - `multiple-matches` — a duplicate plus no first name on the document: eligibility dead-ends on
 *   `MULTIPLE_MATCHES`. The random seed roster rarely contains a duplicate pair, so this scenario
 *   **adds one** (same last name + DOB, different first name and id) and says so in its response.
 * - `restricted` — a fresh customer, registered with Directory and labelled `RESTRICTED_FLAG` in Restrictions:
 *   the order registers, matches exactly one person, and the eligibility decision escalates it to
 *   review (`ReviewReason.RESTRICTED`). A *new* customer rather than a labelled roster pick, so later
 *   `complete` runs don't quietly start drawing a flagged one.
 * - `inactive` — the same, labelled `INACTIVE`: the decision hard-rejects
 *   (`RejectionReason.PRODUCT_INACTIVE`). Both labels outlive the call — they are mutations of
 *   Directory's and Restrictions's state, reported in the response like the duplicate twin.
 *
 * `seed` makes a run reproducible; the seed used is always returned, so an interesting random run can
 * be replayed exactly. `dryRun` returns the wire payloads without sending them.
 */

import { randomUUID } from 'node:crypto';

import { publishToQueue } from './lib/amqp.mjs';
import { json, passthrough, reference, text } from './lib/http.mjs';
import { arriving } from './lib/log.mjs';
import { produce } from './lib/kafka.mjs';
import { decimal, encodeJson, toCents, toDecimal } from './lib/money.mjs';
import { DE_CITIES, FIRST_NAMES, FR_CITIES, LAST_NAMES, randomPerson } from './lib/people.mjs';
import { renderPdf } from './lib/pdf.mjs';
import { putSigned } from './lib/s3.mjs';
import { storeFor } from './lib/store.mjs';
import { createCustomer } from './customers.mjs';
import { findMatches } from './services/directory.mjs';
import { credit } from './services/balances.mjs';
import { customerFor } from './services/accounts.mjs';
import { releaseAgainstAccount } from './services/reservations.mjs';

const appUrl = process.env.ANTIPODE_APP_URL || 'http://host.docker.internal:8080';
const queue-ordersTopic = process.env.ANTIPODE_QUEUE_INTAKE_TOPIC || 'myservice.intake.germany.queue-orders-orders';
const frenchQueue = process.env.ANTIPODE_FRENCH_QUEUE || 'myservice.intake.france.tax-orders';
const accountOperationsTopic = process.env.ANTIPODE_ACCOUNT_OPERATIONS_TOPIC || 'myservice.hold.account-operations';

/** Where a human reads this server's answers from — inside Docker the app is a different host. */
const appUrlForHumans = appUrl.replace('host.docker.internal', 'localhost');

const CHANNELS = ['scan-orders', 'queue-orders', 'partner-feed', 'manual'];
/**
 * A document varies along three **independent** axes, and they are asked for independently:
 *
 *   `data`      is the paperwork complete?
 *   `customer`  does the buyer resolve to one person, nobody, or several?
 *   `labels`    what does compliance say about them?
 *
 * They used to be one `scenario` list, which could only offer the six combinations someone had
 * thought to name — an incomplete document for a inactive customer was not expressible, and the
 * list would have to grow multiplicatively to make it so. [SCENARIOS] stays as a shorthand for the
 * six that were named (every documented one-liner uses it), expanded into these three and then
 * overridden by whichever axis the caller gave explicitly.
 */
const DATA = ['complete', 'incomplete'];
const CUSTOMERS = ['match', 'no-match', 'multiple'];
// The two the app reads (RestrictionsAmlAdapter / RestrictionsInactiveAdapter); anything else is ignored by
// it, so offering more here would be offering nothing. Both at once is a real case: AcceptancePolicy
// rejects on inactive before it reviews on restriction.
const LABELS = ['RESTRICTED_FLAG', 'INACTIVE'];

const SCENARIOS = ['complete', 'incomplete', 'unknown-customer', 'multiple-matches', 'restricted', 'inactive'];

const SCENARIO_VARIANTS = {
  complete: { data: 'complete', customer: 'match', labels: [] },
  incomplete: { data: 'incomplete', customer: 'match', labels: [] },
  'unknown-customer': { data: 'complete', customer: 'no-match', labels: [] },
  'multiple-matches': { data: 'complete', customer: 'multiple', labels: [] },
  'restricted': { data: 'complete', customer: 'match', labels: ['RESTRICTED_FLAG'] },
  inactive: { data: 'complete', customer: 'match', labels: ['INACTIVE'] },
};

/**
 * Each axis weighted toward the happy path, the way real traffic is. Note that three of them roll
 * at once, so a fully clean document is likelier than any single dead end but not the majority —
 * `random` is a mix to look through, not a happy path with the occasional exception.
 */
const RANDOM_DATA = ['complete', 'complete', 'complete', 'complete', 'incomplete'];
const RANDOM_CUSTOMER = ['match', 'match', 'match', 'match', 'no-match', 'multiple'];
const RANDOM_LABELS = [[], [], [], [], ['RESTRICTED_FLAG'], ['INACTIVE']];
const MAX_COUNT = 5000;
/**
 * How many deliveries of one channel are in flight at once.
 *
 * Delivering them one after another made a run measure the *app* rather than the channel. An Scan intake
 * document is a synchronous request that does not answer until the app has searched Directory, read
 * Accounts, screened Restrictions and asked Stock for balances, so ten of them in a row is ten of those
 * round trips end to end — a batch nobody can watch arrive, because the first is finished before the
 * second is sent. No real channel waits for us to finish reading the last one.
 *
 * Bounded rather than all at once, and the bound matters more than it looks: the app reservations fifteen
 * database connections and gives up waiting for one after three seconds, so two hundred simultaneous
 * documents do not arrive faster — they arrive as a great many 500s. `parallel=` moves the window
 * when a flood is the thing being tested.
 */
const PARALLEL = 8;
const MAX_PARALLEL = 64;

// Manual is the one channel that is not a market's own pipeline — an agent uploads in whichever
// market they work in — so it takes `market` as an option and only defaults to DE. The console keeps
// the other three here as well, to lock its market dropdown wherever the channel already answers it.
const MARKET_OF = { scan-orders: 'GERMANY', queue-orders: 'GERMANY', partner-feed: 'FRANCE', manual: 'GERMANY' };
const DEFAULT_AGENT = 'sim.agent';

// FR carries only tax-authority orders (00-overview §3a) — its listener hardcodes the type, so
// the message has no field for it. DE sees everything except NOTICE, which reuses this pipeline
// but is a different kind of filing and would only confuse a random sample.
const DE_TYPES = ['RETAIL', 'WHOLESALE', 'LOCAL_AUTHORITY', 'POLICE', 'EXPEDITED', 'BACKORDER'];


const DE_CONSIGNEES = [
  ['Nordlicht Handel', 'Ritterstrasse 12, 10969 Berlin'],
  ['Finanzamt Muenchen', 'Deroystrasse 12, 80335 Muenchen'],
  ['Techniker Krankenkasse', 'Bramfelder Strasse 140, 22305 Hamburg'],
  ['Stadtwerke Koeln GmbH', 'Parkguertel 24, 50823 Koeln'],
  ['Polizeipraesidium Stuttgart', 'Hahnemannstrasse 1, 70191 Stuttgart'],
];
const FR_CONSIGNEES = [
  ['Direction Generale des Finances Publiques', '139 rue de Bercy, 75012 Paris'],
  ['Tresorerie de Lyon Municipale', '3 rue Charles Biennier, 69002 Lyon'],
  ['Service des Impots des Particuliers', '16 rue Nationale, 44000 Nantes'],
];
const REPRESENTATIVES = [
  ['Kanzlei Meier & Partner mbB', 'Hafenweg 4, 20457 Hamburg'],
  ['Rechtsanwaelte Hoffmann Krause', 'Rathausmarkt 5, 20095 Hamburg'],
  ['Cabinet Dubois Avocats', '22 avenue Foch, 75116 Paris'],
];
const COST_LABELS = ['Carrier fee', 'Delivery cost', 'Legal fee', 'Enforcement cost', 'Carrier fee'];

// ---------------------------------------------------------------------------------------------
// Randomness — seeded, so a run can be replayed
// ---------------------------------------------------------------------------------------------

function rngFor(seed) {
  let hash = 1779033703 ^ String(seed).length;
  for (const char of String(seed)) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 3432918353);
    hash = (hash << 13) | (hash >>> 19);
  }
  let state = hash >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (rng, items) => items[Math.floor(rng() * items.length)];
const int = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));
const chance = (rng, probability) => rng() < probability;
const digits = (rng, length) => Array.from({ length }, () => int(rng, 0, 9)).join('');
const alnum = (rng, length) => Array.from({ length }, () => pick(rng, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'.split(''))).join('');
const isoDate = (date) => date.toISOString().slice(0, 10);
const daysAgo = (days) => new Date(Date.now() - days * 86400000);

/** A structurally valid IBAN with real check digits — `Iban.parse` runs mod-97 and would reject any
 *  invented number, which would look like a *data* defect rather than the happy path. */
function iban(rng, country) {
  const bban = country === 'FR' ? `${digits(rng, 10)}${alnum(rng, 11)}${digits(rng, 2)}` : digits(rng, 18);
  const check = 98 - mod97(`${bban}${country}00`);
  return `${country}${String(check).padStart(2, '0')}${bban}`;
}

function mod97(value) {
  let remainder = 0;
  for (const char of value) {
    const digit = char >= '0' && char <= '9' ? char.charCodeAt(0) - 48 : char.charCodeAt(0) - 55;
    remainder = (remainder * (digit < 10 ? 10 : 100) + digit) % 97;
  }
  return remainder;
}

// ---------------------------------------------------------------------------------------------
// Generating one document
// ---------------------------------------------------------------------------------------------

/**
 * The roster this server already answers customer searches from — the whole reason a generated
 * document resolves to a real customer instead of dead-ending.
 *
 * [market], when given, keeps only customers booked in it. The app will not link a customer of
 * another entity (it sends `legalEntity` with the match and filters the answer on it again), so
 * drawing a German buyer for a French document would produce a run that looks fine — delivered,
 * registered — and then dead-ends on `NO_MATCH` for a reason nothing in the request asked for.
 */
function roster(market = null) {
  const state = storeFor('directory').read();
  const all = Array.isArray(state.customers) ? state.customers : [];
  return market ? all.filter((customer) => customer.legalEntity === market) : all;
}

/**
 * Give `customer` a duplicate so the document can genuinely match two people.
 *
 * `MULTIPLE_MATCHES` is a real branch of the eligibility decision, and with a randomly generated
 * roster there is usually no pair sharing a last name and DOB to trigger it. So
 * the scenario creates the condition it needs and reports it — visibly, in the response, because it
 * is a mutation of Directory's state that outlives the call.
 */
function ensureNamesake(customer) {
  const store = storeFor('directory');
  const existing = store
    .read()
    .customers.filter((other) => other.lastName === customer.lastName && other.dateOfBirth === customer.dateOfBirth);
  if (existing.length > 1) return null;

  const twin = {
    customerId: randomUUID(),
    firstName: FIRST_NAMES.find((name) => name !== customer.firstName),
    lastName: customer.lastName,
    dateOfBirth: customer.dateOfBirth,
    city: customer.city,
    zipCode: customer.zipCode,
    // Same entity as the person they are a duplicate of. A twin in the other market is filtered out
    // before the count and would leave exactly one candidate — a clean match, which is the opposite
    // of what this scenario exists to produce.
    legalEntity: customer.legalEntity,
  };
  store.write((state) => state.customers.push(twin));
  return twin;
}

/**
 * A fresh customer, registered with Directory and labelled in Restrictions, so the order matches exactly
 * one person and then hits the compliance stop on purpose. A *new* customer rather than a labelled
 * roster pick: labelling Erika Mustermann would quietly turn every later `complete` run that draws
 * her into a review case. The label still outlives this call — it is a mutation of two systems'
 * state, and the response says so, like the duplicate twin.
 */
function ensureLabelled(rng, market, labels, notes) {
  const labelled = invent(rng, market === 'FRANCE', { labels, legalEntity: market }, notes);
  notes.push(
    `added ${labelled.firstName} ${labelled.lastName} (${labelled.customerId}) to the Directory roster ` +
      `with Restrictions label${labels.length > 1 ? 's' : ''} ${labels.join(' + ')}`,
  );
  return labelled;
}

/**
 * A random person, created for real — Directory, Accounts, Stock and Restrictions — through the same call
 * the console uses. Accounts included, because a customer with none hard-rejects on eligibility, which
 * is never what a generated document is trying to demonstrate.
 */
function invent(rng, french, extra, notes) {
  const created = createCustomer({ ...randomPerson({ french, rng }), ...extra });
  notes.push(...created.notes);
  return created.person;
}

function generate(rng, channel, variant, market = MARKET_OF[channel], customerOverridden = false) {
  const { data, customer: matching, labels } = variant;
  const french = market === 'FRANCE';
  const notes = [];
  // The roster entry the buyer is drawn from, when there is one. Provisional: `overrides` can
  // rewrite the customer after this runs, so [resolveCustomer] has the last word on what gets
  // reported.
  let customerId = null;

  // --- customer -------------------------------------------------------------------------------
  // One roster entry, chosen or created, that this document names — or none, for a buyer invented
  // precisely so nobody matches them. The `multiple` and `labels` treatments then apply to whoever
  // that turned out to be, which is what lets the three axes combine at all.
  const known = roster(market);
  let customer;
  let source = null;

  if (matching === 'no-match') {
    const [city, zipCode] = pick(rng, french ? FR_CITIES : DE_CITIES);
    // `Nomatch` is Directory's neverMatchLastNames entry: a NoMatch under either mode, including
    // auto-register, so this reservations however the roster is configured.
    customer = { firstName: pick(rng, FIRST_NAMES), lastName: 'Nomatch', dateOfBirth: isoDate(daysAgo(int(rng, 7000, 20000))), city, zipCode };
    if (labels.length) {
      notes.push(
        'labels have nobody to attach to here: a no-match buyer is not in the roster, and the ' +
          'eligibility decision dead-ends on NO_MATCH before any compliance check',
      );
    }
  } else if (labels.length) {
    source = ensureLabelled(rng, market, labels, notes);
  } else if (known.length === 0 && !customerOverridden) {
    // Nobody in this market to draw from — the state a reset leaves, and the state a German-only
    // roster leaves a French document in. Create one for real rather than inventing a name that
    // matches nothing: a document naming someone who exists in no system (or in the wrong entity)
    // dead-ends on NO_MATCH, which is a poor way to greet a fresh world. Registered like any other
    // customer, so the next document in this market can draw them again.
    source = invent(rng, french, { legalEntity: market }, notes);
    notes.push(`no ${market} customer was in the roster, so this one was created (with the standard accounts) — build one deliberately with POST /__admin/customers`);
  } else if (known.length === 0) {
    // The overrides name somebody specific, so whoever we drew would be discarded by the merge —
    // and creating a customer nobody goes on to use is worse than leaving the field to the override.
    customer = {};
  } else {
    source = pick(rng, known);
  }

  if (source) {
    customerId = source.customerId;
    customer = { firstName: source.firstName, lastName: source.lastName, dateOfBirth: source.dateOfBirth, city: source.city, zipCode: source.zipCode };
    if (matching === 'multiple') {
      const twin = ensureNamesake(source);
      if (twin) notes.push(`added duplicate ${twin.firstName} ${twin.lastName} (${twin.customerId}) to the Directory roster`);
      // The match request sends the first name when it has one, and that would narrow back to one.
      customer.firstName = null;
      if (labels.length) {
        notes.push('MULTIPLE_MATCHES is decided before compliance is consulted, so these labels will not be reached');
      }
    }
  }

  // --- order ----------------------------------------------------------------------------------
  const deliveryDate = daysAgo(int(rng, 0, 10));
  const originDate = daysAgo(int(rng, 11, 70));
  const shipTo = chance(rng, 0.7) ? 'CONSIGNEE' : 'FORWARDER';
  const [consigneeName, consigneeAddress] = pick(rng, french ? FR_CONSIGNEES : DE_CONSIGNEES);
  const [representativeName, representativeAddress] = pick(rng, REPRESENTATIVES);
  const ibanCountry = french ? 'FR' : 'DE';

  const document = {
    orderType: french ? 'WHOLESALE' : pick(rng, DE_TYPES),
    customer,
    consignee: { name: consigneeName, address: consigneeAddress, iban: iban(rng, ibanCountry) },
    consigneeAgent: chance(rng, 0.5) || shipTo === 'FORWARDER'
      ? { name: representativeName, address: representativeAddress, iban: iban(rng, ibanCountry) }
      : null,
    shipTo,
    amount: toDecimal(int(rng, 25000, 1500000)),
    currency: 'EUR',
    originDate: isoDate(originDate),
    deliveryDate: isoDate(deliveryDate),
    externalReference: french
      ? `AVIS-${deliveryDate.getFullYear()}-${digits(rng, 6)}`
      : `${int(rng, 1, 99)} ${alnum(rng, 1)} ${digits(rng, 4)}/${String(deliveryDate.getFullYear()).slice(2)}`,
    transferReference: chance(rng, 0.6) ? `FTN-${digits(rng, 8)}` : null,
    interest: chance(rng, 0.6)
      ? {
          startDate: isoDate(originDate),
          rate: `${int(rng, 3, 9)}.${int(rng, 0, 9)}`,
          periodicity: pick(rng, ['YEARLY', 'YEARLY', 'MONTHLY', 'DAILY']),
          type: chance(rng, 0.75) ? 'FLAT' : 'COMPOUND',
          endDate: null,
        }
      : null,
    extraCosts: Array.from({ length: int(rng, 0, 2) }, () => ({
      label: pick(rng, COST_LABELS),
      amount: toDecimal(int(rng, 1500, 25000)),
    })),
  };

  const missing = data === 'incomplete' ? breakDocument(rng, document, french) : [];
  return { document, customerId, variant, market, missing, notes };
}

/**
 * Remove what `OrderSubmission.validate` requires, one or two fields at a time.
 *
 * Every entry here maps to a specific defect that rule reports, so the resulting manual-review task's
 * summary is predictable rather than "something was wrong".
 */
function breakDocument(rng, document, french) {
  const breakages = [
    { field: 'amount', apply: () => { document.amount = null; } },
    { field: 'currency', apply: () => { document.currency = null; } },
    { field: 'deliveryDate', apply: () => { document.deliveryDate = null; } },
    { field: 'externalReference', apply: () => { document.externalReference = null; } },
    { field: 'shipTo', apply: () => { document.shipTo = null; } },
    { field: 'customerLastName', apply: () => { document.customer.lastName = null; } },
    {
      field: 'customerDateOfBirth + customerCity/customerZipCode',
      apply: () => {
        // Neither identifier left: the order cannot be matched to anyone by any rule (a tracked decision).
        document.customer.dateOfBirth = null;
        document.customer.city = null;
        document.customer.zipCode = null;
      },
    },
    {
      field: 'shipTo IBAN (invalid checksum)',
      apply: () => {
        // Falls back to the consignee: `shipTo` may already have been dropped by another breakage in
        // this same document, and the representative is only sometimes there.
        const party = (document.shipTo === 'FORWARDER' ? document.consigneeAgent : document.consignee) ?? document.consignee;
        party.iban = `${party.iban.slice(0, -1)}${(Number(party.iban.slice(-1)) + 1) % 10}`;
      },
    },
  ];
  // FR's listener supplies the type itself, so there is no wire field to leave out.
  if (!french) breakages.push({ field: 'orderType', apply: () => { document.orderType = null; } });

  const chosen = [];
  for (let i = 0, wanted = int(rng, 1, 2); i < wanted; i++) {
    const candidate = pick(rng, breakages.filter((breakage) => !chosen.includes(breakage)));
    if (!candidate) break;
    chosen.push(candidate);
    candidate.apply();
  }
  return chosen.map((breakage) => breakage.field);
}

/** Overrides are merged field by field so `{"customer":{"lastName":"Muller"}}` keeps the rest of the
 *  generated customer. An explicit `null` clears a field — that is how a defect is asked for. */
function merge(target, overrides) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return target;
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value) && target[key] && typeof target[key] === 'object' && !Array.isArray(target[key])) {
      merge(target[key], value);
    } else {
      target[key] = value;
    }
  }
  return target;
}

// ---------------------------------------------------------------------------------------------
// Wire shapes
// ---------------------------------------------------------------------------------------------

/** Amounts travel as JSON numbers with two decimals — see lib/money.mjs `decimal`. */
const amountOf = (value) => (value === null || value === undefined ? null : decimal(value));

function interestOf(interest) {
  if (!interest) return null;
  return { startDate: interest.startDate, rate: amountOf(interest.rate), periodicity: interest.periodicity, type: interest.type, endDate: interest.endDate };
}

function orderOf(document) {
  return {
    customer: document.customer,
    consignee: document.consignee,
    consigneeAgent: document.consigneeAgent,
    shipTo: document.shipTo,
    amount: amountOf(document.amount),
    currency: document.currency,
    originDate: document.originDate,
    deliveryDate: document.deliveryDate,
    externalReference: document.externalReference,
    transferReference: document.transferReference,
    interest: interestOf(document.interest),
    extraCosts: document.extraCosts.map((cost) => ({ label: cost.label, amount: amountOf(cost.amount) })),
  };
}

/** The scan the DE channels deliver alongside the data — rendered from the same fields, so the
 *  document an agent opens and the extracted data agree (or visibly disagree, for a broken one). */
function scanOf(document) {
  const party = document.shipTo === 'CONSIGNEE' ? document.consignee : document.consigneeAgent;
  const lines = [
    ['Type', document.orderType],
    ['File number', document.externalReference],
    ['Delivery date', document.deliveryDate],
    ['Origin date', document.originDate],
    '',
    'SUBJECT',
    ['Name', [document.customer.firstName, document.customer.lastName].filter(Boolean).join(' ')],
    ['Date of birth', document.customer.dateOfBirth],
    ['Address', [document.customer.zipCode, document.customer.city].filter(Boolean).join(' ')],
    '',
    'CONSIGNEE',
    ['Name', document.consignee?.name],
    ['Address', document.consignee?.address],
    ['Represented by', document.consigneeAgent?.name],
    ['ShipTo', document.shipTo],
    ['ShipTo IBAN', party?.iban],
    '',
    'CLAIM',
    ['Principal', document.amount ? `${document.amount} ${document.currency ?? ''}`.trim() : null],
    ...(document.interest
      ? [['Interest', `${document.interest.rate}% ${document.interest.periodicity} ${document.interest.type} from ${document.interest.startDate}`]]
      : []),
    ...document.extraCosts.map((cost) => [cost.label, `${cost.amount} ${document.currency ?? ''}`.trim()]),
  ];
  return renderPdf('DELIVERY NOTE', lines);
}

const scanName = (document) => `order-${String(document.externalReference ?? 'unknown').replace(/[^A-Za-z0-9]+/g, '-')}.pdf`;

// ---------------------------------------------------------------------------------------------
// Delivery — each channel over its own real transport
// ---------------------------------------------------------------------------------------------

async function deliverScan intake(entries, parallel) {
  await inFlight(entries, parallel, async (entry) => {
    const { document } = entry;
    const payload = { orderType: document.orderType, ...orderOf(document) };
    const scan = scanOf(document);
    entry.payload = payload;
    if (entry.dryRun) return;

    const form = new FormData();
    // encodeJson, not the FormData default: the `data` part must arrive as application/json with its
    // decimal scale intact, exactly as `Scan intakeOrderController` expects it from Scan intake.
    form.append('data', new Blob([encodeJson(payload)], { type: 'application/json' }));
    form.append('file', new Blob([scan], { type: 'application/pdf' }), scanName(document));

    // Logged as it goes, not as it comes back: the app calls Directory, Accounts and Reservations
    // *inside* this await, and those calls must not reach the log ahead of the document that
    // caused them. Same reason in every delivery below.
    const settle = arriving({ service: 'scan-orders', method: 'POST', path: '/api/intake/scan-orders/orders' });
    try {
      const response = await fetch(`${appUrl}/api/intake/scan-orders/orders`, { method: 'POST', body: form });
      settle(response.status);
      const body = await response.text();
      entry.delivery = { transport: 'rest', url: `${appUrl}/api/intake/scan-orders/orders`, status: response.status, response: tryParse(body) };
      entry.ok = response.ok;
      if (!response.ok) entry.error = `the app answered ${response.status}`;
    } catch (e) {
      // 502 is what this server answers when the app is not there, and it is the truth about the
      // row too: the delivery left here and found nothing at the other end.
      settle(502);
      entry.ok = false;
      entry.error = `POST to ${appUrl} failed: ${e.message} — is the app running with --spring.profiles.active=local?`;
    }
  });
}

async function deliverQueue intake(entries) {
  if (entries.length === 0) return; // an empty record batch is not a valid one — never send it
  const records = entries.map((entry) => {
    const { document } = entry;
    const payload = {
      orderType: document.orderType,
      ...orderOf(document),
      file: { filename: scanName(document), contentType: 'application/pdf', contentBase64: scanOf(document).toString('base64') },
    };
    entry.payload = payload;
    return { key: document.externalReference, value: encodeJson(payload) };
  });

  if (entries.every((entry) => entry.dryRun)) return;

  try {
    const result = await produce(queue-ordersTopic, records);
    entries.forEach((entry, index) => {
      entry.ok = true;
      entry.delivery = { transport: 'kafka', topic: result.topic, partition: result.partition, offset: result.baseOffset + index };
      // The ack *is* the delivery, so this row is born settled — and born before the app has
      // consumed a single one of them, which is the whole point on a batch of two hundred.
      arriving({ service: 'queue-orders', method: 'PRODUCE', path: result.topic })(200);
    });
  } catch (e) {
    entries.forEach((entry) => {
      entry.ok = false;
      entry.error = `Kafka produce failed: ${e.message}`;
    });
  }
}

async function deliverPartner feed(entries, batchId, parallel) {
  // Each publish is its own HTTP round trip to RabbitMQ's management API (lib/amqp.mjs), which is
  // the slow way to publish and was being done strictly one at a time.
  await inFlight(entries, parallel, async (entry) => {
    // FR delivers one message per document, each carrying the batch it arrived in.
    const payload = { batchId, ...orderOf(entry.document) };
    entry.payload = payload;
    if (entry.dryRun) return;

    const result = await publishToQueue(frenchQueue, payload);
    entry.ok = result.published;
    entry.delivery = { transport: 'amqp', queue: frenchQueue, batchId, routed: result.routed };
    // Unroutable is 404 rather than a failure: the broker took it and had nowhere to put it, which
    // is the same shape of answer as a path nobody serves.
    if (result.published) arriving({ service: 'partner-feed', method: 'PUBLISH', path: frenchQueue })(result.routed ? 200 : 404);
    if (!result.published) entry.error = 'RabbitMQ publish failed — see the mock server log';
    else if (!result.routed) entry.error = 'published, but no queue was bound — the app declares this queue, so is it running?';
  });
}

const tryParse = (value) => {
  try {
    return JSON.parse(value);
  } catch {
    return value || null;
  }
};

// ---------------------------------------------------------------------------------------------
// The endpoint
// ---------------------------------------------------------------------------------------------

/**
 * Who the finished document actually names, under Directory's own matching rule.
 *
 * The id is what every follow-up needs — a deposit for this customer, their pool, their reservations — and
 * the document itself carries only a name. Resolved here, after `overrides` are merged, rather than
 * when the buyer was drawn: overriding the customer is the ordinary way to point a document at
 * someone you built in the console, and reporting the id of whoever happened to be drawn instead would
 * be worse than reporting nothing.
 *
 * Several matches means the id is genuinely ambiguous, which is the point of that scenario — so the
 * field goes null and a note names them.
 */
function resolveCustomer(generated) {
  const named = generated.document.customer ?? {};
  // With the market, exactly as the app asks it: automatic matching narrows on `legalEntity` and
  // drops whatever it cannot place there, so anyone booked in another entity is not a candidate.
  const found = findMatches({ ...named, legalEntity: generated.market });
  generated.customerId = found.length === 1 ? found[0].customerId : null;
  const wanted = generated.variant.customer;

  // Named somebody real, in the wrong market — reported instead of the "nothing matches" note below,
  // whose advice (create them, or drop the override) is exactly the wrong advice here: the person is
  // right there, spelled as you typed them, and it is the entity that stops the link.
  const elsewhere = found.length === 0 && named.lastName ? findMatches(named) : [];

  if (found.length > 1 && wanted !== 'multiple') {
    generated.notes.push(
      `this document resolves to ${found.length} customers (${found.map((customer) => customer.customerId).join(', ')}) — ` +
        'the eligibility decision dead-ends on MULTIPLE_MATCHES',
    );
  }
  // The quiet failure this exists to make loud: the channel accepts the document, the order
  // registers, and the run looks fine — `ok` only ever meant "delivered" — while the decision
  // dead-ends on NO_MATCH because the name on the paper belongs to nobody. Overriding the customer
  // is the usual way in, since it is how you point a document at someone; naming somebody who was
  // never created (or was reset away) is the usual mistake.
  if (found.length === 0 && wanted !== 'no-match') {
    const who = [named.firstName, named.lastName].filter(Boolean).join(' ') || '(nobody named)';
    generated.notes.push(
      elsewhere.length
        ? `"${who}" exists, but in ${[...new Set(elsewhere.map((customer) => customer.legalEntity ?? 'no entity'))].join('/')} — ` +
            `this is a ${generated.market} document, and a case is never linked to another entity's customer. ` +
            'The order registers and the eligibility decision then dead-ends on NO_MATCH, so no order ' +
            `goes ACTIVE and nothing is reserved. Name a ${generated.market} customer, or create this one there too.`
        : `no ${generated.market} customer in the Directory roster matches "${who}" — the order registers and the eligibility ` +
            'decision then dead-ends on NO_MATCH, so no order goes ACTIVE and nothing is reserved. ' +
            'Create them first (POST /__admin/customers with these fields), or drop the customer ' +
            'override and let the run use someone who exists.',
    );
  }
  if (found.length < 2 && wanted === 'multiple') {
    generated.notes.push(
      `customer=multiple asked for an ambiguous buyer, but this document matches ${found.length} — ` +
        'MULTIPLE_MATCHES will not be reached',
    );
  }
}

/**
 * Partner feed delivers **tax-authority orders and nothing else** (00-overview §3a), so a
 * document generated for that channel is one, whatever else was asked for.
 *
 * Generation already produces `WHOLESALE` for every FR document; this is about `overrides`, which
 * are merged afterwards and can name any type at all. Before, that override went into the response
 * and nowhere else: the wire message has no type field, `PartnerOrderListener` hardcodes
 * `WHOLESALE` at reception, and the run reported a `orderType` the system never saw. So the
 * type is pinned back and the override reported as ignored, rather than echoed as if it had landed.
 *
 * The other three channels carry the type on the wire and are left alone — pinning DE's would take
 * away the one field most worth overriding there.
 */
function pinPartner feedType(generated, channel) {
  if (channel !== 'partner-feed') return;
  const asked = generated.document.orderType;
  if (asked === 'WHOLESALE') return;
  generated.document.orderType = 'WHOLESALE';
  if (asked) {
    generated.notes.push(
      `orderType ${asked} ignored: Partner feed is the FR tax pipeline, its message carries no ` +
        'type, and the listener registers WHOLESALE — use the manual channel to file another type',
    );
  }
}

/**
 * EXPEDITED and BACKORDER escalate on the order type alone, second from the top of
 * `AcceptancePolicy.evaluate` — below the customer match (Round 34, a tracked decision: an unlinked buyer is the
 * blocking question, and the only one an agent can act on), and well above compliance. Worth saying
 * when the run asked for a label, because the label is then never read and the review reason is not
 * the one expected.
 *
 * A customer dead-end pre-empts this rule in turn, and [resolveCustomer] has already said so — so
 * this stays quiet there rather than naming a second reason the labels go unread.
 *
 * Checked here rather than in [generate] because `overrides` are merged afterwards, and the type is
 * exactly the field someone pins by hand.
 */
function noteTypePreemption(generated) {
  if (!generated.variant.labels.length) return;
  if (generated.variant.customer !== 'match') return;
  if (!['EXPEDITED', 'BACKORDER'].includes(generated.document.orderType)) return;
  generated.notes.push(
    `${generated.document.orderType} escalates on the order type before compliance is consulted, so ` +
      'these labels will not be reached — pin a neutral type to see them ' +
      '(overrides: {"orderType":"RETAIL"})',
  );
}

/** `"RESTRICTED_FLAG,INACTIVE"` | `["INACTIVE"]` | `"none"` | `"random"` -> a labels list, or 'invalid'. */
function parseRestrictions(value) {
  const wanted = (Array.isArray(value) ? value : String(value).split(','))
    .map((label) => String(label).trim().toUpperCase())
    .filter((label) => label.length > 0 && label !== 'NONE');
  if (wanted.length === 1 && wanted[0] === 'RANDOM') return 'random';
  return wanted.every((label) => LABELS.includes(label)) ? wanted : 'invalid';
}

/** The shorthand, then whatever the caller said explicitly, then a roll for anything left random. */
function resolveVariant(rng, scenario, axes) {
  const base = scenario === 'random' ? { data: 'random', customer: 'random', labels: 'random' } : SCENARIO_VARIANTS[scenario];
  const data = axes.data ?? base.data;
  const customer = axes.customer ?? base.customer;
  const labels = axes.labels ?? base.labels;
  return {
    data: data === 'random' ? pick(rng, RANDOM_DATA) : data,
    customer: customer === 'random' ? pick(rng, RANDOM_CUSTOMER) : customer,
    labels: labels === 'random' ? pick(rng, RANDOM_LABELS) : labels,
  };
}

/**
 * `task` over `items`, at most `size` of them running at once.
 *
 * One iterator and `size` workers pulling from it, so whichever finishes first takes the next and a
 * slow delivery reservations up nothing but itself — where chunking into groups of `size` would make every
 * group as slow as the worst member of it.
 */
async function inFlight(items, size, task) {
  const queue = items[Symbol.iterator]();
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    for (const item of queue) await task(item);
  });
  await Promise.all(workers);
}

/** Drops the axes the caller did not name, so the echo says what was asked rather than what defaulted. */
const clean = (axes) => Object.fromEntries(Object.entries(axes).filter(([, value]) => value !== null));

async function simulate({ body, query, params }) {
  const options = { ...query, ...(body ?? {}) };
  const requested = params[0] ?? options.channel ?? 'random';
  const scenario = options.scenario ?? 'complete';
  // The shorthand sets the three axes; an explicit axis then overrides whichever it names, so
  // `scenario=inactive&data=incomplete` is an incomplete document for a inactive customer — a
  // combination the old scenario list had no name for.
  const axes = {
    data: options.data ?? null,
    customer: options.customer ?? null,
    labels: options.labels === undefined ? null : parseRestrictions(options.labels),
  };
  const count = Math.min(Number(options.count ?? 1), MAX_COUNT);
  const parallel = Math.min(Number(options.parallel ?? PARALLEL), MAX_PARALLEL);
  const seed = options.seed ?? randomUUID();
  const dryRun = options.dryRun === true || options.dryRun === 'true';
  // Only manual reads this: the other three channels *are* a market's pipeline.
  const manualMarket = String(options.market ?? MARKET_OF.manual).trim().toUpperCase();

  if (!['GERMANY', 'FRANCE'].includes(manualMarket)) {
    return text(400, `market must be GERMANY or FRANCE (got '${manualMarket}') — the generator has addresses for those two`);
  }
  if (requested !== 'random' && !CHANNELS.includes(requested)) {
    return text(400, `Unknown channel '${requested}'. Known: ${CHANNELS.join(', ')}, random`);
  }
  if (scenario !== 'random' && !SCENARIOS.includes(scenario)) {
    return text(400, `Unknown scenario '${scenario}'. Known: ${SCENARIOS.join(', ')}, random`);
  }
  if (axes.data && axes.data !== 'random' && !DATA.includes(axes.data)) {
    return text(400, `Unknown data '${axes.data}'. Known: ${DATA.join(', ')}, random`);
  }
  if (axes.customer && axes.customer !== 'random' && !CUSTOMERS.includes(axes.customer)) {
    return text(400, `Unknown customer '${axes.customer}'. Known: ${CUSTOMERS.join(', ')}, random`);
  }
  if (axes.labels === 'invalid') {
    return text(400, `Unknown label. Known: ${LABELS.join(', ')}, none, random (or several, comma-separated)`);
  }
  if (!Number.isFinite(count) || count < 1) return text(400, `count must be between 1 and ${MAX_COUNT}`);
  if (!Number.isFinite(parallel) || parallel < 1) return text(400, `parallel must be between 1 and ${MAX_PARALLEL} (deliveries in flight at once)`);

  const rng = rngFor(seed);
  const entries = Array.from({ length: count }, () => {
    const channel = requested === 'random' ? pick(rng, CHANNELS) : requested;
    const variant = resolveVariant(rng, scenario, axes);
    const generated = generate(
      rng,
      channel,
      variant,
      channel === 'manual' ? manualMarket : MARKET_OF[channel],
      Boolean(options.overrides?.customer?.lastName),
    );
    merge(generated.document, options.overrides);
    pinPartner feedType(generated, channel);
    noteTypePreemption(generated);
    resolveCustomer(generated);
    return { channel, dryRun, ok: false, ...generated };
  });

  const batchId = `BATCH-${new Date().toISOString().slice(0, 10)}-${String(int(rng, 1, 999)).padStart(3, '0')}`;
  const byChannel = (channel) => entries.filter((entry) => entry.channel === channel);

  // A French order's reservation is sized against the the allowance, which nothing sends us — see the helper.
  const frenchEntries = entries.filter((entry) => entry.market === 'FRANCE');
  if (frenchEntries.length && !dryRun) {
    await ensureProtectedBalance(frenchEntries[0].notes);
  }

  // Four channels at once, not one after another: they are four separate systems, and `random`
  // spread over all of them used to take as long as each in turn.
  await Promise.all([
    deliverScan intake(byChannel('scan-orders'), parallel),
    deliverQueue intake(byChannel('queue-orders')),
    deliverPartner feed(byChannel('partner-feed'), batchId, parallel),
    deliverManual(byChannel('manual'), options, parallel),
  ]);

  const results = entries.map((entry) => ({
    channel: entry.channel,
    market: entry.market,
    variant: entry.variant,
    ok: entry.dryRun ? null : entry.ok,
    externalReference: entry.document.externalReference,
    orderType: entry.document.orderType,
    customer: [entry.document.customer.firstName, entry.document.customer.lastName].filter(Boolean).join(' ') || null,
    // Null for `unknown-customer` and an empty roster: those buyers are invented precisely so that
    // nobody matches them, so there is no id to give.
    customerId: entry.customerId,
    amount: entry.document.amount,
    ...(entry.missing.length ? { missing: entry.missing } : {}),
    ...(entry.notes.length || entry.note ? { notes: [...entry.notes, ...(entry.note ? [entry.note] : [])] } : {}),
    ...(entry.delivery ? { delivery: entry.delivery } : {}),
    ...(entry.error ? { error: entry.error } : {}),
    ...(entry.dryRun ? { payload: redact(entry.payload) } : {}),
  }));

  const delivered = results.filter((result) => result.ok === true).length;
  const status = dryRun || delivered > 0 ? 200 : 502;
  return json(status, {
    seed,
    dryRun,
    requested: { channel: requested, scenario, ...clean(axes), count, ...(count > 1 ? { parallel } : {}) },
    delivered,
    results,
  });
}

/** A dry run is meant to be read: 20 kB of base64 in the middle of it is not. */
function redact(payload) {
  if (!payload?.file) return payload;
  return { ...payload, file: { ...payload.file, contentBase64: `<${payload.file.contentBase64.length} base64 chars>` } };
}

/**
 * **Manual upload** — the fourth intake channel, and the only one where the "system" calling us is a
 * person. Seven calls, in the order an agent makes them (`DocumentController`'s KDoc, a tracked decision7):
 *
 *   1. `POST /api/files/upload-url`      — a presigned slot; no bytes cross the backend
 *   2. `PUT {uploadUrl}`                 — the scan, straight to object storage ([putSigned])
 *   3. `POST /api/intake/manual`         — the document is born here, `data` **empty**, and because
 *                                          this channel has no automation, a task opens with it
 *   4. `GET /api/tasks` → `assign` → `start` — that task, off the market's queue and into progress
 *   5. `PUT /api/documents/{id}/data`    — the agent types the order in
 *   6. `POST /api/documents/{id}/submit` — and submits it, which is where a order appears
 *
 * Step 4 is not ceremony: `AmendDocumentUseCase` refuses an agent's edit with
 * `TASK_NOT_IN_PROGRESS` (409) unless that agent has this document's task started, so a simulation
 * that skipped it would only ever produce empty documents. Submitting resolves the task on its own.
 *
 * Steps 4 and 5 are what makes this worth simulating rather than curling. The OCR channels arrive
 * *with* data, so one call reaches a order; a manual document arrives empty by design, and the
 * fields are the same twenty a human would otherwise retype into Swagger before anything downstream
 * could be looked at. The generator already has them, from exactly the same rules the other channels
 * use — so this fills them in the same shape (`CorrectDataRequest`, flat, one field per line on the
 * form) and stops wherever you ask it to.
 *
 * `fillData=false` leaves the document empty at step 3: that, plus its open task, is precisely what
 * an agent's worklist shows before anyone touches it. `submit=false` stops after step 4, which is
 * the document filled in but not yet a case.
 */
async function deliverManual(entries, options, parallel) {
  const agent = options.agent ?? DEFAULT_AGENT;
  const fillData = options.fillData === undefined ? true : options.fillData === true || options.fillData === 'true';
  const submit = options.submit === undefined ? true : options.submit === true || options.submit === 'true';

  // Eight calls per document, so this is the channel that gained the most from not being a queue of
  // one. Concurrently is also the truer picture: `count=5` is five agents at five desks, not one
  // agent who does nothing else all afternoon.
  await inFlight(entries, parallel, async (entry) => {
    const { document } = entry;
    entry.payload = { market: entry.market, documentType: 'CLAIM', agent, ...orderOf(document) };
    if (entry.dryRun) return;

    const steps = [];
    entry.delivery = { transport: 'rest', agent, steps };
    // Null until the registration call is in flight, so a run that dies at the upload slot logs no
    // delivery — nothing arrived — while one that dies *during* registration still closes its row.
    let settleManual = null;
    try {
      const slot = await appCall(steps, 'POST', '/api/files/upload-url');
      if (!slot.ok) throw new Error(`could not mint an upload slot (${slot.status})`);

      const scan = scanOf(document);
      const put = await putSigned(slot.body.uploadUrl, scan, 'application/pdf');
      steps.push({ step: 'PUT {uploadUrl}', status: put.status, bytes: scan.length });
      if (put.status >= 300) throw new Error(`object storage refused the scan (${put.status}): ${put.body.slice(0, 200)}`);

      // Of the eight calls this channel makes, this is the delivery: the one where the document
      // comes into being. The other seven are the agent working it afterwards.
      settleManual = arriving({ service: 'manual', method: 'POST', path: '/api/intake/manual' });
      const registered = await appCall(steps, 'POST', '/api/intake/manual', {
        market: entry.market,
        documentType: 'CLAIM',
        agent,
        storageKey: slot.body.storageKey,
        filename: scanName(document),
      });
      settleManual(registered.status);
      if (!registered.ok) throw new Error(`the app refused the upload (${registered.status})`);

      // Every id the follow-up work needs: the document to open, the file to poll, the task the
      // channel opened for it.
      entry.delivery.documentId = registered.body.documentId;
      entry.delivery.fileId = registered.body.fileId;
      entry.ok = true;
      if (!fillData) {
        entry.note = 'fillData=false — the document is RECEIVED with empty data and an open task, exactly as an agent finds it';
        return;
      }

      // The task this upload opened, taken off the queue: an agent's edit is refused (409
      // TASK_NOT_IN_PROGRESS) until they have started it. There is no ?buyer= filter on the
      // worklist, and there should not be one for this — the list is newest first, so the task an
      // agent just created is where they would see it, at the top of their market's queue.
      const queue = await appCall(steps, 'GET', `/api/tasks?market=${entry.market}&size=50`);
      const task = (queue.body?.items ?? []).find((candidate) => candidate.buyer?.id === registered.body.documentId);
      if (!task) throw new Error('the upload opened no task on this market\'s queue — nothing to work the document under');
      entry.delivery.taskId = task.id;

      await appCall(steps, 'POST', `/api/tasks/${task.id}/assign`, { agent });
      const started = await appCall(steps, 'POST', `/api/tasks/${task.id}/start`, { agent });
      if (!started.ok) throw new Error(`could not start task ${task.id} (${started.status})`);

      const filled = await appCall(steps, 'PUT', `/api/documents/${registered.body.documentId}/data`, {
        agent,
        orderType: document.orderType,
        ...dataOf(document),
      });
      if (!filled.ok) throw new Error(`the app refused the data (${filled.status})`);
      if (!submit) {
        entry.note = 'submit=false — the document carries the data but is still RECEIVED';
        return;
      }

      const submitted = await appCall(steps, 'POST', `/api/documents/${registered.body.documentId}/submit`, { agent });
      if (submitted.ok) {
        entry.delivery.orderId = submitted.body?.orderId;
      } else {
        // Not an error: `incomplete` is *meant* to be unsubmittable, and the rejection reason is the
        // scenario's whole point. The document and its task are real either way.
        entry.note =
          `submit refused (${submitted.status}): ${JSON.stringify(submitted.body)} — ` +
          'the document stays RECEIVED with its task, for an agent to fix and submit';
      }
    } catch (e) {
      settleManual?.(502);
      entry.ok = false;
      entry.error =
        `${e.message} — the app must be running with --spring.profiles.active=local, and its object ` +
        'storage reachable from here (ANTIPODE_S3_CONNECT; the presigned URL names the app\'s own endpoint).';
    }
  });
}

/**
 * FR's reservation needs an the allowance on record for today, and the seed deliberately has none — the value comes
 * from a government announcement, and with none recorded the app routes every French order to an
 * agent instead of guessing the floor (20-hold §3c). That is correct behaviour and a dead end for
 * anyone trying the happy path, so a French run records one first, through the app's own admin
 * endpoint rather than by writing to its database.
 *
 * Recorded once per day per run: posting a second row for the same effective date is allowed (it is
 * how a correction is made) but there is nothing to correct here.
 */
let sbiEnsuredFor = null;
async function ensureProtectedBalance(notes) {
  const today = new Date().toISOString().slice(0, 10);
  if (sbiEnsuredFor === today) return;
  try {
    const existing = await fetch(`${appUrl}/api/admin/hold/reorder-levels`);
    if (existing.ok) {
      const rows = tryParse(await existing.text());
      if (Array.isArray(rows) && rows.some((row) => row.effectiveFrom <= today)) {
        sbiEnsuredFor = today;
        return;
      }
    }
    const created = await fetch(`${appUrl}/api/admin/hold/reorder-levels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: encodeJson({ amount: 635.71, effectiveFrom: today, agent: 'antipode' }),
    });
    if (created.ok) {
      sbiEnsuredFor = today;
      notes.push(
        'no the allowance (monthly allowance) was on record, so 635.71 EUR was recorded from today — without ' +
          'one the app hands every French reservation to an agent rather than guessing the floor',
      );
    }
  } catch {
    // The app being unreachable is reported by the delivery itself, in its own words.
  }
}

/** One call to the app, recorded in `steps` as it goes so a failure says how far it got. */
async function appCall(steps, method, path, body) {
  const response = await fetch(`${appUrl}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? encodeJson(body) : undefined,
  });
  const raw = await response.text();
  steps.push({ step: `${method} ${path}`, status: response.status });
  return { ok: response.ok, status: response.status, body: tryParse(raw) };
}

/** The generated order as `CorrectDataRequest` wants it: flat, one field per form input. */
function dataOf(document) {
  return {
    customerFirstName: document.customer?.firstName ?? null,
    customerLastName: document.customer?.lastName ?? null,
    customerDateOfBirth: document.customer?.dateOfBirth ?? null,
    customerCity: document.customer?.city ?? null,
    customerZipCode: document.customer?.zipCode ?? null,
    consigneeName: document.consignee?.name ?? null,
    consigneeAddress: document.consignee?.address ?? null,
    consigneeIban: document.consignee?.iban ?? null,
    consigneeAgentName: document.consigneeAgent?.name ?? null,
    consigneeAgentAddress: document.consigneeAgent?.address ?? null,
    consigneeAgentIban: document.consigneeAgent?.iban ?? null,
    shipTo: document.shipTo,
    amount: amountOf(document.amount),
    currency: document.currency,
    originDate: document.originDate,
    deliveryDate: document.deliveryDate,
    externalReference: document.externalReference,
    transferReference: document.transferReference,
    interest: interestOf(document.interest),
    extraCosts: document.extraCosts.map((cost) => ({ label: cost.label, amount: amountOf(cost.amount) })),
  };
}

// ---------------------------------------------------------------------------------------------
// The other inbound feed: Stock's account operations (deposits and hold changes)
// ---------------------------------------------------------------------------------------------

/**
 * `POST /__admin/simulate/deposit` — money lands on an account, and Reservation hears about it.
 *
 * The movement feed was the last inbound channel with no generator here. `lib/kafka.mjs`
 * could already reach the topic, so it looked like a one-liner nobody had bothered to write; it is
 * not, because **a deposit is two facts that have to agree**. Stock's balance grew, *and* the feed
 * says so. The reservation that message triggers is checked by Reservations against that balance
 * (`ProcessMovementUseCase` -> `AcquireReservationUseCase` -> `POST /api/reservations`), so a hand-written
 * record with no credit behind it is refused for insufficient funds every single time — which reads
 * exactly like a broken deposit path and is really a missing half. Hence one call that credits first
 * and publishes second, and reports both halves so the disagreement is visible when there is one.
 *
 * Nothing about the app's side is shortcut: the record goes onto the real topic over the real
 * producer, so `MovementListener` deserializes it, composes its `IdempotencyKey` from the
 * record's own topic/partition/offset, and the use case runs in its own transaction.
 *
 * `type=RESERVATION_RELEASED` (or `POST /__admin/simulate/hold-release`) drives the same feed's other half —
 * the DE open-until-paid reprocessing path. That one releases against Reservations instead of crediting
 * Stock, because the release it announces is one that happened *outside* MyService: the app is only
 * told, it never asks. See [releaseAgainstAccount].
 *
 * **Defaults are chosen so the zero-argument call does something meaningful.** With no `customerId`
 * it picks the customer behind Reservations's newest live hold — i.e. whoever you were just working on,
 * and by construction someone with a reservation pool, since a deposit for a customer who owes nothing is
 * a legitimate but very boring no-op.
 */
const ACCOUNT_OPERATION_TYPES = ['DEPOSIT', 'RESERVATION_RELEASED'];
const DEFAULT_DEPOSIT = '500.00';

/** Stock's view of one account, in the shape the response reports it. */
function accountSnapshot(accountId) {
  const account = storeFor('balances').read().accounts[accountId];
  if (!account) return null;
  return {
    balance: decimal(account.balance),
    held: decimal(account.held),
    available: decimal(Math.max(0, toCents(account.balance) - toCents(account.held))),
  };
}

/**
 * Every account Reservations still reservations money on, newest hold first, with the customer Accounts says
 * owns it — the mock's own answer to "who is this server in the middle of a reservation for".
 *
 * Reservations's reservations are the only place this server records the *app's* interest in a customer (it
 * has no view of the database), which makes them the one honest basis for a default customerId.
 */
function heldAccounts() {
  const owners = new Map();
  for (const [customerId, customer] of Object.entries(storeFor('accounts').read().customers ?? {})) {
    for (const account of customer.accounts ?? []) owners.set(account.accountId, customerId);
  }
  return Object.values(storeFor('reservations').read().reservations ?? {})
    .filter((hold) => toCents(hold.remaining) > 0)
    .sort((a, b) => String(b.placedAt).localeCompare(String(a.placedAt)))
    .map((hold) => ({ ...hold, customerId: owners.get(hold.accountId) ?? null }))
    .filter((hold) => hold.customerId !== null);
}

const flag = (value, fallback) => (value === undefined ? fallback : value === true || value === 'true');

async function accountOperation({ body, query, params }) {
  const options = { ...query, ...(body ?? {}) };
  const type = params[0] === 'hold-release' ? 'RESERVATION_RELEASED' : String(options.type ?? 'DEPOSIT').trim().toUpperCase();
  if (!ACCOUNT_OPERATION_TYPES.includes(type)) {
    return text(400, `Unknown type '${type}'. Known: ${ACCOUNT_OPERATION_TYPES.join(', ')}`);
  }

  const held = heldAccounts();
  const customerId = options.customerId ?? held[0]?.customerId;
  if (!customerId) {
    return text(
      400,
      [
        'customerId is required — no hold exists yet to infer one from.',
        '',
        'Reservation only acts on a deposit for a customer who owes something, so start with a order:',
        '  POST /__admin/simulate/orders?channel=scan-orders&scenario=complete',
        '',
        'then call this again — the customer it froze funds for becomes the default.',
      ].join('\n'),
    );
  }

  const accounts = customerFor(customerId);
  const accounts = accounts.accounts ?? [];
  const heldHere = held.filter((hold) => hold.customerId === customerId);
  const accountId =
    options.accountId ??
    (type === 'RESERVATION_RELEASED' ? heldHere[0]?.accountId : null) ??
    accounts.find((account) => account.status === 'ACTIVE')?.accountId;

  if (!accountId) {
    return text(400, `Customer ${customerId} has no ACTIVE account in Accounts — see GET /__admin/state/accounts`);
  }
  if (options.accountId && !accounts.some((account) => account.accountId === options.accountId)) {
    const theirs = accounts.map((account) => `${account.accountId} (${account.category}, ${account.status})`).join('\n  ');
    return text(400, `Account ${options.accountId} is not one of customer ${customerId}'s:\n  ${theirs || '(none)'}`);
  }

  const requested =
    options.amount ??
    (type === 'RESERVATION_RELEASED' ? heldHere.find((hold) => hold.accountId === accountId)?.remaining : null) ??
    DEFAULT_DEPOSIT;
  let amountCents;
  try {
    amountCents = toCents(requested);
  } catch (e) {
    return text(400, e.message);
  }
  if (amountCents <= 0) return text(400, `amount must be positive (got ${JSON.stringify(requested)})`);

  const count = Number(options.count ?? 1);
  if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) return text(400, `count must be between 1 and ${MAX_COUNT}`);

  const currency = String(options.currency ?? 'EUR').toUpperCase();
  // Normalised, because the app's contract is an Instant: "2026-08-15" parses here and would then
  // fail Jackson and go straight to the DLT, which is a confusing way to learn about a date format.
  const given = options.valueDate ?? new Date().toISOString();
  if (Number.isNaN(Date.parse(given))) return text(400, `valueDate must be an ISO-8601 instant (got ${JSON.stringify(given)})`);
  const valueDate = new Date(given).toISOString();

  const dryRun = flag(options.dryRun, false);
  const shouldCredit = type === 'DEPOSIT' && flag(options.credit, true);
  const total = amountCents * count;
  const notes = [];

  const records = Array.from({ length: count }, () => ({
    key: accountId,
    // encodeJson, not JSON.stringify: `amount` must arrive as a JSON number with its scale intact
    // (JSON.stringify(500.00) is `500`, and Money equality is scale-sensitive). Same reason the
    // Scan intake payload above goes through it.
    value: encodeJson({
      customerId,
      accountId,
      type,
      amount: decimal(amountCents),
      currency,
      valueDate,
      operationId: reference(type === 'DEPOSIT' ? 'BALANCES-DEP' : 'BALANCES-REL'),
    }),
  }));

  const before = accountSnapshot(accountId);
  if (dryRun) {
    return json(200, {
      dryRun: true,
      type,
      customerId,
      accountId,
      count,
      amount: decimal(amountCents),
      currency,
      valueDate,
      balances: { before, after: before },
      wouldCredit: shouldCredit ? decimal(total) : null,
      // The exact bytes, not a re-parse of them: the point of a dry run is to see what would go on
      // the wire, and `amount` travelling as 500.00 rather than 500 is precisely the detail at stake.
      records: records.map((record) => record.value),
    });
  }

  // Credit *before* publishing: the app can be freezing against this balance within milliseconds of
  // the record landing, and money that arrives after the reservation it is supposed to cover is a race
  // this endpoint would be creating on its own.
  if (shouldCredit) credit(accountId, total);

  let released = null;
  if (type === 'RESERVATION_RELEASED') {
    released = releaseAgainstAccount(accountId, total);
    if (released.released < total) {
      notes.push(
        `Reservations only had ${toDecimal(released.released)} left on this account, so the feed is announcing ` +
          `more than is held — the app's pool cannot match it either: expect IncompleteRelease, the retry ` +
          'topics, then the DLT. Deliberate if that is the branch you wanted.',
      );
    }
  }

  let delivery;
  try {
    const result = await produce(accountOperationsTopic, records);
    delivery = {
      transport: 'kafka',
      topic: result.topic,
      partition: result.partition,
      offsets: count === 1 ? result.baseOffset : { from: result.baseOffset, to: result.baseOffset + count - 1 },
    };
    // One row per record: each is its own Kafka delivery, with its own offset and so its own
    // idempotency key, and a reader that drew one would be under-counting the feed it is watching.
    records.forEach(() => arriving({ service: 'deposit', method: 'PRODUCE', path: result.topic })(200));
  } catch (e) {
    // All or nothing for the credit: money the app will never be told about is worse than no money,
    // and the obvious next move — run it again — would otherwise credit twice.
    if (shouldCredit) credit(accountId, -total);
    return json(502, {
      error: `Kafka produce failed: ${e.message}`,
      rolledBack: shouldCredit ? decimal(total) : null,
      // A release is *not* put back: restoring a partially-released hold to its previous status is
      // more machinery than a broker outage deserves. Say so instead — the money is unreserved on
      // Reservations's side and the app was never told, so re-run the release once the broker is back.
      ...(released?.released
        ? { notRolledBack: { reservationsReleased: decimal(released.released), resend: 'the app never heard about it' } }
        : {}),
      hint: 'is the broker up? `docker compose up -d kafka`',
    });
  }

  if (!shouldCredit && type === 'DEPOSIT') {
    notes.push(
      'credit=false: no money was added, so the reservation this announces has only whatever was already ' +
        'available on the account. Short of that, Reservations refuses it with 422 Insufficient funds — ' +
        'the ReservationRejected branch, where the attempt is abandoned rather than retried.',
    );
  }
  if (type === 'DEPOSIT' && amountCents < 100) {
    notes.push(
      'Below the €1 de-minimis reservation floor (myservice.hold.reservation-floor): recorded as an observed ' +
        'deposit but not reserved, unless it closes the remaining gap outright (a tracked decision/a tracked decision4).',
    );
  }
  if (count > 1) {
    notes.push(
      `${count} records, one credit of ${toDecimal(total)} — each record is its own delivery (its own ` +
        'offset, so its own idempotency key) and is processed separately.',
    );
  }

  return json(200, {
    type,
    customerId,
    accountId,
    count,
    amount: decimal(amountCents),
    currency,
    valueDate,
    credited: shouldCredit ? decimal(total) : null,
    balances: { before, after: accountSnapshot(accountId) },
    ...(released
      ? {
          // The helper counts in cents, like everything else that does money arithmetic here; the
          // wire says decimals.
          reservations: {
            released: decimal(released.released),
            reservations: released.reservations.map((hold) => ({ holdReference: hold.holdReference, amount: decimal(hold.amount) })),
          },
        }
      : {}),
    delivery,
    ...(notes.length ? { notes } : {}),
    next: [
      `GET ${appUrlForHumans}/api/customers/${customerId}/hold`,
      'GET /__admin/state/reservations',
    ],
  });
}

/**
 * The fifth channel: one arbitrary call to MyService, made from here.
 *
 * The four above are *modelled* — each knows what a delivery down it looks like, and the console
 * has a form for it. This one knows nothing about what it carries: it sends the method, path,
 * headers and body it is handed. Two reasons it is a route here rather than a `fetch` in the page:
 *
 *  - the browser cannot make that call. The app allows the SPA's origin alone for `/api/**`
 *    (`myservice.web.cors.allowed-origins`), and a console served from this port is not it.
 *  - a call made from a browser tab is not traffic on this map. Coming through here it is one
 *    delivery like any other — logged, counted, and drawn down the custom card's wire into the core.
 *
 * It deliberately cannot reach the systems on the right. A call straight to Reservations would be
 * testing this mock rather than the system it exists to stand around, and everything that arrives
 * at MyService should arrive the way something outside it would send it.
 *
 * The app's own status, bytes and content type come back as this route's, so a use case answering
 * 422 reads as a 422 here rather than as a 200 wrapping one. A 502 is ours, and means the call
 * never left.
 */
async function call({ body, query }) {
  const spec = { ...(body && !body.__unparseable ? body : {}), ...query };
  const method = String(spec.method || 'GET').toUpperCase();
  const path = String(spec.path ?? '');
  if (!path.startsWith('/')) {
    return text(400, 'POST /__admin/call needs a path on the app, starting with a slash — {"path":"/api/tasks"}.\nGET /__admin/call lists every path it publishes.');
  }
  const headers = { ...(spec.headers ?? {}) };
  // As typed, when it is a string: "what does this endpoint do with a malformed body" is a question
  // worth asking of a real API, and re-serialising it here would answer a different one.
  const payload =
    spec.body === undefined || spec.body === null || spec.body === ''
      ? undefined
      : typeof spec.body === 'string'
        ? spec.body
        : encodeJson(spec.body);
  if (payload !== undefined && !Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) {
    headers['Content-Type'] = 'application/json';
  }
  // Logged as the call it makes rather than the envelope it came in, and opened *before* the app
  // answers: everything the app does answering it is logged in between, and used to be logged
  // first. A 502 below is this server's own, for a call that never reached anything.
  const settle = arriving({ service: 'custom', method, path });
  try {
    const response = await fetch(appUrl + path, { method, headers, body: payload });
    settle(response.status);
    const raw = await response.text();
    return passthrough(response.status, raw, (response.headers.get('content-type') ?? 'text/plain').split(';')[0]);
  } catch (e) {
    settle(502);
    return text(502, `${method} ${appUrlForHumans}${path} failed: ${e.message} — is the app running with --spring.profiles.active=local?`);
  }
}

/**
 * Every path the app publishes, from the app's own spec.
 *
 * So the custom call has something to offer rather than expecting the caller to remember 56 routes,
 * and so that list can never be a second copy of the truth: it is `/v3/api-docs`, read live. What
 * the spec leaves out is left out here too — everything under `/internal` is deliberately not in it
 * (`springdoc.paths-to-exclude`), and it is still callable, just not listed.
 */
async function appRoutes() {
  const failure = (note) => json(502, { app: appUrlForHumans, paths: [], note });
  try {
    const response = await fetch(`${appUrl}/v3/api-docs`);
    const raw = await response.text();
    if (!response.ok) return failure(`the app answered ${response.status} for /v3/api-docs`);
    const spec = JSON.parse(raw);
    const paths = Object.entries(spec.paths ?? {})
      .flatMap(([path, operations]) =>
        Object.entries(operations).map(([method, operation]) => ({
          method: method.toUpperCase(),
          path,
          summary: operation.summary ?? '',
        })),
      )
      .sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
    return json(200, { app: appUrlForHumans, paths });
  } catch (e) {
    return failure(`${appUrlForHumans} is not answering: ${e.message}`);
  }
}

const help = () =>
  text(
    200,
    [
      'Simulate the systems that call MyService.',
      '',
      'A order document, over one of the three intake channels:',
      '',
      '  POST /__admin/simulate/orders            {"channel":"queue-orders","count":3}',
      '  POST /__admin/simulate/{scan-orders|queue-orders|partner-feed|manual}',
      '',
      'Options (JSON body or query string):',
      '  channel    ' + CHANNELS.join(' | ') + ' | random   (default: random)',
      '  data       complete | incomplete | random                  (default: complete)',
      '  customer   match | no-match | multiple | random            (default: match)',
      '  labels     none | RESTRICTED_FLAG | INACTIVE | random             (default: none)',
      '             (several at once, comma-separated: RESTRICTED_FLAG,INACTIVE)',
      '  scenario   shorthand for all three, kept for one-liners:',
      '             ' + SCENARIOS.join(' | ') + ' | random',
      '             (an explicit axis overrides the part of it that it names)',
      '  count      1..' + MAX_COUNT + '                                         (default: 1)',
      '  parallel   deliveries in flight at once, 1..' + MAX_PARALLEL + '              (default: ' + PARALLEL + ')',
      '             (1 is one after another; the app pools 15 DB connections, so a very wide',
      '              window arrives as timeouts rather than as documents)',
      '  seed       any string — replays an earlier run exactly     (default: random, returned)',
      '  dryRun     true — build the payloads, send nothing',
      '  overrides  merged into every generated document, e.g. {"customer":{"lastName":"Muller"}}',
      '',
      'Channels:',
      '  scan-orders            GERMANY   REST multipart -> ' + appUrl,
      '  queue-orders        GERMANY   Kafka  -> ' + queue-ordersTopic,
      '  partner-feed  FRANCE    AMQP   -> ' + frenchQueue,
      '  manual           DE or FR  REST, as an agent: presign -> PUT the scan -> register ->',
      '                             take the task it opens -> fill the data -> submit',
      '',
      'Manual only:',
      '  market      GERMANY | FRANCE     (default: GERMANY — the other channels are one market\'s)',
      '  agent       who does it          (default: ' + DEFAULT_AGENT + ')',
      '  fillData    false — stop at the empty document + its open task, as an agent finds it',
      '  submit      false — fill the data in but leave it RECEIVED, not yet a case',
      '',
      'Each axis dead-ends somewhere else, which is the point of separating them:',
      '  data=incomplete       intake refuses the submit  -> INCOMPLETE_DATA, manual-review task',
      '  customer=no-match     the eligibility decision   -> NO_MATCH',
      '  customer=multiple     adds a duplicate to Directory -> MULTIPLE_MATCHES',
      '  labels=RESTRICTED_FLAG       compliance                 -> escalated for review',
      '  labels=INACTIVE       compliance                 -> hard reject (before restriction, if both)',
      '',
      'They compose: data=incomplete&labels=INACTIVE never reaches compliance, because the document',
      'never becomes a order. So do EXPEDITED and BACKORDER orders, which escalate on the type alone',
      'above compliance — though a customer dead-end outranks even those, since an unlinked buyer is',
      'the one question an agent can answer. The response says so when a run cannot reach what it asked for.',
      '',
      "Stock's movement feed (Kafka -> hold). A deposit credits Stock and publishes the",
      'record, in that order — the reservation it triggers is checked against that balance:',
      '',
      '  POST /__admin/simulate/deposit                 {"amount":"500.00"}',
      '  POST /__admin/simulate/hold-release            {"amount":"120.00"}',
      '',
      '  customerId  whose pool should react   (default: the customer behind the newest live hold)',
      '  accountId   which account            (default: their first ACTIVE one; for a release, the',
      '                                        account of their newest hold)',
      '  amount      default 500.00; a release defaults to that hold\'s full remaining amount',
      '  currency    default EUR',
      '  valueDate   ISO-8601 instant, default now — the reservation\'s maturity anchors on it (a tracked decision)',
      '  count       1..' + MAX_COUNT + ' records, one credit for the total (each is its own delivery)',
      '  type        DEPOSIT | RESERVATION_RELEASED                        (the path form sets this too)',
      '  credit      false — publish without crediting Stock, so the reservation is refused 422 on purpose',
      '  dryRun      true — build the records, send nothing, change nothing',
      '',
      '  -> ' + accountOperationsTopic,
      '',
      'And the one that is not a simulation at all — any call you like, on the app itself, made from',
      'here because a browser cannot make it (the app allows the SPA\'s origin alone for /api/**):',
      '',
      '  POST /__admin/call    {"method":"POST","path":"/api/tasks/{id}/start","body":{"agent":"ops"}}',
      '  GET  /__admin/call    every path the app publishes, read live from its own /v3/api-docs',
      '',
      '  method   default GET',
      '  path     required, and on the app (' + appUrlForHumans + ') — the systems this server plays',
      '           are not reachable this way on purpose: everything arriving at MyService should',
      '           arrive the way something outside it would send it',
      '  headers  {"Idempotency-Key":"..."} — Content-Type defaults to application/json with a body',
      '  body     an object, or a string sent byte for byte, including one that is not JSON at all',
      '',
      "  The app's own status and body come back as this call's. A 502 is ours: it never left.",
    ].join('\n'),
  );

export const adminRoutes = [
  { method: 'GET', pattern: /^\/__admin\/simulate\/?$/, handler: help },
  { method: 'POST', pattern: /^\/__admin\/simulate\/orders?$/, handler: simulate },
  { method: 'POST', pattern: /^\/__admin\/simulate\/(scan-orders|queue-orders|partner-feed|manual)$/, handler: simulate },
  // The other inbound feed. `hold-release` is a path form of `type`, the way the three channel paths
  // above are a path form of `channel`.
  { method: 'POST', pattern: /^\/__admin\/simulate\/(deposits?|hold-release)$/, handler: accountOperation },
  // The generic one. Not under /simulate/, because it simulates nothing: it is the call itself.
  { method: 'POST', pattern: /^\/__admin\/call$/, handler: call },
  { method: 'GET', pattern: /^\/__admin\/call$/, handler: appRoutes },
];
