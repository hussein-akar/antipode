/**
 * Who may drive the operator's half of this server: the admin API, and the console and designer that
 * are its front ends.
 *
 * `/__admin` rewrites the world, reads it back, and makes calls on this server's behalf — the custom
 * call fetches whatever path it is handed from whatever Base URL the config names, and the config is
 * one PUT away. It has no login, on purpose: it is a tool on a laptop, in a compose file, in a CI job,
 * and a password on it would be one more thing every test suite carries. But it used to answer every
 * website the laptop's browser had open, as well. A page anywhere could POST to `localhost:8090` — a
 * `text/plain` body is a request the browser sends without asking first, and this server parses any
 * body as JSON — and every answer said `Access-Control-Allow-Origin: *`, so the page could read it
 * too: the world, any secret a transport was given, and through the custom call, any page this
 * machine can reach.
 *
 * What tells the operator from a website is not who they are but where the request comes from, and a
 * browser says so on every request it makes:
 *
 * - **The Host header names this machine.** Without this, the check below is a formality: DNS
 *   rebinding serves a page from `evil.example`, then points `evil.example` at 127.0.0.1, and from
 *   then on the page's requests to "its own" origin land here, same-origin, carrying `Host:
 *   evil.example`. An attacker can make a name resolve to this machine; they cannot make this machine
 *   one of the names below.
 * - **A request that changes something, sent by a browser, comes from a page on this machine.** A
 *   browser puts `Origin` on every request that is not a GET or a HEAD, its own pages' included. A
 *   script, a test suite, `curl`, the app's own HTTP client and the Docker health check put none, and
 *   none of them is what this is about, so a request without one is let through.
 *
 * Reads are not refused across sites — a link to the designer in somebody's README is a cross-site
 * GET, and nothing a GET does here changes anything — but their answers stop carrying a CORS header
 * that lets a foreign page read them.
 *
 * Left alone on purpose: the mock routes, which a frontend in the browser calls cross-origin as the
 * whole point of mocking its backend, and the schema registry, which a serializer speaks.
 */

import { isIP } from 'node:net';

/** The methods a browser sends with no `Origin`, and that change nothing on any route here. */
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Names that can only mean somewhere the operator already is.
 *
 * `.localhost` is loopback by RFC 6761, `.internal` is reserved for private use (Docker's
 * `host.docker.internal` lives there), and `.local` is multicast DNS, answered by the LAN and nobody
 * else — which covers Kubernetes' `svc.cluster.local` as well. None of them is a name an attacker can
 * register.
 */
const LOCAL_SUFFIXES = ['.localhost', '.internal', '.local'];

/**
 * The operator's paths. `/` and `/designer` are the two pages: refusing their API while serving the
 * page would leave somebody on an unlisted hostname looking at a console whose every button fails,
 * rather than at a sentence saying why. `startsWith('/__admin')` because that is how the router
 * claims the prefix, and nothing it routes there may sit outside this.
 */
export const isOperatorPath = (pathname) => pathname === '/' || pathname === '/designer' || pathname.startsWith('/__admin');

/** What a request says about where it came from, off a Node request. */
export const askedBy = (req) => ({
  method: String(req.method ?? 'GET').toUpperCase(),
  host: req.headers?.host,
  origin: req.headers?.origin,
  fetchSite: req.headers?.['sec-fetch-site'],
});

/**
 * `ANTIPODE_ALLOWED_HOSTS`, as a list: the hostnames somebody reaches this server by that are not
 * this machine's by the rules below — a Codespaces URL, a dev box on the company's domain. Exact
 * names, or `.example.com` for every name under it, or `*` for any.
 */
export function allowedHosts(value = process.env.ANTIPODE_ALLOWED_HOSTS) {
  return String(value ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase().replace(/\.$/, ''))
    .filter(Boolean);
}

/**
 * The hostname out of a Host header (`localhost:8090`, `[::1]:8090`) or an Origin
 * (`http://localhost:3000`), lowercased, without brackets or a trailing dot. `null` when there is
 * none to be had: an `Origin: null` from a sandboxed frame or a file, or a Host with userinfo or a
 * path in it, which no browser sends and which `URL` would otherwise read *past* — `evil@localhost`
 * is `localhost` to a parser.
 */
export function hostnameOf(value, { origin = false } = {}) {
  if (typeof value !== 'string' || !value) return null;
  if (!origin && /[/@?#\s\\]/.test(value)) return null;
  try {
    const url = new URL(origin ? value : `http://${value}`);
    if (!url.hostname) return null;
    return url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Whether a hostname is this machine's, or one the operator listed.
 *
 * An IP address is: a page served from one is served from that machine, and DNS plays no part in
 * reaching it, so there is nothing to rebind. A name with no dot in it is: `localhost`, `antipode` in
 * a compose file, a CI service alias, a machine's own name — a name an outsider would need the
 * victim's own resolver to answer.
 */
export function isLocalName(hostname, extra = []) {
  if (!hostname) return false;
  if (extra.includes('*')) return true;
  if (isIP(hostname)) return true;
  if (!hostname.includes('.')) return true;
  if (LOCAL_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) return true;
  return extra.some((entry) => (entry.startsWith('.') ? hostname.endsWith(entry) : hostname === entry));
}

/**
 * Why this request may not drive the operator's half, or `null` if it may.
 *
 * Said as the sentence the 403 carries, because whoever meets it is usually the operator on a
 * hostname nobody anticipated, and the answer should be the fix rather than a status code.
 */
export function refusal({ method, host, origin, fetchSite }, extra = []) {
  // No Host at all is HTTP/1.0 from a script. A browser always sends one, so rebinding cannot hide here.
  if (host !== undefined && !isLocalName(hostnameOf(host), extra)) {
    const name = hostnameOf(host) ?? String(host);
    return (
      `Antipode's console, designer and admin API answer only on this machine's own names, and '${name}' is not one of them.\n` +
      `If this is how you reach Antipode, start it with ANTIPODE_ALLOWED_HOSTS=${name}.`
    );
  }
  if (SAFE.has(String(method).toUpperCase())) return null;
  if (origin !== undefined) {
    if (isLocalName(hostnameOf(origin, { origin: true }), extra)) return null;
    return (
      `A page at ${origin} asked to change Antipode, and only a page served from this machine may: its own console and designer, or your app's.\n` +
      `A script or a test suite sends no Origin header and is not affected.`
    );
  }
  // A browser request that changes something and carries no Origin is rare, but when the browser says
  // outright that it came from another site, that is the answer.
  if (fetchSite === 'cross-site') return 'A request from another site asked to change Antipode, and only a page served from this machine may.';
  return null;
}

/**
 * The CORS headers for an operator route's answer: the asking page's own origin when it is on this
 * machine — the console of an Antipode on another port, a tool of the operator's on localhost:3000 —
 * and none at all otherwise, which is what stops a foreign page reading the answer. `Vary`, because
 * the header now depends on who asked, and a cache that kept one page's answer for another's would
 * undo the point.
 */
export function operatorCors({ origin }, extra = []) {
  if (origin === undefined || !isLocalName(hostnameOf(origin, { origin: true }), extra)) return { Vary: 'Origin' };
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    Vary: 'Origin',
  };
}
