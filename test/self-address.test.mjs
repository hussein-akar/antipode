/**
 * `self.baseUrl` — this server's own address, for the channel that is aimed at itself.
 *
 * Most channels name the app and always have: a channel *is* something calling your service, so
 * `{{ core.baseUrl }}` is the address it wants. The other kind is a delivery pointed at one of the
 * systems on the right, to drive that system with no app in front of it — and until this existed,
 * every one of those had to write an address out in full. That is the one line in a document that
 * cannot be right in more than one place at a time: `localhost:8090` on a laptop is wrong inside the
 * image, and `host.docker.internal:8090` is wrong back on the laptop.
 *
 * Two things are worth pinning and only one of them is obvious. That the name resolves is the
 * obvious one. That it resolves to **the port actually bound** is the one that would rot quietly:
 * `ANTIPODE_PORT` overrules `server.port`, so reading the document would send a self-call to a port
 * nothing is listening on — the exact failure this name exists to remove — and it would only show up
 * on a container started with the variable set, which is most of them.
 */

import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { selfBaseUrl, setBoundPort } from '../lib/http.mjs';
import { normalise } from '../lib/config.mjs';
import { deliver } from '../lib/channels.mjs';
import { bypasses, landingFor } from '../lib/wiring.mjs';

// Module state, so every test puts it back rather than leaving the next one to guess.
afterEach(() => setBoundPort(null));

const world = (port, url) =>
  normalise({
    version: 1,
    server: { port },
    core: { key: 'core', name: 'Your service', baseUrl: 'http://app:8080' },
    services: [{ key: 'ledger', name: 'Ledger', endpoints: [{ method: 'GET', path: '/api/accounts/{accountId}' }] }],
    channels: [{ key: 'poke', name: 'Poke the ledger', kind: 'http', request: { method: 'GET', url } }],
  });

describe('which port it names', () => {
  it('is the one actually bound, not the one the document asked for', () => {
    // The case that matters: `ANTIPODE_PORT=8099` against a config that says 8090. Reading the
    // document here would dial a port nothing is listening on.
    setBoundPort(8099);
    strictEqual(selfBaseUrl({ server: { port: 8090 } }), 'http://localhost:8099');
  });

  it('falls back to the document before anything has bound', () => {
    // A pack loaded standalone, a test, the moment before `listen` answers. The document's own
    // answer is the best available and it is what this used to have to guess at.
    strictEqual(selfBaseUrl({ server: { port: 8090 } }), 'http://localhost:8090');
  });

  it('still answers a port when handed nothing at all', () => {
    // `Number(undefined)` is NaN and NaN is neither null nor undefined, so a `??` chain sails past
    // the default and yields `http://localhost:NaN`. A pack that calls this without a config gets
    // the built-in port instead, which is the only honest guess available.
    strictEqual(selfBaseUrl(), 'http://localhost:8090');
    strictEqual(selfBaseUrl({}), 'http://localhost:8090');
    strictEqual(selfBaseUrl({ server: {} }), 'http://localhost:8090');
  });

  it('follows a rebind, because a port can move under a running server', () => {
    setBoundPort(8090);
    strictEqual(selfBaseUrl(), 'http://localhost:8090');
    setBoundPort(8099);
    strictEqual(selfBaseUrl(), 'http://localhost:8099');
  });

  it('is loopback, whatever the outside calls this host', () => {
    // Not `host.docker.internal`, not a compose alias, not the published port. The only caller is
    // this process making a request of itself, and loopback is that address from inside a container
    // exactly as it is on a laptop — the outside address would leave and come back in.
    setBoundPort(8090);
    ok(selfBaseUrl().startsWith('http://localhost:'));
  });
});

describe('the port the map judges it on', () => {
  // `landingFor` only reads the endpoint table when the URL is on *this server's* port — otherwise a
  // third-party address whose path happened to look like a configured endpoint would be drawn
  // landing on a mock it has never been near. Which port that is has to be the bound one, or the
  // guard and `self.baseUrl` disagree the moment ANTIPODE_PORT is set, and a delivery that plainly
  // bypassed loses its marker.
  const cfg = () => world(8090, '{{ self.baseUrl }}/api/accounts/acc-1');

  it('recognises this server on the port it actually bound', () => {
    const at = landingFor(cfg(), 'GET', 'http://localhost:8097/api/accounts/acc-1', 'http://localhost:8097');
    strictEqual(at.service, 'ledger');
  });

  it('does not recognise it on the port the document merely asked for', () => {
    // Same URL, but told this server is on 8090 — so :8097 is somebody else, and claiming it would
    // be the misdrawing the guard exists to stop.
    const at = landingFor(cfg(), 'GET', 'http://localhost:8097/api/accounts/acc-1', 'http://localhost:8090');
    strictEqual(at.service, null);
  });

  it('draws a self.baseUrl channel as a bypass, whichever port it is on', () => {
    // The fill and the guard read the same argument, so they cannot disagree about which server
    // `self.baseUrl` meant — this holds for any value passed.
    for (const self of ['http://localhost:8090', 'http://localhost:8097', 'http://localhost:9999']) {
      deepStrictEqual(bypasses(cfg(), self), { poke: 'ledger' }, self);
    }
  });

  it('still draws a channel aimed at the app as no bypass at all', () => {
    deepStrictEqual(bypasses(world(8090, '{{ core.baseUrl }}/api/intake'), 'http://localhost:8090'), {});
  });
});

describe('what a channel does with it', () => {
  async function urlSent(config) {
    const real = globalThis.fetch;
    const sent = [];
    globalThis.fetch = async (url) => {
      sent.push(String(url));
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    };
    try {
      await deliver(config, config.channels[0], { count: 1 });
      return sent[0];
    } finally {
      globalThis.fetch = real;
    }
  }

  it('renders to the bound address, so the channel follows the port', async () => {
    setBoundPort(8097);
    const url = await urlSent(world(8090, '{{ self.baseUrl }}/api/accounts/acc-1'));
    strictEqual(url, 'http://localhost:8097/api/accounts/acc-1');
  });

  it('leaves core.baseUrl meaning the app, which is what nearly every channel wants', async () => {
    setBoundPort(8097);
    const url = await urlSent(world(8090, '{{ core.baseUrl }}/api/intake'));
    strictEqual(url, 'http://app:8080/api/intake');
  });
});
