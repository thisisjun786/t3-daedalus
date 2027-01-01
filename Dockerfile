FROM node:22-slim

WORKDIR /app

ENV NODE_ENV=production \
    PORT=8796 \
    DESIGN_MAP_DATA=/data

COPY package.json ./
COPY bin ./bin
COPY src ./src

RUN mkdir -p /data /repos && chown -R node:node /data /repos

USER node

EXPOSE 8796

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8796) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "bin/design-map.mjs", "serve", "--host", "0.0.0.0"]
