# Сборка серверной части «Дескпорт» через Docker (только x64)

Сборочный конвейер серверной части (`server-build/`) устроен по тому же принципу, что и сборка клиентов (`client/`), но ориентирован **исключительно на 64-разрядные серверные ОС (`x64` / `amd64` / `x86_64`)**.

Внутри Docker-контейнера (`server-build/Dockerfile.builder`) выполняются:
1. Сборка фронтенда (`npm run build` → `dist/`).
2. Компиляция и упаковка бэкенда `server.ts` со всеми зависимостями (`express`, `pg`, `drizzle-orm`, `dotenv`) в единый автономный файл `server.cjs` через `esbuild` — целевым серверам **не нужны `node_modules` и доступ к npm**.
3. Встраивание официальных 64-битных служб сигналинга и ретрансляции **`hbbs` + `hbbr`** (порты `21115–21119`) прямо в дистрибутивы для Linux и Windows (версия задаётся через `RUSTDESK_SERVER_VERSION`, по умолчанию `1.1.14`).
4. Упаковка готового дистрибутива (`server.cjs` + `dist/` + `db/schema.sql` + `bin/hbbs` + `bin/hbbr` + службы автозапуска) в нативные пакеты под **Windows x64**, **Linux Ubuntu x64** и **Linux openSUSE x64**, плюс генерация `SHA256SUMS.txt`.

---

## 1. Поддерживаемые платформы (только x64)

| ОС | Архитектура | Цель `TARGETS` | Готовые артефакты в `dist-server/` |
| --- | --- | --- | --- |
| **Windows Server / 10 / 11** | **x64** (`amd64`) | `windows-x64` | `windows/deskport-server-<V>-windows-x64-setup.exe` (NSIS), `.zip` |
| **Linux Ubuntu LTS** | **x64** (`amd64`) | `ubuntu-x64` | `ubuntu/deskport-server_<V>_amd64.deb`, `.tar.gz` |
| **Linux openSUSE** | **x64** (`x86_64`) | `opensuse-x64` | `opensuse/deskport-server-<V>-1.opensuse.x86_64.rpm`, `.tar.gz` |
| **Docker / OCI образ** | `linux/amd64` | `Dockerfile.runtime` | Образ `deskport-server:<V>-x64` + стек `docker-compose.prod.yml` |

> 32-разрядные серверные сборки намеренно не поддерживаются; в NSIS-установщике Windows и PowerShell-скрипте установлена явная проверка 64-битной ОС.

---

## 2. Быстрая сборка всех серверных пакетов x64 через Docker

### Вариант А: Через Docker Compose (рекомендуется)

Из корневого каталога проекта выполните:

```bash
docker compose -f server-build/docker-compose.build.yml run --rm --build server-builder
```

Готовые дистрибутивы появятся в `./dist-server/`:

```text
dist-server/
├── SHA256SUMS.txt
├── windows/
│   ├── deskport-server-1.4.0-windows-x64-setup.exe
│   └── deskport-server-1.4.0-windows-x64.zip
├── ubuntu/
│   ├── deskport-server_1.4.0_amd64.deb
│   └── deskport-server-1.4.0-ubuntu-x64.tar.gz
└── opensuse/
    ├── deskport-server-1.4.0-1.opensuse.x86_64.rpm
    └── deskport-server-1.4.0-opensuse-x64.tar.gz
```

### Вариант Б: Выборочная сборка нужных платформ (`TARGETS`)

```bash
# Только Linux x64 (.deb + .rpm):
VERSION="1.4.0" TARGETS="ubuntu-x64 opensuse-x64" \
  docker compose -f server-build/docker-compose.build.yml run --rm --build server-builder

# Только Windows x64:
VERSION="1.4.0" TARGETS="windows-x64" \
  docker compose -f server-build/docker-compose.build.yml run --rm --build server-builder
```

### Вариант В: Чистый `docker build` и `docker run`

```bash
docker build --platform linux/amd64 \
  -f server-build/Dockerfile.builder \
  -t deskport-server-builder:x64 .

mkdir -p ./dist-server
docker run --rm \
  -e VERSION=1.4.0 \
  -e TARGETS="all" \
  -v "$(pwd)/dist-server:/out" \
  deskport-server-builder:x64
```

---

## 3. Сборка и запуск готового Docker-образа сервера (`linux/amd64`)

Если сервер разворачивается в контейнере (без `.deb`/`.rpm`/`.exe`):

```bash
# Сборка минимального runtime-образа на Node.js 22 Alpine (linux/amd64)
docker build --platform linux/amd64 \
  -f server-build/Dockerfile.runtime \
  -t deskport-server:1.4.0-x64 .

# Экспорт образа для переноса в закрытый контур (air-gapped)
docker save deskport-server:1.4.0-x64 | gzip > deskport-server-1.4.0-linux-x64.tar.gz
```

Запуск полного стека (**Дескпорт Сервер x64 + PostgreSQL 16** с автоматическим применением `db/schema.sql`):

```bash
cp server-build/packaging/server.env.example server-build/.env
# Задайте SQL_PASSWORD и AGENT_ENROLLMENT_TOKEN в server-build/.env
docker compose -f server-build/docker-compose.prod.yml --env-file server-build/.env up -d --build
```

---

## 4. Установка собранных пакетов на целевые серверы x64

На целевом сервере требуются **PostgreSQL 14+** и **Node.js 20/22 LTS (x64)** (установка `npm`-зависимостей не нужна).

### 4.1. Linux Ubuntu x64 (`amd64`)

```bash
# 1. Установка пакета
sudo apt-get update && sudo apt-get install -y nodejs ./deskport-server_1.4.0_amd64.deb

# 2. Инициализация схемы БД PostgreSQL
psql -h 127.0.0.1 -U deskport_admin -d deskport -f /opt/deskport/db/schema.sql

# 3. Заполнение /etc/deskport/server.env (SQL_*, RELAY_PUBLIC_HOST=192.168.10.50:21117, AGENT_ENROLLMENT_TOKEN)
sudo nano /etc/deskport/server.env

# 4. Перезапуск всех 3 встроенных служб (API/консоль + hbbs + hbbr)
sudo systemctl enable --now deskport-hbbs.service deskport-hbbr.service deskport-server.service
sudo systemctl restart deskport-hbbs.service deskport-hbbr.service deskport-server.service
sudo systemctl status deskport-server deskport-hbbs deskport-hbbr --no-pager

# 5. Получить публичный ключ для поля Key в клиентах RustDesk
sudo cat /var/lib/deskport/relay/id_ed25519.pub
```

### 4.2. Linux openSUSE x64 (`x86_64`)

```bash
# 1. Установка RPM-пакета
sudo zypper --no-gpg-checks install -y nodejs22 ./deskport-server-1.4.0-1.opensuse.x86_64.rpm

# 2. Применение SQL-схемы и настройка /etc/deskport/server.env (укажите RELAY_PUBLIC_HOST)
psql -h 127.0.0.1 -U deskport_admin -d deskport -f /opt/deskport/db/schema.sql
sudo nano /etc/deskport/server.env

# 3. Запуск всех 3 служб и вывод публичного ключа
sudo systemctl enable --now deskport-hbbs.service deskport-hbbr.service deskport-server.service
sudo systemctl status deskport-server deskport-hbbs deskport-hbbr --no-pager
sudo cat /var/lib/deskport/relay/id_ed25519.pub
```

### 4.3. Windows Server / Windows 10/11 (x64)

1. Установите **Node.js 22 LTS (x64)** и убедитесь, что `node.exe` доступен в системном `PATH`.
2. Запустите установщик от имени администратора (поддерживается тихий режим `/S` — задачи `DeskportHbbs` и `DeskportHbbr` регистрируются и запускаются автоматически):
   ```powershell
   .\deskport-server-1.4.0-windows-x64-setup.exe /S
   ```
3. Примените схему PostgreSQL:
   ```powershell
   psql -h 127.0.0.1 -U deskport_admin -d deskport -f "$env:ProgramFiles\Deskport Server\db\schema.sql"
   ```
4. Отредактируйте `C:\ProgramData\DeskportServer\server.env` (укажите `SQL_*` и `RELAY_PUBLIC_HOST`), запустите `DeskportServer` и получите ключ:
   ```powershell
   Start-ScheduledTask -TaskName "DeskportServer"
   Get-Content "$env:ProgramData\DeskportServer\relay\id_ed25519.pub"
   ```

---

## 5. Проверка целостности пакетов

```bash
cd dist-server && sha256sum -c SHA256SUMS.txt
```

Подробные рекомендации по настройке прав PostgreSQL, Nginx с TLS, резервному копированию и аварийному восстановлению доступа администратора приведены в [`DEPLOY.md`](./DEPLOY.md).
