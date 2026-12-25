FROM node:24-slim AS build
WORKDIR /app
COPY cloud/package.json cloud/package-lock.json ./
RUN npm ci
COPY cloud/tsconfig.json ./
COPY cloud/src/ ./src/
RUN npx tsc && npm prune --omit=dev

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules/
COPY --from=build /app/dist ./dist/
COPY remote-ui/ ./remote-ui/
COPY cloud/entrypoint.sh /entrypoint.sh
RUN chmod -R a+rX package.json dist remote-ui && chmod +x /entrypoint.sh && printf '#!/bin/sh\nexec setpriv --reuid=node --regid=node --init-groups node /app/dist/cli.js "$@"\n' > /usr/local/bin/ct-server && chmod +x /usr/local/bin/ct-server
EXPOSE 3800
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD node -e "fetch('http://127.0.0.1:3800/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "dist/index.js"]
