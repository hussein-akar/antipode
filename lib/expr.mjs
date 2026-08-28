/**
 * The little expression language configured endpoints are written in.
 *
 * A mock that is only configurable in the sense that its *strings* are in a file is not configurable
 * at all: the interesting part of every stub here is the sentence "answer **this** when the request
 * says **that**", and neither half is a constant. So a config value may be an expression —
 * `{{ body.accountId }}`, `{{ filter(state.customers, it.lastName == body.lastName) }}` — evaluated
 * against the request, the service's own state, and the rest of the configured world.
 *
 * It is a real parser rather than a regex over `${...}` because the alternative is a config format
 * that can express *lookups* and not *decisions*, and every stub worth writing is a decision. It is
 * also deliberately small: no assignment, no statements, no loops the caller can spin forever, no
 * access to anything but the scope handed in. An expression cannot mutate — mutation is a separate,
 * declared thing (see engine.mjs `mutate`), so reading a config tells you what it changes without
 * reading every expression in it.
 *
 * Grammar, loosest binding first:
 *
 *   cond    := or ('?' expr ':' expr)?
 *   or      := and ('||' and | '??' and)*
 *   and     := equality ('&&' equality)*
 *   equality:= compare (('==' | '!=') compare)*
 *   compare := additive (('<' | '<=' | '>' | '>=' | 'in' | 'matches') additive)*
 *   additive:= multiply (('+' | '-') multiply)*
 *   multiply:= unary (('*' | '/' | '%') unary)*
 *   unary   := ('!' | '-') unary | postfix
 *   postfix := primary ('.' name | '[' expr ']' | '(' args ')')*
 *   primary := number | string | 'true' | 'false' | 'null' | name | '(' expr ')' | array | object
 *
 * Strings interpolate: `"{{ expr }}"` alone yields the expression's *value* (an object stays an
 * object), while `"Hello {{ name }}"` yields a string. That distinction matters more than it looks —
 * a JSON body template whose every leaf stringified would turn every number and every nested object
 * into text on the wire.
 */

// ---------------------------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------------------------

const PUNCT = ['<=', '>=', '==', '!=', '&&', '||', '??', '(', ')', '[', ']', '{', '}', ',', '.', ':', '?', '+', '-', '*', '/', '%', '<', '>', '!'];
const WORD_OPERATORS = new Set(['in', 'matches']);

function tokenize(source) {
  const tokens = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let value = '';
      i += 1;
      while (i < source.length && source[i] !== ch) {
        if (source[i] === '\\') {
          const escaped = source[i + 1];
          value += escaped === 'n' ? '\n' : escaped === 't' ? '\t' : escaped;
          i += 2;
        } else {
          value += source[i];
          i += 1;
        }
      }
      i += 1;
      tokens.push({ type: 'string', value });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(source[i + 1] ?? ''))) {
      let text = '';
      while (i < source.length && /[0-9._]/.test(source[i])) {
        if (source[i] !== '_') text += source[i];
        i += 1;
      }
      tokens.push({ type: 'number', value: Number(text) });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let text = '';
      while (i < source.length && /[A-Za-z0-9_$]/.test(source[i])) {
        text += source[i];
        i += 1;
      }
      tokens.push(WORD_OPERATORS.has(text) ? { type: 'punct', value: text } : { type: 'name', value: text });
      continue;
    }
    const punct = PUNCT.find((candidate) => source.startsWith(candidate, i));
    if (!punct) throw new SyntaxError(`Unexpected character '${ch}' at ${i} in: ${source}`);
    tokens.push({ type: 'punct', value: punct });
    i += punct.length;
  }
  tokens.push({ type: 'end', value: null });
  return tokens;
}

// ---------------------------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------------------------

function parse(source) {
  const tokens = tokenize(source);
  let position = 0;

  const peek = () => tokens[position];
  const at = (value) => tokens[position].type === 'punct' && tokens[position].value === value;
  const eat = (value) => (at(value) ? (position += 1, true) : false);
  const expect = (value) => {
    if (!eat(value)) throw new SyntaxError(`Expected '${value}' but found '${peek().value}' in: ${source}`);
  };

  function conditional() {
    const test = binary(0);
    if (!eat('?')) return test;
    const then = conditional();
    expect(':');
    return { kind: 'conditional', test, then, otherwise: conditional() };
  }

  // One table, walked by precedence level, rather than a function per level: the levels differ only
  // in which operators they accept, and spelling that out six times is six places to get it wrong.
  const LEVELS = [['||', '??'], ['&&'], ['==', '!='], ['<', '<=', '>', '>=', 'in', 'matches'], ['+', '-'], ['*', '/', '%']];

  function binary(level) {
    if (level >= LEVELS.length) return unary();
    let left = binary(level + 1);
    for (;;) {
      const operator = LEVELS[level].find((candidate) => at(candidate));
      if (!operator) return left;
      position += 1;
      left = { kind: 'binary', operator, left, right: binary(level + 1) };
    }
  }

  function unary() {
    if (eat('!')) return { kind: 'not', operand: unary() };
    if (eat('-')) return { kind: 'negate', operand: unary() };
    return postfix();
  }

  function postfix() {
    let target = primary();
    for (;;) {
      if (eat('.')) {
        const token = peek();
        // A word operator is a property name when it follows a dot. `in` and `matches` are operators
        // in the middle of an expression and *fields* after a `.`, and the tokenizer cannot tell the
        // two apart — the position can, and this is the position. Not a hypothetical one: Directory
        // in the reference world answers `{ "matches": [ ... ] }`, so `{{ found.body.matches }}` was
        // a syntax error against a shape this repository ships, with `["matches"]` the only way to
        // read it.
        const named = token.type === 'name' || (token.type === 'punct' && WORD_OPERATORS.has(token.value));
        if (!named) throw new SyntaxError(`Expected a property name after '.' in: ${source}`);
        position += 1;
        target = { kind: 'member', target, property: { kind: 'literal', value: token.value } };
      } else if (eat('[')) {
        const property = conditional();
        expect(']');
        target = { kind: 'member', target, property };
      } else if (eat('(')) {
        const args = [];
        if (!at(')')) {
          do args.push(conditional());
          while (eat(','));
        }
        expect(')');
        target = { kind: 'call', callee: target, args };
      } else {
        return target;
      }
    }
  }

  function primary() {
    const token = peek();
    if (token.type === 'number' || token.type === 'string') {
      position += 1;
      return { kind: 'literal', value: token.value };
    }
    if (token.type === 'name') {
      position += 1;
      if (token.value === 'true') return { kind: 'literal', value: true };
      if (token.value === 'false') return { kind: 'literal', value: false };
      if (token.value === 'null') return { kind: 'literal', value: null };
      return { kind: 'name', name: token.value };
    }
    if (eat('(')) {
      const inner = conditional();
      expect(')');
      return inner;
    }
    if (eat('[')) {
      const items = [];
      if (!at(']')) {
        do items.push(conditional());
        while (eat(','));
      }
      expect(']');
      return { kind: 'array', items };
    }
    if (eat('{')) {
      const entries = [];
      if (!at('}')) {
        do {
          const key = peek();
          position += 1;
          expect(':');
          entries.push([String(key.value), conditional()]);
        } while (eat(','));
      }
      expect('}');
      return { kind: 'object', entries };
    }
    throw new SyntaxError(`Unexpected '${token.value ?? 'end of expression'}' in: ${source}`);
  }

  const tree = conditional();
  if (peek().type !== 'end') throw new SyntaxError(`Unexpected trailing '${peek().value}' in: ${source}`);
  return tree;
}

/** Parsed trees, kept: a body template on a hot endpoint is re-rendered per request and the source
 *  it is parsed from only changes when somebody edits the config. */
const cache = new Map();

function treeFor(source) {
  let tree = cache.get(source);
  if (!tree) {
    tree = parse(source);
    if (cache.size > 2000) cache.clear();
    cache.set(source, tree);
  }
  return tree;
}

// ---------------------------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------------------------

/**
 * Functions taking a *predicate* rather than a value: the second argument is an expression evaluated
 * once per element with `it` (and `i`) in scope, which is what makes `filter(state.customers,
 * it.lastName == body.lastName)` say what it means. Eagerly evaluating that argument would look up a
 * name called `it` in the outer scope, find nothing, and quietly filter everything away.
 */
const LAZY = {
  filter: (list, run) => list.filter((item, index) => truthy(run(item, index))),
  find: (list, run) => list.find((item, index) => truthy(run(item, index))) ?? null,
  some: (list, run) => list.some((item, index) => truthy(run(item, index))),
  every: (list, run) => list.every((item, index) => truthy(run(item, index))),
  count: (list, run) => list.filter((item, index) => truthy(run(item, index))).length,
  map: (list, run) => list.map((item, index) => run(item, index)),
  reject: (list, run) => list.filter((item, index) => !truthy(run(item, index))),
  sortBy: (list, run) =>
    [...list].sort((a, b) => {
      const left = run(a, 0);
      const right = run(b, 0);
      return left < right ? -1 : left > right ? 1 : 0;
    }),
};

const truthy = (value) => !(value === false || value === null || value === undefined || value === 0 || value === '' || (Array.isArray(value) && value.length === 0));

function evaluate(tree, scope) {
  switch (tree.kind) {
    case 'literal':
      return tree.value;
    case 'name': {
      if (tree.name in scope) return scope[tree.name];
      return undefined;
    }
    case 'member': {
      const target = evaluate(tree.target, scope);
      if (target === null || target === undefined) return undefined;
      const property = evaluate(tree.property, scope);
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    }
    case 'call': {
      // A lazy function is recognised by *name* at the call site, because that is the only place the
      // unevaluated argument still exists.
      if (tree.callee.kind === 'name' && LAZY[tree.callee.name]) {
        const list = evaluate(tree.args[0], scope);
        const body = tree.args[1];
        const run = (item, index) => (body === undefined ? item : evaluate(body, { ...scope, it: item, i: index }));
        return LAZY[tree.callee.name](toList(list), run);
      }
      const callee = evaluate(tree.callee, scope);
      if (typeof callee !== 'function') {
        const shown = tree.callee.kind === 'name' ? tree.callee.name : 'expression';
        throw new TypeError(`${shown} is not a function`);
      }
      return callee(...tree.args.map((arg) => evaluate(arg, scope)));
    }
    case 'array':
      return tree.items.map((item) => evaluate(item, scope));
    case 'object':
      return Object.fromEntries(tree.entries.map(([key, value]) => [key, evaluate(value, scope)]));
    case 'not':
      return !truthy(evaluate(tree.operand, scope));
    case 'negate':
      return -Number(evaluate(tree.operand, scope));
    case 'conditional':
      return truthy(evaluate(tree.test, scope)) ? evaluate(tree.then, scope) : evaluate(tree.otherwise, scope);
    case 'binary':
      return binaryOp(tree, scope);
    default:
      throw new Error(`Unknown expression node '${tree.kind}'`);
  }
}

function binaryOp(tree, scope) {
  const { operator } = tree;
  // Short-circuiting is the whole point of these three: `a && a.b` must not read `a.b` when `a` is
  // null, and `x ?? default()` must not call `default` when `x` is there.
  if (operator === '&&') return truthy(evaluate(tree.left, scope)) ? evaluate(tree.right, scope) : false;
  if (operator === '||') {
    const left = evaluate(tree.left, scope);
    return truthy(left) ? left : evaluate(tree.right, scope);
  }
  if (operator === '??') {
    const left = evaluate(tree.left, scope);
    return left === null || left === undefined ? evaluate(tree.right, scope) : left;
  }

  const left = evaluate(tree.left, scope);
  const right = evaluate(tree.right, scope);
  switch (operator) {
    case '==':
      return loose(left) === loose(right);
    case '!=':
      return loose(left) !== loose(right);
    case '<':
      return left < right;
    case '<=':
      return left <= right;
    case '>':
      return left > right;
    case '>=':
      return left >= right;
    case '+':
      return typeof left === 'string' || typeof right === 'string' ? `${left ?? ''}${right ?? ''}` : Number(left) + Number(right);
    case '-':
      return Number(left) - Number(right);
    case '*':
      return Number(left) * Number(right);
    case '/':
      return Number(left) / Number(right);
    case '%':
      return Number(left) % Number(right);
    case 'in':
      return Array.isArray(right) ? right.some((item) => loose(item) === loose(left)) : right !== null && right !== undefined && String(left) in Object(right);
    case 'matches':
      return new RegExp(String(right)).test(String(left ?? ''));
    default:
      throw new Error(`Unknown operator '${operator}'`);
  }
}

/**
 * `==` compares strings case-insensitively and treats null and undefined alike.
 *
 * Every value on one side of these comparisons came off a wire and every value on the other came out
 * of a JSON file somebody typed, so `"GERMANY" == state.market` failing over a lower-case `g` is a
 * config bug with no error message. Numeric and boolean comparisons are unaffected.
 */
const loose = (value) => {
  if (value === undefined) return null;
  return typeof value === 'string' ? value.trim().toLowerCase() : value;
};

export const toList = (value) => (Array.isArray(value) ? value : value && typeof value === 'object' ? Object.values(value) : value === null || value === undefined ? [] : [value]);

/** Evaluate one expression source against `scope`. Throws only on a *syntax* error; a lookup that
 *  finds nothing is `undefined`, which renders as null rather than as a crash mid-response. */
export function run(source, scope) {
  return evaluate(treeFor(source), scope);
}

/** Parse-check one expression without running it — what the designer's validator calls. */
export function check(source) {
  try {
    treeFor(source);
    return null;
  } catch (e) {
    return e.message;
  }
}

/**
 * Every name in a tree that would be *looked up* in the scope, and nothing that only looks like one.
 *
 * The difference is structural, which is why this reads the tree rather than the text: `a.b` holds
 * `b` as a literal property, `{ iban: … }` holds `iban` as a key, and `it` inside a `filter` is
 * bound by the call rather than found in the scope. A regex over the source reports all three, and
 * is wrong three ways.
 *
 * A lazy function's own name is left out for the same reason: `filter` is recognised at the call site
 * (see [LAZY]) and never looked up, so a caller testing what it put in scope would be told the
 * language's own vocabulary is missing from it.
 */
const collect = (tree, bound, found) => {
  switch (tree.kind) {
    case 'name':
      if (!bound.has(tree.name)) found.add(tree.name);
      return;
    case 'member':
      collect(tree.target, bound, found);
      // `a[body.which]` reads a name; `a.b` and `a["b"]` do not.
      if (tree.property.kind !== 'literal') collect(tree.property, bound, found);
      return;
    case 'call': {
      const lazy = tree.callee.kind === 'name' && tree.callee.name in LAZY;
      if (!lazy) collect(tree.callee, bound, found);
      // The predicate — the second argument, and only it — is evaluated per element with `it` and
      // `i` bound, so those two are not names this expression expects from the outside.
      const inner = new Set([...bound, 'it', 'i']);
      tree.args.forEach((arg, index) => collect(arg, lazy && index === 1 ? inner : bound, found));
      return;
    }
    case 'array':
      tree.items.forEach((item) => collect(item, bound, found));
      return;
    case 'object':
      // Keys are text in the grammar. Only what they are set to is an expression.
      tree.entries.forEach(([, value]) => collect(value, bound, found));
      return;
    case 'not':
    case 'negate':
      collect(tree.operand, bound, found);
      return;
    case 'conditional':
      collect(tree.test, bound, found);
      collect(tree.then, bound, found);
      collect(tree.otherwise, bound, found);
      return;
    case 'binary':
      collect(tree.left, bound, found);
      collect(tree.right, bound, found);
      return;
    default:
      // A literal reads nothing.
      return;
  }
};

/**
 * The root names one source reads — what a caller can hold against the scope it is about to hand in.
 *
 * `run` answers `undefined` for a name that is not there, and rendering that as null is right on a
 * live request: an optional lookup that found nothing should leave a null on the wire rather than
 * five hundred an app cannot read. In the designer's expression bar the same silence is the whole
 * problem — `service.directory.customers`, singular, every letter of it a plausible name, answers
 * `gives null` and nothing says the reason is that there is no `service`. Reporting a *lookup*
 * failure at the language level would be wrong; reporting it in the one tool built for checking an
 * expression is the entire point of that tool.
 *
 * Templates too: `"ORD-{{ pad(i, 6) }}"` is the form half these are written in, and the names it
 * reads are the names in its interpolations.
 *
 * A source that will not parse has no names to report — `check` is what answers why.
 */
export function roots(source) {
  const text = String(source);
  const found = new Set();
  for (const one of text.includes('{{') ? sources(text) : [text]) {
    try {
      collect(treeFor(one), new Set(), found);
    } catch {
      // Not an expression yet. Half-typed is the normal state of one being edited.
    }
  }
  return [...found];
}

// ---------------------------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------------------------

const INTERPOLATION = /\{\{([\s\S]+?)\}\}/g;

/**
 * Render a template value — a string, or any JSON structure containing strings.
 *
 * A string that is *entirely* one interpolation keeps its value's type; anything else is joined into
 * a string. Objects and arrays recurse. Five directive keys make the difference between a template
 * and a shape you have to write out in full:
 *
 *   `{ "$if": expr, "$then": …, "$else": … }`   a branch
 *   `{ "$map": expr, "$as": "it", "$do": … }`   a list, one rendering per element
 *   `{ "$let": { name: expr }, "$in": … }`      name something once, so five leaves mean one value
 *   `{ "$merge": [base, overrides] }`           folded together, later wins, all the way down
 *   `{ "$raw": … }`                             this subtree, uninterpolated
 *
 * A key ending in `?` is dropped when its value renders to null or undefined, which is how an
 * optional field stays *absent* rather than becoming an explicit null the app then has to read.
 */
export function render(template, scope) {
  if (typeof template === 'string') return renderString(template, scope);
  if (Array.isArray(template)) return template.map((item) => render(item, scope));
  if (template === null || typeof template !== 'object') return template;

  if ('$raw' in template) return template.$raw;
  if ('$if' in template) {
    const taken = truthy(render(template.$if, scope)) ? template.$then : template.$else;
    return taken === undefined ? null : render(taken, scope);
  }
  if ('$map' in template) {
    const as = template.$as ?? 'it';
    return toList(render(template.$map, scope)).map((item, index) => render(template.$do, { ...scope, [as]: item, i: index }));
  }
  // `{ "$let": { "customer": "{{ ... }}" }, "$in": { ... } }` — name something once and use it five
  // times. Without it a template that has to reach the same record in five leaves either reaches it
  // five times (and a `pick` returns five different records) or repeats the whole expression.
  // Bindings see the ones before them, so a second can be built out of the first.
  if ('$let' in template) {
    const bound = {};
    for (const [name, value] of Object.entries(template.$let ?? {})) bound[name] = render(value, { ...scope, ...bound });
    return render(template.$in === undefined ? null : template.$in, { ...scope, ...bound });
  }
  // `{ "$merge": [base, overrides] }` — later wins, field by field, all the way down. Shallow would
  // be the wrong depth for the thing this exists for: an override of `{"customer":{"lastName":"X"}}`
  // means *that one name*, not a customer object with only a last name in it.
  //
  // A part that is not an object is skipped rather than replacing what it lands on, because the
  // common second part is an *unanswered form field* — `values.overrides` is `''` until somebody
  // types into it, and a blank override that erased the document would be a trap.
  if ('$merge' in template) {
    const parts = toList(render(template.$merge, scope)).filter((part) => part && typeof part === 'object' && !Array.isArray(part));
    // Seeded with the first part rather than with `{}`: a base whose `amount` is deliberately null —
    // the shape a document broken on purpose has — must survive being merged into, and `null` means
    // "unset this" when it comes from an override.
    return parts.length ? parts.reduce((into, part) => deepMerge(into, part)) : {};
  }

  const out = {};
  for (const [key, value] of Object.entries(template)) {
    const optional = key.endsWith('?');
    const rendered = render(value, scope);
    if (optional && (rendered === null || rendered === undefined)) continue;
    out[optional ? key.slice(0, -1) : key] = rendered === undefined ? null : rendered;
  }
  return out;
}

/** Objects fold together; everything else — arrays, scalars, null — replaces what it lands on. An
 *  array of extra costs that merged element-wise would be a list nobody could shorten. `undefined`
 *  is the only value that means "not mentioned", and so the only one that leaves what it lands on. */
function deepMerge(into, from) {
  if (from === undefined) return into;
  if (from === null) return null;
  if (Array.isArray(from) || typeof from !== 'object') return from;
  if (into === null || into === undefined || Array.isArray(into) || typeof into !== 'object') return { ...from };
  const out = { ...into };
  for (const [key, value] of Object.entries(from)) out[key] = deepMerge(out[key], value);
  return out;
}

function renderString(template, scope) {
  if (!template.includes('{{')) return template;
  const whole = wholeExpression(template);
  if (whole) {
    const value = run(whole, scope);
    return value === undefined ? null : value;
  }
  return template.replace(INTERPOLATION, (_, source) => {
    const value = run(source, scope);
    if (value === null || value === undefined) return '';
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
  });
}

/**
 * The one expression a string *is*, rather than one it contains — or null.
 *
 * The distinction is load-bearing: `"{{ body.order }}"` has to yield the object, while
 * `"order {{ n }}"` has to yield a string. The check that it is not merely *bounded* by braces
 * matters as much. `"{{ a }} {{ b }}"` starts with `{{` and ends with `}}` too, and reading it as a
 * single expression hands the parser `a }} {{ b` — a syntax error on a template that is obviously
 * two interpolations with a space between them.
 */
function wholeExpression(template) {
  const match = template.match(/^\s*\{\{([\s\S]+?)\}\}\s*$/);
  return match && !match[1].includes('}}') ? match[1] : null;
}

/** Every expression source inside a template, for the designer's "does this config parse" pass. */
/**
 * A map of templates, rendered to a map of strings.
 *
 * Written out four times before it lived anywhere — response headers, a channel's request headers, a
 * step's, and now the headers a message carries — always as the same `Object.fromEntries` over the
 * same `String(render(...) ?? '')`. Strings on purpose: a header value is text on every wire that has
 * headers, so a template that rendered a number arrives as its digits rather than as `[object Object]`
 * further down.
 */
export const renderHeaders = (headers, scope) =>
  Object.fromEntries(Object.entries(headers ?? {}).map(([name, value]) => [name, String(render(String(value), scope) ?? '')]));

export function sources(template, found = []) {
  if (typeof template === 'string') {
    const whole = wholeExpression(template);
    if (whole) found.push(whole);
    else for (const match of template.matchAll(INTERPOLATION)) found.push(match[1]);
  } else if (Array.isArray(template)) {
    template.forEach((item) => sources(item, found));
  } else if (template && typeof template === 'object' && !('$raw' in template)) {
    Object.values(template).forEach((value) => sources(value, found));
  }
  return found;
}

export { truthy };

/**
 * The names in [LAZY], for anything advertising what an expression may call.
 *
 * `/__admin/config/schema` built its list from `standardFunctions` alone, so the eight that take a
 * predicate — the ones every state-derived answer in every preset is written with — were missing from
 * the vocabulary the designer offers and the one a config author is told to trust. Absent from a list
 * of ninety reads as "does not exist", which is worse than an incomplete list looks.
 */
export const lazyFunctions = Object.keys(LAZY);

/**
 * The same eight, with the sentence each one was missing — the other half of `functionCatalogue`.
 *
 * Here rather than in lib/functions.mjs because [LAZY] is here: a description of `filter` that lived
 * beside the ninety-one eager functions would be describing a signature it could not see, which is
 * the drift the split exists to avoid. `/__admin/config/schema` joins the two lists exactly where it
 * already joins the names.
 *
 * `it` and `i` are the whole point of the group and so are said in every example: the second argument
 * is not a value, it is an expression run once per element.
 */
export const lazyCatalogue = () => [
  { name: 'filter', group: 'over a list', call: 'filter(list, it.…)', about: 'The elements the condition holds for. `it` is the element, `i` its index.', eg: ['filter([{ n: 1 }, { n: 5 }], it.n > 2)'], run: true },
  { name: 'find', group: 'over a list', call: 'find(list, it.…)', about: 'The first element the condition holds for, or null. The lookup a not-found branch is written against.', eg: ['find([{ id: "a" }, { id: "b" }], same(it.id, "B"))'], run: true },
  { name: 'some', group: 'over a list', call: 'some(list, it.…)', about: 'Whether any element matches.', eg: ['some(["DE", "FR"], same(it, "de"))'], run: true },
  { name: 'every', group: 'over a list', call: 'every(list, it.…)', about: 'Whether they all do. True of an empty list.', eg: ['every([2, 4, 6], it > 0)'], run: true },
  { name: 'count', group: 'over a list', call: 'count(list, it.…)', about: 'How many match. `len` is the one that counts them all.', eg: ['count([1, 5, 9], it > 2)'], run: true },
  { name: 'map', group: 'over a list', call: 'map(list, it.…)', about: 'The condition’s answer for every element — a list reshaped. `pluck` is the shorthand when all you want is one field.', eg: ['map([{ n: 1 }, { n: 2 }], it.n * 10)'], run: true },
  { name: 'reject', group: 'over a list', call: 'reject(list, it.…)', about: 'The elements the condition does *not* hold for — `filter` inverted.', eg: ['reject([1, 5, 9], it > 2)'], run: true },
  { name: 'sortBy', group: 'over a list', call: 'sortBy(list, it.…)', about: 'Sorted by whatever the expression answers for each element.', eg: ['sortBy([{ n: 3 }, { n: 1 }], it.n)'], run: true },
];

// ---------------------------------------------------------------------------------------------
// Paths that are written to
// ---------------------------------------------------------------------------------------------

/**
 * Resolve an expression as a *place* rather than a value — `state.accounts[body.accountId].held` —
 * and hand back the container and the key inside it.
 *
 * Only a member chain is a place. `set` on anything else (a call, a literal, arithmetic) is refused
 * loudly, because the alternative is a mutation that silently writes into a temporary and is then
 * thrown away, which reads in the config exactly like one that worked.
 *
 * Missing links are created as they are walked, so a first hold on an account nobody has held money
 * on does not need the object to exist first. Whether a created link is an object or an array is
 * decided by the key: a number makes an array.
 */
function placeOf(tree, scope, create) {
  if (tree.kind !== 'member') throw new TypeError(`'${tree.kind}' is not something that can be assigned to`);
  const key = evaluate(tree.property, scope);

  if (tree.target.kind === 'name') {
    const container = scope[tree.target.name];
    if (container === null || container === undefined) {
      throw new TypeError(`'${tree.target.name}' is not in scope, so it cannot be written to`);
    }
    return { container, key };
  }

  const parent = placeOf(tree.target, scope, create);
  let container = parent.container?.[parent.key];
  if ((container === null || container === undefined) && create && parent.container) {
    container = typeof key === 'number' ? [] : {};
    parent.container[parent.key] = container;
  }
  return { container, key };
}

const place = (source, scope, create) => placeOf(treeFor(source), scope, create);

/** Write `value` at `source`, creating the objects on the way. Returns the value written. */
export function assign(source, scope, value) {
  const { container, key } = place(source, scope, true);
  if (container === null || container === undefined) throw new TypeError(`Nothing to write '${source}' into`);
  container[key] = value;
  return value;
}

/** Remove whatever `source` names — an object key, or an array element by index. */
export function remove(source, scope) {
  const { container, key } = place(source, scope, false);
  if (container === null || container === undefined) return false;
  if (Array.isArray(container) && typeof key === 'number') {
    container.splice(key, 1);
    return true;
  }
  return delete container[key];
}

/** Read whatever `source` names, without creating anything. */
export function read(source, scope) {
  return run(source, scope);
}
