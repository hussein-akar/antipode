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
 * The seed is **empty on purpose** — a reset leaves a world with nobody in it, and you build the cast
 * you want (the console, or `POST /__admin/customers`). The in-process `StubCustomerDirectory.SEED` keeps
 * its own fixed five for tests; nothing here has to agree with it.
 *
 * **Every entry carries a `legalEntity`**, because the app will not link a customer booked outside the
 * case's own market: automatic matching sends `legalEntity` and filters the answer on it again, so a
 * German customer is no candidate at all for a French claim, and an entry with no entity is a
 * candidate for nobody. `POST /__admin/customers` writes it here as well as into Accounts — one
 * customer, one entity, whichever system you ask. To watch the rule bite, point a `partner-feed`
 * document at a German customer: `NO_MATCH`, and the eligibility decision escalates for an agent.
 *
 * **`mode: "strict"`** (the default, Round 21): an unknown name is a genuine `NoMatch`, same as the
 * real bank's customer search would give you — it never invents a person. That dead end is no longer
 * a trap: the agent-facing `search` (`CustomerDirectoryClient.search`, looser than this endpoint's
 * match rule) lets an agent look the real person up and pass their id straight into submit, without
 * this mock ever having to guess. Set `"mode": "auto-register"` back for the old convenience —
 * unknown names get added to the roster with a derived, stable id and returned as a match, so any
 * name invented while clicking through Swagger flows all the way to a claim on its own — useful
 * for driving the happy path fast, but it means NoMatch/MultipleMatches can no longer be exercised by
 * just inventing a name. `neverMatchLastNames` forces a `NoMatch` regardless of mode either way.
 */

import { derivedUuid, json } from '../lib/http.mjs';
import { storeFor } from '../lib/store.mjs';

export const name = 'directory';

const store = () => storeFor('directory');

const sameText = (a, b) => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();

/**
 * The rule `CustomerDirectoryClient.toRequest` encodes, applied from this side — plus one more
 * fallback `toRequest` never actually sends today: neither DOB nor city/zip (Round 21's agent
 * search, called with only a last name to browse). `findCustomer`'s two real shapes are unaffected;
 * this only widens what an all-empty-except-name query matches instead of always returning nothing.
 */
/**
 * Every supplied field narrows **independently**; an absent one simply doesn't constrain.
 *
 * It used to short-circuit on `dateOfBirth` and treat city+zip as a single pair, which mirrored the
 * caller's *exact-match* rule (a tracked decision) rather than what a search service does. That made a lone
 * `city=Berlin` match nobody even when correct — so widening an agent's search by clearing one
 * address field narrowed it to zero instead (reported from the FE, 2026-07-11). Strictness belongs to
 * the caller, in which fields it chooses to send (`CustomerDirectoryClient.toMatchRequest`), not
 * here. This now mirrors `StubCustomerDirectory.matchesSearch` exactly, which had it right.
 */
function matches(customer, criteria) {
  if (!sameText(customer.lastName, criteria.lastName)) return false;
  if (criteria.firstName?.trim() && !sameText(customer.firstName, criteria.firstName)) return false;
  if (criteria.dateOfBirth && customer.dateOfBirth !== criteria.dateOfBirth) return false;
  if (criteria.city?.trim() && !sameText(customer.city, criteria.city)) return false;
  if (criteria.zipCode?.trim() && !sameText(customer.zipCode, criteria.zipCode)) return false;
  // Narrows like every other field — supplied by the automatic match (the case's own market), left
  // off by the agent-facing search, which is meant to show people automation would have skipped.
  if (criteria.legalEntity?.trim() && !sameText(customer.legalEntity, criteria.legalEntity)) return false;
  return true;
}

/**
 * Everyone this criteria set resolves to, under the rule above — `neverMatchLastNames` included.
 *
 * Exported so simulate.mjs can answer "who does this document actually name" *after* overrides have
 * been merged, using this rule rather than a second copy of it. Auto-registration is deliberately
 * left out: that is a side effect of a real search, and asking who a document points at should not
 * create the answer.
 */
export function findMatches(criteria) {
  const state = store().read();
  if (state.neverMatchLastNames.some((lastName) => sameText(lastName, criteria.lastName))) return [];
  return state.customers.filter((customer) => matches(customer, criteria)).map(toMatch);
}

/**
 * The entity this customer is booked in, or null if the roster has never heard of them.
 *
 * Exported for Accounts's auto-provisioning: a customer the roster already places in one market must
 * not be invented into another one when their accounts get made up, or the app would match them from
 * a French document and then read a German customer's accounts.
 */
export function legalEntityOf(customerId) {
  return store().read().customers.find((customer) => customer.customerId === customerId)?.legalEntity ?? null;
}

/** Round 21: matches carry display fields now, not just the id — `CustomerDirectoryClient.search`
 *  needs them to show an agent more than a bare UUID to pick between. */
function toMatch(customer) {
  const { customerId, firstName, lastName, dateOfBirth, city, zipCode, legalEntity } = customer;
  return { customerId, firstName, lastName, dateOfBirth, city, zipCode, legalEntity: legalEntity ?? null };
}

export const routes = [
  {
    name: 'search',
    method: 'POST',
    pattern: /^\/api\/customers\/search$/,
    handler: ({ body }) => {
      const criteria = body ?? {};
      const state = store().read();

      const forcedNoMatch = state.neverMatchLastNames.some((lastName) => sameText(lastName, criteria.lastName));
      const found = forcedNoMatch ? [] : state.customers.filter((customer) => matches(customer, criteria));

      if (found.length === 0 && !forcedNoMatch && state.mode === 'auto-register' && criteria.lastName) {
        const registered = {
          // The entity is part of the identity, not decoration: since the match query carries it, the
          // same name asked for in two markets is two different people and must not derive one id.
          customerId: derivedUuid(
            'directory',
            criteria.lastName,
            criteria.firstName ?? '',
            criteria.dateOfBirth ?? '',
            criteria.city ?? '',
            criteria.zipCode ?? '',
            criteria.legalEntity ?? '',
          ),
          firstName: criteria.firstName ?? null,
          lastName: criteria.lastName,
          dateOfBirth: criteria.dateOfBirth ?? null,
          city: criteria.city ?? null,
          zipCode: criteria.zipCode ?? null,
          // The market the asking case is filed in — which is exactly the entity an invented customer
          // has to be in for this mode to keep its promise that any name reaches a claim. GERMANY
          // only when nobody said (the agent-facing search, which sends no entity).
          legalEntity: criteria.legalEntity ?? 'GERMANY',
          autoRegistered: true,
        };
        store().write((s) => s.customers.push(registered));
        console.log(`[directory] auto-registered ${registered.firstName ?? ''} ${registered.lastName} as ${registered.customerId}`);
        return json(200, { matches: [toMatch(registered)] });
      }

      return json(200, { matches: found.map(toMatch) });
    },
  },
];
