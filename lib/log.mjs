/**
 * The request log, both directions, and the counters that outlive its window.
 *
 * `direction: "out"` is a call the app made on a mocked system; `direction: "in"` is a delivery
 * *into* the app — a document down a channel, a record on the movement feed, a proxied
 * custom call. They are the same fact pointing opposite ways, so they are one log, read by
 * `GET /__admin/requests` and counted by `GET /__admin/stats`.
 *
 * It is its own module because the two directions are written from different places. The router
 * records an outbound call as it answers it; an inbound delivery can only be recorded by the code
 * that *makes* the delivery — see `arriving`.
 */

const limit = Number(process.env.ANTIPODE_REQUEST_LOG_LIMIT || 500);
const log = [];

/**
 * Counts that outlive the log's window.
 *
 * The log is the last 500 calls, which is the right size for *reading*. It is the wrong thing to
 * count from: 100 documents through one channel is 100 deliveries plus every call the app makes
 * answering them, so the burst rolls the log clean past its own beginning and a reader adding up
 * rows reports the tail of it as the whole. These are incremented once per call and never trimmed,
 * so `×100` is `×100` however fast it happened. `DELETE /__admin/requests` is the reset for both.
 */
const counters = { in: 0, out: 0, services: {} };
let sequence = 0;

/**
 * A call that happened, in the totals that outlive the log's window.
 *
 * Outbound is certain the moment it is written: this server answered it, so the row and the fact are
 * the same event. Inbound is not — a delivery is *sent* from here and arrives somewhere else, and
 * the only evidence it landed is the app answering. So an inbound row is counted when it settles
 * rather than when it is opened, and a delivery that got no answer is never counted at all: a
 * hundred documents fired at a port with nothing behind them left the core card reading `100 IN`,
 * which is the map stating as fact the one thing that did not happen.
 */
function count(entry) {
  const bucket = counters.services[entry.service] ?? (counters.services[entry.service] = { in: 0, out: 0 });
  bucket[entry.direction] += 1;
  counters[entry.direction] += 1;
}

/**
 * One entry, with the sequence number a reader dedupes on. Two deliveries of the same simulate call
 * are identical in every other field — same instant, same path, same outcome — so a fingerprint
 * would silently collapse them into one.
 *
 * Returns the stored row, because an inbound one is finished later — see `arriving`.
 */
export function push({ started, ...entry }) {
  const row = { seq: (sequence += 1), at: new Date(started).toISOString(), ...entry };
  log.push(row);
  if (log.length > limit) log.splice(0, log.length - limit);
  // A row written with an outcome is a call that has already happened; one written without is a
  // delivery still in the air, and `arriving` counts that if and when it lands.
  if (row.status !== null) count(row);
  return row;
}

/**
 * A delivery into the app: written when it goes in, settled when it comes back.
 *
 * Inbound rows used to be written by the router once the admin handler had returned, which put
 * every call the app made *answering* a delivery earlier in the log than the delivery itself. The
 * log is ordered by when a row was written and the router could only write at the end, so a
 * synchronous channel — Scan intake, manual, the proxied custom call — was drawn backwards every single
 * time, and a large Queue intake batch spent several seconds firing its consequences at the map with
 * the IN count beside them still reading zero.
 *
 * So the code that makes a delivery opens the row as it leaves and closes it with the outcome when
 * there is one. In between the row carries `status: null`, which is the true statement that the
 * call is still in there: a broker publish settles at once (the ack *is* the delivery), a call into
 * the app settles when it answers. One the app *refused* still arrived — a 409 from the idempotency
 * guard means the document got there, and used to leave no trace here at all.
 *
 * And one that got no answer never arrived. `settle.noAnswer` is that ending: nothing came back, so
 * the row keeps `status: null` and says why in `noAnswer` — `ECONNREFUSED` when the port is dead,
 * the transport's own complaint when a broker would not take it. It is still a row, because the
 * attempt is the most useful thing on the map when an app is down, but it is not a call the app
 * ever saw and nothing counts it as one. Strictly, no answer is not proof of never landing — a
 * request that times out may be sitting in the app right now — but the map can only report what
 * came back, and claiming an arrival on silence is the worse of the two mistakes.
 */
export function arriving({ service, method, path }) {
  const started = Date.now();
  const row = push({ service, direction: 'in', method, path, status: null, tookMs: null, started });
  const close = () => void (row.tookMs = Date.now() - started);
  const settle = (status) => {
    row.status = status;
    close();
    count(row);
    return status;
  };
  settle.noAnswer = (why) => {
    row.noAnswer = String(why || 'no answer');
    close();
    return row.noAnswer;
  };
  return settle;
}

/** Everything after `since`, newest-last, capped — the shape `GET /__admin/requests` answers with. */
export const entries = ({ since = 0, service = null, limit: window = 50 }) =>
  log.filter((entry) => entry.seq > since && (!service || entry.service === service)).slice(-window);

/** The numbers alone, with the sequence a follower resumes from. */
export const stats = () => ({ seq: sequence, ...counters });

export function clear() {
  log.length = 0;
  counters.in = 0;
  counters.out = 0;
  counters.services = {};
}
