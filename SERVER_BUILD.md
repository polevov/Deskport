# Сборка серверной части «Дескпорт» (v2.0.0.1) через Docker (только x64)

Сборочный конвейер серверной части (`server-build/`) ориентирован **исключительно на 64-разрядные серверные ОС (`x64` / `amd64` / `x86_64`)**.

Внутри контейнера (`server-build/Dockerfile.builder`) выполняются:
1. Сборка фронтенда (`npm run build` → `dist/`), включая веб-клиент noVNC, дашборды активности и встроенные HTML-инструкции (`/docs/admin-guide.html`, `/docs/user-guide.html`).
2. Компиляция бэкенда `server.ts` (API, аналитика `/api/activity*`, брокер VNC-тикетов, WebSocket-шлюз `/ws/vnc`, диагностика TCP/TLS и Wake-on-LAN) со всеми зависимостями (`express`, `ws`, `pg`, `drizzle-orm`, `dotenv`) в единый файл `server.cjs` через `esbuild` — на целевом сервере **не нужны `node_modules` и доступ к npm**.
3. Упаковка дистрибутива (`server.cjs` + `dist/` + `db/schema.sql` + служба автозапуска) в пакеты под **Windows x64**, **Linux Ubuntu x64** и **Linux openSUSE x64** с генерацией `SHA256SUMS.txt`.

---

## 1. Поддерживаемые платформы (только x64)

| ОС | Архитектура | Цель `TARGETS` | Артефакты в `dist-server/` |
| --- | --- | --- | --- |
| **Windows Server / 10 / 11** | **x64** (`amd64`) | `windows-x64` | `windows/deskport-server-<V>-windows-x64-setup.exe` (NSIS), `.zip` |
| **Linux Ubuntu LTS** | **x64** (`amd64`) | `ubuntu-x64` | `ubuntu/deskport-server_<V>_amd64.deb`, `.tar.gz` |
| **Linux openSUSE** | **x64** (`x86_64`) | `opensuse-x64` | `opensuse/deskport-server-<V>-1.opensuse.x86_64.rpm`, `.tar.gz` |
| **Docker / OCI образ** | `linux/amd64` | `Dockerfile.runtime` | `deskport-server:<V>-x64` + стек `docker-compose.prod.yml` |

> 32-разрядные серверные сборки намеренно не поддерживаются.

---

## 2. Основной способ — установка через Docker Compose

Запуск полного стека (**Дескпорт Сервер x64 + PostgreSQL 16**) с автоматическим подключением каталога клиентских сборок `../dist-clients`:

```bash
cp server-build/packaging/server.env.example server-build/.env
# Задайте SQL_PASSWORD, DESKPORT_TICKET_SECRET и DESKPORT_VAULT_KEY
docker compose -f server-build/docker-compose.prod.yml up -d --build
```

Сборка клиентских пакетов в `dist-clients/` (раздаются со страницы авторизации):
```bash
docker compose -f client/docker-compose.build.yml run --rm --build client-builder
```

---

## 3. Альтернативный способ — сборка серверных пакетов через Docker

### Через Docker Compose (`server-builder`)
```bash
docker compose -f server-build/docker-compose.build.yml run --rm --build server-builder
```

### Выборочная сборка нужных ОС
```bash
VERSION="2.0.0.1" TARGETS="ubuntu-x64 opensuse-x64" \
  docker compose -f server-build/docker-compose.build.yml run --rm --build server-builder
```

### Через `docker build` и `docker run`
```bash
docker build --platform linux/amd64 \
  -f server-build/Dockerfile.builder \
  -t deskport-server-builder:x64 .

mkdir -p ./dist-server
docker run --rm \
  -e VERSION=2.0.0.1 \
  -e TARGETS="all" \
  -v "$(pwd)/dist-server:/out" \
  deskport-server-builder:x64
```

### Экспорт автономного OCI-образа (`linux/amd64`) для air-gapped контура
```bash
docker build --platform linux/amd64 \
  -f server-build/Dockerfile.runtime \
  -t deskport-server:2.0.0.1-x64 .

docker save deskport-server:2.0.0.1-x64 | gzip > deskport-server-2.0.0.1-linux-x64.tar.gz
```

---

## 4. Альтернативный способ — установка пакетов на целевые серверы

На сервере требуются **PostgreSQL 14+** и **Node.js 22 LTS (x64)**.

### Linux Ubuntu x64
```bash
sudo apt-get update && sudo apt-get install -y nodejs ./deskport-server_2.0.0.1_amd64.deb
psql -h 127.0.0.1 -U deskport_admin -d deskport -f /opt/deskport/db/schema.sql
sudo nano /etc/deskport/server.env
sudo systemctl enable --now deskport-server.service
sudo systemctl status deskport-server --no-pager
```

### Linux openSUSE x64
```bash
sudo zypper --no-gpg-checks install -y nodejs22 ./deskport-server-2.0.0.1-1.opensuse.x86_64.rpm
psql -h 127.0.0.1 -U deskport_admin -d deskport -f /opt/deskport/db/schema.sql
sudo nano /etc/deskport/server.env
sudo systemctl enable --now deskport-server.service
sudo systemctl status deskport-server --no-pager
```

### Windows Server / 10 / 11 (x64)
```powershell
.\deskport-server-2.0.0.1-windows-x64-setup.exe /S
psql -h 127.0.0.1 -U deskport_admin -d deskport -f "$env:ProgramFiles\Deskport Server\db\schema.sql"
# Отредактируйте C:\ProgramData\DeskportServer\server.env
Start-ScheduledTask -TaskName "DeskportServer"
```

---

## 5. Проверка целостности и дальнейшая настройка

```bash
cd dist-server && sha256sum -c SHA256SUMS.txt
```

Настройка переменных окружения, Nginx с поддержкой **WebSocket (`/ws/vnc`)**, прав PostgreSQL и резервного копирования описана в [`DEPLOY.md`](./DEPLOY.md).
