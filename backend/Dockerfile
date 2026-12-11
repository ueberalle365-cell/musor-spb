FROM node:22-alpine
WORKDIR /app
COPY package.json server.js admin.html ./
ENV DATA_DIR=/data PORT=3000
VOLUME /data
EXPOSE 3000
CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]
