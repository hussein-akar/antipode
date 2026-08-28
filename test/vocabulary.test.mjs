/**
 * The reference the designer draws, held against the vocabulary it claims to describe.
 *
 * `functionCatalogue` and `lazyCatalogue` are prose sitting beside code, which is the arrangement
 * that rots: a function renamed, an argument added, a whole group grafted on from lib/fake.mjs, and
 * the sentence in the panel goes on describing whatever was true when somebody wrote it. Nothing
 * about a wrong description looks wrong — that is the entire problem with it — so the check has to be
 * mechanical.
 *
 * Three things are checked, and the third is the one that earns the file. A name with no entry is a
 * chip with no sentence. An entry with no name is a sentence about a function that does not exist.
 * And an **example that does not run** is the worst of the three, because the panel runs them for
 * real: a typo in `eg` puts an error message on screen underneath the name it was supposed to
 * explain, in the one tool somebody opened because they were already unsure.
 */

import { deepStrictEqual, ok } from 'node:assert/strict';
import { describe, it } from 'node:test';

import { lazyCatalogue, lazyFunctions, run } from '../lib/expr.mjs';
import { functionCatalogue, standardFunctions } from '../lib/functions.mjs';

const catalogue = [...functionCatalogue(), ...lazyCatalogue()];
const named = (list) => [...list].sort();

describe('the function catalogue', () => {
  it('covers every name the vocabulary offers, and invents none', () => {
    deepStrictEqual(
      named(catalogue.map((entry) => entry.name)),
      named([...Object.keys(standardFunctions), ...lazyFunctions]),
    );
  });

  it('says what each one is for, what it takes, and how to call it', () => {
    const silent = catalogue.filter((entry) => !entry.about || !entry.call || !entry.group);
    deepStrictEqual(silent.map((entry) => entry.name), [], 'these have an entry with nothing in it');
  });

  it('offers at least one example of each', () => {
    deepStrictEqual(catalogue.filter((entry) => !entry.eg?.length).map((entry) => entry.name), []);
  });

  /**
   * The scope the panel runs an example in: the standard vocabulary and nothing else.
   *
   * No `body`, no `state`, no request — because the panel has none of those either when somebody
   * opens it against a fresh config. An example reaching for one would answer `null` in the designer
   * and read as the function being broken, so the absence here is the point rather than an omission.
   */
  it('runs every example it offers', () => {
    const broke = [];
    for (const entry of catalogue) {
      if (entry.run === false) continue;
      for (const source of entry.eg) {
        try {
          run(source, { ...standardFunctions });
        } catch (e) {
          broke.push(`${entry.name}: ${source} — ${e.message}`);
        }
      }
    }
    deepStrictEqual(broke, []);
  });

  it('leaves the two that cannot be run out of the running', () => {
    // `assetBase64` reads the disk and throws by design; `log` writes to the server's stdout. Both
    // are worth a sentence and neither is worth firing off because a panel opened.
    deepStrictEqual(named(catalogue.filter((entry) => entry.run === false).map((entry) => entry.name)), ['assetBase64', 'log']);
  });

  it('groups them, and the groups are the ones the file is written in', () => {
    const groups = new Set(catalogue.map((entry) => entry.group));
    ok(!groups.has('other'), 'a function fell through to the catch-all group');
    deepStrictEqual(
      [...groups].sort(),
      ['chance', 'collections', 'identity', 'invention', 'money', 'numbers', 'over a list', 'shape', 'text', 'time'],
    );
  });
});
