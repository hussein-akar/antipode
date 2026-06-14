/**
 * **Balances** — the bank ledger. Two capabilities, two callers, one system (and so one data file):
 *
 * - `POST /api/accounts/balances` — available balance per account, read by Hold's
 *   `StockLevelClient` to decide what it can freeze.
 * - `POST /api/payments` — the consignee transfer, written by Payouts' `MovementClient`.
 *
 * Two things here that a canned stub cannot do:
 *
 * **The balance is real.** An account is `{ balance, held }` and reports `balance - held`. Holds
 * (which is what actually places holds on this ledger) adds to `held` and gives it back on release,
 * so freezing 300 of a 1250 account genuinely leaves 950 available on the next read. Under a fixed
 * canned balance, every freeze decision in a local run is computed from the same number forever.
 *
 * **The idempotency key is honoured.** `MovementClient`'s own KDoc flags this as an *assumed,
 * unverified* contract: resending a payout's key must return the original payment, not make a second
 * one. That assumption is what stops a retried payout paying a consignee twice, and locally it is now
 * at least exercised — retry a payout and `payments` still holds exactly one entry, with `attempts`
 * counting the resends.
 */

import { json, nowIso, reference } from '../lib/http.mjs';
import { decimal, toCents, toDecimal } from '../lib/money.mjs';
import { storeFor } from '../lib/store.mjs';

export const name = 'balances';

const store = () => storeFor('balances');

/** The account as Balances knows it, provisioning it from the default balance if this is the first
 *  time we've been asked. Callers outside this module (Accounts, when it invents a customer's
 *  accounts) use this to put the new account on the ledger. */
export function ensureAccount(accountId, openingBalance = null) {
  return store().write((state) => {
    if (!state.accounts[accountId]) {
      if (!state.provisionUnknownAccounts && openingBalance === null) return null;
      state.accounts[accountId] = {
        balance: openingBalance ?? state.defaultBalance,
        held: '0.00',
        currency: state.currency,
      };
    }
    return state.accounts[accountId];
  });
}

export function availableCents(accountId) {
  const account = ensureAccount(accountId);
  if (!account) return 0;
  return Math.max(0, toCents(account.balance) - toCents(account.held));
}

/** Called by Holds when a hold is placed: the funds leave `available` without leaving `balance`. */
export function applyHold(accountId, cents) {
  ensureAccount(accountId);
  store().write((state) => {
    const account = state.accounts[accountId];
    if (account) account.held = toDecimal(toCents(account.held) + cents);
  });
}

/**
 * Money lands on an account: `balance` grows, `held` does not — the new funds are available until
 * something freezes them.
 *
 * Called by the account-operations simulation (`POST /__admin/simulate/deposit`), never by a route:
 * real deposits reach Balances from the outside world, and the only reason this mock needs to model one
 * is that the freeze the feed's message triggers is checked against this balance by Holds. A
 * simulated deposit that published the message without crediting anything would be refused for
 * insufficient funds every time.
 */
export function credit(accountId, cents) {
  ensureAccount(accountId);
  return store().write((state) => {
    const account = state.accounts[accountId];
    if (!account) return null; // provisionUnknownAccounts is off and this one is unknown
    account.balance = toDecimal(toCents(account.balance) + cents);
    return account;
  });
}

/** Called by Holds on release — full or partial. Never drives `held` below zero. */
export function releaseHold(accountId, cents) {
  store().write((state) => {
    const account = state.accounts[accountId];
    if (account) account.held = toDecimal(Math.max(0, toCents(account.held) - cents));
  });
}

export const routes = [
  {
    name: 'balances',
    method: 'POST',
    pattern: /^\/api\/accounts\/balances$/,
    handler: ({ body }) => {
      const accountIds = body?.accountIds ?? [];
      const balances = accountIds
        .map((accountId) => {
          const account = ensureAccount(accountId);
          if (!account) return null; // unknown and provisioning off: the app reads a missing entry as zero
          return {
            accountId,
            available: decimal(toDecimal(Math.max(0, toCents(account.balance) - toCents(account.held)))),
            currency: account.currency,
          };
        })
        .filter(Boolean);
      return json(200, { balances });
    },
  },
  {
    name: 'payments',
    method: 'POST',
    pattern: /^\/api\/payments$/,
    handler: ({ body, idempotencyKey }) => {
      const replayed = idempotencyKey && store().read().paymentsByIdempotencyKey[idempotencyKey];
      if (replayed) {
        store().write((state) => {
          state.payments[replayed].attempts += 1;
        });
        console.log(`[balances] replayed payment ${replayed} for idempotency key ${idempotencyKey} — no second transfer`);
        return json(200, { paymentReference: replayed });
      }

      const paymentReference = reference('BALANCES-PAY');
      store().write((state) => {
        state.payments[paymentReference] = {
          consigneeIban: body?.consigneeIban ?? null,
          amount: toDecimal(toCents(body?.amount ?? 0)),
          currency: body?.currency ?? state.currency,
          idempotencyKey: idempotencyKey ?? null,
          executedAt: nowIso(),
          attempts: 1,
        };
        if (idempotencyKey) state.paymentsByIdempotencyKey[idempotencyKey] = paymentReference;
      });
      return json(200, { paymentReference });
    },
  },
];

/** Admin: put an account back to a known balance without hand-editing the file. */
export const admin = [
  {
    method: 'PUT',
    pattern: /^\/__admin\/balances\/accounts\/([0-9a-fA-F-]{36})$/,
    handler: ({ params, body }) => {
      const [accountId] = params;
      store().write((state) => {
        state.accounts[accountId] = {
          balance: toDecimal(toCents(body?.balance ?? state.defaultBalance)),
          held: toDecimal(toCents(body?.held ?? 0)),
          currency: body?.currency ?? state.currency,
        };
      });
      return json(200, store().read().accounts[accountId]);
    },
  },
];
