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
 */

import { derivedUuid, json } from '../lib/http.mjs';
import { storeFor } from '../lib/store.mjs';
import { ensureAccount } from './balances.mjs';

export const name = 'accounts';

const store = () => storeFor('accounts');

function accountsFor(customerId) {
  const known = store().read().customers[customerId];
  if (known) return known.accounts;
  if (!store().read().provisionUnknownCustomers) return [];

  return store().write((state) => {
    const accounts = state.accountTemplates.map((template, index) => ({
      accountId: derivedUuid(customerId, 'accounts-account', index),
      category: template.category,
      status: template.status,
      ...(template.status === 'CLOSED' ? { closedAt: template.closedAt ?? new Date().toISOString() } : {}),
    }));
    state.customers[customerId] = { provisioned: true, accounts };
    state.accountTemplates.forEach((template, index) => {
      ensureAccount(accounts[index].accountId, template.openingBalance);
    });
    console.log(`[accounts] provisioned ${accounts.length} accounts for new customer ${customerId}`);
    return accounts;
  });
}

export const routes = [
  {
    method: 'GET',
    pattern: /^\/api\/customers\/([0-9a-fA-F-]{36})\/accounts$/,
    handler: ({ params }) => json(200, { accounts: accountsFor(params[0]) }),
  },
];
