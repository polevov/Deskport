# Дескпорт — Инструкция по развертыванию и администрированию

**Дескпорт** — автономная корпоративная консоль удалённого доступа VNC/RFB (ОАО «Уралтрубпром») с веб-клиентом (noVNC), прямым десктопным просмотрщиком (TLS 1.3), управлением пользователями, матрицей прав, диагностикой TCP/TLS и Wake-on-LAN.

---

## 1. Системные требования

- **Сервер приложений:** Linux x64 (Ubuntu 22.04/24.04, Debian 12, openSUSE Leap, Astra Linux 1.8) или Windows Server x64; от 2 vCPU и 1–2 ГБ RAM.
- **Node.js:** 22 LTS или выше.
- **СУБД:** PostgreSQL 14 или выше.
- **Обратный прокси (рекомендуется):** Nginx / HAProxy с TLS-сертификатом компании и обязательной поддержкой WebSocket (`Upgrade`).

### Сетевые порты

| Направление | Порт | Назначение |
| --- | --- | --- |
| Клиенты / браузер → прокси | `443/TCP` | HTTPS-консоль, REST API и WebSocket `/ws/vnc` |
| Прокси → Дескпорт сервер | `3000/TCP` | Внутренний HTTP/WS-порт приложения |
| Дескпорт сервер → PostgreSQL | `5432/TCP` | База данных и журнал аудита |
| Дескпорт сервер → хост-агенты | `5950/TCP` | TLS 1.3 VNC для веб-сессий и диагностики TCP/TLS |
| Десктопный просмотрщик → хост-агенты | `5950/TCP` | Прямое подключение по TLS 1.3 (минуя видеопоток через сервер) |
| Дескпорт сервер → подсети ПК | `9/UDP` | Broadcast Wake-on-LAN (Magic Packet) |

> Для работы Wake-on-LAN между подсетями настройте направленный broadcast (IP helper) или разместите сервер в целевом L2-сегменте.

---

## 2. Основной способ развёртывания — Docker Compose

На сервере требуются **Docker Engine 24+** и плагин `docker compose` v2 (устанавливать Node.js, PostgreSQL или Go на хост не требуется).

### Запуск сервера (Дескпорт + PostgreSQL 16)
```bash
cp server-build/packaging/server.env.example server-build/.env
# Отредактируйте server-build/.env: задайте SQL_PASSWORD, DESKPORT_TICKET_SECRET и DESKPORT_VAULT_KEY
docker compose -f server-build/docker-compose.prod.yml up -d --build
```

### Сборка клиентов (агент и просмотрщик)
```bash
docker compose -f client/docker-compose.build.yml run --rm --build client-builder
```

Готовые дистрибутивы сохраняются в `dist-clients/`, автоматически подключаются в контейнер сервера (`../dist-clients:/app/dist-clients:ro`) и становятся доступны для скачивания со страницы входа (`*-setup.exe`, `*.deb`, `*.rpm`).

### Обновление и просмотр логов
```bash
docker compose -f server-build/docker-compose.prod.yml up -d --build
docker compose -f server-build/docker-compose.prod.yml logs --tail=50 deskport-server
```

---

## 3. Альтернативный способ — напрямую на хосте (Node.js + PostgreSQL + systemd)

Используется, если запуск контейнеров невозможен. Для готовых пакетов `.deb`/`.rpm`/`.exe` и сборки в закрытом контуре см. [`SERVER_BUILD.md`](./SERVER_BUILD.md) и [`CLIENTS_BUILD.md`](./CLIENTS_BUILD.md).

### Сборка приложения (Node.js)
```bash
npm install
npm run lint
npm run build
```

### Подготовка PostgreSQL

```sql
CREATE DATABASE deskport;

CREATE USER deskport_admin WITH PASSWORD 'STRONG_ADMIN_DB_PASSWORD';
GRANT ALL PRIVILEGES ON DATABASE deskport TO deskport_admin;

CREATE USER deskport_app WITH PASSWORD 'STRONG_APP_DB_PASSWORD';
GRANT CONNECT ON DATABASE deskport TO deskport_app;
```

После применения схемы выдайте сервисному пользователю права только на данные (без изменения структуры и удаления журнала аудита):

```sql
\c deskport
GRANT USAGE ON SCHEMA public TO deskport_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO deskport_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO deskport_app;
ALTER DEFAULT PRIVILEGES FOR ROLE deskport_admin IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO deskport_app;
ALTER DEFAULT PRIVILEGES FOR ROLE deskport_admin IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO deskport_app;
```

### Конфигурация `.env` и схема БД

Создайте `/opt/deskport/.env` (`chmod 600 /opt/deskport/.env`):

```env
NODE_ENV=production
PORT=3000

# Подключение к PostgreSQL
SQL_HOST=127.0.0.1
SQL_DB_NAME=deskport
SQL_USER=deskport_app
SQL_PASSWORD=STRONG_APP_DB_PASSWORD

# Администратор схемы (только для drizzle-kit push)
SQL_ADMIN_USER=deskport_admin
SQL_ADMIN_PASSWORD=STRONG_ADMIN_DB_PASSWORD

# Постоянные ключи подписи VNC-тикетов и шифрования хранилища (openssl rand -hex 32)
DESKPORT_TICKET_SECRET=CHANGE_ME_HEX_64
DESKPORT_VAULT_KEY=CHANGE_ME_HEX_64

# Параметры WebSocket-шлюза и подключения к агентам
VNC_WS_PROXY_ENABLED=true
VNC_AGENT_TLS=true
VNC_AGENT_PRELUDE=ticket

# Необязательно: фиксированный администратор из окружения.
# Оставьте пустыми, чтобы настроить первого администратора через веб-интерфейс.
ADMIN_USERNAME=
ADMIN_PASSWORD=
```

Применение схемы БД (после установки и после обновлений):
```bash
cd /opt/deskport
npx drizzle-kit push --config=src/db/drizzle.config.ts
```

> При старте сервера также автоматически проверяются и создаются недостающие колонки VNC и триггер `audit_events_append_only`, защищающий журнал аудита от изменения и удаления.

### Запуск сервиса через systemd
```ini
[Unit]
Description=Deskport — Remote Access & Management Console
After=network.target postgresql.service

[Service]
Type=simple
WorkingDirectory=/opt/deskport
EnvironmentFile=/opt/deskport/.env
ExecStart=/usr/bin/npx tsx server.ts
Restart=always
RestartSec=5
User=deskport
Group=deskport
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/opt/deskport

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now deskport
sudo systemctl status deskport --no-pager
```

---

## 4. Обратный прокси Nginx (HTTPS + WebSocket `/ws/vnc`)

> Секция `location /ws/vnc` с заголовками `Upgrade` и `Connection "upgrade"` **обязательна** для работы веб-клиента noVNC.

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl http2;
    server_name deskport.corp.local;

    ssl_certificate     /etc/nginx/certs/deskport.crt;
    ssl_certificate_key /etc/nginx/certs/deskport.key;

    # WebSocket-прокси для веб-сессий VNC/RFB
    location /ws/vnc {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_buffering off;
    }

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

---

## 5. Первичный запуск и эксплуатация

1. Откройте `https://deskport.corp.local` и создайте главного администратора (если `ADMIN_PASSWORD` не задан). После инициализации форма блокируется.
2. Настройте группы доступа, группы компьютеров (порт VNC, тихий режим / запрос подтверждения, требование 2FA) и матрицу правил. При необходимости задайте права для встроенной группы **«Все компьютеры»** (`ALL-DEVICES`).
3. Разверните агенты на рабочих станциях, указав только адрес сервера — они автоматически зарегистрируются через `/api/client/heartbeat` и закрепят SHA-256 отпечаток своего TLS-сертификата. Поддерживаются тихие параметры NSIS (`/S /SERVER=... /GROUP=... /PORT=5950`) на Windows и переменные окружения `DESKPORT_SERVER_URL`, `DESKPORT_GROUP_CODE`, `DESKPORT_VNC_PORT`, `DESKPORT_INSECURE_TLS` при установке `.deb`/`.rpm` на Linux.
4. Для проверки связи с хостом используйте кнопку диагностики в карточке/строке ПК (`POST /api/devices/:id/diagnose`) либо локально `deskport-agent --check-server`.
5. Для удалённого включения (Wake-on-LAN) убедитесь, что в тегах ПК присутствует `mac=AA:BB:CC:DD:EE:FF` (или укажите MAC при запуске WoL).
6. Контролируйте загрузку операторов и ПК в разделе **«Активность»** (`/api/activity`, экспорт CSV `/api/activity/export`): администраторы видят общую и личную статистику, руководители (`manager`) — личную в консоли, а обычные пользователи (`user`) после входа сразу попадают в личный кабинет **«Моя активность»**.
7. Встроенная документация доступна по адресам `/docs/admin-guide.html` (администратору) и `/docs/user-guide.html` (пользователям).

---

## 6. Проверка безопасности и типовые проблемы

- **Веб-сессия сразу закрывается (`ws=4403`):** проверьте, что отпечаток TLS-сертификата хост-агента совпадает с сохранённым в карточке ПК (после переустановки агента обновите heartbeat или проверьте через диагностику).
- **Нет изображения в браузере через Nginx:** убедитесь, что в Nginx добавлена секция `location /ws/vnc` с `Upgrade`, `Connection "upgrade"`, `proxy_buffering off` и длинным `proxy_read_timeout`.
- **Тикеты перестают работать после перезапуска:** задайте постоянный `DESKPORT_TICKET_SECRET` в `.env`.
- **Агент на Windows не регистрируется:** проверьте службу `Get-Service DeskportAgent`, запустите `deskport-agent.exe --check-server` и изучите `C:\ProgramData\Deskport\agent.log`.
- **Просмотрщик с `--cli --connect` сразу завершается:** это штатный тест рукопожатия (TLS 1.3 + тикет + RFB 3.8); для графического окна запускайте `deskport-vnc-viewer` без `--cli` (или с `--gui`). Проверить версию сборки можно через `deskport-vnc-viewer --version`.

---

## 7. Резервное копирование и восстановление

```bash
# Бэкап
pg_dump -h 127.0.0.1 -U deskport_admin -Fc deskport > /backup/deskport_$(date +%F).dump

# Восстановление
pg_restore -h 127.0.0.1 -U deskport_admin -d deskport --clean --if-exists /backup/deskport_YYYY-MM-DD.dump
```

- **Аварийный сброс доступа администратора:** временно задайте `ADMIN_USERNAME` и `ADMIN_PASSWORD` в `.env`, перезапустите сервис, войдите и обновите пароли в консоли, затем удалите переменные из `.env` и снова перезапустите сервис.
