# The web application of NeurOptra: the pages and what the browser runs.
#
#   docker build -t neuroptra-web -f deploy/web.Dockerfile frontend
#
# The same image works for every installation. The browser talks to the API through the address the
# pages came from, so no address is built in.

FROM node:24-trixie-slim AS build
WORKDIR /src
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
# Runs after the installation and copies the geometry kernel to public/
COPY scripts ./scripts
RUN npm ci --no-audit --no-fund
COPY . .
ENV NEXT_OUTPUT=standalone
RUN npm run build

FROM node:24-trixie-slim
WORKDIR /app
COPY --from=build /src/.next/standalone ./
COPY --from=build /src/.next/static ./.next/static
COPY --from=build /src/public ./public
# Connections stay open longer here than in the reverse proxy (60 seconds)
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000 \
    KEEP_ALIVE_TIMEOUT=75000
USER node
EXPOSE 3000
CMD ["node", "server.js"]
