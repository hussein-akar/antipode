/**
 * **Accounts** — the account master. One endpoint, two independent callers (a tracked decision1: same external
 * system, two contexts, two ports): Claims' `AccountClient` reads only `status` for
 * the eligibility decision, Hold's `AccountsAccountsClient` also reads `category` for the §7
 * draining order.
 *
 * A customer we have never seen gets a set of accounts **invented from `accountTemplates` and then
 * written down**, with ids derived from the customer id so they are identical on every later call
 * (see `derivedUuid`). That is the difference that makes a local run worth anything: the old canned
 * mapping handed the same two hardcoded accounts to every customer in existence, so no two customers
 * could ever behave differently, and nothing you did to an account survived to the next request.
 * Now `data/accounts.json` grows a real roster as you use the app, and every account in it is
 * yours to edit — flip one to `CLOSED` or `BLOCKED` and watch `AccountsBalancesAccountFunds` drop it
 * from the draining order.
 *
 * Each invented account is registered with Balances at its template's opening balance, so the two
 * systems agree about which accounts exist.
 *
 * Every customer also carries a **`legalEntity`** — same value domain as `Market` (`GERMANY`,
 * `FRANCE`, `ITALY`, `SPAIN`): the customer's own booking entity at the bank, which decides which
 * T&Cs apply to them and, since the app started filtering candidates by market, which cases can be
 * linked to them at all.
 *
 * For an invented customer it comes from **Directory's roster if they are in it**, and only otherwise
 * from the derivation below (stable across calls, out of `legalEntities`, so it stays edit-in-place
 * like everything else here). That order matters: the app resolves a customer through Directory and
 * then reads their accounts here, so a customer placed in France by one system and Germany by the
 * other is a world the app can match in and then fail to act in.
 */

import { derivedUuid, json } from '../lib/http.mjs';
import { storeFor } from '../lib/store.mjs';
import { legalEntityOf } from './directory.mjs';
import { ensureAccount } from './balances.mjs';

export const name = 'accounts';

const store = () => storeFor('accounts');

function legalEntityFor(customerId, legalEntities) {
  const known = legalEntityOf(customerId);
  if (known) return known;
  const digest = derivedUuid(customerId, 'accounts-legal-entity').replace(/-/g, '');
  const index = parseInt(digest.slice(0, 8), 16) % legalEntities.length;
  return legalEntities[index];
}

/**
 * This customer's `{ legalEntity, accounts }`, inventing and writing them down the first time.
 *
 * Exported because the account-operations simulation resolves a deposit's account through exactly
 * this call (`POST /__admin/simulate/deposit`): a deposit has to land on an account the app will
 * also see when it reads the draining order, and provisioning it here rather than inventing an id
 * locally is what guarantees that.
 */
export function customerFor(customerId) {
  const state = store().read();
  const known = state.customers[customerId];
  if (known) {
    return {
      legalEntity: known.legalEntity ?? legalEntityFor(customerId, state.legalEntities),
      accounts: known.accounts,
    };
  }
  if (!state.provisionUnknownCustomers) return { legalEntity: null, accounts: [] };

  return store().write((state) => {
    const accounts = state.accountTemplates.map((template, index) => ({
      accountId: derivedUuid(customerId, 'accounts-account', index),
      category: template.category,
      status: template.status,
      ...(template.status === 'CLOSED' ? { closedAt: template.closedAt ?? new Date().toISOString() } : {}),
    }));
    const legalEntity = legalEntityFor(customerId, state.legalEntities);
    state.customers[customerId] = { legalEntity, provisioned: true, accounts };
    state.accountTemplates.forEach((template, index) => {
      ensureAccount(accounts[index].accountId, template.openingBalance);
    });
    console.log(
      `[accounts] provisioned ${accounts.length} accounts for new customer ${customerId} (legalEntity=${legalEntity})`,
    );
    return { legalEntity, accounts };
  });
}

export const routes = [
  {
    name: 'accounts',
    method: 'GET',
    pattern: /^\/api\/customers\/([0-9a-fA-F-]{36})\/accounts$/,
    handler: ({ params }) => json(200, customerFor(params[0])),
  },
];
