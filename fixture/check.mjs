// Runs the fixture's generated config through Antipode's own normalise/validate and compiles every
// expression in it. Not a test framework, on purpose — `node fixture/check.mjs`.
import { readFileSync } from 'node:fs';
import { normalise, validate } from '../lib/config.mjs';
import { checkExpressions } from '../lib/engine.mjs';

const file = process.argv[2] ?? new URL('./orders-service/antipode/antipode.json', import.meta.url).pathname;
const draft = normalise(JSON.parse(readFileSync(file, 'utf8')));
const { ok, errors, warnings } = validate(draft);

console.log(`services ${draft.services.length}  endpoints ${draft.services.reduce((n, s) => n + s.endpoints.length, 0)}  channels ${draft.channels.length}`);
errors.forEach((e) => console.log(`  ERROR   ${e.where}: ${e.message}`));
warnings.forEach((w) => console.log(`  warning ${w.where}: ${w.message}`));

const bad = checkExpressions(draft);
bad.forEach((p) => console.log(`  EXPR    ${JSON.stringify(p)}`));

console.log(ok && bad.length === 0 ? 'OK' : 'FAILED');
process.exit(ok && bad.length === 0 ? 0 : 1);
