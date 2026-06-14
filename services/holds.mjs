/**
 * **Holds** — the freeze/hold service. Hold never places a hold on Balances itself; Holds
 * does that on our behalf and hands back its own reference.
 *
 * This is the mock that earns its keep, because it is the one whose contract the code's hardest
 * design (a tracked decision0, crash-safe staged freeze attempts) is built on top of:
 *
 * **The `Idempotency-Key` header decides everything.** A key we have already seen returns *the
 * original hold reference* and moves no money — no second hold. That is precisely what
 * `AcquireReservationUseCase`'s staged attempt is betting on when the reconciler resumes an attempt whose
 * outcome was never recorded, and against a mock that minted a fresh reference per call (as the old
 * canned mapping did) the bet is untestable: a resumed attempt looked identical to a duplicate
 * freeze, and both looked like success.
 *
 * **Insufficient funds are a real rejection.** The hold is checked against Balances's live available
 * balance, and a hold that does not fit comes back 422 with a plain-text reason — which is the
 * `ReservationRejected` path (`BUSINESS_REJECTION_STATUSES`), where the use case abandons the staged
 * attempt instead of retrying it. Drop an account's balance in `data/balances.json` and the next freeze
 * takes that branch for real.
 *
 * A release is *not* deduplicated, matching the adapter: `releaseHold` mints a fresh key per call
 * because it has no caller-side durability need. Partial releases are supported — `remaining` is
 * what is still held.
 */

import { empty, json, nowIso, reference, text } from '../lib/http.mjs';
import { toCents, toDecimal } from '../lib/money.mjs';
import { storeFor } from '../lib/store.mjs';
import { applyHold, availableCents, releaseHold } from './balances.mjs';

export const name = 'holds';

const store = () => storeFor('holds');

/**
 * Give back `cents` of whatever this account still holds, oldest hold first, and return what that
 * actually reached.
 *
 * The counterpart to [routes]' release endpoint, for the releases nobody calls us about: a
 * `HOLD_RELEASED` on Balances's movement feed reports a release that happened **outside**
 * MyService (a competing hold, an expiry, an operator at the bank), so the app only ever *hears*
 * about it — it never asks us to do it. The money still has to come back on Balances's side, or the
 * mock's world stops adding up: the app's pool would shrink while `held` stayed inflated, and the
 * next freeze would find funds that are not there.
 *
 * A short return means the feed is announcing more than this account holds. That is not corrected
 * here — publishing it anyway is how `IncompleteRelease` (pool untouched, delivery retried, then
 * DLT) gets driven on purpose.
 */
export function releaseAgainstAccount(accountId, cents) {
  const holds = Object.entries(store().read().holds)
    .filter(([, hold]) => hold.accountId === accountId && toCents(hold.remaining) > 0)
    .sort(([, a], [, b]) => String(a.placedAt).localeCompare(String(b.placedAt)));

  let left = cents;
  const released = [];
  for (const [holdReference, hold] of holds) {
    if (left <= 0) break;
    const remaining = toCents(hold.remaining);
    const taken = Math.min(left, remaining);
    releaseHold(accountId, taken);
    store().write((s) => {
      const target = s.holds[holdReference];
      target.remaining = toDecimal(remaining - taken);
      target.status = remaining - taken === 0 ? 'RELEASED' : 'PARTIALLY_RELEASED';
      target.releasedAt = nowIso();
    });
    released.push({ holdReference, amount: toDecimal(taken) });
    left -= taken;
  }
  return { released: cents - left, holds: released };
}

export const routes = [
  {
    name: 'hold',
    method: 'POST',
    pattern: /^\/api\/holds$/,
    handler: ({ body, idempotencyKey }) => {
      const state = store().read();

      const replayed = idempotencyKey && state.holdsByIdempotencyKey[idempotencyKey];
      if (replayed) {
        store().write((s) => {
          s.holds[replayed].attempts += 1;
        });
        console.log(`[holds] replayed hold ${replayed} for idempotency key ${idempotencyKey} — no second hold`);
        return json(200, { holdReference: replayed });
      }

      const accountId = body?.accountId;
      const amountCents = toCents(body?.amount ?? 0);
      const currency = body?.currency ?? 'EUR';
      if (!accountId) return text(400, 'accountId is required');

      const available = availableCents(accountId);
      if (state.rejectWhenInsufficientFunds && amountCents > available) {
        // 422 is in the adapter's BUSINESS_REJECTION_STATUSES: Holds's verdict on this freeze,
        // not an operational failure — the caller abandons the attempt rather than retrying it.
        const reason =
          `Insufficient funds on account ${accountId}: ` +
          `requested ${toDecimal(amountCents)} ${currency}, available ${toDecimal(available)} ${currency}`;
        console.log(`[holds] rejecting hold — ${reason}`);
        return text(422, reason);
      }

      const holdReference = reference('HOLDS-HOLD');
      applyHold(accountId, amountCents);
      store().write((s) => {
        s.holds[holdReference] = {
          accountId,
          amount: toDecimal(amountCents),
          remaining: toDecimal(amountCents),
          currency,
          status: 'ACTIVE',
          idempotencyKey: idempotencyKey ?? null,
          placedAt: nowIso(),
          attempts: 1,
        };
        if (idempotencyKey) s.holdsByIdempotencyKey[idempotencyKey] = holdReference;
      });
      return json(200, { holdReference });
    },
  },
  {
    name: 'release',
    method: 'POST',
    pattern: /^\/api\/holds\/([^/]+)\/release$/,
    handler: ({ params, body }) => {
      const holdReference = decodeURIComponent(params[0]);
      const hold = store().read().holds[holdReference];
      if (!hold) return text(404, `Unknown hold ${holdReference}`);

      const remaining = toCents(hold.remaining);
      const requested = body?.amount === undefined ? remaining : toCents(body.amount);
      const released = Math.min(requested, remaining);

      releaseHold(hold.accountId, released);
      store().write((s) => {
        const target = s.holds[holdReference];
        target.remaining = toDecimal(remaining - released);
        target.status = remaining - released === 0 ? 'RELEASED' : 'PARTIALLY_RELEASED';
        target.releasedAt = nowIso();
      });
      return empty(204);
    },
  },
];
