# Contributing

Antipode is a mock server with **no dependencies**, whose documentation is its README and whose
release is decided by the subject line of a commit. Three unusual things, and all three of them
change what a contribution to this repository looks like — so they are the first three sections
here rather than a footnote at the bottom.

Bugs, questions and worlds that did not behave are as welcome as code. If you are here to report
one, skip to [Reporting a bug](#reporting-a-bug).

## The one rule: no dependencies

`package.json` has no `dependencies` and no `devDependencies`, and it is not going to grow any. That
is not minimalism for its own sake — it is the argument of the repository:

- **A checkout and a Node is the entire setup.** No install step to get wrong, no lockfile to
  resolve differently on somebody's laptop, nothing to audit before a colleague can run the thing
  standing in for six of your systems.
- **The image is stock Node plus this source.** `Dockerfile` copies files in; there is no build.
- **The wire formats are held honest here, not borrowed.** Avro binary, a proto3 parser and encoder,
  a Kafka v2 record batch, SigV4, a schema registry — each written against its protocol description
  and checked against golden vectors from implementations that share no code with this one. A
  library would move that correctness somewhere nobody in this repository can read it.

So a change that reaches for `npm install` is really a change asking to give that up. It might be
right! But the case for it belongs in the pull request description, argued, and not in a lockfile
that arrived quietly with a feature.

`node --test`, `node:crypto`, `node:http` and the rest of the standard library are not dependencies.
Use them.

## Running it

Node 22+ and this checkout:

```bash
node server.mjs                                                   # 1 · start it
curl -X POST localhost:8090/__admin/config/presets/starter/apply  # 2 · load a world
```

A fresh checkout has **no world** — `config/antipode.json` is gitignored and is written blank on
first boot — so the map opens empty until you apply a preset. `starter` is the one to develop
against: a shop with a ledger whose balance really moves, and not a line of JavaScript in it.

The console is <http://localhost:8090/>, the designer <http://localhost:8090/__admin/designer>. Both
edit the same document the file does, and the router rebuilds the moment it changes — there is no
restart in the loop anywhere, which is worth knowing before you add one.

## The tests

```bash
npm test        # node --test test/*.test.mjs — nothing to install
```

`test/<name>.test.mjs` belongs to `lib/<name>.mjs`, and the suite is deliberately not a coverage
exercise. It is where the things this repository holds by hand are kept honest:

- **Wire formats, against foreign vectors.** `test/avro-vectors.json` and `test/proto-vectors.json`
  are golden hex from fastavro and protoc. If you touch `lib/avro.mjs`, `lib/proto.mjs`,
  `lib/kafka.mjs` or `lib/varint.mjs`, the vectors are the review — regenerate them from the *other*
  implementation, never from this one, or the test only proves the encoder agrees with itself.
- **Rules with arithmetic in them.** `lib/money.mjs`, `lib/expr.mjs`, `lib/engine.mjs` mutations,
  idempotency. A balance that drifts by a cent is the bug this server exists to not have.
- **Things that must survive a restart.** `test/registry.test.mjs` throws the module away,
  re-imports it against the same directory and asks again, because a schema id is only correct if it
  still means the same thing after a reboot.

A test's head comment says what would be broken if the test were deleted. Write that sentence — it
is most of the review.

## What a change looks like

- **ESM `.mjs`, standard library with `node:` prefixes, no build step.** Match the file you are in.
- **Comments say why, not what.** The head of each module is an argument for its existence and the
  constraint it is under; the comments inside it explain the decisions a reader would otherwise
  undo. `// increment the counter` above `count++` is noise; the paragraph explaining why the
  inbound request log is written *before* the delivery rather than after it is the file.
- **The README is the documentation**, and it teaches Antipode the way people use it: through the
  designer, the console and the skill. There is no docs site to update separately. A change somebody
  will notice — a new button, a new config field, a new transport — changes the README in the same
  commit. The detail of a field belongs in its hint in the designer, where the person filling it in
  reads it, rather than in a table here.
- **A new config field is three places, not one.** `lib/config.mjs` normalises and validates it, the
  designer's form has to be able to ask for it, with a hint that says what it is for, and the skill
  (`skill/antipode-config/SKILL.md`) has to know how to write it. A field only the file can set is a
  field the designer silently drops on the next save.
- **Presets are worlds, not fixtures.** `presets/starter.json` is what a stranger meets first and
  `presets/reference.json` is the one that exercises everything; if you add a capability, the
  reference world is where it gets shown off.

## Where things are

```
server.mjs            routing, fault injection, the core admin API
configure.mjs         the config API the designer is a front end for
console.html          the console, served at /
designer.html         the designer, served at /__admin/designer
lib/config.mjs        loading, normalising, validating and saving the config
lib/engine.mjs        what answers a configured endpoint: rules, templates, mutations, idempotency
lib/expr.mjs          the expression language
lib/functions.mjs     what an expression can call
lib/fake.mjs          invented people, places and bank details
lib/invent.mjs        the inventors a field names, and the seed that makes them repeat
lib/channels.mjs      deliveries into the core, and the custom call
lib/wiring.mjs        where a delivery lands, and whether it passes through the core on the map
lib/collections.mjs   the records inside a service's state, and the routes over them
lib/transports.mjs    one way to send down a configured Kafka, AMQP, SQS, SNS or HTTP transport
lib/kafka.mjs         the Kafka wire protocol, by hand
lib/amqp.mjs          RabbitMQ over its management API
lib/aws.mjs           SigV4, shared by SQS and SNS
lib/sqs.mjs           a message on an SQS queue
lib/sns.mjs           a publish to an SNS topic
lib/serde.mjs         what a message is made of, and what goes in front of it
lib/schemas.mjs       the schemas a world declares, and the folder their files and imports are read from
lib/registry.mjs      a schema registry, served at /__registry
lib/avro.mjs          Avro binary, the canonical form and the fingerprint
lib/proto.mjs         a proto3 parser and wire encoder
lib/varint.mjs        varints, zigzag and plain
lib/behaviors.mjs     finding, loading and naming the packs
lib/forward.mjs       proxy mode: sending a matched call on to the real system
lib/redact.mjs        what the request log may keep of a real system's answers
lib/guard.mjs         who may drive the admin API: this machine's names, and the pages it serves
lib/assets.mjs        the files a delivery carries, in config/assets/
lib/database.mjs      the connection string a behaviour pack reads off a database transport
lib/store.mjs         the state files, re-read when they change on disk
lib/http.mjs          request and response plumbing on node:http
lib/log.mjs           the request log
lib/money.mjs         amounts in cents, never floats
presets/              worlds you can load whole
skill/antipode-config the skill that writes a config from a service's source, served at /__admin/skill
examples/proxy-demo   a tiny real ledger to run proxy mode against
examples/demo-service a small real service to stand in the middle, for the tour
test/                 the suite, and the golden vectors for the wire formats
config/               the world (gitignored), its history, assets and schema files
data/                 live state (gitignored), created from each service's seed, safe to delete
```

## Commit messages, which cut releases

This repository uses [Conventional Commits](https://www.conventionalcommits.org/), and they are not
decoration: `.github/workflows/image.yml` reads the commits since the last `v*` tag and publishes
from them. **The subject line is what cuts a release.**

| subject starts | release |
|---|---|
| `feat: …` | minor — `1.2.0` → `1.3.0` |
| `fix: …`, `perf: …` | patch — `1.2.0` → `1.2.1` |
| `feat!: …`, or a `BREAKING CHANGE:` footer | major — `1.2.0` → `2.0.0` |
| `docs:`, `chore:`, `refactor:`, `test:`, `ci:`, or no prefix | none |

```bash
node .github/next-version.mjs   # what your commits would do, before you push them
```

It prints every commit it read, what each one counted for, and the version they add up to. Use it —
a `feat:` on a rename ships a minor nobody meant, and a `fix:` typed as `chore:` ships nothing at
all.

The house style for the rest of the message, which you can read off `git log`: the **subject** is a
lowercase declarative sentence stating what is now true, not an imperative naming a file. The
**body** says what was there before, why it was wrong, and what went with it. A reviewer should be
able to understand the change from the message alone.

When a release goes out, the workflow tags the released commit `vX.Y.Z` and publishes a GitHub
release on that tag, its notes generated from the pull requests merged since the previous one. It
commits nothing. The tag is the version: `package.json` in the repository says `0.0.0-development`,
and only the published image's copy says the real number.

## Pull requests

`main` is protected: nobody pushes to it directly, and every change arrives as a pull request.

1. Fork the repository (or, with write access, branch off `main`) and push your branch.
2. Open a pull request against `main`.
3. CI runs two gates side by side. They check different things and neither gates the other, so you
   get both answers at once, and both must pass:
   - **The suite**, on Node 22, 24 and 26. 22 is what the image ships and is the one that must pass;
     the two above it are the forward signal.
   - **The image**, built and then actually run: it must boot, answer `/__admin/health`, load the
     `starter` preset, and compute `acc-1001`'s balance out of the world rather than replay a canned
     body. A mock server that builds and boots into a broken config is one somebody pulls into their
     compose and debugs for an hour.
4. The maintainer, the code owner in [`.github/CODEOWNERS`](.github/CODEOWNERS), approves it. A new
   push after an approval needs approving again, and every review conversation must be resolved.
5. It is merged, and the push to `main` publishes the image — and, if its commits add up to one, a
   release.

On a pull request from a fork, the workflow waits for the maintainer to approve running it. Small,
single-argument PRs get read faster than large ones; if a change is really two arguments, it is
really two PRs.

## What not to commit

`.gitignore` explains each of these where it lists them, and the reasoning is the same one every
time: **somebody's world is theirs, not this repository's.**

| | |
|---|---|
| `config/antipode.json`, `config/history/` | the live topology. Antipode used to be one product's stand-in and the file used to be committed; it is a mock server for anybody now |
| `config/assets/`, `config/schemas/` | the files deliveries carry and the `.avsc`/`.proto` too big to inline — the documents and message shapes of the product the world stands in for |
| `data/` | live state, re-created from each service's seed. Scratch by design |
| `behaviors/` | packs belong to the products that own them; this repository is only their mount point |
| `.idea/`, `.DS_Store` | the IDE's and macOS's |

A team using Antipode for *their* product absolutely should commit their config — in their
repository. That is the point of the file.

Two things that are *not* in this repository at all: **behaviour packs**, which live with the
product whose rules they encode, and **your team's presets**, which live with your service.

## Reporting a bug

Open an issue at <https://github.com/hussein-akar/antipode/issues>. What makes one answerable:

- **The config that reproduces it** — the smallest one, with anything of yours redacted. A world is
  a JSON document, which makes this repository unusually easy to give a reproduction to.
- **The call, and both answers**: what you sent, what came back, what you expected instead.
- **Where it ran** — `node server.mjs` on Node *n*, or the image at tag *x*. The two fail
  differently, and the image pins Node 22.
- **What `/__admin/health` says**, if the server started at all. It names what it is playing.

Feature requests are welcome and are best phrased as the thing you were trying to stand in for.
"Antipode cannot express X about my system Y" is a much better issue than a proposed field name.

## Security

Please do **not** open a public issue for a vulnerability. Use GitHub's private reporting —
*Security* → *Report a vulnerability* on
<https://github.com/hussein-akar/antipode/security/advisories> — and give it a working
reproduction if you have one.

Worth saying plainly, since it shapes what counts: **Antipode is a development and test tool.** It
answers an admin API with no authentication, executes an expression language over a config anybody
who can reach the port can rewrite, and mints credentials that are not real. It is meant for a
laptop, a compose file or a CI job, and it is not built to face a network you do not control. That
is a documented posture, not a bug — but anything that lets a *config* or a *delivery* reach further
than the process it runs in is one, and is very much worth reporting. So is any way for a web page to
drive the admin API from somebody's browser: `lib/guard.mjs` is what stops that, and a way past it is
a vulnerability.

## Licence

[Apache 2.0](LICENSE). There is no CLA to sign: by opening a pull request you are contributing your
work under the same licence the rest of the repository carries, with the explicit patent grant that
licence makes.

## Being decent about it

Review is about the code, not the person who wrote it. Say what is wrong and why it matters; assume
the other person had a reason. Anything that makes this a place people would rather not contribute
to — harassment, contempt, arguing to win — is out of scope for a mock server, and will be treated
as such.
