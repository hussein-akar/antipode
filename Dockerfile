# Antipode ships as what it is: a Node runtime with the source in it, and nothing else.
#
# There is still nothing to build — no dependencies, no lockfile, no compile step (see CONTRIBUTING.md,
# *The one rule: no dependencies*, for why that is a design choice rather than an omission). The first
# stage below is not a build. It is only where the `node` binary is taken from.
#
# What a team owns is *not* in here: the config, the live state, the behaviour packs. Those are
# mounted at run time, which is what keeps one image able to play anybody's systems.

# `node:22-alpine` is an image for *developing* in Node: it carries npm, npx, yarn and corepack, and
# every package those bundle. This server installs nothing at run time, so none of it is ever used —
# but all of it is scanned, and it is where most of what a scanner reports against `node:22-alpine`
# lives. Those are fixed when Node ships a newer npm, on Node's schedule, which is the argument for
# not carrying them at all. The binary is the one thing taken from here.
FROM node:22-alpine AS node

# The image itself: Alpine, plus what the official image adds for `node` to run — libstdc++ (which
# brings libgcc) and a `node` user at uid 1000.
#
# `alpine:3` rather than a minor. The binary is built against whichever Alpine `node:22-alpine` is on,
# and a musl binary runs on that Alpine or a newer one — the only way these two drift apart, since this
# tag moves on Alpine's release day and Node's a few weeks later. Were that ever not so, `node
# --version` below would fail the build rather than leave it to the smoke test.
FROM alpine:3

LABEL org.opencontainers.image.title="Antipode" \
      org.opencontainers.image.description="A stateful stand-in for every external system your service calls, and for the channels that call it." \
      org.opencontainers.image.source="https://github.com/hussein-akar/antipode" \
      org.opencontainers.image.documentation="https://github.com/hussein-akar/antipode#readme" \
      org.opencontainers.image.licenses="Apache-2.0"

COPY --from=node /usr/local/bin/node /usr/local/bin/node

# `apk upgrade` because a base image is only as patched as the day it was last published, and that
# is Alpine's calendar, not ours. Upgrading here means a build carries every fix Alpine has shipped by
# the day it runs — so rebuilding *is* patching, which is what the weekly run in
# .github/workflows/image.yml counts on.
RUN apk upgrade --no-cache \
 && apk add --no-cache libstdc++ \
 && addgroup -g 1000 node \
 && adduser -u 1000 -G node -s /bin/sh -D node \
 && node --version

WORKDIR /app

# Only what the server reads at run time. `assets/` is the README's — both pages inline their own
# icons, so nothing serves it. `skill/` is here because `GET /__admin/skill` hands it to a service's
# repository, and `presets/` because the shelf is half of what a fresh instance is for.
COPY package.json LICENSE server.mjs configure.mjs console.html designer.html ./
COPY lib/ ./lib/
COPY presets/ ./presets/
COPY skill/ ./skill/

# The examples too, so the image can play the other side of its own demonstrations: the demo service
# that stands in the middle for the tour, and the real ledger proxy mode is shown against. Neither
# is read by the server; each is `docker run … node examples/<name>/<file>.mjs` away.
COPY examples/ ./examples/

# The three directories a team owns, created empty and owned by `node` so the server can write them
# with nothing mounted over them: a config it writes on first boot, the state that config's seeds are
# sown into, and the packs a product mounts in. Each is a bind mount away from being yours instead.
RUN mkdir -p config data behaviors && chown -R node:node /app

# Not root. On Linux a bind mount keeps the host's ownership, so a `config/` the designer has to save
# into must be writable by uid 1000 — or run the container as yourself, `user: "${UID}:${GID}"`.
USER node

EXPOSE 8090

# Shell form on purpose: `ANTIPODE_PORT` is resolved when the check runs, not when the image is
# built. A config that moves `server.port` without setting the variable is the case this cannot
# follow — point the check at the port you chose, or drop it.
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=6 \
  CMD wget -qO- "http://localhost:${ANTIPODE_PORT:-8090}/__admin/health" > /dev/null || exit 1

CMD ["node", "server.mjs"]
