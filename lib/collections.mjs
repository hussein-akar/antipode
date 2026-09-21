/**
 * The records inside a service's state, as records rather than as JSON.
 *
 * A mocked system's world is a file — `data/directory.json` — and a file is an honest place to keep it
 * and a miserable place to *add a customer to*. The product this server grew up around solved that
 * with a hand-written endpoint per thing you might want to add, which worked and did not generalise
 * an inch: a service somebody configures in the designer got no such endpoint and never would.
 *
 * So a service's config can name the parts of its state that are records — where they live, what
 * identifies one, what fields one has (see `collections` in lib/config.mjs) — and these four routes
 * appear over every one of them:
 *
 *   GET    /__admin/state/{service}/{collection}
 *   POST   /__admin/state/{service}/{collection}
 *   PUT    /__admin/state/{service}/{collection}/{id}
 *   DELETE /__admin/state/{service}/{collection}/{id}
 *
 * Nobody writes a route, and the console draws a table with an `add` form from the same declaration.
 * `GET|PUT /__admin/state/{service}` is still there underneath for the whole file at once, because a
 * collection is a *view* of the state and not a replacement for it — the parts of a world nobody
 * declared are still yours to edit.
 */

import { derivedUuid, json, text } from './http.mjs';
import { render } from './expr.mjs';
import { standardFunctions } from './functions.mjs';
import { collectionIds, inventRecord, wantsInvention } from './invent.mjs';
import { storeFor } from './store.mjs';

const segments = (path) => String(path).split('.').filter(Boolean);

/** What lives at a dotted path, or undefined. */
function readAt(state, path) {
  return segments(path).reduce((node, part) => (node === null || node === undefined ? undefined : node[part]), state);
}

/** The same, creating the objects on the way and the container itself if it is missing. */
function containerAt(state, collection) {
  const parts = segments(collection.at);
  let node = state;
  for (const part of parts.slice(0, -1)) {
    if (node[part] === null || node[part] === undefined || typeof node[part] !== 'object') node[part] = {};
    node = node[part];
  }
  const last = parts[parts.length - 1];
  const empty = collection.shape === 'map' ? {} : [];
  if (node[last] === null || node[last] === undefined) node[last] = empty;
  return { parent: node, key: last, value: node[last] };
}

/** `{ id, value }` per record, whichever way this collection is written down. */
export function records(service, collection) {
  const state = storeFor(service.key).read();
  const container = readAt(state, collection.at);
  if (collection.shape === 'map') {
    if (!container || typeof container !== 'object') return [];
    return Object.entries(container).map(([id, value]) => ({ id, value }));
  }
  if (!Array.isArray(container)) return [];
  return container.map((value, index) => ({
    // A list whose records carry no id is still a list you can look at and delete from; the index is
    // the only handle there is, and saying so beats refusing to show it.
    id: value && typeof value === 'object' ? (value[collection.id] ?? String(index)) : String(index),
    value,
  }));
}

/** What the table shows, when the config did not say: the declared fields, or whatever the first
 *  record turned out to have. Capped, because a record with forty keys is not a table. */
export function columnsFor(collection, rows) {
  if (collection.columns.length) return collection.columns;
  if (collection.fields.length) return collection.fields.map((field) => field.name).slice(0, 5);
  const first = rows.find((row) => row.value && typeof row.value === 'object' && !Array.isArray(row.value));
  return first ? Object.keys(first.value).slice(0, 5) : [];
}

const coerce = (field, value) => {
  if (value === undefined) return undefined;
  if (field.type === 'number') {
    if (value === '') return null;
    const number = Number(value);
    return Number.isNaN(number) ? UNREADABLE : number;
  }
  if (field.type === 'checkbox') return value === true || value === 'true' || value === 'on';
  if (field.type === 'timestamp') {
    if (value === '' || value === null) return value === '' ? '' : null;
    return readInstant(value);
  }
  if (field.type === 'json' && typeof value === 'string') {
    if (!value.trim()) return null;
    try {
      return JSON.parse(value);
    } catch {
      return UNREADABLE;
    }
  }
  return value;
};

/**
 * A value this field cannot hold — not a value at all, and not a blank either.
 *
 * A symbol rather than `null` because every other answer here is a value somebody might legitimately
 * have sent: `null` is what an empty number box means, `""` is what an empty text box means, and
 * `false` is what an unticked checkbox means. The one thing none of them can be mistaken for is a
 * symbol nothing outside this file can make.
 */
const UNREADABLE = Symbol('unreadable');

/**
 * An instant, read from whatever a sender happened to call one, or `UNREADABLE`.
 *
 * Strict on purpose. `new Date("2026-13-45")` is an Invalid Date and `new Date("hello")` is too, but
 * `new Date("2026")` is the first of January and `new Date(0)` is 1970 — and a mock that silently
 * turns a typo into a real timestamp is worse than one that keeps the typo, because the value it
 * invents is plausible. So: epoch milliseconds as a number, or a string a `Date` can read, and the
 * answer is always the same ISO instant a real system would have written back.
 */
function readInstant(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value !== 'string') return UNREADABLE;
  const when = new Date(value.trim());
  return Number.isNaN(when.getTime()) ? UNREADABLE : when.toISOString();
}

/**
 * The form's answers, typed, filled in and checked — and only the ones that were actually given.
 *
 * Three passes over the same blank, in the order lib/invent.mjs sets out and for the reason it sets
 * out: what the sender said, then what the field says a good answer looks like, then what it can
 * invent. A collection's form used to stop after the first two, so a field declaring
 * `"invent": "iban"` — the whole point of which is not typing one — arrived empty on the one form
 * whose answers are *kept*. The literal `random` still re-triggers invention, the way it does on
 * every channel form and every scenario select.
 *
 * A blank that stays blank is left out rather than written as `""`, because a record with every
 * optional field present-and-empty is a different record from one with them absent, and the app
 * reading it can tell. A blank left by a **required** field is the one that is not allowed to pass,
 * and it comes back named rather than being quietly written as a hole for somebody to find later.
 */
function valuesFor(collection, body, seed, context = {}) {
  const given = body && typeof body === 'object' ? body : {};
  const values = {};
  const missing = [];
  // A field that was answered with something it cannot hold. Kept apart from `missing` because the
  // two are opposite complaints — nothing arrived, versus the wrong thing did — and a caller told
  // 'closedAt is required' about a date they had just typed would go looking in the wrong place.
  const refused = [];

  // The first two passes for every field before the third for any, because the third reads the
  // record as a whole: a blank `city` follows the `legalEntity` two fields further down, and the
  // `postcode` beside it comes from the same address. See `inventRecord`.
  const answers = {};
  for (const field of collection.fields) {
    // A blank is a blank whatever the type. `coerce` turns an empty number box into `null`, which is
    // not "nothing" to a `!== ''` test — so a number field's default and its inventor were both
    // being stepped over by the very emptiness that was asking for them.
    const answered = coerce(field, given[field.name]);
    // Refused rather than invented over: a value that cannot be read is a mistake somebody made and
    // wants told about, and quietly filling the field in would hide it behind a plausible answer.
    if (answered === UNREADABLE) {
      refused.push({ name: field.name, type: field.type, value: given[field.name] });
      answers[field.name] = undefined;
      continue;
    }
    const blank = answered === undefined || answered === '' || (field.type === 'number' && answered === null);

    let value = blank ? undefined : answered;
    if (value === undefined && field.default !== '' && field.default !== undefined && field.default !== null) value = field.default;
    answers[field.name] = value;
  }
  // `context` is the other services, for a field that invents a `record` of one of them: their live
  // state for an add, their starting worlds for a seed. Without it that inventor has nothing to
  // pick from, and every such field comes back blank.
  const invented = inventRecord(collection.fields, { ...given, ...answers }, {
    record: seed,
    seedOf: (field) => `${seed}/${field.name}`,
    context,
  });

  for (const field of collection.fields) {
    let value = answers[field.name];
    if (field.invent && wantsInvention(value)) {
      const made = invented[field.name];
      if (made !== null && made !== undefined) value = made;
    }

    if (value !== undefined && value !== '') values[field.name] = value;
    // The id is exempt when the collection mints one: `newId` runs after this, out of the answers
    // this is still collecting, and a required id would refuse the record a moment before the thing
    // that was going to supply it got its turn.
    else if (field.required && !(field.name === collection.id && collection.newId)) missing.push(field.name);
  }

  // Anything sent that no field declares is kept: a collection's declaration is what the *form*
  // asks, not the whole of what a record may hold.
  // Declared by name, not by whether an answer survived: a field this collection *does* declare and
  // whose answer was refused is one this pass used to hand straight back, putting the unreadable
  // date into the record the refusal had just taken it out of.
  const declared = new Set(collection.fields.map((field) => field.name));
  for (const [name, raw] of Object.entries(given)) {
    if (!declared.has(name) && !(name in values) && raw !== undefined && raw !== '') values[name] = raw;
  }
  return { values, missing, refused };
}

/** Every service's live state, read when asked for rather than all of them up front. */
function liveServices(config) {
  const services = {};
  for (const other of config.services) {
    Object.defineProperty(services, other.key, { enumerable: true, get: () => storeFor(other.key).read() });
  }
  return services;
}

function scopeFor(config, service, extra) {
  return { ...standardFunctions, state: storeFor(service.key).read(), services: liveServices(config), core: config.core, ...extra };
}

/**
 * One record, built from the answers.
 *
 * The id comes from the form if it named one, from `newId` if the config says how to mint one, and
 * from a random UUID otherwise. `newId` is worth writing: a derived id is the same on every run, and
 * auto-provisioned data is only useful if a reference to it survives a reset.
 */
export function build(config, service, collection, body, seed) {
  // A different somebody per add, unless the caller pinned it. Two blank forms submitted in a row
  // should not produce the same invented customer twice — that is what a seeded run wants and the
  // opposite of what a person clicking `Add` does. `sow` passes its own seed for the opposite reason.
  const { values, missing, refused } = valuesFor(collection, body, seed ?? `${service.key}/${collection.key}/${Date.now()}/${Math.random()}`, {
    services: liveServices(config),
    ids: collectionIds(config),
  });
  // Before `missing`, because a refused value often *causes* one: the field was answered, the
  // answer could not be read, and the field is now empty. Naming the typo beats naming the hole.
  if (refused.length) return { missing: [], refused };
  if (missing.length) return { missing, refused: [] };

  const scope = scopeFor(config, service, { values });
  const id =
    values[collection.id] !== undefined && values[collection.id] !== ''
      ? String(values[collection.id])
      : collection.newId
        ? String(render(collection.newId, scope) ?? '')
        : standardFunctions.uuid();

  const value = collection.value
    ? render(collection.value, { ...scope, id, values })
    : collection.shape === 'map'
      ? Object.fromEntries(Object.entries(values).filter(([name]) => name !== collection.id))
      : { ...values, [collection.id]: id };

  return { id, value, missing, refused };
}

/**
 * What a refusal reads like — the field that was never answered, or the one that was answered with
 * something it cannot hold.
 *
 * The second is the newer half and the one worth reading aloud: a date the app writes as
 * `2026-13-45T99:99:99Z` used to be kept exactly as sent, and the only thing that ever complained
 * was whatever tried to parse it three systems later. A stand-in that accepts what the real system
 * refuses is not standing in for it.
 */
const refuse = (collection, missing, refused = []) => {
  if (refused.length) {
    const said = refused
      .map((one) => `'${one.name}' cannot hold ${JSON.stringify(one.value)} — it is a ${one.type}`)
      .join('; ');
    return text(400, `${collection.label} refused the record: ${said}`);
  }
  return text(
    400,
    missing.length === 1
      ? `${collection.label} keeps no record without '${missing[0]}' — it is required, and nothing filled it in`
      : `${collection.label} keeps no record without ${missing.map((name) => `'${name}'`).join(', ')} — they are required, and nothing filled them in`,
  );
};

// ---------------------------------------------------------------------------------------------
// Sowing: a seed on its way to being a world
// ---------------------------------------------------------------------------------------------

/**
 * A service's seed, finished — the world as it stands the moment before anything calls it.
 *
 * A seed was copied to `data/<service>.json` exactly as it had been typed, which made it the one
 * place on this server where nothing was allowed to fill itself in. Every other form here treats a
 * blank as a question — the field's `default`, then its `invent` — and a seed treated a blank as an
 * answer. So a collection could declare `"invent": "iban"` for the sake of its add form and still
 * need forty ibans typed out to start the world holding forty customers.
 *
 * Sowing does three things on the way to disk and nothing else:
 *
 *   1. **Expressions are rendered.** `"{{ fullName('DE') }}"` anywhere in the seed becomes a name,
 *      and `{ "$map": "{{ range(50) }}", "$do": { ... } }` becomes fifty of something. It is the
 *      same template language the endpoints answer with, so there is nothing new to learn here.
 *   2. **Blanks in a declared record are filled** from the field's `default`, then its `invent` —
 *      the same three passes an `add` goes through, because it is the same function doing them.
 *   3. **A list record with no id gets one**, from `newId` where the collection says how.
 *
 * # It is the same world twice
 *
 * Every invented value comes from a seed built out of the service, the collection, where the record
 * sits and the field's name — never the clock, never `Math.random`. Reset a service twice and the
 * identical fifty customers come back, which is the whole difference between a world you can seed
 * and a fixture you can only look at. `{{ uuid() }}` and `{{ now() }}` written in by hand are the
 * documented exceptions here as everywhere: `derived()` is the one to reach for when an id has to
 * hold still across a reset.
 *
 * # A seed cannot read a world — only its neighbours' first ones
 *
 * The template scope is the standard functions and the core, and deliberately not `state` or
 * `services`. A seed *is* the state: reading one would mean asking a store for a world in the middle
 * of building that world's first copy, which is a loop with a stack overflow at the end of it rather
 * than a feature. A reference across services in an expression belongs in an endpoint, which runs
 * when both worlds exist.
 *
 * A field that invents a `record` of another service is the one exception, because without it the
 * accounts of a world cannot belong to its customers: `customerId` on an account came back blank
 * from every seed. It reads the other service's *seed*, sown — not its store, so there is no store
 * to ask in the middle of building one, and so a reset hands the same accounts to the same
 * customers whatever the app did to either in between. `sowing` is what keeps that from being the
 * loop above by another road: a service already being sown further up — this one included — reads
 * as having nothing yet, and one sown already is not sown twice.
 */
export function sow(config, service, sowing = new Map()) {
  sowing.set(service.key, undefined);
  const world = render(structuredClone(service.seed ?? {}), sowingScope(config));
  if (!world || typeof world !== 'object' || Array.isArray(world)) {
    sowing.set(service.key, {});
    return {};
  }
  const context = { services: neighbours(config, sowing), ids: collectionIds(config) };
  for (const collection of service.collections) furnish(config, service, collection, world, context);
  sowing.set(service.key, world);
  return world;
}

const sowingScope = (config, extra) => ({ ...standardFunctions, core: config?.core ?? {}, ...extra });

/** Every service's starting world, sown the first time somebody reads it — see `sow`. */
function neighbours(config, sowing) {
  const services = {};
  for (const other of config?.services ?? []) {
    Object.defineProperty(services, other.key, {
      enumerable: true,
      get: () => (sowing.has(other.key) ? sowing.get(other.key) : sow(config, other, sowing)),
    });
  }
  return services;
}

/**
 * One collection's seed records, completed where they sit.
 *
 * `value` is the reason for the first guard: it means a record is *not* an object of the declared
 * fields — a list of labels, say — and that the fields describe the form that makes one rather than
 * the thing itself. Filling those names into a record already written in its final shape would put
 * keys in it that nothing reads.
 */
function furnish(config, service, collection, world, context) {
  if (collection.value || !collection.fields.length) return;
  const container = readAt(world, collection.at);
  const seedAt = (where) => `${service.key}/${collection.key}/${where}`;

  if (collection.shape === 'map') {
    if (!container || typeof container !== 'object' || Array.isArray(container)) return;
    // Rebuilt rather than edited in place, because a record filed under nothing gets a key here and
    // renaming a property of an object you are iterating is not a thing to do.
    const rebuilt = {};
    for (const [key, record] of Object.entries(container)) {
      if (!record || typeof record !== 'object' || Array.isArray(record)) {
        rebuilt[key] = record;
        continue;
      }
      // On a map the key *is* the id, so it is lent to the answers — a `showWhen`, an inventor's
      // context and the required check all want to see it — and taken back out again unless the
      // record was already carrying it in its own right. Keyed off the key rather than a position,
      // so re-ordering a seed by hand does not re-invent everybody in it.
      const where = key === '' ? `#${Object.keys(rebuilt).length}` : key;
      const carried = Object.prototype.hasOwnProperty.call(record, collection.id);
      const { values } = valuesFor(collection, { ...record, [collection.id]: key }, seedAt(where), context);
      // A blank key is a record that has not been told who it is, and on a map that is the one thing
      // nothing else can be worked out from. So the id field's own answer gets its turn — its
      // `invent`, or `newId`, or a derivation — exactly as it would on a list.
      const id = key !== ''
        ? key
        : values[collection.id] !== undefined && values[collection.id] !== ''
          ? String(values[collection.id])
          : collection.newId
            ? String(render(collection.newId, sowingScope(config, { values })) ?? '')
            : derivedUuid(service.key, collection.key, where);
      if (!carried) delete values[collection.id];
      rebuilt[id || where] = values;
    }
    const spot = containerAt(world, collection);
    spot.parent[spot.key] = rebuilt;
    return;
  }

  if (!Array.isArray(container)) return;
  container.forEach((record, index) => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return;
    const { values } = valuesFor(collection, record, seedAt(index), context);
    if (values[collection.id] === undefined || values[collection.id] === '') {
      // The same two ways `build` mints one, with the random half made stable: a seed that handed
      // out fresh uuids on every reset would be a world whose ids you could never write down.
      values[collection.id] = collection.newId
        ? String(render(collection.newId, sowingScope(config, { values })) ?? '')
        : derivedUuid(service.key, collection.key, index);
    }
    container[index] = values;
  });
}

/**
 * The seed records a required field would leave empty, named by where they sit.
 *
 * For `validate()`, so a seed that cannot make a whole record says so when it is saved rather than
 * when the first call reads one of them. It asks the same function the add form asks, so what counts
 * as filled in is decided in exactly one place — a field that invents itself is never reported here.
 */
export function seedGaps(service, collection, config) {
  if (collection.value || !collection.fields.length) return [];
  if (!collection.fields.some((field) => field.required)) return [];
  // The neighbours a sow would read, so a required field that invents a `record` of another service
  // is judged by what it would pick rather than reported empty for want of anything to pick from.
  const context = { services: neighbours(config, new Map([[service.key, undefined]])), ids: collectionIds(config) };
  const container = readAt(service.seed ?? {}, collection.at);
  const entries = Array.isArray(container)
    ? container.map((record, index) => [String(index), record])
    : container && typeof container === 'object'
      ? Object.entries(container)
      : [];

  const gaps = [];
  for (const [where, record] of entries) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
    const answers = collection.shape === 'map' ? { ...record, [collection.id]: where } : record;
    const { missing, refused } = valuesFor(collection, answers, `${service.key}/${collection.key}/${where}`, context);
    // A seed record can be wrong the same two ways an added one can, and the seed is the copy a
    // reader trusts most, so it is worth saying before a reset writes it into the world.
    if (missing.length || refused.length) gaps.push({ where, missing, ...(refused.length ? { refused } : {}) });
  }
  return gaps;
}

export function put(service, collection, id, value) {
  const store = storeFor(service.key);
  const state = store.read();
  const { value: container } = containerAt(state, collection);

  if (collection.shape === 'map') {
    container[id] = value;
  } else {
    const index = container.findIndex((record) => record && typeof record === 'object' && String(record[collection.id]) === String(id));
    if (index === -1) container.push(value);
    else container[index] = value;
  }
  store.persist();
  return { id, value };
}

export function remove(service, collection, id) {
  const store = storeFor(service.key);
  const state = store.read();
  const container = readAt(state, collection.at);
  if (!container) return false;

  let removed = false;
  if (collection.shape === 'map') {
    removed = delete container[id];
  } else if (Array.isArray(container)) {
    const index = container.findIndex((record, at) =>
      record && typeof record === 'object' ? String(record[collection.id] ?? at) === String(id) : String(at) === String(id),
    );
    if (index !== -1) {
      container.splice(index, 1);
      removed = true;
    }
  }
  if (removed) store.persist();
  return removed;
}

// ---------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------

const find = (config, serviceKey, collectionKey) => {
  const service = config.services.find((candidate) => candidate.key === serviceKey);
  if (!service) return { error: text(404, `Unknown system '${serviceKey}'. Configured: ${config.services.map((s) => s.key).join(', ') || 'none'}`) };
  const collection = service.collections.find((candidate) => candidate.key === collectionKey);
  if (!collection) {
    const known = service.collections.map((c) => c.key).join(', ');
    return { error: text(404, `${service.name} declares no collection '${collectionKey}'${known ? `. It has: ${known}` : ' — see `collections` in the designer'}`) };
  }
  return { service, collection };
};

export function collectionRoutes(config) {
  return [
    {
      method: 'GET',
      pattern: /^\/__admin\/state\/([\w-]+)\/([\w-]+)$/,
      handler: ({ params }) => {
        const found = find(config(), params[0], params[1]);
        if (found.error) return found.error;
        const rows = records(found.service, found.collection);
        return json(200, {
          service: found.service.key,
          collection: found.collection.key,
          label: found.collection.label,
          shape: found.collection.shape,
          id: found.collection.id,
          columns: columnsFor(found.collection, rows),
          fields: found.collection.fields,
          readOnly: found.collection.readOnly,
          count: rows.length,
          records: rows,
        });
      },
    },
    {
      method: 'POST',
      pattern: /^\/__admin\/state\/([\w-]+)\/([\w-]+)$/,
      handler: ({ params, body }) => {
        const live = config();
        const found = find(live, params[0], params[1]);
        if (found.error) return found.error;
        if (found.collection.readOnly) return text(409, `'${found.collection.label}' is read-only`);
        try {
          const record = build(live, found.service, found.collection, body);
          if (record.refused?.length || record.missing.length) return refuse(found.collection, record.missing, record.refused);
          if (!record.id) return text(400, `Could not work out an id for this record — give '${found.collection.id}', or set newId on the collection`);
          return json(201, put(found.service, found.collection, record.id, record.value));
        } catch (e) {
          return text(400, `Could not build the record: ${e.message}`);
        }
      },
    },
    {
      method: 'PUT',
      pattern: /^\/__admin\/state\/([\w-]+)\/([\w-]+)\/([^/]+)$/,
      handler: ({ params, body }) => {
        const live = config();
        const found = find(live, params[0], params[1]);
        if (found.error) return found.error;
        if (found.collection.readOnly) return text(409, `'${found.collection.label}' is read-only`);
        const id = decodeURIComponent(params[2]);
        // A PUT carrying a whole record is taken as it comes; one carrying form answers is built the
        // same way an add is, so editing a row in the console and adding one cannot disagree.
        const record = body && body.__record === true ? { id, value: body.value } : build(live, found.service, found.collection, { ...(body ?? {}), [found.collection.id]: id });
        if (record.refused?.length || record.missing?.length) return refuse(found.collection, record.missing ?? [], record.refused);
        return json(200, put(found.service, found.collection, id, record.value));
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/__admin\/state\/([\w-]+)\/([\w-]+)\/([^/]+)$/,
      handler: ({ params }) => {
        const found = find(config(), params[0], params[1]);
        if (found.error) return found.error;
        if (found.collection.readOnly) return text(409, `'${found.collection.label}' is read-only`);
        const id = decodeURIComponent(params[2]);
        return remove(found.service, found.collection, id) ? json(200, { removed: id }) : text(404, `No '${id}' in ${found.collection.label}`);
      },
    },
  ];
}
