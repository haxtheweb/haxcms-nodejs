# HAXcms Node.js server — production container.
#
# Babel-transpiles src/ -> dist/ at build time, then runs the Express server
# as the non-root `node` user (uid 1000, shipped with node:26-slim). Runtime
# HAX sites are persisted under /app/_sites — HAXCMS.js sets sitesDirectory to
# '_sites' relative to cwd / HAXCMS_ROOT.
# Pinned by digest (scorecard Pinned-Dependencies); Renovate's docker manager
# keeps the tag + digest current.
# --- Build stage: full install (devDependencies hold @babel/*) + transpile ---
FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS build

WORKDIR /app
RUN chown node:node /app
USER node

# .dockerignore keeps node_modules / dist / _sites / .git out of this COPY.
# `yarn run build` runs `babel src --out-dir dist --copy-files
# --include-dotfiles` and chmods the CLI entrypoints (dist/local.js,
# dist/app.js, dist/cli.js).
COPY --chown=node:node package.json yarn.lock ./
RUN yarn install --frozen-lockfile
COPY --chown=node:node . .
RUN yarn run build

# --- Runtime stage: production dependencies only, no build toolchain ---
# Security (SEC-DEPLOY): the shipped image installs runtime dependencies only
# (--production), from the exact lockfile (--frozen-lockfile) and without
# running package lifecycle scripts (--ignore-scripts), so devDependencies and
# any install-time script never reach the running container. `husky install`
# (the `prepare` script) is build-time tooling and is skipped on purpose.
FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e

WORKDIR /app

# Hand ownership of the working directory and the runtime site-storage
# directory to the non-root `node` user so the app never runs as root and can
# still write new sites at runtime.
RUN chown node:node /app \
    && mkdir -p /app/_sites /app/_archived \
    && chown node:node /app/_sites /app/_archived \
    && mkdir -p /home/node/.haxcmsconfig \
    && chown node:node /home/node/.haxcmsconfig

COPY --chown=node:node package.json yarn.lock ./
USER node
RUN yarn install --production --frozen-lockfile --ignore-scripts \
    && yarn cache clean

# Only the transpiled server lands in the runtime image. dist/ already carries
# the copied boilerplate / public assets (babel --copy-files).
COPY --from=build --chown=node:node /app/dist ./dist

EXPOSE 3000
ENV PORT=3000
ENV NODE_ENV=production

# Runtime site storage. Declaring it a VOLUME keeps site data out of the image
# layer and lets operators mount a named/anonymous volume or a host bind. The
# directory is pre-owned by `node` so a fresh anonymous volume starts writable
# by the non-root process.
VOLUME /app/_sites
# Archived sites are kept the same way, or they go with the container the next
# time it is replaced. A volume of its own means an archive copies across
# filesystems (src/lib/moveFolder.js).
VOLUME /app/_archived

# Security (SEC-DEPLOY): runtime config + secrets. With cwd=/app and no
# /app/_config (excluded by .dockerignore), src/lib/discoverConfigPath.js
# resolves the config directory to $HOME/.haxcmsconfig = /home/node/.haxcmsconfig.
# It holds the JWT signing keys (.pk/.rpk), SALT.txt, the hashed admin user
# (.user), apiKeys.json and, on first boot, .initial-admin-password (mode
# 0600). Persist it so keys/credentials survive container recreation instead
# of being regenerated (which would log everyone out and seed a new admin).
# The empty, node-owned directory is initialised in place on first start.
VOLUME /home/node/.haxcmsconfig

# Admin credentials. Either:
#   - supply them at runtime (recommended; never bake them into the image):
#       docker run -e HAXCMS_INSTALL_USERNAME=admin \
#                  -e HAXCMS_INSTALL_PASSWORD='<strong secret>' ...
#     (read once, on the first start; the password can be changed in HAXcms.
#     HAXCMS_RUNTIME_USERNAME / _PASSWORD override the account on every start
#     instead; see README), or
#   - let the first start seed an `admin` user with a random password. The
#     password is NOT printed to the (non-TTY) container log; read it with
#       docker exec <container> cat /home/node/.haxcmsconfig/.initial-admin-password
#     then change it and delete that file.
#
# Network binding: the server listens on all interfaces here (required for
# published ports). HAXCMS_HOST=<address> pins a specific interface.

# node:26-slim ships no curl or wget, so the health probe uses Node's built-in
# `http` core module — zero extra packages added to the image. Any 2xx/3xx
# response is treated as healthy.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD node -e "require('http').get('http://localhost:3000/', (r) => process.exit(r.statusCode >= 200 && r.statusCode < 400 ? 0 : 1)).on('error', () => process.exit(1))"

CMD ["node", "dist/app.js"]
