FROM node:24-bookworm-slim AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json webpack.cloud.config.cjs ./
COPY src ./src
RUN npm run cloud:build

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production CODEMAP_HOST=0.0.0.0 CODEMAP_STATE_DIR=/var/lib/codemap PORT=8080
RUN install -d -m 0700 -o node -g node /var/lib/codemap
COPY --from=build /build/dist/cloud.js ./cloud.js
COPY --from=build /build/dist/cloud-web ./cloud-web
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>{if(!r.ok)process.exitCode=1}).catch(()=>{process.exitCode=1})"
CMD ["node", "cloud.js"]
