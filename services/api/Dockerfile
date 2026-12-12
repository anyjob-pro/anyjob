# AnyJob API — free-host ready (Render / Railway / Fly / any Docker host).
FROM node:20-bookworm-slim
WORKDIR /app
# better-sqlite3 native build tools (removed-prune keeps image lean)
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
ENV NODE_ENV=production
# PORT is injected by the host (Render/Railway provide $PORT); app defaults to 8787.
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.js"]
