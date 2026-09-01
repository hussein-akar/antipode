/**
 * The request log, both directions, and the counters that outlive its window.
 *
 * `direction: "out"` is a call the app made on a mocked system; `direction: "in"` is a delivery
 * *into* the app — a document down a channel, a record on the account-operations feed, a proxied
 * custom call. They are the same fact pointing opposite ways, so they are one log, read by
 * `GET /__admin/requests` and counted by `GET /__admin/stats`.
 *
 * It is its own module because the two directions are written from different places. The router
 * records an outbound call as it answers it; an inbound delivery can only be recorded by the code
 * that *makes* the delivery — see `arriving`.
 */

/**
 * How far back `GET /__admin/requests` can see.
 *
 * `server.requestLogLimit` is a field on the config like the port is, and for the same reason: how
 * much history is worth keeping is a property of the world you are running, not of the process
 * running it. A batch of two hundred documents down one channel writes two hundred inbound rows
 * plus every call the app makes answering them, so a window sized for the starter world loses the
 * beginning of a run in the reference one before you have finished reading it.
 *
 * The environment still wins, exactly as `ANTIPODE_PORT` wins over `server.port` — a container
 * told how much memory to spend on this should not have to edit the document it mounts.
 *
 * It is set rather than read because this module has no business importing the config: the log is
 * written from the router and from `arriving`, both of which are hotter paths than a settings
 * lookup, and a `let` the server re-points on every rebuild is the whole of what is needed.
 */
const fromEnvironment = Number(process.env.ANTIPODE_REQUEST_LOG_LIMIT) || null;
const DEFAULT_LIMIT = 1000;
let limit = fromEnvironment ?? DEFAULT_LIMIT;
const log = [];

/**
 * Re-point the window at what the live config says, and trim to it now.
 *
 * Trimmed on the way in rather than at the next write, because the reason anybody lowers this is
 * that the log is already too big to read, and a limit that only takes hold on the next call leaves
 * them looking at exactly the rows they asked to be rid of.
 */
export function setWindow(configured) {
  limit = fromEnvironment ?? (Number(configured) || DEFAULT_LIMIT);
  if (log.length > limit) log.splice(0, log.length - limit);
  return limit;
}

/**
 * Counts that outlive the log's window.
 *
 * The log is a window — `server.requestLogLimit` calls — which is the right size for *reading*. It
 * is the wrong thing to count from: 100 documents through one channel is 100 deliveries plus every
 * call the app makes answering them, so the burst rolls the log clean past its own beginning and a
 * reader adding up rows reports the tail of it as the whole. These are incremented once per call and
 * never trimmed, so `×100` is `×100` however fast it happened. `DELETE /__admin/requests` is the
 * reset for both.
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
 *
 * The two counters are not the same question, and this is where they part.
 *
 * `counters.services` is per card: how much traffic that channel sent, how much that system
 * answered. Every call belongs to exactly one of those, wherever it went, so every call bumps one.
 *
 * `counters.in` and `counters.out` are the core's two numbers, and they are about the *app* — what
 * arrived at it, and what it called out for. A channel pointed at a mocked system's own path never
 * touches the app: the delivery goes straight there, that system answers it, and neither half of it
 * is something the app did. Counted, those two rows put a call the app never saw on both sides of
 * the core at once, and a run of a thousand left `1000 IN` and `1000 OUT` under a service that had
 * been handed nothing. `direct` says so of the delivery and `via` says so of the answer — see
 * lib/wiring.mjs — and a row carrying either is a row the core has no claim on.
 */
function count(entry) {
  const bucket = counters.services[entry.service] ?? (counters.services[entry.service] = { in: 0, out: 0 });
  bucket[entry.direction] += 1;
  // Anything that went around the app is not the app's to be credited with. `bypassed` is the fact
  // and is the one that decides; `direct` and `via` are names, kept here because a row written before
  // either existed — or by a sender that only knows who it called — still has to be excluded. See
  // `sendOne` in lib/channels.mjs for why the fact and the name had to stop being one field.
  if (entry.bypassed || entry.direct || entry.via) return;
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
 * synchronous channel — an HTTP delivery, the proxied custom call — was drawn backwards every
 * single time, and a large batch on a topic spent several seconds firing its consequences at the
 * map with the IN count beside them still reading zero.
 *
 * So the code that makes a delivery opens the row as the delivery *starts* and closes it with the
 * outcome when there is one — before its `request.steps`, not after them, because a channel whose
 * steps name this server makes calls that land in this same log, and a row written after them would
 * sit later than its own consequences. See `sendOne` in lib/channels.mjs.
 *
 * In between the row carries `status: null`, which is the true statement that the call is still in
 * there: a broker publish settles at once (the ack *is* the delivery), a call into the app settles
 * when it answers. One the app *refused* still arrived — a 409 from the idempotency guard means the
 * document got there, and used to leave no trace here at all.
 *
 * And one that got no answer never arrived. `settle.noAnswer` is that ending: nothing came back, so
 * the row keeps `status: null` and says why in `noAnswer` — `ECONNREFUSED` when the port is dead,
 * the transport's own complaint when a broker would not take it. It is still a row, because the
 * attempt is the most useful thing on the map when an app is down, but it is not a call the app
 * ever saw and nothing counts it as one. Strictly, no answer is not proof of never landing — a
 * request that times out may be sitting in the app right now — but the map can only report what
 * came back, and claiming an arrival on silence is the worse of the two mistakes.
 */
export function arriving({ service, method, path, ephemeral = null }) {
  const started = Date.now();
  // `ephemeral` names the files this delivery carried in the request rather than out of the store.
  // On the row because the log is the record of what arrived, and a delivery whose scan came with
  // the send is one the config alone would not send again — see `ephemeralNote` in lib/channels.mjs.
  const row = push({
    service,
    direction: 'in',
    method,
    path,
    status: null,
    tookMs: null,
    started,
    ...(ephemeral?.length ? { ephemeral } : {}),
  });
  // From the moment the document actually goes, not from the moment the run started. They are the
  // same instant for a channel with no `request.steps`, and minutes apart for one whose steps drive a
  // whole flow (see `sendOne` in lib/channels.mjs) — and `tookMs` on an inbound row answers one
  // question only: how long the app took to answer *this delivery*. A number that also carried five
  // other calls' time would put the map's slow-call colour on a delivery that was instant.
  let left = started;
  const close = () => void (row.tookMs = Date.now() - left);
  const settle = (status) => {
    row.status = status;
    close();
    count(row);
    return status;
  };
  /** The document is going now — start the clock `tookMs` is measured on. */
  settle.leaving = () => void (left = Date.now());
  settle.noAnswer = (why) => {
    row.noAnswer = String(why || 'no answer');
    close();
    return row.noAnswer;
  };
  /**
   * Whatever the sender learned on the way that the row could not know when it was opened.
   *
   * Today that is how the message was encoded, and — for the formats whose bytes nobody can read —
   * the payload as it stood *before* encoding. Storing the bytes instead would fill the map with
   * mojibake, and the map is where somebody goes to find out what actually arrived.
   *
   * Inbound rows still carry no body in the ordinary case, which is the older decision and the right
   * one: a run of two hundred JSON documents would put two hundred copies of them in memory to say
   * something the wire already says. It is the *opaque* formats that change the arithmetic — there,
   * the pre-encode payload is the only readable account there is. See `isOpaque` in lib/serde.mjs.
   */
  settle.detail = (fields) => {
    for (const [name, value] of Object.entries(fields ?? {})) {
      if (value !== undefined && value !== null) row[name] = value;
    }
    return row;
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
