# behaviors/

Empty on purpose. This is where **behaviour packs** go — and none of them belong to Antipode.

This file used to argue that some stand-ins are genuinely programs, and gave three examples: a
ledger whose available balance is `balance - held` across two other systems, a hold checked against
it and refused with a sentence, a fee that answers `202` now and publishes `CHARGED` ten seconds
later. All three are in `presets/myservice.json` now, in config, and that preset is the six systems
that made the argument in the first place. The engine grew `each`, `let` and delayed changes, and
what was left of the case for handwriting an *answer* went with them.

So the line is somewhere else, and it is worth stating plainly: **a pack is for what is not an
answer.**

- **Acting on the world outside this process.** Uploading to a presigned URL, writing to a real
  database, rendering a PDF, winding the app's clock back with SQL. An expression reads and writes
  the state in `data/`; that is the whole of what it can touch.
- **Making the traffic that comes *in*.** A document simulator with a seeded RNG, scenario axes and
  a corpus of names is a test-data generator wearing a channel's clothes. It publishes a
  **generator** rather than a handler, and it belongs in code for the same reason a fixture factory
  does.
- **Admin routes a product brings with it.** Putting an account back to a known balance, charging a
  pending fee by hand, building one customer across four systems at once.
- **An answer that has to call something else on the way.** The engine can send a message and change
  the world; it cannot yet make a request and use what comes back. Until it can, that one is code.

An endpoint still names a handler the same way, and everything *around* it is still config — the
path, the port, the latency, where it sits on the map, which faults reach it:

```json
{ "method": "POST", "path": "/api/documents", "behavior": "mine/documents.upload" }
```

Before writing one, try the config. The four bullets above are a shorter list than they look.

## A file, or a directory

```
behaviors/mine.mjs          a handful of handlers and nothing else to carry
behaviors/mine/index.mjs    a pack with its own modules, its own lib, its own preset.json
```

A directory pack may carry `preset.json` beside its `index.mjs`, and that world appears in the
designer's template menu under the directory's name. A topology that names handlers and a pack that
publishes them are no use apart, so they travel together.

## Where a pack should live

**In the repository of the service it stands in for**, mounted here:

```yaml
antipode:
  volumes:
    - '../antipode:/app'
    - './antipode-pack:/app/behaviors/myservice'
```

Mounted rather than pointed at, because a pack imports this server's own toolkit —
`../../lib/store.mjs`, `../../lib/http.mjs`, `../../lib/money.mjs` — and a path that only resolves
when two checkouts happen to sit beside each other is not a seam, it is a coincidence.
(`ANTIPODE_BEHAVIOR_DIR` moves this whole directory elsewhere if you need it to; the same reasoning
applies to whatever you point it at.)

The reason is the same one that made Antipode configurable in the first place: a mock server has no
business shipping somebody else's ledger. A stand-in belongs next to the service it imitates, where
the person changing the contract can change both in one commit — and where it can be reviewed by the
people who know whether it is still telling the truth.

`myservice/antipode-pack/` is the worked example: six stateful systems, four intake channels, a
`preset.json` that arranges them, and about 4,900 lines that were in *this* repository until they
were shown the door.

## What a pack exports

```js
export const key = 'mine';                 // defaults to the file or directory name
export const title = 'My systems';
export const description = 'One line, for the designer’s picker.';

export const handlers = { 'accounts.read': (ctx) => json(200, { … }) };
export const generators = { order: ({ config, channel, options }) => … };
export const admin = [{ method: 'POST', pattern: /^\/__admin\/mine\/reset$/, handler: … }];
export function boot(config) { /* re-arm anything a restart dropped */ }
```

A pack nobody names costs nothing: its admin routes are not mounted and its `boot` is not called
unless a configured endpoint, service or channel points at it.

See `../README.md` § *Handlers a config can point at* for the handler contract, and
`../lib/behaviors.mjs` for the loader.
