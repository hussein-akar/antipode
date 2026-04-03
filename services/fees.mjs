/**
 * **Fees** — bank fee charging (the design notes/70-fees.md), the one external system here whose
 * answer does not come back in the response.
 *
 * `POST /api/fees` is fire-and-forget: a 202 means *queued*, and the real outcome arrives later on a
 * RabbitMQ feed that `BillingNotificationListener` consumes. So this mock does both halves —
 * it accepts the request, remembers the fee, and then (after `autoChargeAfterMs`, or when you say so)
 * publishes the `CHARGED` notification back to the app. The fee context's `PENDING → REQUESTED →
 * CHARGED` lifecycle can be watched all the way through locally, which no request/response stub
 * could show you. Set `autoChargeAfterMs` to `null` to take the wheel and drive it by hand.
 *
 * The idempotency key is the fee's own, persisted on the aggregate and resent unchanged across
 * scheduler ticks (a tracked decision8), so a resend is recognised and never becomes a second charge — `attempts`
 * counts them.
 *
 * `refund` publishes the other notification the listener understands, for the repeal path.
 * Notifications for anything we were never asked to charge are the `type != SURCHARGE_FEE` case
 * the listener must ignore — `POST /__admin/fees/noise` sends one, to prove it does.
 */

import { empty, json, nowIso, reference, text } from '../lib/http.mjs';
import { publishToQueue } from '../lib/amqp.mjs';
import { toCents, toDecimal } from '../lib/money.mjs';
import { storeFor } from '../lib/store.mjs';

export const name = 'fees';

const store = () => storeFor('fees');
const timers = new Map();

export const routes = [
  {
    method: 'POST',
    pattern: /^\/api\/fees$/,
    handler: ({ body, idempotencyKey }) => {
      const state = store().read();
      const feeReference = body?.reference;
      if (!feeReference) return text(400, 'reference is required');

      const known = state.fees[feeReference];
      if (known) {
        store().write((s) => {
          s.fees[feeReference].attempts += 1;
        });
        console.log(`[fees] fee ${feeReference} already queued (attempt ${known.attempts + 1}) — not charging twice`);
        return empty(202);
      }

      store().write((s) => {
        s.fees[feeReference] = {
          reference: feeReference,
          customerId: body?.customerId ?? null,
          orderId: body?.orderId ?? null,
          amount: toDecimal(toCents(body?.amount ?? 0)),
          currency: body?.currency ?? 'EUR',
          idempotencyKey: idempotencyKey ?? null,
          status: 'REQUESTED',
          requestedAt: nowIso(),
          attempts: 1,
        };
      });
      armAutoCharge(feeReference);
      return empty(202);
    },
  },
];

export const admin = [
  {
    method: 'POST',
    pattern: /^\/__admin\/fees\/fees\/([^/]+)\/charge$/,
    handler: async ({ params }) => json(200, await charge(decodeURIComponent(params[0]))),
  },
  {
    method: 'POST',
    pattern: /^\/__admin\/fees\/fees\/([^/]+)\/refund$/,
    handler: async ({ params, body }) => json(200, await refund(decodeURIComponent(params[0]), body)),
  },
  {
    method: 'POST',
    pattern: /^\/__admin\/fees\/noise$/,
    handler: async () =>
      json(200, await notify({ type: 'ACCOUNT_MAINTENANCE_FEE', event: 'CHARGED', reference: reference('OTHER') })),
  },
];

async function charge(feeReference) {
  const fee = store().read().fees[feeReference];
  if (!fee) return { error: `Unknown fee ${feeReference}` };
  if (fee.status === 'CHARGED') return { skipped: `fee ${feeReference} is already CHARGED`, fee };

  const feesReference = reference('GRAV-FEE');
  store().write((s) => {
    s.fees[feeReference].status = 'CHARGED';
    s.fees[feeReference].feesReference = feesReference;
    s.fees[feeReference].chargedAt = nowIso();
  });
  const delivery = await notify({
    type: 'SURCHARGE_FEE',
    event: 'CHARGED',
    reference: feeReference,
    feesReference,
  });
  return { fee: store().read().fees[feeReference], delivery };
}

async function refund(feeReference, body) {
  const fee = store().read().fees[feeReference];
  if (!fee) return { error: `Unknown fee ${feeReference}` };

  const amount = toDecimal(toCents(body?.amount ?? fee.amount));
  const currency = body?.currency ?? fee.currency;
  store().write((s) => {
    s.fees[feeReference].status = 'REFUNDED';
    s.fees[feeReference].refundedAmount = amount;
    s.fees[feeReference].refundedAt = nowIso();
  });
  const delivery = await notify({ type: 'SURCHARGE_FEE', event: 'REFUNDED', reference: feeReference, amount, currency });
  return { fee: store().read().fees[feeReference], delivery };
}

function notify(message) {
  return publishToQueue(store().read().notificationQueue, message);
}

function armAutoCharge(feeReference) {
  const delay = store().read().autoChargeAfterMs;
  if (delay === null || delay === undefined) return;
  clearTimeout(timers.get(feeReference));
  timers.set(
    feeReference,
    setTimeout(() => {
      timers.delete(feeReference);
      charge(feeReference).catch((e) => console.error(`[fees] auto-charge of ${feeReference} failed: ${e.message}`));
    }, delay).unref(),
  );
}

/** Re-arm on boot: a fee left REQUESTED by a restart would otherwise wait forever for a timer that
 *  died with the previous process, and the app would keep retrying a charge that never confirms. */
export function armPendingNotifications() {
  const fees = Object.values(store().read().fees).filter((fee) => fee.status === 'REQUESTED');
  fees.forEach((fee) => armAutoCharge(fee.reference));
  if (fees.length > 0) console.log(`[fees] re-armed auto-charge for ${fees.length} fee(s) still REQUESTED`);
}
