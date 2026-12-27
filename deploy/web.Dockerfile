# The web app for deploy/compose.yaml: docker build -f deploy/web.Dockerfile .
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
# (@emoji-mart/react works with React 19 but does not say so)
RUN npm ci --no-audit --no-fund --legacy-peer-deps
COPY . .
ENV STANDALONE=1 NEXT_PUBLIC_WS_URL=/api/ws BACKEND_URL=http://api:4200 NEXT_TELEMETRY_DISABLED=1
RUN npx next build

FROM node:24-alpine
WORKDIR /app
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
ENV NODE_ENV=production PORT=4100 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1
USER node
EXPOSE 4100
CMD ["node", "server.js"]
