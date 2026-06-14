/**
 * `POST /__admin/rewind` — the time machine, as a button.
 *
 * Everything else this server does, it does by playing an external system. This one reaches into the
 * app's own database, which deserves saying out loud: the statutory clocks (a waiting period of one
 * month and a day, hold maturity, the lever-3 review dates) are deliberately not configurable, so the
 * only way to see what happens *after* them locally is to move the past instead. A world where
 * everything happened N days earlier is indistinguishable from one where N days have passed.
 *
 * `rewind.sh` has done this from the host since it existed, by shelling out to the container's own
 * `psql`. That is unavailable from in here — hence lib/postgres.mjs — and the two paths share
 * `rewind.sql` so they cannot drift: same statements, same order, one file.
 *
 * **Scope it, or age everything.** `customerId` narrows every statement to one customer, which is
 * what you want the moment the database holds more than one case: the others keep their clocks.
 * `orderId` is the same thing reached the other way — it is resolved to that claim's
 * customer first, because a hold pool covers the sum of everything that customer owes, so ageing
 * one claim while its holds and reviews stood still would produce a world that cannot exist.
 * The response always says which customer it resolved to.
 *
 * **`days` and the ids are validated and then formatted into SQL**, because the simple query
 * protocol has no parameter binding. That validation is the only thing standing between this and an
 * injection, so it is strict on purpose and lives right next to the substitution.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { json, text } from './lib/http.mjs';
import { query } from './lib/postgres.mjs';

const sqlFile = join(dirname(fileURLToPath(import.meta.url)), 'rewind.sql');
const MAX_DAYS = 3650;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

async function rewind({ body, query: params }) {
  const options = { ...params, ...(body ?? {}) };
  const days = Number(options.days ?? 35);

  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    return text(400, `days must be a whole number between 1 and ${MAX_DAYS} (got ${JSON.stringify(options.days)})`);
  }
  if (options.customerId && options.orderId) {
    return text(400, 'pass customerId or orderId, not both — a claim id only resolves to its customer anyway');
  }
  for (const [name, value] of [['customerId', options.customerId], ['orderId', options.orderId]]) {
    if (value && !UUID.test(String(value).trim())) return text(400, `${name} must be a UUID (got ${JSON.stringify(value)})`);
  }

  let customerId = options.customerId ? String(options.customerId).trim() : null;
  let resolvedFrom = null;
  if (options.orderId) {
    const id = String(options.orderId).trim();
    let found;
    try {
      found = await query(`SELECT customer_id FROM claims WHERE id = '${id}'`);
    } catch (e) {
      return json(502, { error: e.message, hint: 'is the app database up, and reachable from here (ANTIPODE_PG_HOST)?' });
    }
    customerId = found[0]?.rows[0]?.customer_id ?? null;
    if (!customerId) {
      return text(404, `no claim ${id}, or it has no customer yet — an unresolved subject has no pool to age`);
    }
    resolvedFrom = id;
  }

  // Read per call, like everything else here, so editing the SQL needs no restart.
  const sql = readFileSync(sqlFile, 'utf8')
    .replaceAll('@DAYS@', String(days))
    .replaceAll('@SCOPE@', customerId ? `customer_id = '${customerId}'` : 'TRUE');

  let results;
  try {
    results = await query(sql);
  } catch (e) {
    return json(502, {
      error: e.message,
      hint: 'is the app database up, and reachable from here (ANTIPODE_PG_HOST)? this is the one call that talks to it directly',
    });
  }

  // The trailing SELECTs in rewind.sql; the UPDATEs before them report their row counts as commands.
  const counted = Object.assign({}, ...results.flatMap((result) => result.rows));
  return json(200, {
    days,
    scope: customerId ? { customerId, ...(resolvedFrom ? { resolvedFromClaim: resolvedFrom } : {}) } : 'everything',
    updated: results.filter((result) => result.command.startsWith('UPDATE')).map((result) => result.command),
    ...counted,
    next: 'the coverage review sweep (every 10 min) and the payout run pick this up on their next tick',
  });
}

export const adminRoutes = [{ method: 'POST', pattern: /^\/__admin\/rewind$/, handler: rewind }];
