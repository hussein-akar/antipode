/**
 * A real system, for proving that proxy mode reaches one.
 *
 * Every other example in this repository is a *config* — a world Antipode holds. This is the
 * opposite and it is here for one reason: `server.mode: "proxy"` is a claim about somebody else's
 * process, and the only honest way to demonstrate it is to have somebody else's process. So this is
 * the thing on the other side of the switch, and nothing about it knows Antipode exists.
 *
 * Deliberately stateful, and that is the whole of why it is not four lines. A pass-through that only
 * ever forwards a `GET` proves that bytes move. What it does not prove is that the *world* on the
 * other side is real — that a payment sent through Antipode moved a balance somewhere else, that
 * sending it twice under one key moved it once, and that Antipode's own `data/ledger.json` sat
 * untouched through all of it. Those need a system that remembers, so this remembers.
 *
 * Two accounts, an idempotency table, and no dependencies — node and this file:
 *
 *     node examples/proxy-demo/ledger.mjs
 *
 * See README.md beside it for the world to point at it, and for what to look at once you have.
 */

import { createServer } from 'node:http';

const PORT = Number(process.env.LEDGER_PORT) || 8085;

/** Balances in major units. Restarting is the reset — there is no store, on purpose: what is worth
 *  keeping about this process is that it is *not* Antipode, and a file on disk would only invite
 *  somebody to look for the world here instead of there. */
const accounts = { 'acc-1': 500.0, 'acc-2': 250.0 };

/** What was already answered under a key, so a retry is a retry rather than a second payment. This
 *  is the one behaviour worth having in a demo system: it is the question every idempotent write
 *  exists to answer, and it cannot be observed at all against a stub that forgets. */
const answered = new Map();

let payments = 0;

const money = (value) => value.toFixed(2);

/** Every answer says `REAL`, which is the entire trick of this file: put it behind Antipode in mock
 *  mode and the same call comes back saying `MOCK`. One field, and the two worlds are never
 *  mistaken for each other on a terminal. */
const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json', 'x-answered-by': `real-ledger:${PORT}` });
  res.end(JSON.stringify({ ...body, source: 'REAL' }));
};

const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    const path = new URL(req.url, `http://localhost:${PORT}`).pathname;
    let body = {};
    if (raw.length) {
      try {
        body = JSON.parse(raw);
      } catch {
        return send(res, 400, { error: 'body is not JSON' });
      }
    }

    const account = /^\/api\/accounts\/([\w-]+)$/.exec(path);
    if (req.method === 'GET' && account) {
      const id = account[1];
      if (!(id in accounts)) return send(res, 404, { error: 'no such account', accountId: id });
      return send(res, 200, { accountId: id, balance: money(accounts[id]) });
    }

    if (req.method === 'POST' && path === '/api/payments') {
      // Before anything else, because the point of a key is that the *second* call does no work.
      const key = req.headers['idempotency-key'];
      if (key && answered.has(key)) return send(res, 200, { ...answered.get(key), replayed: true });

      const { accountId } = body;
      // Over the wire an amount is as likely to be `"15.01"` as `15.01` — a JSON template renders a
      // string, a hand-written curl sends a number. A real service takes both and refuses what is
      // neither, rather than dying on the first shape it did not expect.
      const amount = Number(body.amount);
      if (!Number.isFinite(amount) || amount <= 0) return send(res, 400, { error: 'amount must be a positive number', got: body.amount ?? null });
      if (!(accountId in accounts)) return send(res, 404, { error: 'no such account', accountId: accountId ?? null });
      if (accounts[accountId] < amount) return send(res, 409, { error: 'insufficient funds', balance: money(accounts[accountId]) });

      accounts[accountId] -= amount;
      const answer = { paymentId: `pay-${(payments += 1)}`, accountId, charged: money(amount), balance: money(accounts[accountId]) };
      if (key) answered.set(key, answer);
      return send(res, 201, answer);
    }

    return send(res, 404, { error: 'no route', method: req.method, path });
  });
});

server.listen(PORT, () => {
  console.log(`the real ledger is on http://localhost:${PORT}`);
  console.log(`  GET  /api/accounts/{id}   acc-1 and acc-2 exist; anything else is a 404`);
  console.log(`  POST /api/payments        {"accountId":"acc-1","amount":"30.00"} · honours Idempotency-Key`);
});
