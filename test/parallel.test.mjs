/**
 * How wide a run goes, and which of the four things that can say so is listened to.
 *
 * Worth a file of its own because the failure it guards against is silent in both directions. A
 * precedence chain read the wrong way round does not throw: a container started with
 * `ANTIPODE_PARALLEL=100` to ask what a hundred at once does, but quietly held at the eight in the
 * document, reports a clean run at a concurrency nobody tested — and the answer looks like good news.
 * The same is true of the clamp. A `parallel` of 5000 that is honoured is not an error either; it is
 * a run that measures this process's socket table instead of the app.
 *
 * It is `parallelFor` rather than `deliver` under test because every one of these is arithmetic, and
 * proving arithmetic through `deliver` would mean standing up a broker to watch it count.
 */

import { strictEqual } from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parallelFor } from '../lib/channels.mjs';

const channel = (maxCount = 5000) => ({ key: 'orders', maxCount });
const world = (parallel) => ({ server: { port: 8090, requestLogLimit: 1000, ...(parallel === undefined ? {} : { parallel }) } });

describe('what a run gets when nobody has an opinion', () => {
  it('is eight, which is nearly always', () => {
    strictEqual(parallelFor(world(), channel(), {}), 8);
  });

  it('is still eight when there is no config at all — the preview and the CLI both call this', () => {
    strictEqual(parallelFor(undefined, channel(), {}), 8);
    strictEqual(parallelFor({}, channel(), {}), 8);
  });
});

describe('the precedence, most specific first', () => {
  it('lets the document move the default for a whole world', () => {
    strictEqual(parallelFor(world(4), channel(), {}), 4);
  });

  it('lets the call move it for one run, over the document', () => {
    strictEqual(parallelFor(world(4), channel(), { parallel: 100 }), 100);
  });

  it('reads a call that came in as a query string, because half of them do', () => {
    strictEqual(parallelFor(world(4), channel(), { parallel: '32' }), 32);
  });

  it('ignores a call that means nothing rather than treating it as a one', () => {
    strictEqual(parallelFor(world(4), channel(), { parallel: 'wide' }), 4);
    strictEqual(parallelFor(world(4), channel(), { parallel: null }), 4);
  });
});

describe('the ceiling and the floor', () => {
  it('clamps to what the channel says is ever sensible, so a sweep cannot outrun its own maxCount', () => {
    strictEqual(parallelFor(world(), channel(50), { parallel: 5000 }), 50);
  });

  it('floors at one, so a zero is a slow run rather than a hang', () => {
    strictEqual(parallelFor(world(), channel(), { parallel: 0 }), 8);
    strictEqual(parallelFor(world(), channel(), { parallel: -4 }), 1);
    strictEqual(parallelFor(world(0), channel(), {}), 8);
  });

  it('rounds, because a window and a half is not a thing to open', () => {
    strictEqual(parallelFor(world(), channel(), { parallel: 12.6 }), 13);
  });
});

/**
 * The environment is read once, at import, exactly as `ANTIPODE_REQUEST_LOG_LIMIT` is — so proving
 * it takes a second copy of the module rather than a second assignment. The query string is what
 * makes it a second copy; without it the import is the one already cached above, still holding the
 * `null` it read before this block ran.
 */
describe('what the container said', () => {
  it('wins over the document, the way the port does — and loses to the call, which is narrower still', async () => {
    process.env.ANTIPODE_PARALLEL = '64';
    const { parallelFor: withEnvironment } = await import('../lib/channels.mjs?env=set');
    delete process.env.ANTIPODE_PARALLEL;

    strictEqual(withEnvironment(world(4), channel(), {}), 64);
    strictEqual(withEnvironment(world(), channel(), {}), 64);
    strictEqual(withEnvironment(world(4), channel(), { parallel: 100 }), 100);
    strictEqual(withEnvironment(world(4), channel(50), {}), 50);
  });
});
