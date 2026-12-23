FROM node:22-alpine AS base
WORKDIR /app

# Install OpenSSL required by Prisma query engine on Alpine
RUN apk add --no-cache openssl

COPY package.json package-lock.json* bun.lock* ./
COPY prisma ./prisma/
RUN npm install --legacy-peer-deps

COPY . .
RUN npx prisma generate
RUN npm run build

ENV NODE_ENV=production
EXPOSE 3000

CMD ["sh", "-c", "npx prisma migrate deploy && npx tsx server.ts"]
