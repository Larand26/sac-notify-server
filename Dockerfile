# ---- Build: compila o TypeScript com tsup ----
FROM node:22-alpine AS build
WORKDIR /app

COPY package*.json ./
RUN npm install

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---- Runtime: só dependências de produção + dist ----
FROM node:22-alpine
WORKDIR /app

ENV NODE_ENV=production \
    PORT=3004 \
    DATA_DIR=/app/data \
    TZ=America/Sao_Paulo

RUN apk add --no-cache tzdata

COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist

# Fila persistente (fila.json) fica no volume
RUN mkdir -p /app/data && chown -R node:node /app/data
VOLUME ["/app/data"]

USER node
EXPOSE 3004

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3004/status > /dev/null || exit 1

CMD ["node", "dist/server.js"]
