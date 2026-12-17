# syntax=docker/dockerfile:1.7

# Stage 1: build the static single-page app.
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --no-audit --no-fund

COPY index.html tsconfig.json vite.config.ts ./
COPY public ./public
COPY canvas ./canvas
COPY src ./src

RUN npm run build

# Stage 2: serve Studio and pass OvertCMS Core's planes through, keeping the browser's Host.
FROM nginx:1.31-alpine AS runner
# Core origin, read at container start (nginx envsubst template). Override with -e OVERTCMS_API_URL=...
ENV OVERTCMS_API_URL=http://overt-cms-core:8080
# Optional, read at start into /studio-config.json: the canvas page and colours.
ENV STUDIO_CANVAS_URL="" \
    STUDIO_THEME=""
# Optional: more plain-http origins the browser may call (the CSP's connect-src), space separated,
# e.g. "http://gpu.example.com:11434". Studio, https and localhost are always allowed. Defined even
# when empty: nginx's template needs it.
ENV STUDIO_CONNECT_SRC=""

COPY docker/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY docker/40-studio-config.sh /docker-entrypoint.d/40-studio-config.sh
RUN chmod 0755 /docker-entrypoint.d/40-studio-config.sh
COPY --from=builder /app/dist /usr/share/nginx/html
COPY LICENSE NOTICE /usr/share/licenses/overtcms-admin-studio/

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
