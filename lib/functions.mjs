/**
 * What an expression in a config can call.
 *
 * This is the whole vocabulary — there is no way to reach anything else from a config file, which is
 * the point: `config/antipode.json` is a document a colleague can read and a designer form can edit,
 * not a script with filesystem access wearing a JSON hat. Everything here is pure except the ones
 * that mint something — `uuid`, `ref`, the chance group and the invented people — and none of them
 * can write. The invented ones become pure the moment you hand them a seed.
 *
 * The list is grouped by what you reach for it for. It is deliberately generous about aliases —
 * `len` and `size`, `text` and `str` — because the cost of a second name is one line here and the
 * cost of guessing wrong is a response body with `null` in it and no error anywhere.
 */

import { randomUUID } from 'node:crypto';

import { assetBytes, assetsDir } from './assets.mjs';
import { fakeFunctions, rngFor } from './fake.mjs';
import { derivedUuid, reference } from './http.mjs';
import { decimal, toCents, toDecimal } from './money.mjs';

const list = (value) => (Array.isArray(value) ? value : value === null || value === undefined ? [] : typeof value === 'object' ? Object.values(value) : [value]);
const str = (value) => (value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value));
const iso = (value) => (value instanceof Date ? value : new Date(value ?? Date.now()));

/**
 * `assetBase64`, over a given way of reading a file.
 *
 * A factory rather than a closed-over `assetBytes` because a delivery may carry files of its own,
 * and the function a run's expressions call has to see those before it sees the disk. The exported
 * `standardFunctions` binds the disk version, which is what every other caller wants;
 * `deliver()` in lib/channels.mjs rebinds this one over its run's resolver — a single key overridden
 * where the scope is built, rather than a second argument threaded through the expression language.
 */
export function assetBase64For(read) {
  return (name) => {
    const wanted = str(name).trim();
    const found = wanted ? read(wanted) : null;
    if (!found) {
      throw new Error(
        `assetBase64() wants the file '${wanted || '(no name)'}', which is not in ${assetsDir} and did not come with this delivery`,
      );
    }
    return found.toString('base64');
  };
}

export const standardFunctions = {
  // -- identity -------------------------------------------------------------------------------
  /** A fresh random UUID. Not stable across calls — see `derived` for the one that is. */
  uuid: () => randomUUID(),
  /** A UUID derived from its inputs: the same customer always gets the same account id, across
   *  restarts and resets. Auto-provisioned data is only useful if it is stable. */
  derived: (...parts) => derivedUuid(...parts.map(str)),
  /** `PREFIX-A1B2C3D4E5`, the external-reference style most of these systems hand back. */
  ref: (prefix) => reference(str(prefix) || 'REF'),

  // -- time -----------------------------------------------------------------------------------
  now: () => new Date().toISOString(),
  today: () => new Date().toISOString().slice(0, 10),
  epoch: () => Date.now(),
  plusDays: (at, days) => new Date(iso(at).getTime() + Number(days) * 86400000).toISOString(),
  minusDays: (at, days) => new Date(iso(at).getTime() - Number(days) * 86400000).toISOString(),
  plusMinutes: (at, minutes) => new Date(iso(at).getTime() + Number(minutes) * 60000).toISOString(),
  dateOf: (at) => iso(at).toISOString().slice(0, 10),
  before: (a, b) => iso(a).getTime() < iso(b).getTime(),
  after: (a, b) => iso(a).getTime() > iso(b).getTime(),

  // -- text -----------------------------------------------------------------------------------
  text: str,
  str,
  upper: (value) => str(value).toUpperCase(),
  lower: (value) => str(value).toLowerCase(),
  trim: (value) => str(value).trim(),
  slug: (value) => str(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''),
  pad: (value, length, filler = '0') => str(value).padStart(Number(length), str(filler)),
  join: (value, separator = ',') => list(value).map(str).join(str(separator)),
  split: (value, separator = ',') => str(value).split(str(separator)),
  replace: (value, pattern, to) => str(value).replace(new RegExp(str(pattern), 'g'), str(to)),
  substr: (value, from, length) => (length === undefined ? str(value).slice(Number(from)) : str(value).slice(Number(from), Number(from) + Number(length))),
  startsWith: (value, prefix) => str(value).startsWith(str(prefix)),
  endsWith: (value, suffix) => str(value).endsWith(str(suffix)),
  /** Case- and whitespace-insensitive equality — what comparing a field off a wire with a field out
   *  of a JSON file almost always means. */
  same: (a, b) => str(a).trim().toLowerCase() === str(b).trim().toLowerCase(),

  // -- numbers --------------------------------------------------------------------------------
  number: (value) => Number(value),
  int: (value) => Math.trunc(Number(value)),
  round: (value, digits = 0) => Number(Number(value).toFixed(Number(digits))),
  floor: (value) => Math.floor(Number(value)),
  ceil: (value) => Math.ceil(Number(value)),
  abs: (value) => Math.abs(Number(value)),
  min: (...values) => Math.min(...values.flat().map(Number)),
  max: (...values) => Math.max(...values.flat().map(Number)),
  sum: (value) => list(value).reduce((total, item) => total + Number(item ?? 0), 0),

  // -- money ----------------------------------------------------------------------------------
  /** "1250.00" -> 125000. Every amount that gets added to or subtracted from goes through here:
   *  doing balance arithmetic in floats drifts, and a mock whose money drifts is worse than one
   *  with no money in it. */
  cents: (value) => toCents(value ?? 0),
  /** 125000 -> "1250.00", always two decimals. */
  amount: (value) => toDecimal(Number(value)),
  addAmount: (a, b) => toDecimal(toCents(a ?? 0) + toCents(b ?? 0)),
  subtractAmount: (a, b) => toDecimal(toCents(a ?? 0) - toCents(b ?? 0)),
  /** Marks an amount so it reaches the app as a JSON **number** with its scale intact — `1250.00`,
   *  not `1250` and not `"1250.00"`. See lib/money.mjs for why that distinction is load-bearing. */
  decimal: (value) => decimal(value),

  // -- collections ----------------------------------------------------------------------------
  len: (value) => (typeof value === 'string' ? value.length : list(value).length),
  size: (value) => (typeof value === 'string' ? value.length : list(value).length),
  keys: (value) => Object.keys(value ?? {}),
  values: (value) => Object.values(value ?? {}),
  entries: (value) => Object.entries(value ?? {}).map(([key, item]) => ({ key, value: item })),
  first: (value) => list(value)[0] ?? null,
  last: (value) => list(value)[list(value).length - 1] ?? null,
  unique: (value) => [...new Set(list(value).map((item) => (typeof item === 'object' ? JSON.stringify(item) : item)))].map((item) => (typeof item === 'string' && item.startsWith('{') ? JSON.parse(item) : item)),
  sort: (value) => [...list(value)].sort(),
  reverse: (value) => [...list(value)].reverse(),
  slice: (value, from, to) => list(value).slice(Number(from ?? 0), to === undefined ? undefined : Number(to)),
  concat: (...values) => values.flatMap(list),
  /** One field out of every element — `pluck(state.customers, "customerId")`. */
  pluck: (value, field) => list(value).map((item) => item?.[str(field)] ?? null),
  contains: (value, wanted) => list(value).some((item) => str(item).toLowerCase() === str(wanted).toLowerCase()),
  has: (value, key) => value !== null && value !== undefined && Object.prototype.hasOwnProperty.call(value, str(key)),
  merge: (...values) => Object.assign({}, ...values.filter((value) => value && typeof value === 'object')),
  without: (value, key) => {
    const { [str(key)]: dropped, ...rest } = value ?? {};
    return rest;
  },
  range: (count, from = 0) => Array.from({ length: Math.max(0, Number(count)) }, (_, index) => index + Number(from)),

  // -- chance ---------------------------------------------------------------------------------
  random: (from = 0, to = 1) => from + Math.floor(Math.random() * (Number(to) - Number(from) + 1)),
  /**
   * One of these. With a seed, the *same* one of these every time.
   *
   * The optional last argument is a seed, the way every invented person in `fake.mjs` takes one, and
   * for the same reason: a world that invents which market a customer is booked in has to invent the
   * same market on the next call, or the app reads a customer from one country and their accounts
   * from another. `pick(state.legalEntities, params.customerId)` is that, said once.
   */
  pick: (value, seed) => {
    const items = list(value);
    if (!items.length) return null;
    const roll = seed === undefined || seed === null ? Math.random() : rngFor(str(seed))();
    return items[Math.floor(roll * items.length)];
  },
  chance: (probability) => Math.random() < Number(probability),
  digits: (length) => Array.from({ length: Number(length) }, () => Math.floor(Math.random() * 10)).join(''),
  letters: (length) => Array.from({ length: Number(length) }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[Math.floor(Math.random() * 26)]).join(''),

  // -- invention ------------------------------------------------------------------------------
  // People, places and bank details, from `lib/fake.mjs`. Every one takes an optional last argument,
  // a seed: without it you get somebody, with it you get the *same* somebody every time, which is
  // what an endpoint inventing a customer per id needs. See that file for the whole story.
  ...fakeFunctions,

  // -- shape ----------------------------------------------------------------------------------
  json: (value) => JSON.stringify(value),
  parse: (value) => {
    try {
      return JSON.parse(str(value));
    } catch {
      return null;
    }
  },
  base64: (value) => Buffer.from(str(value), 'utf8').toString('base64'),
  unbase64: (value) => Buffer.from(str(value), 'base64').toString('utf8'),
  /**
   * A file out of `config/assets/`, as base64 — for the documents that travel **inside** a payload
   * rather than beside it.
   *
   * A part and a step name a file with `asset` and this server puts its bytes on the wire. The other
   * shape is just as common and had no answer: a JSON message that *contains* the document, as
   * `{ "filename": …, "contentType": …, "contentBase64": … }` on a Kafka record or in a REST body.
   * There the file is a value in the template, and a template is where a byte string cannot go — so
   * the config carried a base64 literal, pasted in, unreadable, and one document forever.
   *
   * ```json
   * "file": { "filename": "{{ values.reference }}.pdf", "contentType": "application/pdf",
   *           "contentBase64": "{{ assetBase64(values.scan) }}" }
   * ```
   *
   * **This is the one function here that reads the disk**, and the header above says why that is
   * worth a sentence. What it can reach is bounded to the same names the store itself allows —
   * `safeName` in lib/assets.mjs takes a basename, so there is no path and nothing above that
   * directory — and it reads whole files by name, which is what a config could already ask for by
   * putting `"asset"` on a part.
   *
   * It **throws** where the rest of this file returns null, and that is deliberate: a document
   * embedded in a payload is the payload's point, so `"contentBase64": null` is a message the app
   * accepts and a scan somebody goes looking for days later. The same trade `bytesOf` makes in
   * lib/channels.mjs, and the same answer — the delivery does not go, and says which file it wanted.
   *
   * For a text file — an XML envelope, a line of CSV — `unbase64(assetBase64(…))` is already the
   * whole of it, so there is no second function for that.
   */
  assetBase64: assetBase64For(assetBytes),
  exists: (value) => value !== null && value !== undefined,
  type: (value) => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value),
  /** Reaches the server's stdout, not the response — the one way to answer "what *is* body.order
   *  when this rule does not fire". */
  log: (...values) => {
    console.log('[config]', ...values.map((value) => (typeof value === 'object' ? JSON.stringify(value) : value)));
    return values[0] ?? null;
  },
};

// ---------------------------------------------------------------------------------------------
// What each of them is for
// ---------------------------------------------------------------------------------------------

/**
 * A line of prose and a worked example per name, for `/__admin/config/schema`.
 *
 * The designer used to draw the vocabulary as ninety-nine chips and nothing else: a wall of names,
 * alphabetical, `derived` next to `digits`, and no way to find out what either one did short of
 * typing it into the bar and pressing Run. A reference that can only be read by guessing is a
 * reference nobody reads, so the names now come with the sentence they were missing.
 *
 * Beside the implementations rather than in the browser, for the reason `inventorCatalogue` gives one
 * file over: a copy of this in designer.html would describe last month's vocabulary within a release,
 * and the drift would be invisible — a wrong sentence about `pad` looks exactly like a right one.
 * Not folded *into* `standardFunctions` because that object is spread straight into every expression
 * scope, so its values have to stay callable; a sibling map is the closest a plain function object
 * gets to carrying its own docs. `test/vocabulary.test.mjs` is what keeps the two in step — it fails
 * on a function with no entry, an entry with no function, and an example that does not run.
 *
 * **Every example is self-contained.** They are run for real when somebody opens the panel, against
 * a scope with no request and no world in it, so an example reaching for `state.customers` would
 * print an error beside the name it is trying to explain. Arguments are written out as literals for
 * that reason and no other.
 */
const NOTES = {
  // -- identity -------------------------------------------------------------------------------
  uuid: { group: 'identity', call: 'uuid()', about: 'A fresh random UUID — a different one every call.', eg: ['uuid()'] },
  derived: { group: 'identity', call: 'derived(...parts)', about: 'A UUID built out of its parts: the same inputs give the same id, across restarts and resets. Auto-provisioned data is only useful if it is stable.', eg: ['derived("accounts", "CUST-1")'] },
  ref: { group: 'identity', call: 'ref(prefix)', about: 'PREFIX-A1B2C3D4E5 — the external-reference style most of these systems hand back.', eg: ['ref("ORD")'] },

  // -- time -----------------------------------------------------------------------------------
  now: { group: 'time', call: 'now()', about: 'This moment, as an ISO timestamp.', eg: ['now()'] },
  today: { group: 'time', call: 'today()', about: 'Today, as YYYY-MM-DD.', eg: ['today()'] },
  epoch: { group: 'time', call: 'epoch()', about: 'Milliseconds since 1970, as a number.', eg: ['epoch()'] },
  plusDays: { group: 'time', call: 'plusDays(at, days)', about: 'That many days later, as an ISO timestamp.', eg: ['plusDays("2024-03-01", 30)'] },
  minusDays: { group: 'time', call: 'minusDays(at, days)', about: 'That many days earlier.', eg: ['minusDays(today(), 1)'] },
  plusMinutes: { group: 'time', call: 'plusMinutes(at, minutes)', about: 'That many minutes later — expiries, retry windows.', eg: ['plusMinutes("2024-03-01T09:00:00Z", 15)'] },
  dateOf: { group: 'time', call: 'dateOf(at)', about: 'The date half of a timestamp.', eg: ['dateOf("2024-03-01T09:41:00Z")'] },
  before: { group: 'time', call: 'before(a, b)', about: 'Whether the first moment is earlier than the second. Either may be a date or a timestamp.', eg: ['before("2024-01-01", "2024-06-01")'] },
  after: { group: 'time', call: 'after(a, b)', about: 'Whether the first moment is later than the second.', eg: ['after("2024-06-01", "2024-01-01")'] },

  // -- text -----------------------------------------------------------------------------------
  text: { group: 'text', call: 'text(value)', about: 'Anything as a string; an object comes back as JSON. `str` is the same function under a second name.', eg: ['text(42)', 'text({ a: 1 })'] },
  str: { group: 'text', call: 'str(value)', about: 'The same function as `text`. Both names exist because guessing wrong costs a null in a body and an error nowhere.', eg: ['str(42)'] },
  upper: { group: 'text', call: 'upper(value)', about: 'Upper-cased.', eg: ['upper("de")'] },
  lower: { group: 'text', call: 'lower(value)', about: 'Lower-cased.', eg: ['lower("Mustermann")'] },
  trim: { group: 'text', call: 'trim(value)', about: 'Without the space at either end.', eg: ['trim("  ADA  ")'] },
  slug: { group: 'text', call: 'slug(value)', about: 'Lower-case, dashes for everything that is not a letter or a digit.', eg: ['slug("Erika Mustermann GmbH")'] },
  pad: { group: 'text', call: 'pad(value, length, filler = "0")', about: 'Padded on the left to a width. The counter every reference number is built out of.', eg: ['pad(7, 6)', 'pad("42", 8, "*")'] },
  join: { group: 'text', call: 'join(list, separator = ",")', about: 'One string out of a list.', eg: ['join(["a", "b", "c"], " · ")'] },
  split: { group: 'text', call: 'split(value, separator = ",")', about: 'A list out of one string.', eg: ['split("a,b,c")'] },
  replace: { group: 'text', call: 'replace(value, pattern, to)', about: 'Every match replaced. The pattern is a regular expression.', eg: ['replace("DE 89 3704", " ", "")'] },
  substr: { group: 'text', call: 'substr(value, from, length)', about: 'A slice of the string. Without a length, everything from there on.', eg: ['substr("DE89370400440532013000", 0, 2)'] },
  startsWith: { group: 'text', call: 'startsWith(value, prefix)', about: 'Case-sensitive — pair it with `lower` on both sides when that matters.', eg: ['startsWith("DE89370400", "DE")'] },
  endsWith: { group: 'text', call: 'endsWith(value, suffix)', about: 'Case-sensitive.', eg: ['endsWith("scan-01.pdf", ".pdf")'] },
  same: { group: 'text', call: 'same(a, b)', about: 'Equal ignoring case and the space around it. This is the comparison a name or a reference match wants, and `==` is the one that quietly does not.', eg: ['same("  Ada ", "ada")', '"  Ada " == "ada"'] },

  // -- numbers --------------------------------------------------------------------------------
  number: { group: 'numbers', call: 'number(value)', about: 'As a number. Never use it on money — see the money group.', eg: ['number("42")'] },
  int: { group: 'numbers', call: 'int(value)', about: 'Truncated towards zero.', eg: ['int(9.87)'] },
  round: { group: 'numbers', call: 'round(value, digits = 0)', about: 'Rounded to that many decimal places.', eg: ['round(2.34567, 2)'] },
  floor: { group: 'numbers', call: 'floor(value)', about: 'Down to the next whole number.', eg: ['floor(9.87)'] },
  ceil: { group: 'numbers', call: 'ceil(value)', about: 'Up to the next whole number.', eg: ['ceil(9.01)'] },
  abs: { group: 'numbers', call: 'abs(value)', about: 'Without the sign.', eg: ['abs(-12)'] },
  min: { group: 'numbers', call: 'min(...values)', about: 'The smallest. Takes a list as readily as a set of arguments.', eg: ['min([3, 1, 2])', 'min(3, 1, 2)'] },
  max: { group: 'numbers', call: 'max(...values)', about: 'The largest.', eg: ['max([3, 1, 2])'] },
  sum: { group: 'numbers', call: 'sum(list)', about: 'Added up. For money, add the cents and format once at the end.', eg: ['sum([1, 2, 3])'] },

  // -- money ----------------------------------------------------------------------------------
  cents: { group: 'money', call: 'cents(amount)', about: 'A major-unit amount as whole minor units. Arithmetic on money happens here, where 0.1 + 0.2 cannot drift.', eg: ['cents("12.50")'] },
  amount: { group: 'money', call: 'amount(cents)', about: 'Minor units back to a two-place string. Always two places: an app parsing into BigDecimal reads 1250 and 1250.00 as different values.', eg: ['amount(1250)', 'amount(cents("10.00") + cents("2.50"))'] },
  addAmount: { group: 'money', call: 'addAmount(a, b)', about: 'Two major-unit amounts added, through cents and back.', eg: ['addAmount("10.00", "2.50")'] },
  subtractAmount: { group: 'money', call: 'subtractAmount(a, b)', about: 'The second amount taken off the first.', eg: ['subtractAmount("10.00", "2.50")'] },
  decimal: { group: 'money', call: 'decimal(value)', about: 'Marks an amount to go on the wire as a JSON *number* with its scale intact — 1250.00, not 1250. The last thing you do to an amount, and only when it is the whole value: joined onto a string the marker stays visible.', eg: ['decimal(amount(cents("1250.00")))'] },

  // -- collections ----------------------------------------------------------------------------
  len: { group: 'collections', call: 'len(value)', about: 'How many — characters of a string, entries of a list or an object. `size` is the same function.', eg: ['len([1, 2, 3])', 'len("Mustermann")'] },
  size: { group: 'collections', call: 'size(value)', about: 'The same function as `len`.', eg: ['size({ a: 1, b: 2 })'] },
  keys: { group: 'collections', call: 'keys(object)', about: 'Its property names.', eg: ['keys({ id: 1, city: "Berlin" })'] },
  values: { group: 'collections', call: 'values(object)', about: 'Its property values. In a channel `values` is also the form answers — the function is what you get wherever that name is not in scope.', eg: ['values({ id: 1, city: "Berlin" })'] },
  entries: { group: 'collections', call: 'entries(object)', about: 'A list of { key, value } — a map made walkable by `filter` and `map`.', eg: ['entries({ a: 1, b: 2 })'] },
  first: { group: 'collections', call: 'first(list)', about: 'The first element, or null.', eg: ['first([10, 20, 30])'] },
  last: { group: 'collections', call: 'last(list)', about: 'The last element, or null.', eg: ['last([10, 20, 30])'] },
  unique: { group: 'collections', call: 'unique(list)', about: 'Duplicates dropped, order kept.', eg: ['unique(["DE", "FR", "DE"])'] },
  sort: { group: 'collections', call: 'sort(list)', about: 'Sorted as strings. For anything else, `sortBy`.', eg: ['sort(["c", "a", "b"])'] },
  reverse: { group: 'collections', call: 'reverse(list)', about: 'Back to front.', eg: ['reverse([1, 2, 3])'] },
  slice: { group: 'collections', call: 'slice(list, from, to)', about: 'A window on the list. Without a `to`, everything from there on — a page of results.', eg: ['slice([1, 2, 3, 4, 5], 1, 3)'] },
  concat: { group: 'collections', call: 'concat(...lists)', about: 'Several lists as one.', eg: ['concat([1, 2], [3])'] },
  pluck: { group: 'collections', call: 'pluck(list, field)', about: 'One field off every element — the ids out of a roster.', eg: ['pluck([{ id: 1 }, { id: 2 }], "id")'] },
  contains: { group: 'collections', call: 'contains(list, wanted)', about: 'Whether the list holds it, compared case-insensitively. The `one of` a lookup is written with.', eg: ['contains(["DE", "FR"], "de")'] },
  has: { group: 'collections', call: 'has(object, key)', about: 'Whether the object has that property at all — which is a different question from whether it is null.', eg: ['has({ city: null }, "city")'] },
  merge: { group: 'collections', call: 'merge(...objects)', about: 'Folded together, later winning. The way to answer with a record plus a field or two.', eg: ['merge({ id: 1, city: "Berlin" }, { city: "Lille" })'] },
  without: { group: 'collections', call: 'without(object, key)', about: 'The same object minus one property — an internal field kept out of a response.', eg: ['without({ id: 1, secret: "x" }, "secret")'] },
  range: { group: 'collections', call: 'range(count, from = 0)', about: 'A list of numbers to build rows out of.', eg: ['range(3)', 'range(3, 1)'] },

  // -- chance ---------------------------------------------------------------------------------
  random: { group: 'chance', call: 'random(from = 0, to = 1)', about: 'A whole number in the range, both ends included. Unseeded, so it does not replay.', eg: ['random(1, 6)'] },
  pick: { group: 'chance', call: 'pick(list, seed)', about: 'One of these. With a seed, the *same* one every time — so a customer booked in one market keeps their accounts in it.', eg: ['pick(["DE", "FR", "NL"], "CUST-1")'] },
  chance: { group: 'chance', call: 'chance(probability)', about: 'True that often. The switch a rule that fails one call in five is written with.', eg: ['chance(0.6)'] },
  digits: { group: 'chance', call: 'digits(length)', about: 'That many random digits, as a string.', eg: ['digits(6)'] },
  letters: { group: 'chance', call: 'letters(length)', about: 'That many random capitals.', eg: ['letters(4)'] },

  // -- invention ------------------------------------------------------------------------------
  person: { group: 'invention', call: 'person(locale, seed)', about: 'A whole coherent person: names, birth date, email, phone, address, country. The parts agree with each other.', eg: ['person("DE", "CUST-1")'] },
  firstName: { group: 'invention', call: 'firstName(locale, seed)', about: 'A first name from that locale.', eg: ['firstName("FR", "CUST-1")'] },
  lastName: { group: 'invention', call: 'lastName(locale, seed)', about: 'A last name from that locale.', eg: ['lastName("DE", "CUST-1")'] },
  fullName: { group: 'invention', call: 'fullName(locale, seed)', about: 'First and last together.', eg: ['fullName("DE")'] },
  email: { group: 'invention', call: 'email(first, last, locale, seed)', about: 'An address built from the name where you give one, from nobody in particular where you do not.', eg: ['email("Erika", "Mustermann", "DE")'] },
  phone: { group: 'invention', call: 'phone(locale, seed)', about: 'A number in that country’s shape.', eg: ['phone("DE", "CUST-1")'] },
  company: { group: 'invention', call: 'company(locale, seed)', about: 'A company name with the right legal suffix for the locale.', eg: ['company("DE")'] },
  party: { group: 'invention', call: 'party(locale, seed)', about: 'A whole coherent organisation — name, address, IBAN, BIC. The counterpart to `person`.', eg: ['party("FR", "SUPPLIER-1")'] },
  address: { group: 'invention', call: 'address(locale, seed)', about: '{ street, city, zipCode, country, line } — the parts agree with each other.', eg: ['address("DE", "CUST-1")'] },
  street: { group: 'invention', call: 'street(locale, seed)', about: 'Just the street line.', eg: ['street("DE", "CUST-1")'] },
  city: { group: 'invention', call: 'city(locale, seed)', about: 'Just the city.', eg: ['city("FR", "CUST-1")'] },
  postcode: { group: 'invention', call: 'postcode(locale, seed)', about: 'Just the postcode, in that country’s shape.', eg: ['postcode("DE", "CUST-1")'] },
  country: { group: 'invention', call: 'country(locale)', about: 'The two-letter code the locale resolves to.', eg: ['country("GERMANY")'] },
  countryName: { group: 'invention', call: 'countryName(locale)', about: 'The country written out.', eg: ['countryName("DE")'] },
  iban: { group: 'invention', call: 'iban(locale, seed)', about: 'With valid check digits, so whatever parses it on the other side accepts it.', eg: ['iban("DE", "ACC-1")'] },
  bic: { group: 'invention', call: 'bic(locale, seed)', about: 'A BIC for that country.', eg: ['bic("DE", "ACC-1")'] },
  birthDate: { group: 'invention', call: 'birthDate(minAge = 18, maxAge = 80, seed)', about: 'A date of birth inside an age range.', eg: ['birthDate(25, 40, "CUST-1")'] },
  words: { group: 'invention', call: 'words(count = 6, seed)', about: 'Real words, not lorem ipsum.', eg: ['words(4, "NOTE-1")'] },
  sentence: { group: 'invention', call: 'sentence(count = 9, seed)', about: 'A capitalised sentence with a full stop.', eg: ['sentence(8, "NOTE-1")'] },
  locale: { group: 'invention', call: 'locale(value)', about: 'Which locale a value resolves to. Mostly for finding out why something came back English.', eg: ['locale("GERMANY")'] },

  // -- shape ----------------------------------------------------------------------------------
  json: { group: 'shape', call: 'json(value)', about: 'As a JSON string — for a field that carries a document inside it.', eg: ['json({ id: 1, city: "Berlin" })'] },
  parse: { group: 'shape', call: 'parse(value)', about: 'JSON text back to a value. Null when it will not parse, rather than an error.', eg: ['parse("{\\"id\\": 1}")', 'parse("not json")'] },
  base64: { group: 'shape', call: 'base64(value)', about: 'Text to base64.', eg: ['base64("hello")'] },
  unbase64: { group: 'shape', call: 'unbase64(value)', about: 'Base64 back to text.', eg: ['unbase64("aGVsbG8=")'] },
  assetBase64: { group: 'shape', call: 'assetBase64(filename)', about: 'A file out of config/assets/ as base64 — for a document that travels *inside* a payload rather than beside it. The one function here that reads the disk, and the one that throws rather than answering null: a scan nobody notices is missing is worse than a delivery that does not go.', eg: ['assetBase64("order.pdf")'], run: false },
  exists: { group: 'shape', call: 'exists(value)', about: 'Whether there is anything there — the first half of nearly every optional condition.', eg: ['exists("")', 'exists(null)'] },
  type: { group: 'shape', call: 'type(value)', about: 'null, array, object, string, number or boolean.', eg: ['type([1, 2])', 'type(null)'] },
  log: { group: 'shape', call: 'log(...values)', about: 'Prints to the server’s stdout and hands back the first value. The one way to answer “what *is* body.order when this rule does not fire”.', eg: ['log("here", body.order)'], run: false },
};

/**
 * For `/__admin/config/schema`, so the designer's reference and the vocabulary cannot disagree.
 *
 * Driven off `standardFunctions` rather than off `NOTES`: a function added without an entry still
 * reaches the panel, as a name with no sentence, which is exactly what it was before this existed.
 * The test is where the missing sentence is a failure — not here, where it would take the panel down.
 */
export const functionCatalogue = () =>
  Object.keys(standardFunctions).map((name) => ({ name, group: 'other', call: `${name}()`, about: '', eg: [], run: true, ...NOTES[name] }));
