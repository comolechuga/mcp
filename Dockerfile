FROM node:24.22.3-slim AS base
WORKDIR /app
ENV NODE_ENV=production

# Development image: full dependencies, sources mounted by docker compose.
FROM base AS dev
ENV NODE_ENV=development
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
EXPOSE 8080
CMD ["npm", "run", "dev"]

FROM dev AS build
RUN npm run build

# Production image: compiled output and runtime dependencies only.
FROM base AS prod
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/dist ./dist
USER node
ENV PORT=8080
EXPOSE 8080
CMD ["node", "dist/index.js"]
