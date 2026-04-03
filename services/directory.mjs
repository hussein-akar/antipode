/**
 * **Directory** — customer search, called by Intake's `CustomerDirectoryClient` to turn the name on a
 * claim document into a customer id.
 *
 * The matching is the adapter's own rule, run for real against the roster in `data/directory.json`:
 * last name + date of birth, or the last name + city + zip fallback when the document carries no DOB
 * (a tracked decision); a supplied first name narrows further. The verdict collapses the way the port does — none ⇒
 * `NoMatch`, one ⇒ `Match`, several ⇒ `MultipleMatches` — so all three branches (auto-register,
 * no-match review, multi-match review) are reachable from data instead of from magic names hardcoded
 * in a stub mapping.
 *
 * The seeded roster is deliberately the same four people as `StubCustomerDirectory.SEED`, so the
 * in-process stub and this server answer identically and switching between them proves nothing
 * changed but the transport. Anna and Bernd Schmidt still share a last name and DOB — search without
 * a first name to land on `MULTIPLE_MATCHES`.
 *
 * **`mode: "auto-register"`** (the default) keeps an unknown person from being a dead end: they are
 * added to the roster with a derived, stable id and returned as a match, so any name you invent
 * while clicking through Swagger flows all the way to a claim — and the *same* name resolves to
 * the *same* customer next time, which is what makes a second document about that person behave like
 * a second document about that person. Set `"mode": "strict"` for the honest version where an unknown
 * name is a `NoMatch` and goes to manual review. `neverMatchLastNames` forces a `NoMatch` regardless
 * of mode, so there is always a way to drive that branch on purpose.
 */

import { derivedUuid, json } from '../lib/http.mjs';
import { storeFor } from '../lib/store.mjs';

export const name = 'directory';

const store = () => storeFor('directory');

const sameText = (a, b) => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();

/** The rule `CustomerDirectoryClient.toRequest` encodes, applied from this side. */
function matches(customer, criteria) {
  if (!sameText(customer.lastName, criteria.lastName)) return false;
  if (criteria.firstName?.trim() && !sameText(customer.firstName, criteria.firstName)) return false;
  if (criteria.dateOfBirth) return customer.dateOfBirth === criteria.dateOfBirth;
  return sameText(customer.city, criteria.city) && sameText(customer.zipCode, criteria.zipCode);
}

export const routes = [
  {
    method: 'POST',
    pattern: /^\/api\/customers\/search$/,
    handler: ({ body }) => {
      const criteria = body ?? {};
      const state = store().read();

      const forcedNoMatch = state.neverMatchLastNames.some((lastName) => sameText(lastName, criteria.lastName));
      const found = forcedNoMatch ? [] : state.customers.filter((customer) => matches(customer, criteria));

      if (found.length === 0 && !forcedNoMatch && state.mode === 'auto-register' && criteria.lastName) {
        const registered = {
          customerId: derivedUuid(
            'directory',
            criteria.lastName,
            criteria.firstName ?? '',
            criteria.dateOfBirth ?? '',
            criteria.city ?? '',
            criteria.zipCode ?? '',
          ),
          firstName: criteria.firstName ?? null,
          lastName: criteria.lastName,
          dateOfBirth: criteria.dateOfBirth ?? null,
          city: criteria.city ?? null,
          zipCode: criteria.zipCode ?? null,
          autoRegistered: true,
        };
        store().write((s) => s.customers.push(registered));
        console.log(`[directory] auto-registered ${registered.firstName ?? ''} ${registered.lastName} as ${registered.customerId}`);
        return json(200, { matches: [{ customerId: registered.customerId }] });
      }

      return json(200, { matches: found.map(({ customerId }) => ({ customerId })) });
    },
  },
];
