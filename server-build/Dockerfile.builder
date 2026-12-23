# Сборочный Docker-образ серверной части «Дескпорт» (LAN VNC/RFB стек, только x64)
FROM --platform=linux/amd64 node:22-bookworm

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    dpkg \
    rpm \
    nsis \
    zip \
    tar \
    gzip \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace

COPY package.json package-lock.json* ./
RUN npm install --legacy-peer-deps

COPY index.html tsconfig.json vite.config.ts server.ts ./
COPY public ./public
COPY src ./src
COPY server-build ./server-build

RUN cp /workspace/server-build/build-server-x64.sh /usr/local/bin/deskport-build-server-x64 \
 && chmod +x /usr/local/bin/deskport-build-server-x64 \
    /workspace/server-build/packaging/deskport-server \
    /workspace/server-build/packaging/scripts/postinstall.sh \
    /workspace/server-build/packaging/scripts/preremove.sh \
    /workspace/server-build/packaging/scripts/generate-self-signed-tls.sh

VOLUME ["/out"]

ENTRYPOINT ["/usr/local/bin/deskport-build-server-x64"]
