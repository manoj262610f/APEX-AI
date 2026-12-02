FROM node:22-slim

WORKDIR /app

# Copy package manifests first for layer caching
COPY package.json ./

# Install dependencies (includes tsx/vite needed to build dist and run TypeScript server)
RUN npm install --no-audit --no-fund

# Copy application source and Firebase config
COPY . .

# Build production frontend bundle into dist/
RUN npm run build

# Enforce safe production runtime & DEMO-locked defaults
ENV HOST=0.0.0.0
ENV NODE_ENV=production
ENV PORT=8080
ENV TRADING_MODE=DEMO
ENV DELTA_REST_BASE_URL=https://cdn-ind.testnet.deltaex.org
ENV DELTA_WS_URL=wss://socket-ind-pub.testnet.deltaex.org

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Run Express + WebSocket + Delta Testnet worker on Cloud Run's PORT
CMD ["npx", "tsx", "server.ts"]
