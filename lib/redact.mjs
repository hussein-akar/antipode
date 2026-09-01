/**
 * What the request log is allowed to keep.
 *
 * In mock mode this module has almost nothing to do: the bodies going through are ones this server
 * invented, and `data/` is full of names out of lib/fake.mjs. In proxy mode every one of them is a
 * real system's real answer, and the log — an in-memory ring buffer that `GET /__admin/requests`
 * serves to anybody who can reach the port, and that the console renders — becomes the most
 * sensitive thing in the process.
 *
 * So the redaction is not a proxy-mode feature that switches on with the mode. It is always on, for
 * two reasons: a rule that only applies in one mode is a rule that is wrong the first time somebody
 * runs the other one by accident, and a field called `password` was never worth keeping in a mock's
 * log either.
 *
 * **Headers are not logged at all**, here or anywhere. That is deliberate and worth stating, because
 * it is where `authorization` and `cookie` live and the cheapest way to keep them out of a log is
 * not to put them in it. If a later change wants headers on a row, the deny-list belongs here and it
 * has to arrive in the same commit.
 */

/**
 * Field names whose values never reach the log, whatever they contain.
 *
 * Matched case-insensitively and against the *name*, not the value: guessing at a value's shape —
 * "this looks like a JWT" — catches the ones you thought of and misses the rest, and the miss is
 * silent. A name is a fact the document already told us.
 *
 * Substring rather than exact, so `clientSecret`, `secret` and `secretAccessKey` are one entry. The
 * name is stripped to its letters and digits before matching, which is what makes one entry cover
 * every convention a service might have used: `X-Api-Key`, `api_key` and `apiKey` are all `apikey`
 * by the time they get here. Without that the separators do the hiding — `x-api-key` contains
 * neither `apikey` nor `api_key`, and a header-shaped field name walks straight past the list.
 *
 * It over-matches occasionally — a field called `tokenCount` loses a number nobody minds losing —
 * and the trade is deliberate: over-redacting costs a reader one lookup, under-redacting costs a
 * credential.
 */
const SECRET = ['password', 'passwd', 'secret', 'token', 'authorization', 'apikey', 'credential', 'privatekey', 'cardnumber', 'cvv', 'cvc', 'iban', 'ssn'];

/** What stands in for a value that was removed. Not a blank and not a plausible fake: a reader
 *  looking at a row has to be able to tell "this was hidden" from "this was empty". */
const HIDDEN = '[redacted]';

/** How much of one body the log keeps. A real system's answer can be megabytes, and the ring buffer
 *  holds `server.requestLogLimit` of them at once — 500 × 2 MB is a process that dies reading its
 *  own history. Truncation is marked, so a short row is never mistaken for the whole answer. */
const DEFAULT_MAX_BYTES = 8 * 1024;

const looksSecret = (name, extra) => {
  const plain = String(name).toLowerCase().replace(/[^a-z0-9]/g, '');
  return SECRET.some((word) => plain.includes(word)) || extra.some((word) => plain.includes(word.toLowerCase().replace(/[^a-z0-9]/g, '')));
};

/**
 * One body, with every named secret taken out of it.
 *
 * Walks objects and arrays; anything else comes back as it went in. Cycles are not defended against
 * because a body arrived over a wire as JSON and a JSON document cannot contain one.
 */
function scrub(value, extra, depth = 0) {
  // A body nested deeper than this is not being read by a person, and the recursion is not worth
  // spending on it.
  if (depth > 12) return value;
  if (Array.isArray(value)) return value.map((item) => scrub(item, extra, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [name, nested] of Object.entries(value)) {
      out[name] = looksSecret(name, extra) ? HIDDEN : scrub(nested, extra, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Content types worth turning back into text for a reader. Everything else is described instead.
 *
 * The list is deliberately about *shape* rather than about a set of known types: `+json` catches
 * `application/problem+json` and `application/hal+json`, which are exactly the bodies somebody is
 * squinting at when a real system rejects a call and they want to know why.
 */
const TEXTY = /^(?:text\/|application\/(?:json|xml|javascript|x-www-form-urlencoded|[\w.-]+\+(?:json|xml)))/i;

/**
 * A body as the log should hold it: secrets gone, size bounded, bytes described rather than kept.
 *
 * A Buffer is the case worth being careful about, and it is the common one in proxy mode — a real
 * system's answer arrives as bytes and `writeResult` hands the router nothing to log, because
 * stringifying a 2 MB PDF to truncate it spends the whole allocation to throw it away. So the
 * decision is made here, on the content type the answer declared: text-shaped and small enough gets
 * decoded, parsed and scrubbed like any other body, and everything else is described. "1.4 MB of
 * application/pdf" is the more useful row anyway — nobody reads a PDF in a log.
 */
export function forLog(body, { extra = [], maxBytes = DEFAULT_MAX_BYTES, contentType = null } = {}) {
  if (body === null || body === undefined) return null;
  if (Buffer.isBuffer(body)) {
    if (!body.length) return null;
    if (!TEXTY.test(contentType ?? '')) return { bytes: body.length, contentType: contentType ?? 'application/octet-stream' };
    if (body.length > maxBytes) {
      return { truncated: true, bytes: body.length, preview: `${body.subarray(0, maxBytes).toString('utf8')}…` };
    }
    const text = body.toString('utf8');
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }

  const scrubbed = scrub(body, extra);
  if (typeof scrubbed === 'string') {
    return scrubbed.length > maxBytes ? `${scrubbed.slice(0, maxBytes)}… [${scrubbed.length - maxBytes} more characters]` : scrubbed;
  }

  // Measured rather than guessed: an object small in fields can be large in bytes, and it is the
  // bytes the buffer has to hold. Re-serialised only when it turns out to be too big, so the common
  // case pays for one `JSON.stringify` and nothing else.
  let measured;
  try {
    measured = JSON.stringify(scrubbed);
  } catch {
    return scrubbed;
  }
  if (measured === undefined || measured.length <= maxBytes) return scrubbed;
  return { truncated: true, bytes: measured.length, preview: `${measured.slice(0, maxBytes)}…` };
}

export { DEFAULT_MAX_BYTES, HIDDEN };
