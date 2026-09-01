/**
 * Where a delivery actually lands, and whether the app is anywhere in the story.
 *
 * The map draws one shape and has always drawn it: a channel goes into the core, the core goes out
 * to a system. That is the shape of the thing this server is for — traffic arrives at the app, the
 * app calls the systems around it, and both halves are worth watching. But it is a shape the map
 * *assumed* rather than read, and a channel is free to be pointed anywhere. Point one at a mocked
 * system's own path and the delivery never touches the app at all: it arrives here, a service's
 * endpoint answers it, and the picture still draws it going through a core it went nowhere near.
 *
 * That is not a cosmetic gap. The core's `IN` and `OUT` are the two numbers on this page that are
 * meant to be past doubting, and a run of a thousand bypassing calls left them reading a thousand
 * each — the map stating as fact the one thing that did not happen.
 *
 * So this module answers the question the map was assuming: **given a URL a channel is about to
 * send to, whose address is that?** Three answers, and they are the whole of it:
 *
 *   - the app's, so the delivery goes in as it always has, and this returns `null`
 *   - a mocked system's, either at that system's own `uri` or at an endpoint this server answers
 *     for it, so the delivery goes *around* the app and lands on that system
 *   - somebody else's, which is still around the app but names nothing the document knows — that
 *     comes back with `service: null`, which is what the designer's validation warns on
 *
 * It imports nothing, for the reason lib/expr.mjs and lib/database.mjs import nothing: the console
 * and the designer both have to draw this and the designer has to draw it on every keystroke, so
 * the browser loads *this file* from `/__admin/wiring.mjs` rather than carrying a second copy of
 * the rule that would agree with this one until the day it did not.
 */

/**
 * The header a channel puts on a delivery that is not going to the app.
 *
 * The document says which channels *would* bypass; only the delivery knows which one did. A URL is
 * a template and a template can resolve differently on every send, so a call that arrives here
 * having gone around the app is a fact about that request and nothing else can carry it — the
 * router sees an ordinary call on a mocked endpoint and has no way to tell it apart from the same
 * call made by the app.
 *
 * So the sender says so, and says who it was. It rides only on deliveries aimed away from the app,
 * which is the one case it means anything, and lib/forward.mjs drops it before the call goes on to
 * a real system: it is a note between two halves of this server, and no business of anybody's out
 * there.
 */
export const FROM_CHANNEL = 'x-antipode-channel';

/**
 * `scheme://host:port`, with the default port written out.
 *
 * Two spellings of one address are the whole risk here — `http://app:80/x` and `http://app/x` are
 * the same origin and a string compare says they are not, which would draw a channel pointed
 * squarely at the app as though it bypassed it. Userinfo is dropped rather than parsed: it is not
 * part of the origin, and a channel URL carrying credentials is a different conversation.
 */
export function originOf(url) {
  const found = /^(https?):\/\/([^/?#]*)/i.exec(String(url ?? '').trim());
  if (!found) return null;
  const scheme = found[1].toLowerCase();
  const authority = found[2].toLowerCase();
  const host = authority.slice(authority.lastIndexOf('@') + 1);
  if (!host) return null;
  const port = host.includes(':') ? '' : scheme === 'http' ? ':80' : ':443';
  return `${scheme}://${host}${port}`;
}

/** The port an address is reached on, with the scheme's default written out — the one part of an
 *  origin that says whether a URL is this server, since the host it is reached by is `localhost`,
 *  `127.0.0.1`, a container name or a LAN address depending only on who is asking. */
/**
 * The address this server answers on, as the document alone can guess it.
 *
 * Every entry point here takes it as an argument and falls back to this, and the fallback is a guess
 * rather than a fact: `ANTIPODE_PORT` overrules `server.port`, so a container started with it is
 * listening somewhere this function cannot see. A caller that *knows* — the sender, which is inside
 * that process — passes the real one. A caller reasoning about the document rather than about a live
 * server (the designer, `validate`) is right to use this: what it is drawing is what the document
 * says, and the designer already warns when the page's own port disagrees with it.
 */
export const selfOf = (config) => `http://localhost:${config?.server?.port ?? 8090}`;

export function portOf(url) {
  const origin = originOf(url);
  return origin ? origin.slice(origin.lastIndexOf(':') + 1) : null;
}

/** Everything after the origin, question mark and all — the part an endpoint's regex is matched on
 *  is the path alone, so the two are handed back separately. */
export function pathOf(url) {
  const said = String(url ?? '').trim();
  const start = said.indexOf('://');
  const rest = start === -1 ? said : said.slice(start + 3);
  const slash = rest.indexOf('/');
  const from = slash === -1 ? '' : rest.slice(slash);
  const cut = from.search(/[?#]/);
  return cut === -1 ? from || '/' : from.slice(0, cut) || '/';
}

/**
 * A channel's URL with `{{ core.baseUrl }}` filled in.
 *
 * That one is not a template like the others: it is how nearly every channel in a real document
 * names the app, and a rule that could not see through it would call every one of them unknowable.
 * Anything else is left standing, for `landingOf` to decide what to do about.
 */
export function fillBase(url, baseUrl, self) {
  const said = String(url ?? '').trim();
  if (!said) return null;
  const at = (name, value) => new RegExp(`\\{\\{\\s*${name}\\s*\\}\\}`, 'g');
  return said
    .replace(at('core\\.baseUrl'), String(baseUrl ?? '').replace(/\/+$/, ''))
    // The other address a channel may name — this server, for a delivery aimed at one of the
    // systems on the right rather than at the app. Filled here for the same reason `core.baseUrl`
    // is: a URL whose *origin* is still a template is one nothing can be asserted about, so the map
    // would draw a `{{ self.baseUrl }}` channel as ordinary and the counters would follow it.
    .replace(at('self\\.baseUrl'), String(self ?? '').replace(/\/+$/, ''));
}

/** The same, and `null` if anything at all is still a template — a URL nobody can resolve until
 *  send time is one nothing here should be asserting about. */
export function resolveUrl(url, baseUrl, self) {
  const filled = fillBase(url, baseUrl, self);
  return !filled || filled.includes('{{') ? null : filled;
}

/**
 * What a templated path segment is matched as, while the document is being read rather than sent.
 *
 * A channel URL of `…/api/accounts/{{ values.account }}` is a bypass and the picture should say so,
 * but which system it lands on is decided by matching a *path* — and there is no path yet. What
 * there is, is the shape of one: a segment whose value changes per delivery.
 *
 * So the segment is stood in for. Two of them, because an endpoint may declare what its parameter
 * looks like — `{ref:int}` and `{id:uuid}` compile to regexes that no single string satisfies both
 * of. Between a uuid and a digit these cover every shape lib/config.mjs offers, and the picture is
 * the only thing riding on it: a delivery is matched on the URL it actually rendered to.
 */
const STANDINS = ['00000000-0000-0000-0000-000000000000', '1'];

/**
 * The endpoint of `service` that would answer `method path`, which is the test the router itself
 * uses — `match` is compiled from the endpoint's path by lib/config.mjs, so the two cannot drift.
 *
 * An endpoint with no `match` is skipped, and that is not defensiveness. The designer holds a
 * config it is *editing*: an endpoint added a keystroke ago has a path and no compiled regex yet,
 * because compiling is what normalisation does at save. `new RegExp(undefined)` is `/(?:)/`, which
 * matches every string there is — so without this, adding one blank endpoint would have drawn every
 * channel on the map as landing on that system. Compiling the path here instead would mean a second
 * copy of `compilePath`, which is the one thing this file is written to avoid; waiting until the
 * document is saved costs an arch that appears a moment later than it might have.
 */
function endpointFor(service, method, path) {
  for (const endpoint of service.endpoints ?? []) {
    if (endpoint.enabled === false) continue;
    if (endpoint.method !== method) continue;
    if (!endpoint.match) continue;
    let re;
    try {
      re = new RegExp(endpoint.match);
    } catch {
      continue;
    }
    if (re.test(path)) return endpoint;
  }
  return null;
}

/**
 * Where `method url` lands, given the document.
 *
 * `null` means the app — either because that is the address, or because the URL could not be
 * resolved and the map should keep saying what it has always said rather than invent a second
 * story. Anything else went around the app, and `service` is who answers it when the document
 * knows and `null` when it does not.
 *
 * The two ways a system can be named are one question asked twice, because the same call has two
 * addresses depending on the mode this server is in. `uri` is where the app used to send it and
 * where proxy mode sends it on; this server's own address is where mock mode answers it. A channel
 * aimed at either is a channel aimed at that system, so both are tried — `uri` first, because a
 * URL that starts with a system's own base names it outright and no path matching is needed to
 * say so.
 */
export function landingFor(config, method, url, self = selfOf(config)) {
  const said = String(url ?? '').trim();
  if (!said) return null;
  const origin = originOf(said);
  if (!origin) return null;
  if (origin === originOf(config?.core?.baseUrl)) return null;

  // Switched-off services are not candidates, for the same reason `endpointFor` skips a switched-off
  // endpoint: `buildServices` in lib/engine.mjs mounts neither, so nothing here answers that path and
  // a landing named on one would be a claim about a call that can only 404. The two flags mean the
  // same thing at two altitudes and are now read the same way.
  const services = (config?.services ?? []).filter((service) => service.enabled !== false);
  const path = pathOf(said);
  const asked = String(method ?? 'GET').toUpperCase();

  // Named outright: the URL begins with a system's own base address. `uri` may carry a gateway path
  // of its own (see lib/forward.mjs), so what is left after it is the path the endpoint sees — the
  // same join a forward makes, read backwards.
  for (const service of services) {
    const base = String(service.uri ?? '').trim().replace(/\/+$/, '');
    if (!base) continue;
    if (said !== base && !said.startsWith(`${base}/`) && !said.startsWith(`${base}?`)) continue;
    const under = pathOf(said).slice(pathOf(base).replace(/^\/$/, '').length) || '/';
    return { url: said, method: asked, path: under, service: service.key, endpoint: endpointFor(service, asked, under) };
  }

  // Named by what answers it: the URL is *this server*, and the path says whose endpoint that is.
  //
  // The port is what decides, not the host. This server is reached at `localhost`, at
  // `127.0.0.1`, at `host.docker.internal`, at a container name and at whatever the LAN calls the
  // machine, and all of them are it — but only on the port it is listening on. Matching on the path
  // alone would be worse than the assumption this replaced: a channel aimed at a real third-party
  // address whose path happened to look like a configured endpoint would be drawn landing on a
  // mock it has never been near.
  if (portOf(said) === portOf(self)) {
    for (const service of services) {
      const endpoint = endpointFor(service, asked, path);
      if (endpoint) return { url: said, method: asked, path, service: service.key, endpoint };
    }
  }

  return { url: said, method: asked, path, service: null, endpoint: null };
}

/**
 * The same question asked of the document rather than of a delivery: where would this channel's
 * traffic land, if it were sent now?
 *
 * Only HTTP channels have an answer. A topic is not an address — a broker takes the message and
 * what reads it is a fact about the world outside this document, so a queue channel keeps the one
 * shape the map can honestly draw for it.
 */
export function landingOf(config, channel, self = selfOf(config)) {
  if (!channel || channel.kind !== 'http' || channel.enabled === false) return null;
  const url = fillBase(channel.request?.url, config?.core?.baseUrl, self);
  if (!url) return null;
  // The *address* has to be literal, and only the address. A URL whose host is a template is one
  // nobody can place until it is sent; a URL whose host is known and whose path carries a per-
  // delivery value is one we already know the important half of — it is not going to the app.
  const origin = originOf(url);
  if (!origin || origin.includes('{{')) return null;
  let landing = null;
  for (const standin of STANDINS) {
    landing = landingFor(config, channel.request?.method, url.replace(/\{\{[^{}]*\}\}/g, standin), self);
    if (landing?.service) break;
  }
  // The URL as written, not as stood in for — the standin is how the path was *matched*, and a
  // warning or a tooltip quoting a made-up uuid back at its author would be a small lie.
  return landing && { ...landing, url };
}

/** Channel key to the system it goes straight to, for every channel that goes around the app and
 *  lands somewhere this document can name. The map's whole input: a channel in here is drawn to
 *  that system instead of to the core, and one that is not is drawn exactly as it always was. */
export function bypasses(config, self = selfOf(config)) {
  const found = {};
  for (const channel of config?.channels ?? []) {
    const at = landingOf(config, channel, self);
    if (at?.service) found[channel.key] = at.service;
  }
  return found;
}
