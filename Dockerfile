FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    default-jdk-headless \
    python3 \
    gcc \
    g++ \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install

COPY . .
RUN npm run build

ENV NODE_ENV=production
EXPOSE 10000

CMD ["npx", "tsx", "server.ts"]
