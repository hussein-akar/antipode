/**
 * Overwrites the committed `seed/` files with a random cast — ten customers, random ids, random
 * balances.
 *
 * **Opt-in, and no longer wired into the container's start command.** It used to run on every boot,
 * which meant the world was a different set of people with different ids after every restart, while
 * the app's database still held cases pointing at the old ones. The seed is now a small fixed cast
 * you can rely on, and customers are added deliberately (`POST /__admin/customers`).
 *
 * Run it when you specifically want a random population to look at — and note that it writes to
 * tracked files, so `git status` will show it.
 */

import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const root = dirname(fileURLToPath(import.meta.url));
const seedDir = join(root, 'seed');

const firstNames = ["Erika", "Bernd", "Lukas", "Julia", "Felix", "Laura", "Max", "Sarah"];
const lastNames = ["Mustermann", "Schmidt", "Muller", "Weber", "Meyer", "Wagner", "Becker", "Hoffmann"];
const cities = ["Berlin", "Hamburg", "Munich", "Cologne", "Frankfurt", "Stuttgart"];
const zips = ["14193", "20095", "80331", "50667", "60311", "70173"];
// Same value domain as com.project.myservice.shared.Market — the customer's own booking entity
// at the bank (decides which T&Cs apply to them), not the market a given claim is filed under.
const legalEntities = ["GERMANY", "FRANCE", "ITALY", "SPAIN"];

const numCustomers = 10;
const customerIds = Array.from({ length: numCustomers }, () => randomUUID());

const directory = {
  // Round 21: strict by default — an unrecognized name is a real NoMatch, same as the real bank's
  // customer search. Use the agent-facing search (see mocks/README.md) to resolve it, or flip this
  // back to "auto-register" for the old any-name-works convenience.
  mode: "strict",
  neverMatchLastNames: ["Nomatch"],
  customers: customerIds.map((id) => ({
    customerId: id,
    firstName: firstNames[Math.floor(Math.random() * firstNames.length)],
    lastName: lastNames[Math.floor(Math.random() * lastNames.length)],
    dateOfBirth: `${1970 + Math.floor(Math.random() * 30)}-0${1 + Math.floor(Math.random() * 9)}-1${Math.floor(Math.random() * 9)}`,
    city: cities[Math.floor(Math.random() * cities.length)],
    zipCode: zips[Math.floor(Math.random() * zips.length)]
  }))
};

const accounts = {
  provisionUnknownCustomers: true,
  legalEntities,
  accountTemplates: [
    { category: "MAIN", status: "ACTIVE", openingBalance: "1250.00" },
    { category: "SUB_WITH_IBAN", status: "ACTIVE", openingBalance: "300.00" },
    { category: "SAVINGS", status: "ACTIVE", openingBalance: "8400.00" },
    { category: "JOINT", status: "ACTIVE", openingBalance: "2000.00" }
  ],
  customers: {
    "00000000-0000-0000-0000-000000000000": {
      comment: "The no-accounts customer: eligibility hard-rejects (no open account).",
      legalEntity: "GERMANY",
      accounts: []
    }
  }
};

const balances = {
  currency: "EUR",
  defaultBalance: "1000.00",
  provisionUnknownAccounts: true,
  accounts: {},
  payments: {},
  paymentsByIdempotencyKey: {}
};

for (const cid of customerIds) {
  const numAccounts = Math.floor(Math.random() * 4) + 1;
  const accounts = [];
  for (let i = 0; i < numAccounts; i++) {
    const aid = randomUUID();
    let bal;
    // Preset with 2k, 4k, 10k, etc. randomly
    const randBal = Math.random();
    if (randBal < 0.33) bal = (Math.random() * 2000 + 100).toFixed(2);
    else if (randBal < 0.66) bal = (Math.random() * 4000 + 2000).toFixed(2);
    else bal = (Math.random() * 10000 + 5000).toFixed(2);
    
    let cat = "MAIN";
    if (i > 0) {
      cat = Math.random() > 0.5 ? "SAVINGS" : "SPACES";
    }
    accounts.push({ accountId: aid, category: cat, status: "ACTIVE" });
    balances.accounts[aid] = { balance: bal, held: "0.00", currency: "EUR" };
  }
  const legalEntity = legalEntities[Math.floor(Math.random() * legalEntities.length)];
  accounts.customers[cid] = { legalEntity, accounts };
}

writeFileSync(join(seedDir, 'directory.json'), JSON.stringify(directory, null, 2) + '\n');
writeFileSync(join(seedDir, 'accounts.json'), JSON.stringify(accounts, null, 2) + '\n');
writeFileSync(join(seedDir, 'balances.json'), JSON.stringify(balances, null, 2) + '\n');
console.log("Regenerated seed data with random UUIDs and balances.");
