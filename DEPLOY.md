# Дескпорт — Инструкция по сборке, развертыванию и администрированию

**Дескпорт** — корпоративная консоль управления пользователями, группами доступа, группами компьютеров и матрицей прав удалённого доступа. Приложение полностью автономно и предназначено для работы в закрытом контуре компании (без внешних облачных провайдеров, OAuth и CDN).

---

## 1. Системные требования

- **Сервер приложений:** Linux (Ubuntu 22.04/24.04, Debian 12, Astra Linux 1.8), 2 vCPU, 1+ ГБ RAM.
- **Node.js:** версия 22 LTS или выше.
- **СУБД:** PostgreSQL 14 или выше.
- **Обратный прокси (рекомендуется):** Nginx / HAProxy с внутренним TLS-сертификатом компании.
- **Сетевые порты:** `3000/TCP` (внутренний порт приложения), `443/TCP` (HTTPS на прокси), `5432/TCP` (PostgreSQL).

---

## 2. Сборка приложения

### Вариант А: Сборка напрямую (Node.js)

На сборочном узле (или внутри контура при наличии внутреннего npm-реестра Verdaccio / Nexus):

```bash
# 1. Установка зависимостей
npm install

# 2. Проверка типов TypeScript
npm run lint

# 3. Сборка фронтенда в каталог dist/
npm run build
```

Для переноса в полностью изолированный (air-gapped) контур без доступа к npm упакуйте проект вместе с `node_modules/` и `dist/`:

```bash
tar -czf deskport-release.tar.gz \
  dist \
  node_modules \
  src \
  server.ts \
  package.json \
  tsconfig.json \
  vite.config.ts \
  .env.example
```

---

### Вариант Б: Сборка Docker-образа (для изолированного контура)

Пример `Dockerfile`:

```dockerfile
FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json ./
RUN npm install --legacy-peer-deps
COPY . .
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/src ./src
COPY --from=builder /app/server.ts ./server.ts
EXPOSE 3000
CMD ["npx", "tsx", "server.ts"]
```

Сборка и экспорт образа для переноса в закрытый контур:

```bash
docker build -t deskport:1.0.0 .
docker save deskport:1.0.0 | gzip > deskport-1.0.0.tar.gz
```

Импорт образа на сервере внутри контура:

```bash
gunzip -c deskport-1.0.0.tar.gz | docker load
```

---

## 3. Подготовка базы данных PostgreSQL

Создайте базу данных и разделите права между администратором миграций (`deskport_admin`) и сервисным пользователем приложения (`deskport_app`):

```sql
CREATE DATABASE deskport;

CREATE USER deskport_admin WITH PASSWORD 'STRONG_ADMIN_DB_PASSWORD';
GRANT ALL PRIVILEGES ON DATABASE deskport TO deskport_admin;

CREATE USER deskport_app WITH PASSWORD 'STRONG_APP_DB_PASSWORD';
GRANT CONNECT ON DATABASE deskport TO deskport_app;
```

После применения схемы (см. раздел 4) выдайте приложению права на работу с данными:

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

---

## 4. Конфигурация и применение миграций

Создайте файл `/opt/deskport/.env` (права доступа `chmod 600 /opt/deskport/.env`):

```env
NODE_ENV=production
PORT=3000

# Параметры подключения приложения к PostgreSQL
SQL_HOST=127.0.0.1
SQL_DB_NAME=deskport
SQL_USER=deskport_app
SQL_PASSWORD=STRONG_APP_DB_PASSWORD

# Администратор схемы (используется только командой drizzle-kit push)
SQL_ADMIN_USER=deskport_admin
SQL_ADMIN_PASSWORD=STRONG_ADMIN_DB_PASSWORD

# Необязательно: фиксированный администратор из окружения.
# Оставьте пустыми, чтобы настроить первого администратора через веб-интерфейс.
ADMIN_USERNAME=
ADMIN_PASSWORD=
```

Применение схемы БД (выполняется один раз при установке и после обновлений схемы):

```bash
cd /opt/deskport
npx drizzle-kit push --config=src/db/drizzle.config.ts
```

---

## 5. Развертывание сервиса

### Запуск через systemd

Создайте системного пользователя и юнит `/etc/systemd/system/deskport.service`:

```bash
sudo useradd --system --home /opt/deskport --shell /usr/sbin/nologin deskport
sudo chown -R deskport:deskport /opt/deskport
```

```ini
[Unit]
Description=Deskport — Access & Device Management Console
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

Активация и проверка статуса:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now deskport
sudo systemctl status deskport
```

### Запуск через Docker

```bash
docker run -d \
  --name deskport \
  --restart unless-stopped \
  --env-file /opt/deskport/.env \
  -p 127.0.0.1:3000:3000 \
  deskport:1.0.0
```

### Настройка Nginx (HTTPS во внутреннем контуре)

```nginx
server {
    listen 443 ssl http2;
    server_name deskport.corp.local;

    ssl_certificate     /etc/nginx/certs/deskport.crt;
    ssl_certificate_key /etc/nginx/certs/deskport.key;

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

> Передача `X-Forwarded-For` обязательна для корректной работы ограничения частоты неудачных попыток входа по IP-адресу.

---

## 6. Первичный запуск и администрирование

1. Откройте `https://deskport.corp.local`.
2. На экране **«Первичная настройка администратора»** задайте логин (3–48 символов), имя, корпоративный email и пароль (минимум 8 символов). После создания форма настройки автоматически блокируется.
3. При первом входе рабочее пространство заполняется примером корпоративной инфраструктуры (4 группы доступа, 4 группы компьютеров, пользователи, хосты и матрица политик), который можно сразу адаптировать под вашу сеть.
4. **Доступ для других администраторов и менеджеров:** в разделе **«Пользователи»** выберите роль `Администратор` или `Менеджер` и задайте локальный пароль (минимум 8 символов) — сотрудник сможет входить в Дескпорт под своим логином.
5. **Экспорт политик:** в разделе **«Группы доступа»** кнопка **«Экспорт JSON»** формирует структуру прав группы и доступных групп компьютеров для синхронизации со шлюзами удалённого доступа.

---

## 7. Обновление и резервное копирование

- **Ежедневный бэкап PostgreSQL:**
  ```bash
  pg_dump -h 127.0.0.1 -U deskport_admin -Fc deskport > /backup/deskport_$(date +%F).dump
  ```
- **Восстановление из бэкапа:**
  ```bash
  pg_restore -h 127.0.0.1 -U deskport_admin -d deskport --clean --if-exists /backup/deskport_YYYY-MM-DD.dump
  ```
- **Аварийный сброс доступа администратора:** временно задайте `ADMIN_USERNAME` и `ADMIN_PASSWORD` в `.env`, перезапустите сервис (`systemctl restart deskport`), войдите и обновите пароли в консоли, затем очистите переменные в `.env` и снова перезапустите сервис.
