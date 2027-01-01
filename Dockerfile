FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    CHROME_PATH=/usr/bin/chromium

# Chromium from Debian (puppeteer-core does not download a browser itself)
RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium fonts-liberation ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .

CMD ["node", "index.js", "--reset-session"]
