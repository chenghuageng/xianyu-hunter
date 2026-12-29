FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    XIANYU_MONITOR_DATA_DIR=/data \
    HOST=0.0.0.0 \
    PORT=3000 \
    ALLOW_PRIVATE_NETWORK=true \
    ENABLE_NOVNC=true

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    dbus-x11 \
    fluxbox \
    fonts-noto-cjk \
    novnc \
    websockify \
    x11vnc \
    xvfb \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
  && npx playwright install --with-deps chromium \
  && rm -rf /root/.npm /tmp/*

COPY server.mjs README.md ./
COPY lib ./lib
COPY public ./public
COPY scripts ./scripts
COPY deploy/linux/entrypoint.sh ./deploy/linux/entrypoint.sh

RUN chmod +x /app/deploy/linux/entrypoint.sh \
  && mkdir -p /data \
  && chown -R node:node /app /data /ms-playwright

USER node

EXPOSE 3000 6080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/app/deploy/linux/entrypoint.sh"]
