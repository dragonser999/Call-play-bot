FROM node:20-bookworm-slim

RUN apt-get update && apt-get install -y ffmpeg git && rm -rf /var/lib/apt/lists/*
RUN git config --global url."https://github.com/".insteadOf ssh://git@github.com/

WORKDIR /app
COPY package*.json ./
RUN npm install
COPY . .
RUN node fix-caller.mjs

CMD ["node", "index.js"]
