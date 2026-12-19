# A complete node with its own Tor onion address. Needs no domain or open port.
FROM node:26-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends tor && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-fund --no-audit
COPY *.js seeds.json ./
COPY web ./web
RUN mkdir /data && chown node /data
USER node
VOLUME /data
EXPOSE 8800
ENTRYPOINT ["node", "blurit.js", "--data", "/data", "--bind", "0.0.0.0"]
CMD ["--tor"]
