FROM node:22-bookworm-slim

# Install OpenJDK, Python 3, and GCC/G++ for fast local compilation on Render
RUN apt-get update && apt-get install -y --no-install-recommends \
    default-jdk-headless \
    python3 \
    gcc \
    g++ \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --legacy-peer-deps

COPY . .
RUN npm run build

ENV NODE_ENV=production
EXPOSE 10000

CMD ["./node_modules/.bin/tsx", "server.ts"]
