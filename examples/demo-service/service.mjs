/**
 * A service in the middle, for the tour.
 *
 * Antipode plays the systems around your service and the channels that call it. It does not play
 * your service: the card in the middle is the one thing on the map that is real, and with nothing
 * standing there a delivery has nowhere to go and no call ever comes out. This is that something —
 * the smallest service that answers what the two presets send and makes the calls a real one would
 * make, against Antipode, by URL, exactly as yours will.
 *
 * It is ordinary code rather than config, and it is deliberately not part of Antipode. A service
 * that is really a mock demonstrates a shape no real service has; this one has the shape yours has,
 * which is the whole point of the picture. Copy it, change the routes, and it is a first draft.
 *
 * Two presets, three routes:
 *
 *     Reference world   POST /api/orders            six calls out: a lookup, accounts, restrictions,
 *                                                   stock, a hold on it, a surcharge queued
 *                       POST /api/dispatch          pays the consignee, then lets the hold go
 *     Starter shop      POST /api/webhooks/orders   finds the customer, reserves the stock, takes
 *                                                   the payment
 *
 * plus an upload slot for the reference world's agent upload, and a 202 for any other `/api` path,
 * which is what an intake nobody has written yet says. No dependencies — node and this file:
 *
 *     node examples/demo-service/service.mjs
 *
 * `ANTIPODE_URL` is where Antipode is, `http://localhost:8090` unless told otherwise, and
 * `SERVICE_PORT` moves this off 8080. See README.md beside it.
 */

import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';

const PORT = Number(process.env.SERVICE_PORT) || 8080;
const ANTIPODE = (process.env.ANTIPODE_URL || 'http://localhost:8090').replace(/\/+$/, '');

/** Two decimals, whatever came in — a template renders `"12.5"`, a hand-written curl sends `12.5`. */
const money = (value) => (Number(value) || 0).toFixed(2);

/**
 * A system said no, or could not be reached. Carried up as it was said, status and sentence, because
 * `422 Insufficient stock on account …` from Reservations is the answer the caller wants and a 500
 * that has lost it is not. A service that does not catch a downstream rejection behaves this way,
 * and for a demonstration that is the right default: the refusal shows on the card that refused.
 */
class Refused extends Error {
  constructor(status, body, contentType = 'text/plain') {
    super(`${status}: ${body}`);
    this.status = status;
    this.body = body;
    this.contentType = contentType;
  }
}

/** One call on one of the systems, at Antipode. Anything from 400 up ends the flow right here. */
async function call(method, path, { body, headers = {} } = {}) {
  const url = `${ANTIPODE}${path}`;
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    throw new Refused(502, `could not reach ${method} ${url}: ${e.cause?.code ?? e.message}`);
  }
  const text = await response.text();
  if (response.status >= 400) throw new Refused(response.status, text, (response.headers.get('content-type') ?? 'text/plain').split(';')[0]);
  try {
    return JSON.parse(text);
  } catch {
    return text; // a 204 has no body, and that is allowed
  }
}

// ---------------------------------------------------------------------------------------------
// The reference world
// ---------------------------------------------------------------------------------------------

/** An order: find the buyer, see what they hold, hold what the order needs, queue the surcharge. */
async function order(body, key) {
  const customer = body.customer ?? {};
  const match = await call('POST', '/api/customers/search', {
    body: { lastName: customer.lastName, firstName: customer.firstName, dateOfBirth: customer.dateOfBirth, legalEntity: body.legalEntity },
  });
  const customerId = match.matches?.[0]?.customerId;
  if (!customerId) throw new Refused(404, `No customer ${[customer.firstName, customer.lastName].filter(Boolean).join(' ')} in ${body.legalEntity ?? 'the directory'}`);

  const accounts = await call('GET', `/api/customers/${customerId}/accounts`);
  const screening = await call('GET', `/api/customers/${customerId}/restrictions`);
  const levels = await call('POST', '/api/stock/levels', {
    body: { accountIds: (accounts.accounts ?? []).filter((account) => account.status === 'ACTIVE').map((account) => account.accountId) },
  });

  // The first account that can cover it, or the first account at all — and let Reservations be the
  // one to say the order does not fit, because it is the system that knows.
  const stock = levels.stock ?? [];
  const account = stock.find((level) => Number(level.available) >= Number(body.amount)) ?? stock[0];
  const hold = await call('POST', '/api/reservations', {
    headers: { 'idempotency-key': key ?? `${body.externalReference}:hold` },
    body: { accountId: account?.accountId ?? null, amount: money(body.amount), currency: account?.currency ?? 'EUR' },
  });
  await call('POST', '/api/surcharges', {
    body: { reference: hold.reservationReference, customerId, orderId: body.externalReference, amount: money(body.amount), currency: 'EUR', restrictions: screening.restrictions ?? [] },
  });

  return [201, {
    orderId: body.externalReference,
    customerId,
    reservationReference: hold.reservationReference,
    amount: money(body.amount),
    currency: 'EUR',
    restrictions: screening.restrictions ?? [],
    status: 'RESERVED',
    billing: 'queued',
  }];
}

/** A dispatch: pay the consignee, then let the hold go. */
async function dispatch(body, key) {
  const payment = await call('POST', '/api/movements', {
    headers: { 'idempotency-key': key ?? `${body.reservationReference}:dispatch` },
    body: { consigneeIban: body.consigneeIban, amount: money(body.amount), currency: 'EUR' },
  });
  await call('POST', `/api/reservations/${body.reservationReference}/release`, { body: { amount: money(body.amount) } });
  return [200, {
    reservationReference: body.reservationReference,
    paymentReference: payment.paymentReference,
    amount: money(body.amount),
    currency: 'EUR',
    status: 'DISPATCHED',
  }];
}

// ---------------------------------------------------------------------------------------------
// The starter shop
// ---------------------------------------------------------------------------------------------

/** An order placed with a partner: find the customer, reserve the item, take the payment. */
async function placed(body, key) {
  const customer = body.customer ?? {};
  const found = await call('POST', '/api/customers/search', { body: { firstName: customer.firstName, lastName: customer.lastName } });
  const customerId = found.matches?.[0]?.customerId;
  if (!customerId) throw new Refused(404, JSON.stringify({ error: `No customer named ${[customer.firstName, customer.lastName].filter(Boolean).join(' ')}` }), 'application/json');

  const known = await call('GET', `/api/customers/${customerId}`);
  const stock = await call('POST', `/api/stock/${encodeURIComponent(body.sku ?? '')}/reserve`, { body: { quantity: body.quantity } });
  const payment = await call('POST', '/api/payments', {
    headers: { 'idempotency-key': key ?? body.eventId },
    body: { accountId: body.accountId, amount: money(body.amount), currency: body.currency },
  });

  return [201, {
    orderId: body.orderId,
    customerId,
    tier: known.tier,
    reservation: stock.reservation,
    paymentReference: payment.paymentReference,
    balance: money(payment.balance),
    status: 'CONFIRMED',
    amount: money(body.amount),
  }];
}

// ---------------------------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------------------------

const routes = [
  { method: 'POST', path: '/api/orders', handle: order },
  { method: 'POST', path: '/api/dispatch', handle: dispatch },
  { method: 'POST', path: '/api/webhooks/orders', handle: placed },
];

/** What was already answered under an `Idempotency-Key`, so a retry is a retry rather than a second
 *  order. Only successes: a flow that stopped at a refusal is one the caller is right to try again. */
const answered = new Map();

const send = (res, status, body, contentType = 'application/json') => {
  res.writeHead(status, { 'content-type': contentType, 'x-answered-by': `demo-service:${PORT}` });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

const server = createServer((req, res) => {
  const started = Date.now();
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', async () => {
    const raw = Buffer.concat(chunks);
    const path = new URL(req.url, `http://localhost:${PORT}`).pathname;
    const done = (status, body, contentType) => {
      send(res, status, body, contentType);
      console.log(`[demo] ${req.method} ${path} -> ${status} · ${Date.now() - started}ms`);
    };

    const route = routes.find((candidate) => candidate.method === req.method && candidate.path === path);
    if (route) {
      let body;
      try {
        body = raw.length ? JSON.parse(raw) : {};
      } catch {
        return done(400, { error: 'body is not JSON' });
      }
      const key = req.headers['idempotency-key'];
      const seen = key && answered.get(`${path} ${key}`);
      if (seen) return done(200, { ...seen, replayed: true });
      try {
        const [status, answer] = await route.handle(body, key);
        if (key) answered.set(`${path} ${key}`, answer);
        return done(status, answer);
      } catch (e) {
        if (e instanceof Refused) return done(e.status, e.body, e.contentType);
        return done(500, { error: e.message });
      }
    }

    // The agent upload's slot: a URL to PUT the scan at, and the key to register it under. The host
    // is whatever the caller dialled, so a container that reached this at `host.docker.internal`
    // is handed an address it can reach again.
    if (req.method === 'POST' && path === '/api/files/upload-url') {
      const storageKey = `scan-${randomUUID()}`;
      return done(201, { uploadUrl: `http://${req.headers.host}/api/files/${storageKey}`, storageKey, expiresInSeconds: 900 });
    }
    if (req.method === 'PUT' && path.startsWith('/api/files/')) {
      return done(200, { storageKey: path.slice('/api/files/'.length), bytes: raw.length });
    }

    // Everything else a channel delivers here — scans, notices, reorder levels — is accepted, and
    // nothing else happens. That is what an intake that has not been written yet says.
    if (path.startsWith('/api/')) return done(202, { accepted: true, note: `${req.method} ${path} is accepted by the demo service and nothing else happens. Give it a route in examples/demo-service/service.mjs to make it do something.` });
    return done(404, { error: 'no route', method: req.method, path });
  });
});

server.listen(PORT, () => {
  console.log(`the demo service is on http://localhost:${PORT}, calling Antipode at ${ANTIPODE}`);
  console.log(`  POST /api/orders            Reference world · one order in, six calls out`);
  console.log(`  POST /api/dispatch          Reference world · pays the consignee, lets the hold go`);
  console.log(`  POST /api/webhooks/orders   Starter shop · finds the customer, reserves the stock, takes the payment`);
  console.log(`  anything else under /api    accepted with a 202, and nothing else happens`);
});
