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

/**
 * Marks a decimal string to be emitted as a **JSON number with its scale intact**.
 *
 * `JSON.stringify(1250.00)` yields `1250` — the trailing zeros are gone before we ever touch the
 * bytes, and Jackson then builds a `BigDecimal` of scale 0. Quoting it instead ("1250.00") relies on
 * Jackson's string→number coercion, which is a default we would rather not depend on. So the value
 * travels as a marked string and [encodeJson] unquotes it in the serialized text.
 */
export function decimal(value) {
  return `${MARKER}${typeof value === 'number' ? toDecimal(value) : value}@@`;
}

/** JSON.stringify + unquoting of every [decimal] marker. Use instead of JSON.stringify for responses. */
export function encodeJson(body) {
  return JSON.stringify(body).replace(/"@@dec:(-?\d+\.\d+)@@"/g, '$1');
}
