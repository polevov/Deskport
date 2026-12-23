# Сборочный Docker-образ для кросс-компиляции хост-агента и просмотрщика оператора «Дескпорт» (VNC/RFB)
FROM golang:1.23-bookworm

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    dpkg \
    rpm \
    file \
    nsis \
    zip \
    tar \
    gzip \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /src

COPY go.mod *.go ./
COPY cmd ./cmd
COPY packaging ./packaging
COPY build-all.sh /usr/local/bin/deskport-build-all

RUN chmod +x /usr/local/bin/deskport-build-all \
    /src/packaging/scripts/postinstall.sh \
    /src/packaging/scripts/preremove.sh \
    /src/packaging/scripts/postinstall-viewer.sh \
    /src/packaging/linux/install-viewer.sh

VOLUME ["/out"]

ENTRYPOINT ["/usr/local/bin/deskport-build-all"]
