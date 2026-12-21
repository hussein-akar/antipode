/**
 * Who may drive the admin API — see lib/guard.mjs.
 *
 * Delete this and the thing it holds is a website the operator happens to have open being able to
 * replace their world, read the secrets in it, and use the custom call to fetch pages from inside
 * their network: the admin API has no login, so where a request comes from is the only line there
 * is. The other half matters as much. Every test suite, compose health check and `curl` in a README
 * drives `/__admin` with no Origin at all, from hostnames like `antipode` and `host.docker.internal`,
 * and a guard that refused any of them would be a release nobody could upgrade to.
 */

import { deepStrictEqual, match, ok, strictEqual } from 'node:assert/strict';
import { describe, it } from 'node:test';

const { allowedHosts, askedBy, hostnameOf, isLocalName, isOperatorPath, operatorCors, refusal } = await import('../lib/guard.mjs');

const post = (over = {}) => ({ method: 'POST', host: 'localhost:8090', ...over });

describe('the names this machine answers to', () => {
  for (const host of ['localhost:8090', '127.0.0.1:8090', '[::1]:8090', '0.0.0.0', '192.168.1.20:8090', 'antipode:8090', 'host.docker.internal:8090', 'my-mac.local', 'antipode.ci.svc.cluster.local', 'app.localhost:8090', 'LOCALHOST.:8090']) {
    it(`answers on ${host}`, () => strictEqual(refusal({ method: 'GET', host }), null));
  }

  it('refuses a name somebody else can point at this machine, which is what DNS rebinding is', () => {
    const why = refusal({ method: 'GET', host: 'evil.example:8090' });
    match(why, /'evil\.example' is not one of them/);
    // The fix, in the refusal — whoever meets this is usually the operator on a URL nobody planned for.
    match(why, /ANTIPODE_ALLOWED_HOSTS=evil\.example/);
  });

  it('refuses one on the page as well as on the API, so the sentence is what they see rather than a dead console', () => {
    ok(refusal({ method: 'GET', host: 'evil.example' }));
    ok(isOperatorPath('/'));
    ok(isOperatorPath('/designer'));
  });

  it('refuses a rebinding name even when the request it carries is the same-origin kind', () => {
    // The page and the request share an origin after a rebind, so the Origin check alone passes.
    ok(refusal(post({ host: 'evil.example:8090', origin: 'http://evil.example:8090', fetchSite: 'same-origin' })));
  });

  it('does not read past userinfo in a Host, which a parser would take to be localhost', () => {
    strictEqual(hostnameOf('evil.example@localhost'), null);
    ok(refusal({ method: 'GET', host: 'evil.example@localhost' }));
  });

  it('lets a request with no Host through, which is HTTP/1.0 and never a browser', () => {
    strictEqual(refusal({ method: 'POST' }), null);
  });
});

describe('the names the operator adds', () => {
  it('reads ANTIPODE_ALLOWED_HOSTS as a list, trimmed and lowercased', () => {
    deepStrictEqual(allowedHosts(' Dev.Example.com, .app.github.dev ,,'), ['dev.example.com', '.app.github.dev']);
    deepStrictEqual(allowedHosts(undefined), []);
  });

  it('takes an exact name, a dotted suffix for everything under a domain, or a star for anything', () => {
    strictEqual(refusal({ method: 'GET', host: 'dev.example.com' }, ['dev.example.com']), null);
    ok(refusal({ method: 'GET', host: 'other.example.com' }, ['dev.example.com']));
    strictEqual(refusal({ method: 'GET', host: 'fuzzy-8090.app.github.dev' }, ['.app.github.dev']), null);
    strictEqual(refusal({ method: 'GET', host: 'anything.example' }, ['*']), null);
  });

  it('counts them for Origin as well, so the console served on that name can save', () => {
    strictEqual(refusal(post({ host: 'dev.example.com', origin: 'https://dev.example.com' }), ['dev.example.com']), null);
  });
});

describe('a request that changes something', () => {
  it('is refused from a page on another site, whatever its content type', () => {
    // `text/plain` is what got through before: a request the browser sends without a preflight.
    match(refusal(post({ origin: 'https://evil.example', fetchSite: 'cross-site' })), /A page at https:\/\/evil\.example/);
    for (const method of ['PUT', 'DELETE', 'PATCH']) ok(refusal(post({ method, origin: 'https://evil.example' })));
  });

  it('is let through from the console and designer, which send their own origin on every save', () => {
    strictEqual(refusal(post({ origin: 'http://localhost:8090', fetchSite: 'same-origin' })), null);
    strictEqual(refusal(post({ host: '127.0.0.1:8090', origin: 'http://127.0.0.1:8090' })), null);
  });

  it('is let through from a page of the operator’s own on another port', () => {
    strictEqual(refusal(post({ origin: 'http://localhost:3000', fetchSite: 'same-site' })), null);
  });

  it('is let through with no Origin at all: curl, a test suite, the app, a health check', () => {
    strictEqual(refusal(post()), null);
    strictEqual(refusal(post({ host: 'antipode:8090' })), null);
  });

  it('is refused from a page that has no origin to name, a sandboxed frame or a file', () => {
    ok(refusal(post({ origin: 'null' })));
  });

  it('is refused when the browser says it came from another site and gives no Origin', () => {
    ok(refusal(post({ fetchSite: 'cross-site' })));
  });
});

describe('a request that only reads', () => {
  it('is answered from another site, so a link to the designer still opens it', () => {
    strictEqual(refusal({ method: 'GET', host: 'localhost:8090', origin: 'https://github.com', fetchSite: 'cross-site' }), null);
    strictEqual(refusal({ method: 'OPTIONS', host: 'localhost:8090', origin: 'https://evil.example' }), null);
  });

  it('carries no CORS header a foreign page can read it by', () => {
    deepStrictEqual(operatorCors({ origin: 'https://evil.example' }), { Vary: 'Origin' });
    deepStrictEqual(operatorCors({}), { Vary: 'Origin' });
    deepStrictEqual(operatorCors({ origin: 'null' }), { Vary: 'Origin' });
  });

  it('names a page on this machine as the one allowed to read it, and only that page', () => {
    const cors = operatorCors({ origin: 'http://localhost:3000' });
    strictEqual(cors['Access-Control-Allow-Origin'], 'http://localhost:3000');
    strictEqual(cors.Vary, 'Origin');
  });
});

describe('what the guard covers', () => {
  it('is the console, the designer and everything under /__admin', () => {
    for (const path of ['/', '/designer', '/__admin', '/__admin/', '/__admin/config', '/__admin/call']) ok(isOperatorPath(path), path);
  });

  it('is not the mock routes, which a frontend calls cross-origin on purpose, nor the registry', () => {
    for (const path of ['/api/payments', '/designer/x', '/__registry/schemas/ids/1']) strictEqual(isOperatorPath(path), false, path);
  });

  it('reads a Node request the way the router hands it over', () => {
    deepStrictEqual(askedBy({ method: 'post', headers: { host: 'localhost:8090', origin: 'http://x', 'sec-fetch-site': 'cross-site' } }), {
      method: 'POST',
      host: 'localhost:8090',
      origin: 'http://x',
      fetchSite: 'cross-site',
    });
  });

  it('treats a name with no dot as local, because only the victim’s own resolver answers one', () => {
    ok(isLocalName('antipode'));
    strictEqual(isLocalName('evil.example'), false);
    strictEqual(isLocalName(null), false);
  });
});
