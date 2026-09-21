/**
 * The other direction: deliveries **into** the core service, from the systems that call it.
 *
 * The services on the right of the map answer calls the app makes. A channel is the opposite — a
 * document arriving over REST, a record on a topic, a message on a queue — and it is the half that
 * is hardest to drive by hand, which is why it earns a runtime of its own. Before there was one, the
 * async channels of the product this server grew up around were exercised by their integration tests
 * and by nothing else: putting a payload on a topic from a terminal is enough friction that nobody
 * does it twice.
 *
 * A configured channel is four things, and sometimes a fifth:
 *
 *   **kind**         `http`, `kafka`, `amqp` or `sqs` — the wire it goes down
 *   **fields**       what the console asks you before sending: the form, declared
 *   **derived**      what it works out per delivery instead of asking: named, and not on the form
 *   **body**         a template over those answers, rendered once per delivery
 *   **destination**  the URL, topic or queue it lands on
 *   **steps**        calls made first, whose answers the body is allowed to read
 *
 * `count` sends the same channel repeatedly, and repetition is not a loop over one payload: the
 * template is rendered per delivery with `i` in scope, so ids stay distinct and a run of 200 is 200
 * different documents rather than one document sent 200 times, which no idempotency guard would
 * accept and no listener would show you anything interesting about.
 *
 * **The fields fill themselves in.** A field may declare what a good answer looks like —
 * `"invent": "iban"`, `"invent": "amount", "min": 500` — and one left blank is invented per delivery
 * from the run's seed. That is what makes `count` mean something: two hundred deliveries are two
 * hundred customers, two hundred amounts and two hundred references, and the seed in the response
 * replays exactly those. Anything the sender *did* answer is left alone. See lib/invent.mjs.
 *
 * **Not everything a delivery is made of is a question.** Which customer out of a hundred this
 * document is about is drawn, not typed, and for a long time the only way to reach a drawn value
 * from a template was to put a box on the form and have somebody paste a record into it — a
 * question nobody can answer, sitting among the ones they can. `derived` is the other half of the
 * form: a name and a template, rendered once per delivery, bound into scope under that name.
 * `{{ customer.firstName }}` in six templates instead of six copies of the ternary that picks one.
 * They render before the steps do and cannot read them, which is not a restriction so much as the
 * shape of the thing: a step's answer already has a name.
 *
 * **Some deliveries cannot be built before they are sent.** An agent upload carries a storage key
 * the *app* minted, so no template over the sender's answers can produce one: what is needed is a
 * call, and then a second call that reads its answer. `request.steps` is that — an ordered list, each
 * one's response bound into scope under its `as`, so the body says `{{ slot.body.storageKey }}` and
 * means it. A step's `via` names a transport to dial rather than to publish down, which is the only
 * way to PUT at a URL somebody else signed (see `sendVia` in lib/transports.mjs). Steps *act*, so a
 * dry run describes them and runs none of them, and a step that fails ends the delivery there rather
 * than sending a document built on an answer that never came.
 *
 * **A channel may still hand the whole job to a generator** — `"generator": "some-pack/statement"`
 * — but it is now the last resort rather than the first, and steps moved the line again: what is
 * left for a program is what no ordered list of calls can express.
 */

import { json, passthrough, selfBaseUrl, text } from './http.mjs';
import { arriving } from './log.mjs';
import { FROM_CHANNEL, landingFor } from './wiring.mjs';
import { render, renderHeaders } from './expr.mjs';
import { assetBase64For, standardFunctions } from './functions.mjs';
import { encodeJson } from './money.mjs';
import { generatorFor } from './behaviors.mjs';
import { collectionIds, inventRecord } from './invent.mjs';
import { storeFor } from './store.mjs';
import { assetsDir, namedInExpressions, resolverFor } from './assets.mjs';
import { hasDestination } from './config.mjs';
import { send, sendVia } from './transports.mjs';
import { describeCodec, encodeKey, encodeValue, isOpaque, resolveCodec } from './serde.mjs';

/** How many deliveries of one channel are in flight at once, and who gets to say.
 *
 *  Sending them one after another measures the *app* rather than the channel: a synchronous document
 *  does not answer until the app has called every system on the right, so ten in a row is ten of
 *  those round trips end to end — a batch nobody can watch arrive. Bounded rather than unbounded,
 *  because an app holding fifteen database connections does not answer two hundred simultaneous
 *  documents faster, it answers them with 500s.
 *
 *  Eight is the default for the reason it used to be the whole answer: wide enough to be traffic,
 *  narrow enough that what comes back is the app's behaviour rather than its accept queue. It is
 *  what a run gets when nobody has an opinion, which is nearly always.
 *
 *  It stopped being the *only* answer because a fixed eight cannot express the question "what does
 *  this do when a hundred arrive at once". Under it the app never sees a ninth, so that scenario is
 *  not tested conservatively — it is not tested at all, and no wording in a brief makes a ceiling
 *  into a measurement. Three ways to say otherwise, most specific first. */
const DEFAULT_PARALLEL = 8;

/** `ANTIPODE_PARALLEL` wins over the document exactly as `ANTIPODE_PORT` does, and for the same
 *  reason: a container started to push a hundred wide should not have to edit the world it mounts. */
const fromEnvironment = Number(process.env.ANTIPODE_PARALLEL) || null;

/**
 * How wide this run goes: what the call asked for, else what the container said, else what the
 * document says, else eight.
 *
 * `parallel` on the call is the only one of the three that can *sweep* — two hundred at 8, at 32, at
 * 100, in one script, comparing what came back from each. That is a curve, and neither of the other
 * two draws it. What did not come back with it is the box in the console beside the count: asking a
 * window width of somebody who wants a hundred documents is still asking them to guess at a number
 * this file knows better, and a script deliberately varying it is not guessing. That is the whole
 * difference between the knob that was removed and the one that is here.
 *
 * Clamped to the channel's own `maxCount`, the only ceiling in this file that already means "how
 * much of this is ever sensible", and floored at one so that a `0` is a slow run rather than a hang.
 *
 * Exported because it is four sources with a precedence between them, which is precisely the thing
 * that breaks silently — and reaching it through [deliver] would mean standing up a broker to prove
 * an arithmetic.
 */
export const parallelFor = (config, channel, options = {}) => {
  const asked = Number(options.parallel) || null;
  const configured = Number(config?.server?.parallel) || DEFAULT_PARALLEL;
  return Math.min(Math.max(1, Math.round(asked ?? fromEnvironment ?? configured)), channel.maxCount);
};

// ---------------------------------------------------------------------------------------------
// Sending a channel
// ---------------------------------------------------------------------------------------------

/**
 * What a run has to admit about itself when it carried its own files.
 *
 * The seed is a promise: a run you have already watched go past can be asked for again, and what
 * comes back is the same two hundred documents. Files handed to *one request* are the one thing that
 * promise does not cover — the answers replay, the scan does not — and a result that reported the
 * seed and stayed quiet about that would be the map inventing a reproducibility it has not got.
 * That is the same mistake `bytesOf` refuses to make further down, one level up: the honest failure
 * is the one that says which file and why.
 *
 * Nested rather than a `note` of its own, because the >50 result already spends that key.
 */
const ephemeralNote = (store, seed) => {
  const names = store.names();
  if (!names.length) return {};
  return {
    ephemeral: {
      files: names,
      note: `Carried with this request rather than out of ${assetsDir} — seed '${seed}' replays the answers, not the files. Send them again, or keep them: POST /__admin/assets.`,
    },
  };
};

/**
 * Deliver `channel` `count` times and report what happened to each.
 *
 * `dryRun` renders the payloads and sends nothing, which is the honest way to answer "what would this
 * put on the topic" — the alternative is sending it and reading it back out of the log, by which
 * point the app has already acted on it.
 */
export async function deliver(config, channel, options = {}) {
  // The files this run was handed, before a single template is rendered — and before the generator
  // branch, so `files` means the same thing on every channel. A `files` that will not decode is a
  // run that should not start: sending two hundred deliveries and *then* discovering the scan was
  // truncated is the one outcome worse than refusing. Nothing is written — see `resolverFor` in
  // lib/assets.mjs for why the lifetime of these bytes is this call frame.
  let store;
  try {
    store = resolverFor(options.files);
  } catch (e) {
    return text(400, e.message);
  }

  const generator = channel.generator ? generatorFor(channel.generator) : null;
  if (channel.generator && !generator) {
    return json(501, { error: `Channel '${channel.key}' names generator '${channel.generator}', which nothing provides` });
  }
  // A generator builds the whole delivery itself, so it gets the store rather than the result of
  // using one: `store.bytes('order.pdf')` reaches a file this run was handed *or* one in
  // `config/assets/`, which is the same door every other channel goes through. A pack that never
  // asks is a pack that carries no file — the same as it was before there was anything to ask for.
  if (generator) return generator({ config, channel, options, store });

  const count = Math.min(Math.max(1, Number(options.count ?? 1) || 1), channel.maxCount);
  const parallel = parallelFor(config, channel, options);
  const dryRun = options.dryRun === true || options.dryRun === 'true';
  const given = options.values ?? options;
  // Minted when nobody gave one, and returned either way: a run you have already watched go past is
  // worth nothing if you cannot ask for it again. See lib/invent.mjs.
  const seed = String(given.seed ?? options.seed ?? '').trim() || Math.random().toString(36).slice(2, 10);
  const answers = answersFor(channel, given);

  const base = {
    ...standardFunctions,
    // The one function in the vocabulary that reads a file, rebound over this run's store so a
    // delivery carrying its own bytes reaches them from `{{ assetBase64(values.scan) }}` exactly as
    // a part's `asset` does. One key overridden where the scope is built, rather than a second
    // argument threaded through the expression language — see `assetBase64For` in lib/functions.mjs.
    assetBase64: assetBase64For(store.bytes),
    core: config.core,
    // This server's own address, for the channel that is aimed at one of the systems on the right
    // rather than at the app. Those exist — a delivery that pokes a mocked endpoint directly is how
    // you drive a system without an app in front of it — and until now every one of them had to
    // write the address in full, which is the one line in a document that cannot be right in more
    // than one place at a time: `localhost:8090` on a laptop, `host.docker.internal:8090` from
    // inside the image, and neither of them portable. `core` has always answered the same question
    // for the other lane. See `selfBaseUrl` in lib/http.mjs for why it is loopback.
    self: { baseUrl: selfBaseUrl(config) },
    channel: { key: channel.key, name: channel.name },
    count,
    seed,
    services: statesOf(config),
  };

  // Rendered per delivery, and now *invented* per delivery too. Both matter for the same reason: a
  // hundred deliveries of one channel should be a hundred documents, not one document a hundred
  // times. `i` was already in scope for the template; the fields it reads are what were still frozen.
  // The payload is *not* rendered here any more, and the reason is `request.steps`: a body that reads
  // `{{ slot.body.storageKey }}` cannot be rendered before the call that mints the slot has been made.
  // A channel with no steps renders exactly what it always did, one line further down.
  // What the inventors see, which is less than a template does: the other services, for a field
  // that invents a `record` of one, and where each of their collections keeps its id.
  const inventing = { services: base.services, ids: collectionIds(config) };
  const deliveries = Array.from({ length: count }, (_, index) => {
    const values = withInvention(channel, answers, seed, index, inventing);
    const scope = { ...base, values, i: index, n: index + 1 };
    /**
     * What this delivery works out for itself, on top of what it was asked.
     *
     * In order, each rendered in a scope holding the ones above it, so a value derived from a value
     * derived from an answer is three lines read downwards. Bound over the base scope rather than
     * under it — a name that collides is refused at save time by `checkDerived`, and between two
     * that got here anyway the one written down on this channel is the one its author meant.
     *
     * The failure is kept rather than thrown: this runs while the deliveries are being *built*,
     * outside every try that exists to keep one bad delivery from taking a run of two hundred with
     * it, and a template that will not render is one delivery's problem. `sendOne` and the dry run
     * each report it where they report a body that would not render.
     */
    const derived = {};
    let error = null;
    for (const entry of channel.derived) {
      try {
        derived[entry.name] = render(entry.value, { ...scope, ...derived });
      } catch (e) {
        error = `derived value '${entry.name}' would not render: ${e.message}`;
        break;
      }
    }
    return { index, values, derived, scope: { ...scope, ...derived }, error };
  });

  // A field a document is not a document without, checked once invention has had its turn — a
  // required field with an `invent` is one nobody has to type, not one that has to be typed. It is
  // the same promise `collections` makes about a record, and it is checked here rather than in the
  // template because a body that renders `null` into a mandatory field is a document the app will
  // take and then fail on much further downstream. The first delivery settles it: the fields are
  // answered for the whole run, so if one is blank it is blank two hundred times.
  const wanted = channel.fields.filter((field) => field.required);
  const empty = wanted.filter((field) => {
    const value = deliveries[0]?.values?.[field.name];
    return value === undefined || value === null || value === '';
  });
  if (empty.length) {
    return text(
      400,
      `${channel.name} sends nothing without ${empty.map((field) => `'${field.name}'`).join(', ')} — ${empty.length === 1 ? 'it is required' : 'they are required'}, and nothing filled ${empty.length === 1 ? 'it' : 'them'} in`,
    );
  }

  if (dryRun) {
    // A payload that will not render is the dry run's *answer*, not a 500 — and finding that out
    // without sending anything is the whole of what a dry run is for. `assetBase64` of a file nobody
    // added throws, which took the run down with it and said so in a stack trace on the server
    // rather than in the answer. Reported per delivery, the way a real run reports it, with the
    // index kept so this list and `payloads` line up.
    const problems = [];
    const encodings = [];
    const payloads = deliveries.map((delivery) => {
      // Reported before the body is tried, because the body reads them: rendering it against a
      // half-built scope would answer with a second, invented complaint about the first one.
      if (delivery.error) {
        problems.push({ index: delivery.index, error: delivery.error });
        return null;
      }
      let payload;
      try {
        payload = render(channel.request.body, delivery.scope);
      } catch (e) {
        problems.push({ index: delivery.index, error: e.message });
        return null;
      }
      // And then *encoded*, without sending it, which is the half of a dry run that only became
      // worth anything once a message could be something other than JSON. With JSON there is no such
      // thing as a payload the format refuses; with Avro there is, and "field 'amount' is missing"
      // is far more useful here than at the far end of a run that has already gone out.
      if (hasDestination(channel)) {
        try {
          const codec = resolveCodec(config, channel.destination, channel.kind);
          const bytes = encodeValue(codec, payload);
          const key = delivery.scope && channel.destination.key ? render(channel.destination.key, delivery.scope) : null;
          encodings.push({
            index: delivery.index,
            ...(describeCodec(codec) ?? { format: 'json' }),
            bytes: bytes === null ? 0 : bytes.length,
            keyBytes: encodeKey(codec, key)?.length ?? null,
          });
        } catch (e) {
          problems.push({ index: delivery.index, error: e.message });
        }
      }
      return payload;
    });
    return json(200, {
      channel: channel.key,
      kind: channel.kind,
      dryRun: true,
      target: describeTarget(channel),
      count,
      seed,
      values: deliveries[0]?.values ?? answers,
      // Beside `values` and deliberately not inside it: what a delivery worked out is not what
      // anybody answered. It is reported at all because an invented value nobody can see is the
      // exact fault `showWhen` was taught about in the inventors — a customer drawn per delivery
      // has to be readable somewhere, and a dry run is where you go to read what would be sent.
      ...(channel.derived.length ? { derived: deliveries[0]?.derived ?? {} } : {}),
      // Steps are *described*, never run: each one acts on something outside this process, and a
      // dry run that minted five upload slots to show you a body would have already done the half of
      // this that cannot be taken back. What the body says about them is unrendered for the same
      // reason — nothing has answered yet, so `{{ slot.body.storageKey }}` has no value to show.
      ...(channel.request.steps.length
        ? {
            steps: channel.request.steps.map((step) => ({
              as: step.as,
              method: step.method,
              url: step.url,
              via: step.via,
              ...(step.asset ? { asset: step.asset } : {}),
            })),
          }
        : {}),
      // The parts *are* rendered, unlike the steps: nothing is minted by looking at them, and which
      // file the first delivery would carry — and whether it is in the store — is the question a
      // dry run of a multipart channel is being asked.
      ...(channel.request.parts?.length ? { parts: describeParts(channel, deliveries[0]?.scope ?? base, store) } : {}),
      // And when the whole body is a file, that question is the *only* one worth answering: the
      // payloads below are a template this channel does not send.
      ...(carriesFile(channel.request) ? { carries: describeFile(channel.request, deliveries[0]?.scope ?? base, store) } : {}),
      ...(problems.length ? { problems } : {}),
      // What each one would weigh on the wire, and under what codec. Only for the async kinds: an
      // HTTP channel's body goes out as it renders and there is nothing to say about it here.
      ...(encodings.length ? { encoded: encodings } : {}),
      payloads,
      ...ephemeralNote(store, seed),
    });
  }

  const results = await inFlight(deliveries, parallel, (delivery) => sendOne(config, channel, delivery, store));
  const delivered = results.filter((result) => result.ok).length;
  return json(delivered === 0 && count > 0 ? 502 : 200, {
    channel: channel.key,
    kind: channel.kind,
    target: describeTarget(channel),
    count,
    // Reported for the same reason `seed` is: a run you asked for at 100 and got at 32 because the
    // channel's `maxCount` said so is a point on a curve, and one you cannot label is not one.
    parallel,
    delivered,
    failed: count - delivered,
    seed,
    values: deliveries[0]?.values ?? answers,
    ...(channel.derived.length ? { derived: deliveries[0]?.derived ?? {} } : {}),
    ...ephemeralNote(store, seed),
    results: results.slice(0, 50),
    ...(results.length > 50 ? { note: `${results.length} deliveries, first 50 shown — the log has them all` } : {}),
  });
}

/** Which file this part, step or channel would carry, for a dry run: the name its template renders
 *  to on the first delivery, and whether the store has it. */
const describeFile = (owner, scope, store) => {
  const named = String(render(owner.asset, scope) ?? '').trim();
  const entry = named ? store.entry(named) : null;
  return {
    asset: named || owner.asset,
    // `ephemeral` rather than nothing, because "this file is here" and "this file came with the
    // request you are about to repeat" are different answers to what a dry run is asking.
    ...(entry ? { bytes: entry.bytes, ...(entry.ephemeral ? { ephemeral: true } : {}) } : { missing: true }),
  };
};

/** What each part of a multipart delivery would carry, for a dry run. The JSON half is the payload
 *  beside it; the half worth describing is the file — which one, and whether it is there to send. */
const describeParts = (channel, scope, store) =>
  channel.request.parts.map((part) => {
    const named = carriesFile(part) ? String(render(part.asset, scope) ?? '').trim() : null;
    return {
      name: part.name,
      contentType: part.contentType ?? 'application/json',
      filename: part.filename ? String(render(part.filename, scope)) : named || null,
      ...(carriesFile(part) ? describeFile(part, scope, store) : {}),
    };
  });

/**
 * Every service's state, lazily, for a channel's expressions to reach across at.
 *
 * The reason is the one the engine already gives endpoints: the interesting deliveries are the ones
 * that agree with the world. A document naming a customer nobody has heard of dead-ends on the first
 * lookup, so `{{ pick(pluck(services.directory.customers, 'customerId')) }}` in a body is the
 * difference between a channel that exercises the app and one that exercises its 404 path.
 *
 * Read-only by construction: a channel renders a payload and sends it, and nothing here is ever
 * marked dirty, so no delivery can write into a service's file on its way past.
 */
function statesOf(config) {
  const services = {};
  for (const service of config.services ?? []) {
    Object.defineProperty(services, service.key, { enumerable: true, get: () => storeFor(service.key).read() });
  }
  return services;
}

async function sendOne(config, channel, delivery, store) {
  /**
   * The row is opened first, before a single step has run, and the reason is the order the map
   * draws things in.
   *
   * It used to be opened after the steps, so that a run which died at the upload slot left no trace
   * of an arrival that never happened. That reasoning holds for a channel whose steps are one
   * presign nobody sees. It falls apart for a walk (see README, *a walk with no app behind it*),
   * whose steps *are* the calls the app makes: those go through this server's own router and land in
   * the log as themselves, so a delivery written after them sat later in the log than its own
   * consequences — and with one system held for five seconds the console drew the app calling five
   * others, waited, and only then drew the document that asked for it. The right events in an
   * impossible order, which is the same fault this row was taken away from the router to cure — see
   * `arriving` in lib/log.mjs — reappearing one layer up.
   *
   * So: the run opens the row, and the steps are inside the delivery rather than in front of it —
   * which is what the run's own result has always said they are. Between the two the row carries
   * `status: null`, the true statement that this delivery is still going on, and a run that dies in
   * its steps ends as `noAnswer` naming the step it died at: nothing arrived, nothing is counted,
   * and the map draws a delivery that got as far as it got. That is strictly more than the nothing
   * it drew before.
   *
   * `path` is the template until the steps have answered, because the URL is allowed to read them —
   * `settle.detail` corrects it to the address it actually went to, and a run that ends before that
   * keeps the template, which is the most that can be said about where a delivery that never left
   * was going. `settle.leaving` starts the clock at the same moment, so `tookMs` stays what it has
   * always been: how long the app took over this delivery, not how long its machinery took.
   *
   * `ephemeral` is on the row for the reason the result carries it: a delivery that went out with a
   * file nobody kept is not one the config alone would send again, and the log is where somebody
   * goes to find out what arrived.
   */
  const settle = arriving({
    service: channel.key,
    method: channel.kind === 'http' ? channel.request.method : 'PUBLISH',
    path: String((channel.kind === 'http' ? channel.request.url : channel.destination.target) ?? ''),
    ephemeral: store.names().length ? store.names() : null,
  });

  // A derived value that would not render ends the delivery here, before a single step has acted.
  // Everything below reads them — the first step's URL included — so there is nothing left to try,
  // and this is reported the way an unrenderable body is: one failed delivery in the run's results
  // rather than a 500 that takes the other hundred and ninety-nine with it.
  if (delivery.error) {
    settle.noAnswer(delivery.error);
    return { index: delivery.index, ok: false, error: delivery.error };
  }

  // What the steps answered joins the scope under its `as`, which is how the body reaches it. The
  // catch is not a handler: a step whose *URL* will not render throws out of `runSteps` and is a 500
  // on the run, as it was before there was a row open to leak — and a row left open would sit in the
  // log claiming a delivery is still going on for the rest of the session.
  let prepared;
  try {
    prepared = await runSteps(config, channel, delivery.scope, store);
  } catch (e) {
    settle.noAnswer(e.message);
    throw e;
  }
  const steps = prepared.steps.length ? { steps: prepared.steps } : {};
  if (!prepared.ok) {
    const failed = prepared.steps[prepared.steps.length - 1];
    const why = `step '${failed.as}' ${failed.error ?? `answered ${failed.status}`}`;
    settle.noAnswer(why);
    return { index: delivery.index, ok: false, error: why, ...steps };
  }

  const scope = prepared.scope;

  // The document and where it goes, inside a try for the reason the steps are: a template that will
  // not render is a delivery that never left, so it belongs in this run's results beside the ones
  // that did rather than as a 500 that takes the whole run with it. `assetBase64` of a file nobody
  // added is exactly that — see lib/functions.mjs.
  let payload;
  let target;
  let headers;
  try {
    payload = render(channel.request.body, scope);
    target = channel.kind === 'http' ? String(render(channel.request.url, scope) ?? '') : String(render(channel.destination.target, scope) ?? '');
    // In here with the other two because a header template can fail exactly as they can, and a
    // delivery that never left belongs in this run's results rather than in a 500 that takes the
    // whole run with it. An HTTP channel carries its headers on `request` and this stays empty.
    headers = renderHeaders(channel.destination.headers, scope);
  } catch (e) {
    settle.noAnswer(e.message);
    return { index: delivery.index, ok: false, error: e.message, ...steps };
  }
  /**
   * Whether this delivery is going into the app at all, now that the URL has rendered.
   *
   * Asked here rather than of the document, because the document only has the template: a channel
   * whose URL comes out of a step's answer can land in a different place on every send, and what
   * the map draws and the counters count has to be where it actually went. `null` for a queue
   * channel, and for the ordinary case — a delivery aimed at the app is what this whole server is
   * shaped around, and it is the *absence* of this that says so.
   *
   * Two questions come off it, and they were one variable until they disagreed.
   *
   * **Did this go around the app?** `landing !== null`, and nothing more. That is what the core's two
   * numbers turn on, and it is equally true of the three addresses that are not the app's: a system
   * this document names, a system it names and has switched off, and a stranger.
   *
   * **Onto which system, then?** `landing.service` — which can be null while the answer above is
   * still yes. The map draws an arch to it and `FROM_CHANNEL` names it, and both of those need a card
   * to point at, so neither can say anything about the two cases that have none.
   *
   * Conflating them cost the counters the third case. An address the document could not name was
   * kept off the *header* correctly — it is nobody out there's business — and then counted through
   * the core anyway, crediting the app with a delivery that had 404'd in here. Switching a service
   * off drops it into that same bucket, which is how it was noticed. See lib/wiring.mjs.
   */
  // The real address, not the document's guess at it. `selfOf` in lib/wiring.mjs falls back to
  // `server.port`, and a container started with ANTIPODE_PORT is listening somewhere else — which
  // would put a `{{ self.baseUrl }}` delivery on a port the guard does not recognise as this server,
  // and drop the bypass marker off a call that plainly bypassed.
  const landing = channel.kind === 'http' ? landingFor(config, channel.request.method, target, selfBaseUrl(config)) : null;
  const named = landing?.service ?? null;
  const bypassed = landing !== null;

  // Where it is actually going, now that the steps the URL was allowed to read have answered — and
  // the moment it goes, which is where `tookMs` counts from. `direct` stays the *name*, because that
  // is what a reader of the log wants; `bypassed` is the fact `count` needs, and it outlives the name.
  settle.detail({ path: target, ...(named ? { direct: named } : {}), ...(bypassed ? { bypassed: true } : {}) });
  settle.leaving();

  try {
    if (channel.kind === 'http') {
      const result = await httpDeliver(config, channel, payload, target, scope, store, named);
      settle(result.status);
      return { index: delivery.index, ok: result.status < 400, status: result.status, body: result.body, ...steps };
    }
    const result = await send(config, {
      transport: channel.destination.transport,
      kind: channel.kind,
      target,
      // Unwrapped, for the reason `dispatch` in lib/engine.mjs is: the key format decides what to do
      // with the rendered value, and `String()` here would have flattened an object before it got
      // the chance. `string` is still the default, so an ordinary keyed topic is unchanged.
      messageKey: channel.destination.key ? render(channel.destination.key, scope) : null,
      payload,
      serde: channel.destination,
      headers,
    });
    // What the wire was handed, on the row — see `settle.detail` in lib/log.mjs. The payload only
    // when the bytes are unreadable: for JSON the wire *is* the document, and a run of two hundred
    // would put two hundred copies of it in memory to say what the wire already says.
    settle.detail({
      codec: result.codec,
      bytes: result.bytes,
      ...(result.codec && isOpaque(result.codec.format) ? { payload } : {}),
    });
    // A publish that did not go is not a delivery: no broker took it, so nothing is on its way to
    // the app and the row says so rather than inventing a 502 the app never sent.
    if (result.published) settle(202);
    else settle.noAnswer(result.error ?? 'not published');
    return { index: delivery.index, ok: result.published !== false, ...result, ...steps };
  } catch (e) {
    // `fetch failed` is Node holding the useful half back; the cause is where `ECONNREFUSED` lives.
    settle.noAnswer(e.cause?.code ?? e.message);
    return { index: delivery.index, ok: false, error: e.message, ...steps };
  }
}

/**
 * The channel's `request.steps`, in order, each one's answer bound into the scope the next one reads.
 *
 * Stops at the first failure and says which step it was, because the steps of a flow like this are
 * *ordered for a reason* — a registration call made after the upload did not happen would be the app
 * telling you about a storage key rather than about the thing that actually went wrong.
 *
 * **No step is an arrival**, and the first cut of this had it the other way. `POST /api/files/upload-url`
 * genuinely is this channel calling the app, so logging it looked like honesty — but the number on a
 * channel's card counts *deliveries*, one per document, and a two-step upload made that number twice
 * what it was. `×22` beside a channel eleven documents went down is not a more detailed truth, it is
 * a wrong answer to the question the card is asking. A step is machinery inside one delivery; the
 * delivery is what arrives. What each step did is in the run's own `steps` — method, URL and status,
 * beside the result it produced, which is where somebody debugging an upload looks anyway.
 */
async function runSteps(config, channel, scope, store) {
  const done = [];
  let current = scope;

  for (const step of channel.request.steps) {
    const url = String(render(step.url, current) ?? '');
    const headers = renderHeaders(step.headers, current);
    /**
     * A step goes around the app as readily as a delivery does, and has to say so for the same reason.
     *
     * The whole purpose of `steps` is to call something *first*, and that something is usually one of
     * the systems on the right — an upload slot, a lookup the body has to read. Unmarked, the row it
     * leaves here is indistinguishable from the same call made by the app, and `count` in lib/log.mjs
     * credits the core with an outbound it never made. That is precisely the miscount lib/wiring.mjs
     * exists to prevent, one level down from where it was being prevented.
     *
     * Same rule as the delivery's own in `sendOne`, and deliberately the same expression: marked only
     * when it lands on a system this document knows. A step PUTting at somebody else's signed URL
     * lands on nothing named here, so it carries nothing — which is also what keeps a `via` step,
     * whose URL is not the authority it dials, from being labelled on the strength of a hostname this
     * server has no claim on.
     */
    const lands = landingFor(config, step.method, url, selfBaseUrl(config))?.service ?? null;
    if (lands) headers[FROM_CHANNEL] = channel.key;
    let answer;
    try {
      // Inside the try, because a step naming a file that is not in the store is a step that
      // failed: it ends the delivery here and says so, exactly like a 404 from the URL would, and
      // the alternative is PUTting an empty object at a presigned slot the app will later go and
      // read. `asset` wins over `body` — a step carrying a file is carrying that file.
      const payload = carriesFile(step)
        ? bytesOf(String(render(step.asset, current) ?? '').trim(), '', step.asset, store)
        : render(step.body, current);
      // `via` dials a transport rather than the URL's own authority — the presigned-PUT case, where
      // the two are deliberately different. See `sendVia` in lib/transports.mjs.
      answer = step.via
        ? await sendVia(config, step.via, { url, method: step.method, headers, body: payload, contentType: step.contentType })
        : await plainStep(step, url, headers, payload);
    } catch (e) {
      answer = { status: 0, error: e.cause?.code ?? e.message };
    }

    const record = { as: step.as, method: step.method, url, status: answer.status, ...(answer.error ? { error: answer.error } : {}) };
    done.push(record);
    if (answer.error || answer.status >= 400) return { ok: false, scope: current, steps: done };

    // Parsed when it parses: a body read as `{{ slot.body.uploadUrl }}` is the whole point, and a
    // step answering something that is not JSON still has a `body` — the text of it.
    let body = answer.body;
    try {
      body = JSON.parse(answer.body);
    } catch {
      /* not JSON, and that is allowed */
    }
    current = { ...current, [step.as]: { status: answer.status, ok: answer.status < 400, body } };
  }

  return { ok: true, scope: current, steps: done };
}

/** A step with no `via`: an ordinary call, sent the way this server sends every other one. */
async function plainStep(step, url, headers, payload) {
  const contentType = step.contentType || 'application/json';
  const bodiless = ['GET', 'HEAD'].includes(step.method) || payload === null || payload === undefined;
  const response = await fetch(url, {
    method: step.method,
    headers: { ...(bodiless ? {} : { 'Content-Type': contentType }), ...headers },
    // A Buffer is a file out of the store and goes down as it stands — see `bytesOf`. Everything
    // else is a document, and JSON is what a step that did not say otherwise means.
    body: bodiless ? undefined : Buffer.isBuffer(payload) || typeof payload === 'string' ? payload : encodeJson(payload),
  });
  return { status: response.status, body: (await response.text()).slice(0, 4000) };
}

async function httpDeliver(config, channel, payload, url, scope, store, direct = null) {
  const contentType = channel.request.contentType || 'application/json';
  const headers = renderHeaders(channel.request.headers, scope);

  // A delivery going around the app says so, so that the half of this server that answers it can
  // tell it apart from the same call made by the app. Only on the ones that are: the app is handed
  // exactly the request the config describes, and a header it never asked for is not this server's
  // to add. See `FROM_CHANNEL` in lib/wiring.mjs.
  if (direct) headers[FROM_CHANNEL] = channel.key;

  // A method that carries no body, or a template that rendered to nothing — send neither. `null` is a
  // *value* to JSON.stringify, so a DELETE with no body configured was putting the four bytes `null`
  // on the wire: a body, of a content type it declared, that no endpoint asked for. Multipart is
  // excluded because its parts are the body and the rendered payload is only one of them, and a
  // channel carrying a file is excluded for the same reason: what it sends is the file, and its
  // `body` is a template that goes nowhere rather than the thing being sent.
  const bodiless =
    !contentType.startsWith('multipart/') &&
    !carriesFile(channel.request) &&
    (['GET', 'HEAD'].includes(channel.request.method) || payload === null || payload === undefined);

  let body;
  if (bodiless) {
    body = undefined;
  } else if (contentType.startsWith('multipart/')) {
    const parts = (channel.request.parts ?? []).map((part) => {
      // Which file, decided per delivery: the name is a template, so a form that answers `scan`
      // differently on each of two hundred deliveries sends two hundred documents. See lib/assets.mjs.
      const named = carriesFile(part) ? String(render(part.asset, scope) ?? '').trim() : null;
      return {
        name: part.name,
        // A file part with no filename is not sent as a file at all, and a part that names a file
        // already has a name worth using. Overridden by `filename` whenever the app wants to see
        // something else — the case the template is there for.
        filename: part.filename ? String(render(part.filename, scope)) : named,
        contentType: part.contentType ?? 'application/json',
        // `$body` is the shorthand for "this part is the document itself" — the common shape, where a
        // multipart upload is one JSON part plus one file part and only the JSON varies per delivery.
        value: carriesFile(part) ? bytesOf(named, `Part '${part.name}'`, part.asset, store) : part.value === '$body' ? payload : render(part.value, scope),
      };
    });
    const multipart = buildMultipart(parts);
    headers['Content-Type'] = multipart.contentType;
    body = multipart.body;
  } else if (carriesFile(channel.request)) {
    // The document *is* the file: a scan POSTed at an intake endpoint as `application/pdf`, with no
    // JSON around it. After the multipart branch rather than before, because a channel that declares
    // both is a channel whose parts are its body — the file it also names is the mistake, and
    // `validate()` says so at save time rather than here.
    headers['Content-Type'] = contentType;
    body = bytesOf(String(render(channel.request.asset, scope) ?? '').trim(), channel.name, channel.request.asset, store);
  } else if (contentType.includes('json')) {
    headers['Content-Type'] = contentType;
    // encodeJson, not JSON.stringify: a marked decimal has to reach the app as a JSON number with
    // its scale intact — see lib/money.mjs.
    body = typeof payload === 'string' ? payload : encodeJson(payload);
  } else {
    headers['Content-Type'] = contentType;
    body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  }

  const response = await fetch(url, { method: channel.request.method, headers, body });
  const raw = await response.text();
  return { status: response.status, body: raw.slice(0, 2000) };
}

/**
 * The bytes of a named file, or an error saying which part or step wanted it.
 *
 * Thrown rather than sent empty, and that is the whole decision here. A delivery that carried a
 * zero-byte part where the scan should be is one the app *accepts* — it is a well-formed upload of
 * nothing — and what comes back is a document in a queue somewhere with no attachment, found days
 * later. A delivery that did not go says so on the spot, in the run's own result, naming the file
 * it could not find.
 */
function bytesOf(name, subject, from, store) {
  const found = name ? store.bytes(name) : null;
  if (found) return found;
  // Two different mistakes, and the second is the one worth saying out loud: a name that rendered to
  // nothing is a form nobody answered, not a file somebody forgot to add. The first now has two
  // cures rather than one — add it to the store, or attach it to the send — and says both, because
  // somebody trying a scan for the first time should not have to decide to keep it to find out.
  const said = name
    ? `carries the file '${name}', which is not in ${assetsDir} and did not come with this delivery`
    : `carries no file — '${from}' rendered to nothing`;
  // The subject is the caller's, and a step passes none: `sendOne` already prefixes a failed step
  // with `step '<as>'`, so a sentence that named itself read "step 'scan' Step 'scan' carries…".
  throw new Error(`${subject ? `${subject} ` : ''}${said}`);
}

/** Whether this part or step carries a file at all. The *rendered* name is not the test: a part
 *  whose `{{ values.scan }}` came back empty is one nobody answered, and reading that as "no file
 *  wanted" is how a delivery goes out with an empty part where the document should be. */
const carriesFile = (owner) => owner?.asset !== undefined && owner?.asset !== null && String(owner.asset).trim() !== '';

/**
 * Which files a channel names, unrendered — the slots the console offers a file for.
 *
 * Read off the config rather than off the store, because the question is not "what is here" but
 * "what does this delivery want", and those differ exactly when somebody is about to attach one.
 * A slot is a *name in the document*, so a file picked for `order.pdf` is sent as `order.pdf`
 * whatever it is called on the disk it came off — substituting for that slot is the whole gesture.
 *
 * `template` marks the ones no listing can resolve: `"asset": "{{ values.scan }}"` is a name the
 * form invents per delivery, so what it will be is not knowable until it renders. The console shows
 * those as what they are and lets a name be typed, which is the only honest thing to do with them.
 */
export function assetsOf(channel) {
  const found = new Map();
  const note = (asset, where, embedded = false) => {
    const named = String(asset ?? '').trim();
    if (named && !found.has(named)) {
      found.set(named, { asset: named, where, template: named.includes('{{'), ...(embedded ? { embedded: true } : {}) });
    }
  };
  const request = channel?.request;

  // Beside the payload: the `asset` key, on the body, a part or a step.
  if (carriesFile(request)) note(request.asset, 'the body');
  for (const part of request?.parts ?? []) if (carriesFile(part)) note(part.asset, `part '${part.name}'`);
  for (const step of request?.steps ?? []) if (carriesFile(step)) note(step.asset, `step '${step.as}'`);

  // And inside it: `{{ assetBase64('order.pdf') }}` is the other half of the same need, and a channel
  // that carries its document *in* the payload would otherwise offer nowhere to attach one. The same
  // scan `validate()` warns from — see `namedInExpressions` in lib/assets.mjs.
  for (const name of namedInExpressions(request?.body)) note(name, 'the body', true);
  for (const part of request?.parts ?? []) {
    if (!carriesFile(part)) for (const name of namedInExpressions(part.value)) note(name, `part '${part.name}'`, true);
  }
  for (const step of request?.steps ?? []) {
    if (!carriesFile(step)) for (const name of namedInExpressions(step.body)) note(name, `step '${step.as}'`, true);
  }

  return [...found.values()];
}

/**
 * A multipart body, assembled by hand.
 *
 * `FormData` would do this in three lines and would also decide the boundary, the part ordering and
 * the filename encoding for us. Those are exactly the things worth controlling in a tool whose job
 * is to send a request that a real client would send — and, sometimes, one it would not.
 */
function buildMultipart(parts) {
  const boundary = `----antipode${Math.random().toString(36).slice(2, 12)}`;
  const chunks = [];
  for (const part of parts) {
    // The Buffer test comes first, and it has to: a file's bytes are neither null nor a string, so
    // the encoder below had them — and a part that should have carried a PDF carried
    // `{"type":"Buffer","data":[37,80,…]}` instead, well-formed and accepted by the app.
    const value = Buffer.isBuffer(part.value)
      ? part.value
      : part.value === null || part.value === undefined
        ? ''
        : typeof part.value === 'string'
          ? part.value
          : encodeJson(part.value);
    const disposition = part.filename
      ? `form-data; name="${part.name}"; filename="${part.filename}"`
      : `form-data; name="${part.name}"`;
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: ${disposition}\r\nContent-Type: ${part.contentType}\r\n\r\n`));
    chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(value));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { contentType: `multipart/form-data; boundary=${boundary}`, body: Buffer.concat(chunks) };
}

/** Answers that belong to the run rather than to the document.
 *
 *  `parallel` is one of them again. It sets the window `deliver` sends through — see [parallelFor] —
 *  and it stayed on this list while it did nothing, because the alternative to swallowing it was
 *  putting the word `parallel` into somebody's document as a form answer.
 *
 *  `files` is the newest, and it matters more than the others that it is here: it is the bytes this
 *  run is carrying, and left out of this list it would land in `values` as an answer — a megabyte of
 *  base64 rendered into the document by any template that reads the form, and printed back in the
 *  result under `values` where the answers are supposed to be readable. See `resolverFor`. */
const RESERVED = ['count', 'parallel', 'dryRun', 'values', 'seed', 'files'];

/**
 * The form's answers, with anything the sender left out filled from the field's own default.
 *
 * Computed once for the whole run, because none of it varies per delivery — what varies is what
 * happens to the blanks this leaves, which is [withInvention]'s job.
 */
function answersFor(channel, given) {
  const values = { ...channel.defaults };
  for (const field of channel.fields) {
    if (given && given[field.name] !== undefined) values[field.name] = coerce(field, given[field.name]);
    else if (values[field.name] === undefined) values[field.name] = field.default;
  }
  // Anything the caller sent that no field declares is kept too: a generator may understand more
  // than the console asks for, and dropping it would make the API narrower than the thing behind it.
  for (const [name, value] of Object.entries(given ?? {})) {
    if (!(name in values) && !RESERVED.includes(name)) values[name] = value;
  }
  return values;
}

/**
 * The same answers, with every blank a field knows how to fill filled in for *this* delivery.
 *
 * The seed is `run/field/index`, so the three things that should be independent are: two fields of
 * one document do not collide, delivery 7 differs from delivery 8, and the whole run comes back
 * identically from the seed alone. An answered field is never overwritten — except by the literal
 * `random`, which is the console's long-standing way of saying "you choose". The one thing two
 * fields do share is a person or an address they are both parts of, and a market the document
 * names; see `inventRecord` in lib/invent.mjs.
 */
function withInvention(channel, answers, seed, index, context) {
  return {
    ...answers,
    ...inventRecord(channel.fields, answers, {
      record: `${seed}/${index}`,
      seedOf: (field) => `${seed}/${field.name}/${index}`,
      context,
    }),
  };
}

const coerce = (field, value) => {
  if (field.type === 'number') return Number(value);
  if (field.type === 'checkbox') return value === true || value === 'true' || value === 'on';
  if (field.type === 'json' && typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
};

const describeTarget = (channel) =>
  channel.kind === 'http' ? `${channel.request.method} ${channel.request.url}` : `${channel.kind}:${channel.destination.target}`;

/** `limit` at a time, in order of completion — see [parallelFor] for why not all at once, and for
 *  who decides how many. Fewer workers than items is the point; more would be idle. */
async function inFlight(items, limit, run) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await run(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

// ---------------------------------------------------------------------------------------------
// The call that is not a channel
// ---------------------------------------------------------------------------------------------

/**
 * One arbitrary call to the core service, made from here.
 *
 * Every other channel is *modelled* — it knows what a delivery down it looks like and the console has
 * a form for it. This one knows nothing about what it carries: it sends the method, path, headers and
 * body it is handed. Two reasons it is a route here rather than a `fetch` in the console page:
 *
 *  - **the browser usually cannot make that call.** An app that allows its own SPA's origin for
 *    `/api/**` does not allow a console served from this port.
 *  - **a call made from a browser tab is not traffic on this map.** Coming through here it is one
 *    delivery like any other — logged, counted, drawn down the custom card's wire into the core.
 *
 * It deliberately cannot reach the services on the right. A call straight to one of them would be
 * testing this mock rather than the system it exists to stand around, and everything arriving at the
 * core should arrive the way something outside it would send it.
 *
 * The app's own status, bytes and content type come back as this route's, so a use case answering 422
 * reads as a 422 here rather than as a 200 wrapping one. A 502 is ours, and means the call never left.
 */
export async function callCore(config, { body, query }) {
  const spec = { ...(body && !body.__unparseable ? body : {}), ...query };
  const method = String(spec.method || 'GET').toUpperCase();
  const path = String(spec.path ?? '');
  const baseUrl = config.core.baseUrl;
  if (!path.startsWith('/')) {
    return text(400, `POST /__admin/call needs a path on ${config.core.name}, starting with a slash — {"path":"/api/tasks"}.\nGET /__admin/call lists every path it publishes.`);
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

  const settle = arriving({ service: 'custom', method, path });
  try {
    const response = await fetch(baseUrl + path, { method, headers, body: payload });
    settle(response.status);
    const raw = await response.text();
    return passthrough(response.status, raw, (response.headers.get('content-type') ?? 'text/plain').split(';')[0]);
  } catch (e) {
    // The 502 is this route's answer to whoever called it, not the app's — see `noAnswer` in
    // lib/log.mjs for why the row it leaves behind must not claim otherwise.
    settle.noAnswer(e.cause?.code ?? e.message);
    return text(502, `${method} ${forHumans(baseUrl)}${path} failed: ${e.message} — is ${config.core.name} running?`);
  }
}

/**
 * Every path the core service publishes, from its own OpenAPI document.
 *
 * So the custom call has something to offer rather than expecting the caller to remember every route,
 * and so that list can never be a second copy of the truth: it is read live. What the spec leaves out
 * is left out here too.
 */
export async function corePaths(config) {
  const baseUrl = config.core.baseUrl;
  const specPath = config.core.openApi || '/v3/api-docs';
  const failure = (note) => json(502, { app: forHumans(baseUrl), paths: [], note });
  if (!specPath) return failure('No OpenAPI path is configured for the core service');

  try {
    const response = await fetch(`${baseUrl}${specPath}`);
    const raw = await response.text();
    if (!response.ok) return failure(`${config.core.name} answered ${response.status} for ${specPath}`);
    const spec = JSON.parse(raw);
    const paths = Object.entries(spec.paths ?? {})
      .flatMap(([path, operations]) =>
        Object.entries(operations)
          .filter(([method]) => ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'].includes(method))
          .map(([method, operation]) => ({ method: method.toUpperCase(), path, summary: operation.summary ?? '' })),
      )
      .sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
    return json(200, { app: forHumans(baseUrl), paths });
  } catch (e) {
    return failure(`${forHumans(baseUrl)} is not answering: ${e.message}`);
  }
}

/** Where a human reads this server's answers from — inside Docker the app is a different host, and
 *  `host.docker.internal` in an error message is a hostname the reader's browser cannot resolve. */
export const forHumans = (url) => String(url ?? '').replace('host.docker.internal', 'localhost');

/**
 * Every async channel, rendered once and **encoded**, without sending anything.
 *
 * With JSON there is no such thing as a payload the format refuses, so there was never anything to
 * check here. With a schema there is: a body missing a field the record declares, an enum symbol
 * nobody wrote down, an amount with more decimal places than the scale. Finding that out when the
 * schema is written — in the chip the designer already counts after every edit — rather than at the
 * far end of a run that has already gone out is most of what schemas are worth having for.
 *
 * Reported beside `checkExpressions` rather than inside `validate()`, and that placement is the whole
 * safety argument: this **must not block a save**. It renders with invented values against a scope
 * that has no request behind it, so it can be wrong in a way `validate` cannot — and a config editor
 * that refuses to save over its own guess is worse than one that says nothing.
 *
 * Skipped where a render would be guessing rather than reproducing: a `generator` builds the payload
 * in code this has not run, and `steps` mint their answers from calls nobody has made.
 */
export function checkEncoding(config) {
  const problems = [];
  const base = { ...standardFunctions, core: config.core, self: { baseUrl: selfBaseUrl(config) }, count: 1, seed: 'check', services: statesOf(config) };

  for (const channel of config.channels ?? []) {
    if (!hasDestination(channel)) continue;
    if (channel.adhoc || channel.generator || channel.request.steps.length) continue;
    const where = `channels.${channel.key}`;
    try {
      const values = withInvention(channel, answersFor(channel, {}), 'check', 0, { services: base.services, ids: collectionIds(config) });
      const scope = { ...base, values, i: 0, n: 1, channel: { key: channel.key, name: channel.name } };
      // In order and into the same object, which is how `deliver` builds them: a body reading
      // `{{ customer.firstName }}` encodes here only if the rehearsal holds a customer too.
      for (const entry of channel.derived) scope[entry.name] = render(entry.value, scope);
      const codec = resolveCodec(config, channel.destination, channel.kind);
      encodeValue(codec, render(channel.request.body, scope));
      encodeKey(codec, channel.destination.key ? render(channel.destination.key, scope) : null);
    } catch (e) {
      // Said as what it is — a rehearsal — because the values were invented and the reader has to be
      // able to tell "this body never encodes" from "this body did not encode for the one I made up".
      problems.push({ where, message: `${channel.name} would not encode: ${e.message}`, source: 'a dry run with invented answers' });
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------

export function channelRoutes(config) {
  return [
    {
      method: 'GET',
      pattern: /^\/__admin\/channels$/,
      handler: () =>
        json(200, {
          channels: config().channels.map((channel) => {
            const carries = assetsOf(channel);
            return {
              key: channel.key,
              name: channel.name,
              sub: channel.sub,
              kind: channel.kind,
              adhoc: channel.adhoc,
              generator: channel.generator,
              target: describeTarget(channel),
              fields: channel.fields,
              maxCount: channel.maxCount,
              // Only when there are any: a console building a Files box off this key should get
              // nothing to build for the channels — most of them — that carry no document at all.
              ...(carries.length ? { carries } : {}),
            };
          }),
        }),
    },
    {
      method: 'POST',
      pattern: /^\/__admin\/channels\/([\w-]+)$/,
      handler: ({ params, body, query }) => {
        const live = config();
        const channel = live.channels.find((candidate) => candidate.key === params[0]);
        if (!channel) {
          return text(404, `No channel '${params[0]}'. Configured: ${live.channels.map((one) => one.key).join(', ') || 'none'}`);
        }
        if (!channel.enabled) return text(409, `Channel '${channel.key}' is switched off in the config`);
        if (channel.adhoc) return callCore(live, { body, query });
        return deliver(live, channel, { ...(body ?? {}), ...query });
      },
    },
    { method: 'POST', pattern: /^\/__admin\/call$/, handler: (ctx) => callCore(config(), ctx) },
    { method: 'GET', pattern: /^\/__admin\/call$/, handler: () => corePaths(config()) },
  ];
}
