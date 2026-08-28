/**
 * Money as integer minor units. Balances here get added to and subtracted from on every hold and
 * release, and doing that in JS doubles would drift (0.1 + 0.2). Every amount is parsed to cents on
 * the way in and formatted back on the way out.
 */

const SCALE = 2;

/** "1250.00" | 1250 | 125000n -> 125000 cents. Throws on anything unparseable, so a typo in a
 *  hand-edited data file fails loudly instead of silently becoming NaN and then `null`. */
export function toCents(value) {
  if (value === null || value === undefined) return 0;
  const text = String(value).trim();
  if (!/^-?\d+(\.\d+)?$/.test(text)) throw new Error(`Not a decimal amount: ${JSON.stringify(value)}`);
  const negative = text.startsWith('-');
  const [whole, fraction = ''] = text.replace('-', '').split('.');
  const padded = (fraction + '00').slice(0, SCALE);
  const cents = Number(whole) * 100 + Number(padded);
  return negative ? -cents : cents;
}

/** 125000 -> "1250.00". Always two decimals: the app parses these into BigDecimal, and
 *  `Money` equality is scale-sensitive (see PayoutTransitions.execute's comment), so a response
 *  that says `1250` where the app expects `1250.00` is a real difference, not cosmetic. */
export function toDecimal(cents) {
  const negative = cents < 0;
  const abs = Math.abs(Math.round(cents));
  const text = `${Math.floor(abs / 100)}.${String(abs % 100).padStart(SCALE, '0')}`;
  return negative ? `-${text}` : text;
}

const MARKER = '@@dec:';
const NUMERIC = /^-?\d+(\.\d+)?$/;

/**
 * Marks a decimal string to be emitted as a **JSON number with its scale intact**.
 *
 * `JSON.stringify(1250.00)` yields `1250` — the trailing zeros are gone before we ever touch the
 * bytes, and Jackson then builds a `BigDecimal` of scale 0. Quoting it instead ("1250.00") relies on
 * Jackson's string→number coercion, which is a default we would rather not depend on. So the value
 * travels as a marked string and [encodeJson] unquotes it in the serialized text.
 */
export function decimal(value) {
  if (typeof value === 'number') return `${MARKER}${toDecimal(value)}@@`;
  const text = String(value).trim();
  // Not a number at all — a typo in an override, say. Marking it would emit `"@@dec:abc@@"`, which is
  // not a decimal *or* a sensible string: the receiver fails to parse the whole message rather than
  // rejecting one field. Leave it as it came and let the app's own validation have an opinion.
  return NUMERIC.test(text) ? `${MARKER}${text}@@` : value;
}

/**
 * The same amount as an **unscaled integer at `scale`** — what Avro's `decimal` logical type is, and
 * what this whole file has been doing at scale 2 since it was written.
 *
 * Avro stores a decimal as a two's-complement big-endian unscaled integer with the scale in the
 * schema, which is precisely the idea behind `toCents`: keep the digits, keep the scale beside them,
 * and never let a double near either. The `@@dec:` marker is understood here without unwrapping it
 * first, because that is the shape an amount already has by the time a payload reaches an encoder.
 *
 * **More fractional digits than the schema's scale is refused, not rounded.** A stand-in quietly
 * turning 12.345 into 12.34 is a test that passes against a number the app never sent.
 */
export function decimalUnscaled(value, scale, at) {
  const raw = typeof value === 'bigint' ? value.toString() : String(value ?? '').trim();
  const text = raw.startsWith(MARKER) && raw.endsWith('@@') ? raw.slice(MARKER.length, -2) : raw;
  if (!NUMERIC.test(text)) throw new Error(`${at || 'The value'} is ${JSON.stringify(value)}, and this schema says a decimal`);
  const negative = text.startsWith('-');
  const [whole, fraction = ''] = text.replace('-', '').split('.');
  if (fraction.length > scale) {
    throw new Error(`${at || 'The value'} is ${text}, which has ${fraction.length} decimal places and the schema allows ${scale} — this would have to be rounded`);
  }
  const digits = BigInt(whole + fraction.padEnd(scale, '0'));
  return negative ? -digits : digits;
}

/**
 * Whether serialized text still carries a marker — which means one got **concatenated into a string**.
 *
 * `encodeJson` unquotes a marker that is a whole value and cannot unquote one that is part of a
 * larger string: `"{{ values.currency }} {{ decimal(x) }}"` renders to `EUR @@dec:25.50@@` and goes
 * on the wire exactly like that. That is the truth about the template rather than a fault in the
 * encoder, and the only place anyone can be told is where they are looking at the text — so the
 * expression bar asks this rather than testing for the marker itself. One definition of it, here,
 * beside the one that writes it.
 */
export const marked = (text) => String(text ?? '').includes(MARKER);

/** JSON.stringify + unquoting of every [decimal] marker. Use instead of JSON.stringify for responses.
 *
 *  `space` is JSON.stringify's, and it is here for the one caller that renders a document for somebody
 *  to *read* rather than for a wire: the designer's payload preview. Indenting it in the browser
 *  instead would mean a second copy of the unquoting rule below, which is how the two would come to
 *  disagree — and the whole point of previewing a decimal is that it says `1250.00` in both places. */
export function encodeJson(body, space) {
  // The fraction is optional. It was not, once, and a whole number — `10000` typed into an order
  // amount, a rate of `1` — left the marker quoted in the output: `"amount":"@@dec:10000@@"`. That is
  // valid JSON and unparseable business data, so the message was accepted by the channel and died at
  // deserialization, which looks exactly like nothing happening.
  return JSON.stringify(body, null, space).replace(/"@@dec:(-?\d+(?:\.\d+)?)@@"/g, '$1');
}
