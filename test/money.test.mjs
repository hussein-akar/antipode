/**
 * The one thing `encodeJson` exists for, and the one argument that could quietly take it away.
 *
 * A marked decimal travels as a string and is unquoted in the serialized text, so an amount reaches
 * the app as a JSON **number with its scale intact** — `1250.00`, not `1250` and not `"1250.00"`.
 * `space` was added for the designer's payload preview, which shows a delivery to somebody rather
 * than putting it on a wire and so wants it indented. Indentation must not reach inside the marker:
 * a preview printing `"@@dec:1250.00@@"` would be showing the reader a value nothing ever sends, and
 * the panel that exists to say what goes out would be the one place it reads wrong.
 */

import { deepStrictEqual, strictEqual } from 'node:assert/strict';
import { describe, it } from 'node:test';

import { decimal, encodeJson, toCents, toDecimal } from '../lib/money.mjs';

describe('encodeJson', () => {
  it('unquotes a marked decimal, which is the whole of what it is for', () => {
    strictEqual(encodeJson({ amount: decimal('1250.00') }), '{"amount":1250.00}');
  });

  it('still unquotes it when the document is indented for somebody to read', () => {
    strictEqual(encodeJson({ amount: decimal('1250.00') }, 2), '{\n  "amount": 1250.00\n}');
    // Nested, because the indentation the marker has to survive is however deep the value sits.
    strictEqual(encodeJson({ cost: { amount: decimal('0.05') } }, 2), '{\n  "cost": {\n    "amount": 0.05\n  }\n}');
  });

  it('indents like JSON.stringify everywhere a marker is not involved', () => {
    const document = { id: 'PO-1', lines: [1, 2], nested: { at: null } };
    strictEqual(encodeJson(document, 2), JSON.stringify(document, null, 2));
    strictEqual(encodeJson(document), JSON.stringify(document));
  });

  it('leaves a value that is not a decimal quoted, marked or not', () => {
    // `decimal()` refuses to mark a non-number rather than emitting `"@@dec:abc@@"` — see lib/money.mjs.
    strictEqual(encodeJson({ amount: decimal('abc') }, 2), '{\n  "amount": "abc"\n}');
    strictEqual(encodeJson({ note: '1250.00' }, 2), '{\n  "note": "1250.00"\n}');
  });
});

describe('the round trip a channel body makes', () => {
  it('gives back the amount it was given, correctly typed, whichever form it came in', () => {
    // `decimal(amount(cents(x)))` — the sandwich the skill documents, in both directions.
    const sandwich = (value) => encodeJson({ amount: decimal(toDecimal(toCents(value))) });
    deepStrictEqual(
      ['25.50', 25.5, 1250, '1250.00'].map(sandwich),
      ['{"amount":25.50}', '{"amount":25.50}', '{"amount":1250.00}', '{"amount":1250.00}'],
    );
  });
});
