# The API image, used by the e2e test profile (compose.e2e.yaml). Not a production image yet:
# the first deployment (roadmap, after phase 9) revisits it.
# No init process here: compose gives every container one with `init: true`, so the server is
# never PID 1 (see compose.yaml, db service).

# A Dockerfile cannot read package.json, so this major is written here and test/toolchain.test.ts
# fails when it differs from `engines`. Node runs TypeScript directly, so there is no build step.
FROM node:26-slim

WORKDIR /app

# The dependency manifests first, on their own layer: Docker reuses a layer until a file it was
# built from changes, so editing code under src/ skips the install below.
COPY package.json pnpm-lock.yaml ./
# pnpm runs through npx at the exact `packageManager` package.json names (for example pnpm@12.0.0),
# so its version is set in one place. Node 25 stopped shipping corepack, which used to do this.
# --prod skips devDependencies (vitest, biome, typescript): nothing outside the tests imports them.
# Everything the install downloads besides node_modules goes to a build cache mount, which never
# becomes part of the image and is reused by the next build: pnpm itself (npm's cache, moved there
# by npm_config_cache), pnpm's metadata cache, and its package store. In the image they were 300 MB
# of a 344 MB layer. pnpm is therefore absent at runtime; every container starts with `node` directly.
RUN --mount=type=cache,id=watheeq-pnpm,target=/root/.cache \
    npm_config_cache=/root/.cache/npm \
    npx --yes "$(node -p "require('./package.json').packageManager")" \
        install --prod --frozen-lockfile --store-dir /root/.cache/pnpm-store

# What runs: the code, the SQL the migrate script applies, and the contract the server reads at
# runtime to check its own responses (src/platform/contract/contract.ts).
COPY src ./src
COPY migrations ./migrations
COPY contracts ./contracts

# Inside a container, 127.0.0.1 is the container itself, so a server bound there is unreachable
# through a published port; 0.0.0.0 listens on the container's network address too.
ENV HOST=0.0.0.0 PORT=3000
EXPOSE 3000

# Not root: a bug in the app cannot write over the app's own files or the image.
USER node

CMD ["node", "src/server.ts"]
