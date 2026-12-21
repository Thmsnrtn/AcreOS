# syntax = docker/dockerfile:1

# ──────────────────────────────────────────────
# AcreOS — Multi-stage production Dockerfile
# ──────────────────────────────────────────────

ARG NODE_VERSION=22.23.4
# Deploy-time git SHA. Flows into VITE_GIT_SHA so (1) vite bakes it into the
# client bundle at build and (2) the runtime server reports it at /api/version
# and injects it into window.__ENV__. The version-check self-heal compares the
# two — when a new deploy changes the SHA, every open tab reloads itself onto
# the new build with no manual cache clearing. Defaults to "unknown" for local
# builds that don't pass it.
ARG GIT_SHA=unknown
FROM node:${NODE_VERSION}-slim AS base

LABEL fly_launch_runtime="Node.js"

WORKDIR /app
ENV NODE_ENV="production"

# --- gh CLI build stage ---
# gh IS required at runtime in the prod image: server/services/
# evolutionPrGenerator.ts opens PRs via `gh pr list` / `gh pr create` from
# the Fly machine (Rosy River C3), and server/routes-agent-prereqs.ts
# health-checks `gh auth status`. So it can't be dropped from the final
# stage — but the apt package (cli.github.com stable) is compiled with an
# older Go whose stdlib trails security fixes, so we compile a pinned gh
# release from source with the current patched toolchain.
# CGO_ENABLED=0 → static binary, no extra runtime deps in the final stage.
# Bump GH_VERSION when upstream ships a release built on a patched Go and
# this stage collapses to a version pin.
#
# TOOLCHAIN MAINTENANCE: the Trivy image gate trips on this binary two ways
# (fix exists ⇒ ignore-unfixed doesn't exempt either):
#   1. Go stdlib CVEs → bump the golang image tag. History: 1.26.4 fixed
#      CVE-2026-42504 et al (2026-06); 1.26.5 (crypto/tls + os fixes)
#      bumped 2026-07-08. Check https://go.dev/doc/devel/release first.
#   2. gh's OWN Go module deps → bump GH_VERSION to a release whose go.mod
#      pins the fixed dep. History: CVE-2026-48702 (sigstore/rekor v1.5.0,
#      HIGH — OOM via unbounded gzip decompression) kept the gate red even
#      after the 1.26.5 toolchain bump; gh v2.95.0+ pins rekor v1.5.2, so
#      GH_VERSION v2.93.0 → v2.96.0 on 2026-07-08. Diagnose with the
#      non-gating "Print Trivy findings table" step in security.yml, then
#      `curl proxy.golang.org/github.com/cli/cli/v2/@v/<ver>.mod` to find
#      the first release pinning the fixed version.
#   3. A dep fix NO gh release pins yet → raise that one module here
#      (GH_DEP_OVERRIDES) and build gh from its published module source.
#      `go install pkg@version` cannot take an override, so the stage
#      downloads the release's module, `go get`s the fixed version, and
#      builds. History: 2026-10-11 Trivy went red with no commit on
#      CVE-2026-78667 / CVE-2026-97031 (stdlib net/http, crypto/tls) and
#      CVE-2026-78669 (stdlib AND golang.org/x/net http2). Go 1.26.9 fixes
#      the stdlib half; x/net is fixed in v0.60.0, but every gh release up
#      to v2.102.0 still pins v0.58.0 — so 1.26.6 → 1.26.9 plus the
#      x/net override. Drop an override once GH_VERSION's go.mod pins it.
#      2026-10-21: red again with no commit on CVE-2026-111943 (HIGH, stdlib
#      crypto/x509, fixed 1.26.10 / 1.27.3) in usr/bin/gh — the only finding
#      in the image. 1.26.9 → 1.26.10 (golang:1.26.10-bookworm, published
#      2026-10-21); no gh or dep change needed.
#      2026-11-07: red again with no commit on CVE-2026-78661 (HIGH,
#      golang.org/x/net/html DoS, fixed 0.62.0) in usr/bin/gh — the only
#      finding in the image (Security Scanning was green on main 07de793
#      2026-11-06). Override x/net v0.60.0 → v0.62.0 (published 2026-10-27;
#      go directive 1.26.0, fits this toolchain). `go get` also lifts
#      x/crypto, x/sys, x/term, x/text, x/mod, x/sync, x/tools to the
#      versions x/net v0.62.0 requires; build verified locally with
#      go1.26.10 (`go version -m`: x/net v0.62.0).
#      2026-11-19: red again with no commit on CVE-2026-97054 (HIGH, stdlib
#      net/http, fixed 1.26.11 / 1.27.4) in usr/bin/gh — the only finding
#      in the image. 1.26.10 → 1.26.11 (golang:1.26.11-bookworm, published
#      2026-11-10); no gh or dep change needed.
#      2026-12-11: red again with no commit on CVE-2026-116591 (HIGH,
#      github.com/klauspost/compress zstd DoS via crafted input, fixed
#      1.20.2) in usr/bin/gh — the only finding in the image, surfaced by
#      a Trivy DB refresh (the identical binary scanned clean the same
#      day). gh v2.99.0 pins klauspost/compress v1.19.2, so add the fixed
#      version to GH_DEP_OVERRIDES alongside x/net (the 2026-11-07
#      mechanism); compress 1.20.2's go directive is 1.25, fits this
#      toolchain.
#      2026-12-16: red again with no commit on CVE-2026-97044, -97047,
#      -97048, -97049 and -97053 (HIGH, stdlib net/http, mime and IDNA,
#      fixed 1.26.12 / 1.27.5; -97044 and -97047 also in golang.org/x/net,
#      fixed 0.64.0) in usr/bin/gh, the only findings in the image.
#      1.26.11 → 1.26.12 (golang:1.26.12-bookworm, published 2026-12-08)
#      and x/net v0.62.0 → v0.64.0 (published 2026-12-08; go directive
#      1.26.0, fits this toolchain). The x/net check below now asserts the
#      version, as the compress check already did.
#      The build asserts the overridden VERSION, not just the module's
#      presence: a presence check passes on the vulnerable v1.19.2 too, so a
#      dropped or ignored override would only surface at the next scan.
#      GOTOOLCHAIN=local: gh's go.mod carries `toolchain go1.26.7`, and the
#      default auto mode can build with THAT instead of this image's Go,
#      silently undoing step 1 (seen locally: binary reported go1.26.7).
# (Known residual: in-toto-golang v0.9.0 is vendored by gh upstream —
# GHSA-pmwq-pjrm-6p5r, MEDIUM, below the image scan's CRITICAL/HIGH gate;
# clears when gh bumps the dep.)
FROM golang:1.26.12-bookworm AS gh-build
ARG GH_VERSION=v2.99.0
ARG GH_DEP_OVERRIDES="golang.org/x/net@v0.64.0 github.com/klauspost/compress@v1.20.2"
ENV GOTOOLCHAIN=local CGO_ENABLED=0
WORKDIR /src
RUN set -eux; \
    dir="$(go mod download -json "github.com/cli/cli/v2@${GH_VERSION}" | sed -n 's/^[[:space:]]*"Dir": "\(.*\)",$/\1/p')"; \
    test -n "$dir"; \
    cp -r "$dir" gh; chmod -R u+w gh; cd gh; \
    for dep in ${GH_DEP_OVERRIDES}; do go get "$dep"; done; \
    go mod tidy; \
    go build -trimpath -ldflags "-X github.com/cli/cli/v2/internal/build.Version=${GH_VERSION#v}" -o /go/bin/gh ./cmd/gh; \
    /go/bin/gh --version; \
    go version -m /go/bin/gh | grep -E 'golang.org/x/net[[:space:]]+v0\.64\.0'; \
    go version -m /go/bin/gh | grep -E 'github.com/klauspost/compress[[:space:]]+v1\.20\.2'; \
    test "$(go version /go/bin/gh | awk '{print $2}')" = "$(go env GOVERSION)"

# --- Build stage ---
FROM base AS build

# Re-declare to bring the global ARG into this stage's scope, then expose it
# as VITE_GIT_SHA so `vite build` bakes it into the client bundle.
ARG GIT_SHA
ENV VITE_GIT_SHA=${GIT_SHA}

RUN apt-get update -qq && \
    apt-get install --no-install-recommends -y build-essential node-gyp pkg-config python-is-python3

COPY package-lock.json package.json ./
RUN npm ci --include=dev --legacy-peer-deps

COPY . .
# The build stage had NO heap limit, so `npm run build` (vite client bundle of
# ~740 tsx files + esbuild server/worker, all in one Node process) hit Node's
# default ~2GB cap and OOM'd intermittently on the Fly remote builder — failing
# 3 deploys on 2026-06-18 alone, each cleared only by a manual retry. Raise the
# build-stage heap so it has headroom. (Distinct from the runtime NODE_OPTIONS
# in the production stage below, and from `npm run check`'s ceiling, which is
# HEAP_CEILING_MB in scripts/lib/heap-ceiling.mjs — currently 6144, not 8GB.)
RUN NODE_OPTIONS="--max-old-space-size=4096" npm run build
RUN npm prune --omit=dev --legacy-peer-deps

# --- Production stage ---
FROM base

# Re-declare so the runtime server (process.env.VITE_GIT_SHA) reports the same
# SHA the client bundle was built with — /api/version and window.__ENV__.
ARG GIT_SHA
ENV VITE_GIT_SHA=${GIT_SHA}

# Chromium for puppeteer-core (browser automation features) + git for
# Rosy River C3 — the evolution pipeline pushes branches and opens PRs from
# this machine, which needs git + gh + GH_TOKEN (or `gh auth login`) at
# runtime. node:slim ships with neither. gh itself comes from the gh-build
# stage above (compiled against the patched Go toolchain — see that stage's
# comment), NOT from the cli.github.com apt repo, so the keyring/repo
# bootstrap (and its gnupg dependency) is gone.
# `apt-get upgrade` first: node:slim base tags lag Debian security updates
# (e.g. openssl/libssl3 and chromium HIGH CVEs flagged by the Trivy image
# gate), so we pull the current patch level at build time rather than
# shipping whatever the base image froze.
#
# PostgreSQL client programs: the daily off-provider backup (server/jobs/
# dbBackup.ts) runs pg_dump and the weekly restore proof (backupRestoreVerify.ts)
# runs psql, from THIS image. Until 2026-12-06 it carried neither, so the job
# could not have produced a backup on the day its bucket was provisioned.
# The job picks the client whose major version equals the server's and refuses
# any other (server/utils/pgClientTools.ts), so every major the database could
# be on is installed side by side under /usr/lib/postgresql/<major>/bin:
# PG_CLIENT_MAJORS. They come from the PostgreSQL project's apt repository
# (Debian itself carries one major per release); `postgresql-common` is the
# Debian package that ships that repository's signing key and setup script, so
# no key is fetched over the network. The "PostgreSQL client programs in the
# built image" step in ci.yml runs each one in the image it just built.
#
# postgresql-common depends on Debian's ssl-cert, whose install generates a
# self-signed "snakeoil" private key in /etc/ssl/private. This image runs no
# PostgreSQL server and the clients need neither package, so both are purged
# once the clients are in, and the key is removed by name in case a future
# ssl-cert stops removing it on purge. Trivy's secret scan flagged that key as
# a HIGH finding on the first build that carried it; the ci.yml step asserts
# the image holds no private key in /etc/ssl/private.
ARG PG_CLIENT_MAJORS="15 16 17"
RUN apt-get update -qq && \
    apt-get upgrade -y -qq && \
    apt-get install --no-install-recommends -y chromium chromium-sandbox git curl ca-certificates postgresql-common && \
    /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y && \
    for major in ${PG_CLIENT_MAJORS}; do apt-get install --no-install-recommends -y "postgresql-client-${major}" || exit 1; done && \
    apt-get purge -y -qq --auto-remove postgresql-common ssl-cert && \
    rm -f /etc/ssl/private/ssl-cert-snakeoil.key /etc/ssl/certs/ssl-cert-snakeoil.pem && \
    rm -rf /var/lib/apt/lists /var/cache/apt/archives

COPY --from=gh-build /go/bin/gh /usr/bin/gh

# The npm CLI bundled with the node base image vendors its own copies of
# tar/minimatch/glob/picomatch, which routinely trail their CVE fixes and
# trip the HIGH gate in the Trivy image scan. Refreshing npm itself pulls
# the patched vendored tree. Runtime app deps are unaffected (installed in
# the build stage from package-lock.json).
RUN npm install -g npm@latest && npm cache clean --force

# npm's OWN vendored undici trails its CVE fixes: npm 12.2.1 (latest as of
# 2026-10-30) still bundles undici 6.29.0, which carries 3 HIGH CVEs fixed in
# 6.29.1 (CVE-2026-109383, CVE-2026-109869, CVE-2026-87018) and trips the
# Trivy image gate. npm can't be dropped from the runtime image (the server
# shells out to npm/npx — server/worker.ts, external-watch/npmWatch.ts,
# codebaseMonitor.ts), so replace the vendored copy in place. The app's own
# undici (from package-lock.json) is unaffected.
# RE-REVIEW: drop this step once an npm release vendors undici >= 6.29.1
# (check: `npm pack npm@latest` and read package/node_modules/undici/package.json).
# (--pack-destination, not `cd /tmp`: a RUN that cd's trips Trivy DS-0013.)
RUN npm pack undici@6.29.1 --silent --pack-destination /tmp && rm -rf /usr/local/lib/node_modules/npm/node_modules/undici && mkdir /usr/local/lib/node_modules/npm/node_modules/undici && tar -xzf /tmp/undici-6.29.1.tgz -C /usr/local/lib/node_modules/npm/node_modules/undici --strip-components=1 && rm /tmp/undici-6.29.1.tgz && npm --version

COPY --from=build /app /app

EXPOSE 5000

ENV PUPPETEER_EXECUTABLE_PATH="/usr/bin/chromium"
# Runtime-only heap cap for the Node server (Fly machine sizing, 2gb VM). This
# ENV is declared in the final production stage; the build stage sets its own
# larger heap inline on the `npm run build` line above, so the two never
# interfere — this one only bounds the `node dist/index.cjs` CMD at runtime.
ENV NODE_OPTIONS="--max-old-space-size=3584"

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://localhost:5000/api/health/cached').then(r=>{if(!r.ok)throw 1}).catch(()=>process.exit(1))"

# Task #132: Run as non-root user for container security
# node:slim ships with a built-in "node" user (uid 1000)
USER node

CMD ["node", "dist/index.cjs"]
