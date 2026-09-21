/**
 * Fields that fill themselves in.
 *
 * A channel's form is already declared — `channels[].fields` says what the console asks for before
 * it sends. What it did not say is what a *good answer* looks like, so every field carried a literal
 * default: a customer id typed out in full, an amount of `49.90`, a date that was today when
 * somebody wrote it down. Send that channel two hundred times and you get one document two hundred
 * times, which no idempotency guard accepts and no listener shows you anything interesting about.
 *
 * The old way out was a **generator**: hand the whole payload to a named function in a behaviour
 * pack. That works, and for the things it was built for it is still the only thing that works — a
 * document naming a customer who genuinely exists in another service's roster, with a rendered PDF
 * behind it, delivered over a transport that wants a presigned upload first. But it is a large
 * hammer. Most of what a generator did was *invent a plausible value for a field*, and that is not a
 * program, it is a declaration:
 *
 * ```json
 * { "name": "customerName", "invent": "fullName", "locale": "DE" }
 * { "name": "iban",       "invent": "iban",     "locale": "DE" }
 * { "name": "amount",     "invent": "amount",   "min": 500, "max": 25000 }
 * ```
 *
 * The body template stays a template and keeps saying `{{ values.amount }}`. The difference is that
 * nobody had to decide what `values.amount` is, and it is a different amount on every delivery.
 *
 * # When a field invents
 *
 * Only when it was not answered. An explicit value always wins — a field that ignored what the
 * console typed would be a field you cannot use. So:
 *
 *   1. the sender's answer, if there is one
 *   2. the field's `default`, if it has a non-empty one
 *   3. an invented value, if the field declares `invent`
 *
 * with one addition: the literal answer **`random`** re-triggers invention. That is not a new idea,
 * it is the convention the intake channels already used — every scenario select carried a `random`
 * option — and honouring it here means a select with `"invent": "oneOf"` keeps meaning exactly what
 * it meant before.
 *
 * # Seeded, so a run of two hundred replays as those same two hundred
 *
 * Every value is drawn from `rngFor(`seed/field/i`)` — the run's seed, the field's name, the
 * delivery's index. Three consequences, all of them wanted:
 *
 *   - two fields of one delivery do not collide, because the field name is in the seed;
 *   - delivery 7 differs from delivery 8, because the index is;
 *   - the same seed reproduces the same invented values, which is what makes "it failed on the 43rd
 *     document" a thing you can hand to somebody else.
 *
 * The exception to the first is deliberate too: fields that are parts of one person or one address
 * — a `firstName` and an `email`, a `city` and a `postcode` — are meant to collide, so they share
 * the record's seed instead of each having one. And a blank `locale` follows whatever market the
 * record names. Both are `inventRecord`'s, below.
 *
 * Two things stay outside that, and both are deliberate. `date` and `instant` are anchored to *now*,
 * so "eleven days ago" is eleven days before the replay rather than before the original — a document
 * whose delivery date drifted into last month would stop exercising the gate it was written for. And
 * an expression the *body* calls, `{{ uuid() }}` or `{{ now() }}`, is not invention at all: those are
 * documented as unstable, and `derived()` is the one to reach for when an id has to hold still.
 *
 * `deliver()` mints a seed when the sender did not give one and returns it either way, so the run
 * you just watched is always replayable — see lib/channels.mjs.
 *
 * # Why a registry and not just the expression functions
 *
 * `lib/functions.mjs` already exposes all of this: `{{ iban('DE', values.seed) }}` works today. What
 * it cannot do is be *edited in a form*. The designer draws the field table from this registry —
 * the picker's options, each inventor's arguments, the hint under it — for the same reason
 * `/__admin/config/schema` serves the function list rather than the designer hardcoding it: two
 * copies of the truth means one of them is wrong.
 */

import {
  addressWith,
  birthDateWith,
  companyWith,
  bicWith,
  emailWith,
  ibanWith,
  namedLocale,
  personWith,
  partyWith,
  rngFor,
  sentenceWith,
  wordsWith,
} from './fake.mjs';
import { run, truthy } from './expr.mjs';
import { derivedUuid } from './http.mjs';
import { toDecimal } from './money.mjs';

/**
 * The answer that means "no really, invent one".
 *
 * A field is normally invented because it was left blank. This is the other way in: a select whose
 * options are `complete | incomplete | random` wants the third one to be a *choice between the first
 * two*, not a value called `random` on the wire.
 */
export const INVENT = 'random';

const pick = (rng, items) => items[Math.floor(rng() * items.length)];
const int = (rng, from, to) => Number(from) + Math.floor(rng() * (Number(to) - Number(from) + 1));
const chars = (rng, length, alphabet) => Array.from({ length: Math.max(0, Number(length) || 0) }, () => alphabet[Math.floor(rng() * alphabet.length)]).join('');
const DIGITS = '0123456789';
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** A version-4 UUID built out of a seeded rng, so `uuid` replays like everything else here. */
function uuidFrom(rng) {
  const bytes = Array.from({ length: 16 }, () => Math.floor(rng() * 256));
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

/** A day offset, as an ISO date or a full instant. `minDays`/`maxDays` count *backwards*, so
 *  `0..30` is the last month and `-30..-1` is the next one. */
const dateBetween = (rng, minDays, maxDays, instant) => {
  const days = int(rng, minDays, maxDays);
  const at = new Date(Date.now() - days * 86400000);
  return instant ? at.toISOString() : at.toISOString().slice(0, 10);
};

/** The values a select offers, minus the one that means "choose for me". */
const choicesOf = (field) =>
  (field?.options ?? [])
    .map((option) => (option && typeof option === 'object' ? option.value : option))
    .filter((value) => value !== null && value !== undefined && String(value) !== INVENT);

const listOf = (value) =>
  Array.isArray(value)
    ? value
    : String(value ?? '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);

/**
 * Every inventor, with the arguments it understands.
 *
 * `args` is not decoration: the designer renders one input per entry, and `validate()` warns about a
 * field that names an argument no inventor has. Keeping the list here rather than in the editor is
 * what stops the two drifting.
 *
 * `whole` marks the inventors that are one look at something bigger — a person, an address — so
 * that `inventRecord` can draw a record's name, email and phone from one person and its city and
 * postcode from one address, rather than each from a stranger of its own.
 */
export const inventors = {
  // -- people ---------------------------------------------------------------------------------
  person: {
    hint: 'a whole coherent person: names, birth date, email, phone, address, country',
    args: [{ name: 'locale', hint: 'DE, FR, IT, ES, EN — or a market name like GERMANY; blank follows the record' }],
    whole: 'person',
    make: (rng, args) => personWith(rng, args.locale),
  },
  firstName: { hint: 'a first name for the locale', args: [{ name: 'locale' }], whole: 'person', make: (rng, args) => personWith(rng, args.locale).firstName },
  lastName: { hint: 'a family name for the locale', args: [{ name: 'locale' }], whole: 'person', make: (rng, args) => personWith(rng, args.locale).lastName },
  fullName: { hint: 'first and last, together', args: [{ name: 'locale' }], whole: 'person', make: (rng, args) => personWith(rng, args.locale).fullName },
  email: {
    hint: 'an address built from a name, or from nobody',
    args: [{ name: 'locale' }, { name: 'first' }, { name: 'last' }],
    whole: 'person',
    make: (rng, args) => (args.first || args.last ? emailWith(rng, args.first, args.last, null) : personWith(rng, args.locale).email),
  },
  phone: { hint: 'a number in the locale’s dialling format', args: [{ name: 'locale' }], whole: 'person', make: (rng, args) => personWith(rng, args.locale).phone },
  birthDate: {
    hint: 'YYYY-MM-DD, for somebody of a plausible age',
    args: [{ name: 'minAge', hint: 'default 18' }, { name: 'maxAge', hint: 'default 80' }],
    make: (rng, args) => birthDateWith(rng, args.minAge ?? 18, args.maxAge ?? 80),
  },

  // -- places and organisations ---------------------------------------------------------------
  address: {
    hint: '{ street, city, zipCode, country, line } — the parts agree with each other',
    args: [{ name: 'locale' }],
    whole: 'address',
    make: (rng, args) => addressWith(rng, args.locale),
  },
  street: { hint: 'a street and number, in the locale’s order', args: [{ name: 'locale' }], whole: 'address', make: (rng, args) => addressWith(rng, args.locale).street },
  city: { hint: 'a city of the locale', args: [{ name: 'locale' }], whole: 'address', make: (rng, args) => addressWith(rng, args.locale).city },
  postcode: { hint: 'a postcode that belongs to the record’s city', args: [{ name: 'locale' }], whole: 'address', make: (rng, args) => addressWith(rng, args.locale).zipCode },
  country: { hint: 'the ISO country code for the locale', args: [{ name: 'locale' }], whole: 'address', make: (rng, args) => addressWith(rng, args.locale).country },
  company: { hint: 'an organisation name for the locale', args: [{ name: 'locale' }], make: (rng, args) => companyWith(rng, args.locale) },
  organisation: {
    hint: 'a whole organisation: { name, address, iban, bic } — the counterpart to `person`',
    args: [{ name: 'locale' }],
    make: (rng, args) => partyWith(rng, args.locale),
  },

  // -- bank details ---------------------------------------------------------------------------
  iban: {
    hint: 'structurally valid, with real mod-97 check digits',
    args: [{ name: 'locale', hint: 'a country code — DE, FR, GB, NL, ES, IT, AT, CH, BE' }],
    make: (rng, args) => ibanWith(rng, args.locale),
  },
  bic: { hint: 'eight or eleven characters', args: [{ name: 'locale' }], make: (rng, args) => bicWith(rng, args.locale) },

  // -- identity -------------------------------------------------------------------------------
  //
  // Drawn from the seeded rng rather than from `randomUUID()`. An id is exactly the field somebody
  // quotes back — "it failed on the one ending 4f9c" — so a run that reproduced every amount and
  // every name but minted fresh ids would reproduce the wrong half of the thing you were looking at.
  uuid: { hint: 'a UUID, reproducible from the run seed', args: [], make: (rng) => uuidFrom(rng) },
  derived: {
    hint: 'a UUID derived from `of`, so the same inputs always give the same id',
    args: [{ name: 'of', hint: 'comma-separated parts to derive from' }],
    make: (rng, args) => derivedUuid(...listOf(args.of)),
  },
  reference: {
    hint: 'PREFIX-A1B2C3D4E5, reproducible from the run seed',
    args: [{ name: 'prefix', hint: 'default REF' }],
    make: (rng, args) => `${String(args.prefix ?? 'REF')}-${chars(rng, 10, LETTERS + DIGITS)}`,
  },
  digits: { hint: 'a run of digits', args: [{ name: 'length', hint: 'default 8' }], make: (rng, args) => chars(rng, args.length ?? 8, DIGITS) },
  letters: { hint: 'a run of capitals', args: [{ name: 'length', hint: 'default 4' }], make: (rng, args) => chars(rng, args.length ?? 4, LETTERS) },
  alphaNumeric: { hint: 'capitals and digits', args: [{ name: 'length', hint: 'default 8' }], make: (rng, args) => chars(rng, args.length ?? 8, LETTERS + DIGITS) },

  // -- numbers --------------------------------------------------------------------------------
  integer: {
    hint: 'a whole number in a range, both ends included',
    args: [{ name: 'min', hint: 'default 1' }, { name: 'max', hint: 'default 100' }],
    make: (rng, args) => int(rng, args.min ?? 1, args.max ?? 100),
  },
  amount: {
    hint: 'money as a two-decimal string — pair it with {{ decimal(values.x) }} in the body',
    args: [{ name: 'min', hint: 'major units, default 10' }, { name: 'max', hint: 'major units, default 5000' }],
    // Drawn in minor units so the cents vary too: a range picked in whole euros gives you two
    // hundred documents whose amounts all end in `.00`, which is not what money looks like.
    make: (rng, args) => toDecimal(int(rng, Math.round(Number(args.min ?? 10) * 100), Math.round(Number(args.max ?? 5000) * 100))),
  },

  // -- time -----------------------------------------------------------------------------------
  date: {
    hint: 'YYYY-MM-DD, N days ago — negative days are in the future',
    args: [{ name: 'minDays', hint: 'default 0' }, { name: 'maxDays', hint: 'default 30' }],
    make: (rng, args) => dateBetween(rng, args.minDays ?? 0, args.maxDays ?? 30, false),
  },
  timestamp: {
    hint: 'a full ISO-8601 instant, N days ago',
    args: [{ name: 'minDays', hint: 'default 0' }, { name: 'maxDays', hint: 'default 0' }],
    make: (rng, args) => dateBetween(rng, args.minDays ?? 0, args.maxDays ?? 0, true),
  },

  // -- choice ---------------------------------------------------------------------------------
  oneOf: {
    hint: 'one of `of`, or of the field’s own select options',
    args: [{ name: 'of', hint: 'comma-separated; defaults to this field’s options' }],
    make: (rng, args, field) => {
      const choices = args.of !== undefined && args.of !== '' ? listOf(args.of) : choicesOf(field);
      return choices.length ? pick(rng, choices) : null;
    },
  },
  boolean: {
    hint: 'true or false',
    args: [{ name: 'chance', hint: 'probability of true, default 0.5' }],
    make: (rng, args) => rng() < Number(args.chance ?? 0.5),
  },
  sometimes: {
    hint: 'the `of` value some of the time, null the rest — for the fields a real document omits',
    args: [{ name: 'of', hint: 'the value when it is present' }, { name: 'chance', hint: 'probability of present, default 0.5' }],
    make: (rng, args) => (rng() < Number(args.chance ?? 0.5) ? args.of ?? true : null),
  },

  // -- the world that already exists ----------------------------------------------------------
  record: {
    hint: 'a record from another service, or one column of it',
    // `kind` is the one argument that names something rather than saying something: every other
    // inventor's argument is a number, a market or a literal, and this one is a path into a
    // collection that already exists. Saying so here is what lets the designer draw it as a pair of
    // pickers instead of a box you have to remember `adenine.customers.customerId` into — and it has
    // to be said here rather than guessed from the name, because `sometimes` has an `of` too and
    // that one is a value.
    args: [
      { name: 'of', kind: 'reference', hint: 'service.collection.column — adenine.customers.customerId' },
      // The argument that makes two references on one record agree. Without it they are two draws:
      // a space pointing at an account Bruno owns, claiming Carla's customerId, and a `mainAccounts`
      // map keyed by the customer who does not own the account. `via` says *don't draw* — the record
      // already names one of these, in the field called this, and the one it names is the one to
      // read. See `follow`.
      { name: 'via', kind: 'field', hint: 'a field of this record that already names one — blank draws a fresh one at random' },
    ],
    make: (rng, args, field, context) => {
      const [service, ...path] = String(args.of ?? '').split('.').filter(Boolean);
      // Down to the records: the end of the path, or the first list on the way, whichever comes
      // first — so whatever is left of the path is a field *of* the record rather than of the list.
      let at = context?.services?.[service];
      let step = 0;
      for (; step < path.length && !Array.isArray(at); step += 1) at = at === null || at === undefined ? at : at[path[step]];
      // Entries rather than values, so a map's key is still known once one is picked. The same
      // index either way, so the same record is picked as it always was.
      const entries = Array.isArray(at) ? at.map((record) => [null, record]) : at && typeof at === 'object' ? Object.entries(at) : [];
      if (!entries.length) return null;
      // The id the container files its records under, for `follow` to match against. Read off the
      // path down to the *container* rather than the whole of `of`, which still has the column on
      // the end when one was named.
      const found = args.via
        ? follow(entries, context?.values?.[args.via], context?.ids?.[`${service}.${path.slice(0, step).join('.')}`])
        : pick(rng, entries);
      if (!found) return null;
      const [key, record] = found;
      const rest = path.slice(step);
      if (rest.length) return rest.reduce((node, part) => (node === null || node === undefined ? undefined : node[part]), record) ?? null;
      return referenceTo(record, key, field, context?.ids?.[`${service}.${path.join('.')}`]);
    },
  },

  // -- filler ---------------------------------------------------------------------------------
  words: { hint: 'real words, not lorem ipsum', args: [{ name: 'count', hint: 'default 6' }], make: (rng, args) => wordsWith(rng, args.count ?? 6) },
  sentence: { hint: 'a capitalised sentence with a full stop', args: [{ name: 'count', hint: 'default 9' }], make: (rng, args) => sentenceWith(rng, args.count ?? 9) },
};

/**
 * The one record a link already names, rather than one of them at random.
 *
 * `held` is what this record's own `via` field says — an accountId, usually, put there by the
 * reference on the line above. A record matches when the container filed it under that (a map's
 * key) or when its id column holds it (a list). Case and surrounding space are ignored the way
 * `same` ignores them, because an id copied out of a log arrives with neither guaranteed.
 *
 * Null when nothing matches, and null is the honest answer: the alternative is falling back to a
 * random record, which is the exact failure `via` exists to stop and would be impossible to see —
 * the field would be filled, plausibly, with somebody else's. A blank `via` field answers null too,
 * so a half-filled record stays half-filled instead of inventing agreement with nothing.
 */
function follow(entries, held, id) {
  if (held === null || held === undefined || held === '') return null;
  const wanted = String(held).trim().toLowerCase();
  const is = (value) => value !== null && value !== undefined && String(value).trim().toLowerCase() === wanted;
  return entries.find(([key, record]) => is(key) || (id && is(record?.[id]))) ?? null;
}

/**
 * What of a picked record a field keeps.
 *
 * `record` used to hand every field the whole record, which is what a channel's `json` field wants
 * — `{{ values.known.firstName }}` in the body — and exactly wrong for the field that asks for it
 * most: `customerId` on an account, a text field, which came out as an object nobody could type
 * over, or as nothing at all. A reference to a record is its id. So a `json` field keeps the lot;
 * any other takes the record's own value for the field's name (`customerId` from a customer), then
 * the id of the collection it came from (`userId` from a customer is still its `customerId`), then
 * the key a map filed it under. Only a record that offers none of those is handed over whole.
 */
function referenceTo(record, key, field, id) {
  if (field?.type === 'json' || !record || typeof record !== 'object' || Array.isArray(record)) return record;
  const has = (name) => name && Object.prototype.hasOwnProperty.call(record, name) && record[name] !== null && record[name] !== undefined && record[name] !== '';
  if (has(field?.name)) return record[field.name];
  if (has(id)) return record[id];
  if (id && key !== null) return key;
  return record;
}

/**
 * Where each collection keeps its id, by the path a `record` inventor names it with —
 * `{ 'adenine.customers': 'customerId' }`. Handed to the inventors beside `services`, so a field
 * whose name is not the id's can still be given the id.
 */
export const collectionIds = (config) =>
  Object.fromEntries((config?.services ?? []).flatMap((service) => (service.collections ?? []).map((collection) => [`${service.key}.${collection.at}`, collection.id])));

/** The names a field's `invent` may take. */
export const inventorNames = Object.keys(inventors);

/** For `/__admin/config/schema`, so the designer's picker and its argument inputs come from here. */
export const inventorCatalogue = () =>
  inventorNames.map((name) => ({
    name,
    hint: inventors[name].hint,
    args: inventors[name].args.map((arg) => ({ name: arg.name, hint: arg.hint ?? '', ...(arg.kind ? { kind: arg.kind } : {}) })),
  }));

/**
 * One invented value.
 *
 * `seed` is the whole of the randomness: same seed, same value, every time and on every machine.
 * `deliver()` builds it out of the run seed, the field name and the delivery index — see the header.
 *
 * An unknown inventor returns `null` rather than throwing. A config naming `ibna` should leave one
 * field empty and a warning in `validate()`, not take the channel down at send time.
 */
export function inventValue(field, seed, context) {
  const spec = field?.invent;
  if (!spec || !inventors[spec.as]) return null;
  const rng = rngFor(seed);
  const args = spec.args ?? {};
  return inventors[spec.as].make(rng, args, field, context);
}

/** Whether an answer is one the field should invent over: absent, blank, or the `random` sentinel. */
export const wantsInvention = (value) =>
  value === undefined || value === null || value === '' || (typeof value === 'string' && value.trim().toLowerCase() === INVENT);

/**
 * One record's blanks, invented as one record rather than as so many loose fields.
 *
 * `inventValue` answers a field from a seed of its own, which is right for the field and wrong for
 * the record around it, twice over. A record holding `city` and `postcode` got a Cardiff city over
 * a Glasgow postcode, because each drew its own address and kept one half of it. And a customer
 * booked with `legalEntity: "FRANCE"` came out English, because six inventors each needed telling
 * the locale and a blank one means `en`. So, for every blank a field can fill:
 *
 *   - **The locale follows the record.** An inventor that takes a `locale` and was given none reads
 *     it off the record: the first answer, in field order, that names a market outright — `FRANCE`,
 *     `DE`, `fr-FR` (see `namedLocale`). Choices are invented before people and places, so a market
 *     that is itself left to `oneOf` is one they follow as well. An explicit `locale` still wins.
 *   - **Parts of one whole come from one whole.** The first `city` and the first `postcode` are the
 *     first address; the first `firstName`, `lastName`, `email` and `phone` are the first person.
 *     The seed is the record's and the whole's rather than the field's, and a second `fullName` is a
 *     second person, so two names on one form are still two people.
 *
 * `fields` is every field the record declares, answered or not, because any of them may be the one
 * naming the market. `values` is what the record says so far. `record` is the record's own seed,
 * `seedOf(field)` the seed a loose field draws from, and `context` goes to the inventors as it
 * would to `inventValue`. What comes back is the invented values by name — `null` where an inventor
 * had nothing — and what a blank that stayed blank means is the caller's business.
 */
export function inventRecord(fields, values, { record, seedOf, context }) {
  const blanks = fields.filter((field) => field.invent && wantsInvention(values[field.name]));
  const localised = (field) => inventors[field.invent.as]?.args.some((arg) => arg.name === 'locale') ?? false;
  // Counted over every field naming the inventor, not only the blank ones, so answering the first
  // city by hand does not move the second one onto the first address.
  const nth = new Map();
  const counted = {};
  for (const field of fields) {
    if (!field.invent?.as) continue;
    nth.set(field, (counted[field.invent.as] = (counted[field.invent.as] ?? -1) + 1));
  }

  const invented = {};
  const draw = (field, market) => {
    const inventor = inventors[field.invent.as];
    if (!inventor) return null;
    const args = { ...(field.invent.args ?? {}) };
    if (market && (args.locale === undefined || args.locale === null || args.locale === '')) args.locale = market;
    const seed = inventor.whole ? `${record}/#${inventor.whole}/${nth.get(field)}` : seedOf(field);
    // The record so far, beside the world: what a field answered by hand, then what has been drawn
    // for it, which is what `via` reads the link off. Rebuilt per draw rather than captured once,
    // because the pass below fills `invented` as it goes and a follower drawn from a stale copy
    // would follow the blank that was there before.
    return inventor.make(rngFor(seed), args, field, { ...context, values: { ...values, ...invented } });
  };

  // A field that follows another goes last, whatever order the fields are declared in. Moving
  // `userId` above `accountId` with the Up button is an ordinary edit and must not quietly turn the
  // reference it follows into a blank — which is what drawing in declaration order would do.
  const follows = (field) => field.invent?.args?.via !== undefined && field.invent.args.via !== null && field.invent.args.via !== '';
  const conditional = (field) => typeof field.showWhen === 'string' && field.showWhen.trim() !== '';

  /**
   * Whether this record is one the field is even asked on.
   *
   * `showWhen` was the console's alone: it took a question off the form and the seed went on
   * inventing an answer to it anyway. So an account's `closedAt` — shown only when the status is
   * CLOSED — was invented for all twenty-eight accounts, twenty-seven of which were open, and the
   * date a reader trusted said nothing at all. A field the form would not ask is a field nothing
   * fills in.
   *
   * The same scope the console evaluates it in, so one condition cannot mean two things: `values`,
   * and the answers so far are the record's own — given, then invented, in the passes below. A
   * condition that will not run leaves the field asked, which is the console's rule too: the failure
   * to be afraid of is a question nobody can see, not one asked too often.
   */
  const asked = (field) => {
    if (!conditional(field)) return true;
    try {
      return truthy(run(field.showWhen, { values: { ...values, ...invented } }));
    } catch {
      return true;
    }
  };

  for (const field of blanks) if (!localised(field) && !follows(field) && !conditional(field)) invented[field.name] = draw(field, null);
  const market = marketOf(fields, { ...values, ...invented });
  for (const field of blanks) if (localised(field) && !follows(field) && !conditional(field)) invented[field.name] = draw(field, market);
  for (const field of blanks) if (follows(field) && !conditional(field)) invented[field.name] = draw(field, localised(field) ? market : null);
  // Last of all, because a condition reads the other answers and has to be judged against the
  // finished record rather than against however much of it happened to be drawn first.
  for (const field of blanks) if (conditional(field) && asked(field)) invented[field.name] = draw(field, localised(field) ? market : null);
  return invented;
}

/**
 * The first answer that names a market — the declared fields in order, then whatever else the
 * record carries. `null` when nothing does, which leaves the inventors where they always were.
 *
 * The answer itself rather than the locale it resolves to, so it reaches an inventor exactly as a
 * `locale` typed into the field would: `AT` is German names and an Austrian IBAN, not a German one.
 */
function marketOf(fields, values) {
  const declared = new Set(fields.map((field) => field.name));
  const names = [...fields.map((field) => field.name), ...Object.keys(values).filter((name) => !declared.has(name))];
  return names.map((name) => values[name]).find((value) => namedLocale(value)) ?? null;
}
