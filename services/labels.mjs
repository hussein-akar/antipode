/**
 * **Labels** — compliance labels. One endpoint: a customer's labels list, the same list both of
 * Claims' compliance ports read (`RESTRICTED_FLAG` escalates the claim to review, `INACTIVE` hard-
 * rejects it; anything else is ignored by the app).
 *
 * A customer with no entry answers `{"labels":[]}` with a **200, never a 404**: the adapter treats
 * any non-2xx as an error on purpose — reading "not found" as "screens clean" would rebuild the
 * silent-negative defect this integration existed to close, with a misrouted URL instead of a
 * missing one — so an unlabelled customer must be a positive, well-formed answer.
 *
 * `data/labels.json` starts empty: the seed roster screens clean so `scenario=complete` stays a
 * decided claim. Flag someone by hand-editing the file (it is re-read on change), or let the
 * `aml-flagged` / `deceased` simulation scenarios create and label a customer for you.
 */

import { json } from '../lib/http.mjs';
import { storeFor } from '../lib/store.mjs';

export const name = 'labels';

const store = () => storeFor('labels');

/** Labels `customerId` in place — used by simulate.mjs's compliance scenarios. */
export function setLabels(customerId, labels) {
  store().write((state) => {
    state.labels[customerId] = labels;
  });
}

export const routes = [
  {
    name: 'labels',
    method: 'GET',
    pattern: /^\/api\/customers\/([0-9a-fA-F-]{36})\/labels$/,
    handler: ({ params }) => json(200, { labels: store().read().labels[params[0]] ?? [] }),
  },
];
