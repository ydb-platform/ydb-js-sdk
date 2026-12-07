FROM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS runtime

FROM runtime AS deps
WORKDIR /sdk
COPY . .
RUN npm ci --ignore-scripts --no-audit --no-fund

FROM runtime
COPY --from=deps /sdk/node_modules /opt/sdk/node_modules
COPY --from=deps /sdk/package-lock.json /opt/sdk/package-lock.json
