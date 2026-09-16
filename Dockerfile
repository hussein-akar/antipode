# Antipode ships as what it is: a stock Node runtime with the source in it.
#
# One stage, because there is nothing to build — no dependencies, no lockfile, no compile step (see
# CONTRIBUTING.md, *The one rule: no dependencies*, for why that is a design choice rather than an
# omission). A builder stage would have nothing to hand over.
#
# What a team owns is *not* in here: the config, the live state, the behaviour packs. Those are
# mounted at run time, which is what keeps one image able to play anybody's systems.

FROM node:22-alpine

LABEL org.opencontainers.image.title="Antipode" \
      org.opencontainers.image.description="A stateful stand-in for every external system your service calls, and for the channels that call it." \
      org.opencontainers.image.source="https://github.com/hussein-akar/antipode" \
      org.opencontainers.image.documentation="https://github.com/hussein-akar/antipode#readme" \
      org.opencontainers.image.licenses="Apache-2.0"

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
