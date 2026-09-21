/**
 * What a channel works out for itself, as opposed to what it asks.
 *
 * Delete this and the distinction goes back to being unenforced, which is where it was: `values`
 * was the only per-delivery namespace a template could read, so every value a delivery *drew* —
 * which customer out of the hundred in a collection this document is about — had to be reached by
 * putting a box on the form and trusting nobody to type in it. A `json` field labelled "matched
 * customer" is a question nobody can answer, and six templates each carrying their own copy of the
 * ternary that picks between three of them is the maintenance bill that follows.
 *
 * Four things are pinned here, and each of them is a way the feature could be present and useless.
 * A derived value has to be *in scope under its own name*, or the templates cannot read it. It has
 * to see the ones above it, or a chain is three copies again. It must not land in `values`, or the
 * form has grown a box nobody asked for by another route. And a name that shadows a function or the
 * run's own is refused at save time, because `sum` taken away from every template on the channel
 * fails silently, once, in a document that has already gone out.
 *
 * `fetch` is stubbed: what is asserted is the document this module composes, and the wire is not
 * part of the question.
 */

import { deepStrictEqual, match, ok, strictEqual } from 'node:assert/strict';
import { describe, it } from 'node:test';

import { normalise, validate } from '../lib/config.mjs';
import { deliver } from '../lib/channels.mjs';

const world = (channel) =>
  normalise({
    version: 1,
    server: { port: 8090 },
    core: { key: 'core', name: 'Your service', baseUrl: 'http://app:8080' },
    services: [],
    channels: [{ key: 'intake', name: 'Intake', kind: 'http', request: { method: 'POST', url: '{{ core.baseUrl }}/api/intake' }, ...channel }],
  });

/** Send `count` deliveries and hand back both what left and what the run said about itself. */
async function sending(channel, options = {}) {
  const config = world(channel);
  const real = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push(init?.body === undefined || init?.body === null ? null : JSON.parse(init.body));
    return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const answer = await deliver(config, config.channels[0], { count: 1, ...options });
    return { sent, run: answer.body, status: answer.status };
  } finally {
    globalThis.fetch = real;
  }
}

const problemsOf = (channel) => validate(world(channel));

describe('a value a delivery works out for itself', () => {
  it('is in scope for the body under its own name, with no values. in front', async () => {
    const { sent } = await sending({
      fields: [{ name: 'who', type: 'text', default: 'Anna' }],
      derived: [{ name: 'customer', value: { firstName: '{{ values.who }}', filed: true } }],
      request: { method: 'POST', url: '{{ core.baseUrl }}/api/intake', body: { name: '{{ customer.firstName }}', filed: '{{ customer.filed }}' } },
    });
    deepStrictEqual(sent[0], { name: 'Anna', filed: true });
  });

  it('is rendered in a scope holding the ones above it, so a chain is read downwards', async () => {
    const { sent } = await sending({
      fields: [{ name: 'amount', type: 'text', default: '10' }],
      derived: [
        { name: 'net', value: '{{ number(values.amount) }}' },
        { name: 'gross', value: '{{ net * 2 }}' },
        { name: 'label', value: 'net {{ net }} of {{ gross }}' },
      ],
      request: { method: 'POST', url: '{{ core.baseUrl }}/api/intake', body: { gross: '{{ gross }}', label: '{{ label }}' } },
    });
    deepStrictEqual(sent[0], { gross: 20, label: 'net 10 of 20' });
  });

  it('does not land in values, because nobody answered it', async () => {
    const { run } = await sending({
      fields: [{ name: 'who', type: 'text', default: 'Anna' }],
      derived: [{ name: 'customer', value: '{{ upper(values.who) }}' }],
      request: { method: 'POST', url: '{{ core.baseUrl }}/api/intake', body: { name: '{{ customer }}' } },
    });
    strictEqual(run.values.customer, undefined, 'a derived value is not an answer to the form');
    strictEqual(run.values.who, 'Anna');
    // And it is reported anyway: a value nobody can see is the fault this is meant to avoid.
    strictEqual(run.derived.customer, 'ANNA');
  });

  it('is worked out per delivery, like the answers it reads', async () => {
    const { sent } = await sending(
      {
        derived: [{ name: 'reference', value: 'AZ-{{ n }}' }],
        request: { method: 'POST', url: '{{ core.baseUrl }}/api/intake', body: { ref: '{{ reference }}' } },
      },
      { count: 3 },
    );
    deepStrictEqual(sent.map((one) => one.ref).sort(), ['AZ-1', 'AZ-2', 'AZ-3']);
  });

  it('comes back the same from the same seed, which is what makes a run repeatable', async () => {
    const channel = {
      fields: [{ name: 'choice', type: 'select', options: ['A', 'B', 'C'], invent: { as: 'oneOf', args: { of: 'A,B,C' } } }],
      derived: [{ name: 'chosen', value: '{{ lower(values.choice) }}' }],
      request: { method: 'POST', url: '{{ core.baseUrl }}/api/intake', body: { chosen: '{{ chosen }}' } },
    };
    const first = await sending(channel, { count: 4, seed: 'repeatable' });
    const again = await sending(channel, { count: 4, seed: 'repeatable' });
    deepStrictEqual(first.sent, again.sent);
    ok(['a', 'b', 'c'].includes(first.sent[0].chosen));
  });
});

describe('a derived value that will not render', () => {
  it('ends that delivery and leaves the rest of the run alone', async () => {
    const { sent, run } = await sending(
      {
        derived: [{ name: 'customer', value: '{{ i == 1 ? nosuch() : "fine" }}' }],
        request: { method: 'POST', url: '{{ core.baseUrl }}/api/intake', body: { who: '{{ customer }}' } },
      },
      { count: 3 },
    );
    strictEqual(sent.length, 2, 'the two that rendered still went');
    strictEqual(run.delivered, 2);
    strictEqual(run.failed, 1);
    const failed = run.results.find((result) => !result.ok);
    match(failed.error, /derived value 'customer' would not render/);
  });

  it('is the dry run’s answer about that delivery, not a 500', async () => {
    const { run, status } = await sending(
      {
        derived: [{ name: 'customer', value: '{{ i == 1 ? nosuch() : "fine" }}' }],
        request: { method: 'POST', url: '{{ core.baseUrl }}/api/intake', body: { who: '{{ customer }}' } },
      },
      { count: 2, dryRun: true },
    );
    strictEqual(status, 200);
    deepStrictEqual(run.problems.map((problem) => problem.index), [1]);
    strictEqual(run.derived.customer, 'fine', 'the first delivery still worked one out');
    deepStrictEqual(run.payloads[0], { who: 'fine' });
  });
});

describe('a name a derived value may not take', () => {
  it('refuses one that shadows a function every template can call', () => {
    const { ok: fine, errors } = problemsOf({ derived: [{ name: 'sum', value: '{{ 1 }}' }] });
    strictEqual(fine, false);
    match(errors[0].message, /cannot be called 'sum'/);
    match(errors[0].message, /`sum\(\)` is a function/);
  });

  it('refuses one the run already holds', () => {
    const { ok: fine, errors } = problemsOf({ derived: [{ name: 'seed', value: '{{ 1 }}' }] });
    strictEqual(fine, false);
    match(errors[0].message, /already in scope on every delivery/);
  });

  it('refuses the name of a step, which would replace it halfway through the delivery', () => {
    const { ok: fine, errors } = problemsOf({
      derived: [{ name: 'slot', value: '{{ 1 }}' }],
      request: { method: 'POST', url: '{{ core.baseUrl }}/api/intake', steps: [{ as: 'slot', method: 'POST', url: '{{ core.baseUrl }}/api/files' }] },
    });
    strictEqual(fine, false);
    ok(errors.some((error) => /has the name of a step/.test(error.message)));
  });

  it('refuses two of them called the same thing', () => {
    const { ok: fine, errors } = problemsOf({ derived: [{ name: 'customer', value: '{{ 1 }}' }, { name: 'customer', value: '{{ 2 }}' }] });
    strictEqual(fine, false);
    ok(errors.some((error) => /are called 'customer'/.test(error.message)));
  });

  it('warns about one with no template at all, since it is null wherever it is read', () => {
    const { ok: fine, warnings } = problemsOf({ derived: [{ name: 'customer', value: '' }] });
    strictEqual(fine, true, 'a config that runs');
    ok(warnings.some((warning) => /has no template/.test(warning.message)));
  });
});

describe('the form, judged with derived values in the picture', () => {
  it('counts a derived value as a reader of the field it reads', () => {
    const { warnings } = problemsOf({
      fields: [{ name: 'match', type: 'text' }],
      derived: [{ name: 'customer', value: '{{ values.match == "NONE" ? "stranger" : "known" }}' }],
      request: { method: 'POST', url: '{{ core.baseUrl }}/api/intake', body: { who: '{{ customer }}' } },
    });
    ok(!warnings.some((warning) => /nothing reads it/.test(warning.message)), 'moving the branch into a derived value must not orphan the field feeding it');
  });

  it('still says so when nothing reads the field at all', () => {
    const { warnings } = problemsOf({
      fields: [{ name: 'match', type: 'text' }],
      derived: [{ name: 'customer', value: '{{ "known" }}' }],
      request: { method: 'POST', url: '{{ core.baseUrl }}/api/intake', body: { who: '{{ customer }}' } },
    });
    ok(warnings.some((warning) => /Field 'match'/.test(warning.message) && /nothing reads it/.test(warning.message)));
  });
});
