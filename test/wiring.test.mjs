/**
 * Which channels go around the app, and what that costs the two numbers under the core.
 *
 * The map drew one shape for as long as there was a map: a channel into the core, the core out to a
 * system. It is the right shape for nearly every document and it was never *read* — so a channel
 * aimed at a mocked system's own path, which never touches the app at all, was drawn passing
 * through a core it went nowhere near and counted on both sides of it. A thousand such calls left
 * `1000 IN` and `1000 OUT` under a service that had been handed nothing.
 *
 * What is worth pinning here is not that the rule fires, but the four places it must not: the
 * ordinary channel that names the app, the one that names it through a template, the queue channel
 * whose destination is a topic rather than an address, and the URL nobody can resolve until the
 * delivery is made. Each of those drawn as a bypass would be a wire asserting something false about
 * a document somebody had configured correctly, which is worse than the assumption this replaced.
 */

import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { describe, it } from 'node:test';

import { normalise } from '../lib/config.mjs';
import { bypasses, landingFor, landingOf, originOf, pathOf, resolveUrl } from '../lib/wiring.mjs';

const world = (over = {}) =>
  normalise({
    version: 1,
    server: { port: 8090 },
    core: { key: 'core', name: 'Your service', baseUrl: 'http://app:8080' },
    services: [
      {
        key: 'ledger',
        name: 'Ledger',
        uri: 'http://ledger.internal:8085',
        endpoints: [
          { method: 'GET', path: '/api/accounts/{accountId}' },
          { method: 'POST', path: '/api/payments' },
        ],
      },
    ],
    ...over,
  });

const httpChannel = (url, over = {}) => ({ key: 'ch', name: 'A channel', kind: 'http', request: { method: 'GET', url }, ...over });

describe('an address', () => {
  it('is the same origin however the default port is spelled', () => {
    strictEqual(originOf('http://app/x'), originOf('http://app:80/x'));
    strictEqual(originOf('https://app/x'), originOf('https://app:443/x'));
    strictEqual(originOf('HTTP://App:8080/x'), 'http://app:8080');
  });

  it('is not confused by credentials or by a path that looks like one', () => {
    strictEqual(originOf('http://user:pw@app:8080/x'), 'http://app:8080');
    strictEqual(originOf('/api/accounts/1'), null);
    strictEqual(originOf(''), null);
  });

  it('keeps the path apart from the query, because only the path is matched on', () => {
    strictEqual(pathOf('http://app:8080/api/payments?since=1#top'), '/api/payments');
    strictEqual(pathOf('http://app:8080'), '/');
  });
});

describe('a channel URL', () => {
  it('resolves the one template that names the app, since nearly every channel uses it', () => {
    strictEqual(resolveUrl('{{ core.baseUrl }}/api/intake', 'http://app:8080'), 'http://app:8080/api/intake');
    strictEqual(resolveUrl('{{core.baseUrl}}/api/intake', 'http://app:8080/'), 'http://app:8080/api/intake');
  });

  it('refuses to guess at one only the delivery can resolve', () => {
    strictEqual(resolveUrl('{{ slot.body.uploadUrl }}', 'http://app:8080'), null);
    strictEqual(resolveUrl('', 'http://app:8080'), null);
  });
});

describe('where a delivery lands', () => {
  it('is nowhere worth saying when it is the app, however the URL spells it', () => {
    const config = world();
    strictEqual(landingOf(config, httpChannel('{{ core.baseUrl }}/api/intake')), null);
    strictEqual(landingOf(config, httpChannel('http://app:8080/api/intake')), null);
    // The app's own path may look exactly like a mocked endpoint. What decides is the address.
    strictEqual(landingOf(config, httpChannel('http://app:8080/api/payments', { request: { method: 'POST', url: 'http://app:8080/api/payments' } })), null);
  });

  it('is the system whose endpoint answers it, when the channel is aimed at this server', () => {
    const at = landingOf(world(), httpChannel('http://antipode:8090/api/accounts/994bf35f'));
    strictEqual(at.service, 'ledger');
    strictEqual(at.path, '/api/accounts/994bf35f');
    strictEqual(at.endpoint.path, '/api/accounts/{accountId}');
  });

  it('is the system whose own address it names, gateway path and all', () => {
    const at = landingOf(world(), httpChannel('http://ledger.internal:8085/api/payments', { request: { method: 'POST', url: 'http://ledger.internal:8085/api/payments' } }));
    strictEqual(at.service, 'ledger');
    strictEqual(at.path, '/api/payments');
  });

  it('says so without naming anybody when the address is a stranger', () => {
    const at = landingOf(world(), httpChannel('http://somewhere.else/api/accounts/1'));
    strictEqual(at.service, null);
    strictEqual(at.endpoint, null);
  });

  it('will not claim a stranger just because its path looks like one of ours', () => {
    // The same path, on the same scheme, at an address that is not this server. Matching on the
    // path alone would draw this arriving at Ledger, which it has never been near.
    strictEqual(landingFor(world(), 'GET', 'http://somewhere.else:9000/api/accounts/1').service, null);
    strictEqual(landingFor(world(), 'GET', 'http://somewhere.else:8090/api/accounts/1').service, 'ledger');
  });

  it('knows this server by its port, whatever the caller happens to call the host', () => {
    for (const host of ['localhost', '127.0.0.1', 'host.docker.internal', 'antipode']) {
      strictEqual(landingFor(world(), 'GET', `http://${host}:8090/api/accounts/1`).service, 'ledger', host);
    }
  });

  it('is nothing at all for a queue channel, because a topic is not an address', () => {
    const config = world();
    strictEqual(landingOf(config, { key: 'q', kind: 'kafka', destination: { target: 'some.topic' }, request: {} }), null);
  });

  it('is nothing for a URL that only the delivery will know', () => {
    strictEqual(landingOf(world(), httpChannel('{{ slot.body.uploadUrl }}')), null);
    // The host is the half that has to be literal. Nobody can say where this goes.
    strictEqual(landingOf(world(), httpChannel('http://{{ values.host }}:8090/api/accounts/1')), null);
  });

  it('places a URL whose address is known and whose path is filled in per delivery', () => {
    // The common shape of a channel that drives a mocked system directly: a fixed address, and a
    // segment the form fills in. Where it goes is settled; only which record is not.
    const at = landingOf(world(), httpChannel('http://host.docker.internal:8090/api/accounts/{{ values.account }}'));
    strictEqual(at.service, 'ledger');
    // Quoted back as it was written, never as it was stood in for.
    strictEqual(at.url, 'http://host.docker.internal:8090/api/accounts/{{ values.account }}');
  });

  it('matches a templated segment whatever shape the endpoint declares for it', () => {
    const shaped = (path) => world({ services: [{ key: 'ledger', name: 'Ledger', endpoints: [{ method: 'GET', path }] }] });
    for (const path of ['/api/accounts/{id}', '/api/accounts/{id:uuid}', '/api/accounts/{id:int}', '/api/accounts/{id:word}', '/api/accounts/{rest:*}']) {
      strictEqual(landingOf(shaped(path), httpChannel('http://antipode:8090/api/accounts/{{ values.account }}'))?.service, 'ledger', path);
    }
  });

  it('holds the method against the endpoint, not just the path', () => {
    strictEqual(landingFor(world(), 'GET', 'http://antipode:8090/api/payments').service, null);
    strictEqual(landingFor(world(), 'POST', 'http://antipode:8090/api/payments').service, 'ledger');
  });

  it('ignores an endpoint the designer has not finished writing', () => {
    // The designer edits a live config, and an endpoint added a keystroke ago has a path and no
    // compiled regex — `new RegExp(undefined)` matches every string there is, so one blank endpoint
    // would otherwise have drawn every channel on the map as landing on that system.
    const half = { version: 1, server: { port: 8090 }, core: { key: 'core', name: 'Your service', baseUrl: 'http://app:8080' },
      services: [{ key: 'ledger', name: 'Ledger', endpoints: [{ method: 'GET', path: '/api/', enabled: true }] }] };
    // Not normalised — that is the point: this is the shape the designer is holding mid-edit.
    strictEqual(landingFor(half, 'GET', 'http://antipode:8090/anything/at/all').service, null);
  });

  it('does not offer an endpoint that has been switched off', () => {
    const config = world({
      services: [{ key: 'ledger', name: 'Ledger', endpoints: [{ method: 'POST', path: '/api/payments', enabled: false }] }],
    });
    strictEqual(landingFor(config, 'POST', 'http://antipode:8090/api/payments').service, null);
  });

  it('does not offer a service that has been switched off either', () => {
    // The sibling of the case above, at the altitude above it. `buildServices` in lib/engine.mjs
    // mounts neither a disabled endpoint nor a disabled service, so a path under one can only 404 —
    // and a landing named on it would draw a wire to a card that answers nothing. The two flags used
    // to be read differently for no reason anybody had written down.
    const config = world({
      services: [{ key: 'ledger', name: 'Ledger', enabled: false, endpoints: [{ method: 'POST', path: '/api/payments' }] }],
    });
    strictEqual(landingFor(config, 'POST', 'http://antipode:8090/api/payments').service, null);
  });

  it('does not offer a switched-off service by its own address, which is the other way in', () => {
    // Two loops find a service and only one of them was ever about paths. A `uri` match skips the
    // endpoint table entirely, so a filter applied to the second loop alone would still name a
    // disabled system to anything aimed straight at it.
    const config = world({
      services: [{ key: 'ledger', name: 'Ledger', enabled: false, uri: 'http://ledger.internal:8085', endpoints: [{ method: 'GET', path: '/api/accounts/{accountId}' }] }],
    });
    strictEqual(landingFor(config, 'GET', 'http://ledger.internal:8085/api/accounts/acc-1').service, null);
  });

  it('still says the delivery went around the app, even with nobody left to name', () => {
    // Turning a service off does not put the traffic back through the core. The landing loses its
    // `service`, which is what stops the map drawing a wire — but it is still a landing, so the
    // delivery is still counted as bypassing and the two numbers under the core stay honest.
    const config = world({
      services: [{ key: 'ledger', name: 'Ledger', enabled: false, endpoints: [{ method: 'POST', path: '/api/payments' }] }],
    });
    const landing = landingFor(config, 'POST', 'http://antipode:8090/api/payments');
    strictEqual(landing.service, null);
    strictEqual(landing.endpoint, null);
    strictEqual(landing.path, '/api/payments');
  });
});

describe('the map’s input', () => {
  it('names only the channels with a system to be drawn to', () => {
    const config = world({
      channels: [
        httpChannel('{{ core.baseUrl }}/api/intake', { key: 'into-app' }),
        httpChannel('http://antipode:8090/api/accounts/1', { key: 'past-app' }),
        httpChannel('http://somewhere.else/api/x', { key: 'past-everything' }),
        { key: 'onto-a-topic', kind: 'kafka', destination: { target: 'some.topic' } },
      ],
    });
    deepStrictEqual(bypasses(config), { 'past-app': 'ledger' });
  });

  it('leaves a disabled channel out, since nothing it would do is happening', () => {
    const config = world({ channels: [httpChannel('http://antipode:8090/api/accounts/1', { key: 'off', enabled: false })] });
    deepStrictEqual(bypasses(config), {});
  });
});
