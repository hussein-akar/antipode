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
