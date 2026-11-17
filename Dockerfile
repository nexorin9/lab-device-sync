# Multi-stage build for lab-device-sync (Node 20)
FROM node:20-alpine AS builder

WORKDIR /app

# Install build dependencies for better-sqlite3 native binding
RUN apk add --no-cache python3 make g++

COPY package.json package-lock.json* ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---- runtime stage ----
FROM node:20-alpine AS runtime

WORKDIR /app

# Runtime native deps for better-sqlite3
RUN apk add --no-cache libc6-compat

# Copy only production artifacts
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY package.json ./
COPY openapi.yaml ./
COPY .env.example ./.env.example

# Data dir for DLQ SQLite + raw HL7 replay
RUN mkdir -p /app/data/raw
VOLUME ["/app/data"]

ENV NODE_ENV=production
EXPOSE 2575 8080

CMD ["npm", "run", "start"]