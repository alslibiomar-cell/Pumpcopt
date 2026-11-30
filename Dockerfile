FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
COPY candidates.json ./
ENV DATA_DIR=/data NODE_ENV=production
CMD ["node", "--experimental-strip-types", "src/main.ts"]
