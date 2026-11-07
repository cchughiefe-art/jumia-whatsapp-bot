FROM node:24-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && mkdir -p /app/data && chown -R node:node /app
COPY --chown=node:node src ./src
USER node
ENV DATA_DIR=/app/data
VOLUME /app/data
CMD ["node", "src/main.js"]

