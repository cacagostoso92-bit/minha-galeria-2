FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production GOTOHP_PREBUILT=1 PORT=3000
COPY package.json install-gotohp.js ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY upload-server.js upload-engine.js bridge-auth.js ./
USER node
EXPOSE 3000
CMD ["node","upload-server.js"]
