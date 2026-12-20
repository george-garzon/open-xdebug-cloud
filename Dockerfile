FROM node:24-alpine

# openssl generates the self-signed TLS certificate for the IDE port on first start.
RUN apk add --no-cache openssl tini \
 && mkdir -p /data && chown node:node /data

WORKDIR /app
COPY package.json ./
COPY bin ./bin
COPY src ./src
RUN ln -s /app/bin/oxc.js /usr/local/bin/oxc

ENV NODE_ENV=production \
    DATA_DIR=/data \
    XDEBUG_PORT=9020 \
    IDE_PORT=9021 \
    HTTP_PORT=8080

USER node
VOLUME ["/data"]
EXPOSE 9020 9021 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/health >/dev/null || exit 1

ENTRYPOINT ["/sbin/tini", "--", "node", "/app/bin/oxc.js"]
CMD ["server"]
