# Self-contained image: build plugin-sifang's dist from source, then keep only production runtime files.
# Same pinned base as risu-nde (already local; Docker Hub pulls time out on this network).
# registry.npmjs.org is unstable from build containers here; npmmirror answers in milliseconds.
FROM node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS build
WORKDIR /app
ARG NPM_REGISTRY=https://registry.npmmirror.com
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_NPM_REGISTRY=${NPM_REGISTRY} \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 CI=1
# pnpm 11 ignores npm_config_registry; the user-level .npmrc is what it reads.
RUN printf 'registry=%s\n' "$NPM_REGISTRY" > /root/.npmrc && corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/plugin-risu/package.json ./packages/plugin-risu/
COPY packages/plugin-sifang/package.json ./packages/plugin-sifang/
COPY packages/server/package.json ./packages/server/
RUN --mount=type=cache,id=pnpm-build,target=/root/.local/share/pnpm/store \
    pnpm --filter @witch-paintbox/plugin-sifang install --frozen-lockfile
COPY packages/plugin-sifang ./packages/plugin-sifang
RUN pnpm --filter @witch-paintbox/plugin-sifang build

FROM node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4
WORKDIR /app
ARG NPM_REGISTRY=https://registry.npmmirror.com
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_NPM_REGISTRY=${NPM_REGISTRY} \
    CI=1 NODE_ENV=production
RUN printf 'registry=%s\n' "$NPM_REGISTRY" > /root/.npmrc && corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/plugin-risu/package.json ./packages/plugin-risu/
COPY packages/plugin-sifang/package.json packages/plugin-sifang/manifest.json packages/plugin-sifang/style.css ./packages/plugin-sifang/
COPY packages/server/package.json ./packages/server/
# sharp 0.35 ships musl linux-x64 prebuilds (@img/sharp-linuxmusl-x64 in the lockfile), so alpine works.
RUN --mount=type=cache,id=pnpm-prod,target=/root/.local/share/pnpm/store \
    pnpm --filter @witch-paintbox/server... install --prod --frozen-lockfile
COPY packages/server/*.mjs packages/server/*.js packages/server/*.html packages/server/*.css ./packages/server/
COPY --from=build /app/packages/plugin-sifang/dist ./packages/plugin-sifang/dist
COPY packages/plugin-sifang/pet ./packages/plugin-sifang/pet
USER node
ENV PAINTBOX_HOST=0.0.0.0 PAINTBOX_DATA_DIR=/data
EXPOSE 4783
CMD ["node", "packages/server/index.mjs"]