# Дескпорт

Корпоративная консоль удалённого доступа VNC/RFB (ОАО «Уралтрубпром») с управлением пользователями, группами доступа, группами компьютеров и матрицей прав в закрытом контуре компании.

Приложение работает полностью автономно — без внешних облачных провайдеров аутентификации, OAuth и внешних CDN. Все данные, сессии и неизменяемый журнал аудита хранятся в PostgreSQL.

---

## Возможности

- **Веб-клиент удалённого доступа (noVNC через `/ws/vnc`):** подключение прямо из браузера без установки ПО, одноразовые HMAC-тикеты (TTL 60 сек), TLS 1.3 до хост-агента с проверкой отпечатка сертификата (pinning), прокси-фильтрация служебных сообщений `RFB 249` и серверный контроль прав на лету (блокировка клавиатуры, мыши и буфера обмена для режима «только просмотр»).
- **Прямой десктопный просмотрщик (`deskport-vnc-viewer`):** автономное Go-приложение с локальным GUI и CLI-режимом. Подключается напрямую к агенту по TLS 1.3 (минуя проксирование видеопотока через сервер), получая от консоли только разрешение на авторизацию и одноразовый тикет.
- **Поддержка нескольких мониторов:** переключение между отдельными экранами и режимом **«Все мониторы»** (`-1`) как в веб-клиенте, так и в десктопном просмотрщике.
- **Масштабирование и автопереподключение:** режимы «По размеру окна», «По высоте» (с плавным следованием экрана за курсором без полос прокрутки) и «1:1»; запоминание качества и масштаба для каждого ПК; автоматическое переподключение в течение 60 секунд при обрыве связи.
- **Производительность и адаптация под канал:** Tight Solid Fill (`0x80`), Tight JPEG (`0x90`), потоковый Zlib (`-1001`), повторное использование буферов/zlib-writer и таймеров, diff-захват экрана через IPC в Windows, прогрессивное засыпание при простое и адаптивный выбор JPEG-качества / FPS.
- **Быстрые действия и утилиты сессии:** блокировка экрана, режим приватности (блокировка локального ввода на ПК), перезагрузка (при наличии права `canRestart`), ввод произвольного текста в Unicode (включая кириллицу) с опциональным `Enter`, отправка горячих клавиш (`Ctrl+Alt+Del`, `Win+L` и др.), снимок экрана в PNG и живая телеметрия (`FPS · КБ/с · кодек`).
- **Каталог компьютеров и поиск:** избранные ПК (`★`), список недавних подключений, быстрый глобальный поиск (`Ctrl+K`), реальная диагностика связи TCP/TLS (`TLSv1.3`, задержка, проверка отпечатка сертификата), отправка **Wake-on-LAN** (UDP порт 9), массовый перенос между группами и генерация 9-значных ID.
- **Пользователи, группы и матрица прав:** локальные учётные записи (`scrypt` с солью), группы доступа, группы компьютеров (сетевые зоны, порт VNC по умолчанию `5950`, тихий режим / запрос подтверждения, обязательное требование 2FA), интерактивная матрица `Группы доступа × Группы компьютеров`, правило по умолчанию «Все компьютеры» (`ALL-DEVICES`), симулятор эффективного доступа и неизменяемый журнал аудита (триггер PostgreSQL `audit_events_append_only`).
- **Дистрибутивы и сборка:** Docker-сборка кроссплатформенного агента и десктопного просмотрщика (Windows, Ubuntu, openSUSE — x32 и x64), а также серверной части (только x64).

---

## Стек технологий

- **Фронтенд:** React 19, TypeScript, Vite, Tailwind CSS v4, Lucide Icons, noVNC (`@novnc/novnc`)
- **Бэкенд:** Node.js 22+, Express, `ws` (WebSocket-шлюз `/ws/vnc`), TypeScript (`tsx`)
- **База данных:** PostgreSQL 14+, Drizzle ORM, `pg` (connection pool)
- **Клиенты и просмотрщик:** Go 1.23 (`CGO_ENABLED=0`, только стандартная библиотека)
- **Безопасность:** `scrypt` с солью, `timingSafeEqual`, AES-256-GCM для хранения паролей, HMAC-SHA256 одноразовые VNC-тикеты, TLS 1.3 с закреплением отпечатка сертификата, защита от SSRF (`169.254.0.0/16`)

---

## Структура проекта

```text
├── server.ts                       # Express API-сервер, диагностика TCP/TLS, WoL и раздача SPA
├── index.html                      # HTML-точка входа (без внешних CDN)
├── DEPLOY.md                       # Развертывание сервера (PostgreSQL, systemd, Nginx с WebSocket, бэкапы)
├── SERVER_BUILD.md                 # Сборка серверной части (только x64)
├── CLIENTS_BUILD.md                # Сборка агента и десктопного просмотрщика (x32 и x64)
├── .env.example                    # Шаблон переменных окружения
├── server-build/                   # Docker-сборка серверных пакетов x64 (.exe/.zip, .deb, .rpm, OCI)
├── client/                         # Go-агент Дескпорт и просмотрщик
│   ├── main.go                     # Хост-агент: TLS 1.3, RFB 3.8, Tight/Zlib/JPEG, протокол 249
│   ├── files.go                    # Константы протокола 249 и передача файлов
│   ├── desktop_windows.go          # Захват/ввод/diff-IPC/действия на Windows
│   ├── desktop_other.go            # Реализация backend для Linux/non-Windows
│   ├── cmd/viewer/                 # Десктопный просмотрщик (GUI + CLI + прямое TLS 1.3)
│   ├── build-all.sh                # Сборка и упаковка агента и просмотрщика под 6 платформ
│   └── docker-compose.build.yml
└── src/
    ├── App.tsx                     # Оболочка консоли, навигация и смена пароля
    ├── lib/
    │   ├── api.ts                  # REST API клиент
    │   ├── crypto.ts               # scrypt, timingSafeEqual, AES-256-GCM
    │   ├── policy-engine.ts        # Расчёт эффективного доступа по матрице
    │   └── vnc-ws-proxy.ts         # WebSocket-прокси /ws/vnc, фильтр 249, телеметрия и действия
    ├── routes/
    │   └── vnc-broker.ts           # API брокера сессий, тикетов, мониторов, статистики и действий
    ├── db/                         # Схема Drizzle ORM, миграции, репозитории
    └── components/                 # Интерфейс консоли, VncViewerModal, DeviceGroupsSection и др.
```

---

## Быстрый старт

### 1. Требования
- Node.js 22+
- PostgreSQL 14+

### 2. Установка и настройка
```bash
npm install
cp .env.example .env
```

Основные переменные окружения:

| Переменная | Назначение |
| --- | --- |
| `PORT` | Порт HTTP/WS-сервера (по умолчанию `3000`) |
| `NODE_ENV` | `development` или `production` |
| `SQL_HOST`, `SQL_DB_NAME`, `SQL_USER`, `SQL_PASSWORD` | Подключение приложения к PostgreSQL |
| `SQL_ADMIN_USER`, `SQL_ADMIN_PASSWORD` | Администратор БД (для `drizzle-kit push`) |
| `AGENT_ENROLLMENT_TOKEN` | Bearer-токен для `heartbeat` агентов и проверки тикетов |
| `DESKPORT_TICKET_SECRET` | *(Рекомендуется)* Постоянный ключ подписи HMAC для VNC-тикетов |
| `DESKPORT_VAULT_KEY` | *(Рекомендуется)* Ключ шифрования AES-256-GCM |
| `VNC_WS_PROXY_ENABLED` | Включение встроенного WebSocket-шлюза `/ws/vnc` (по умолчанию `true`) |
| `VNC_AGENT_TLS` | Шифрование TLS 1.3 до агента (по умолчанию `true`) |
| `VNC_AGENT_PRELUDE` | Режим авторизации тикетом (`ticket` по умолчанию) |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD` | *(Опционально)* Фиксированный администратор из окружения |

### 3. Применение схемы и запуск
```bash
npx drizzle-kit push --config=src/db/drizzle.config.ts
npm run dev
```

Промышленная сборка:
```bash
npm run lint
npm run build
NODE_ENV=production npx tsx server.ts
```

После первого запуска откройте `http://localhost:3000`. Если `ADMIN_PASSWORD` не задан, отобразится форма первичной настройки главного администратора (после создания она автоматически блокируется).

---

## Основные API-эндпоинты

### Авторизация
- `GET /api/auth/status`, `POST /api/auth/setup`, `POST /api/auth/login`, `GET /api/auth/me`, `POST /api/auth/logout`, `POST /api/auth/change-password`

### Консоль управления (требуется `Authorization: Bearer <token>`)
- `GET /api/workspace`, `PATCH /api/settings`
- `POST/PATCH/DELETE /api/users`, `POST /api/users/bulk-move`
- `POST/PATCH/DELETE /api/access-groups`, `POST/PATCH/DELETE /api/device-groups`
- `POST/PATCH/DELETE /api/devices`, `POST /api/devices/bulk-move`
- `POST /api/devices/:id/diagnose` — реальная проверка TCP/TLS и сверка SHA-256 отпечатка агента
- `POST /api/devices/:id/wol` — отправка Wake-on-LAN (UDP Magic Packet, порт 9)
- `PUT/DELETE /api/policies`, `POST /api/access/evaluate`

### VNC-брокер и шлюз сессий
- `GET /api/vnc/peers` — список разрешённых компьютеров для оператора
- `POST /api/vnc/sessions` — выдача одноразового HMAC-тикета (`transport: "web" | "desktop"`)
- `GET /api/vnc/sessions`, `POST /api/vnc/sessions/:sessionId/report`
- `GET/POST /api/vnc/sessions/:sessionId/monitors` — список и переключение мониторов (`-1` — все мониторы)
- `GET /api/vnc/sessions/:sessionId/stats` — живая телеметрия активного веб-сеанса (`fps`, `kbps`, `codec`, `dropped249`)
- `POST /api/vnc/sessions/:sessionId/action` — быстрые действия (`lock`, `reboot`, `privacy`, `type_text`)
- `WS /ws/vnc?ticket=<ticket>` — WebSocket-прокси до TLS 1.3 хост-агента (фильтрация `RFB 249` и контроль прав)

### Клиентские агенты (`Authorization: Bearer <AGENT_ENROLLMENT_TOKEN>`)
- `GET /api/client/ping` — проверка доступности сервера и валидности токена
- `POST /api/client/heartbeat` — авторегистрация и обновление статуса, порта VNC и отпечатка сертификата
- `POST /api/vnc/tickets/verify` — атомарное одноразовое погашение тикета при прямом подключении просмотрщика

---

## Дополнительные руководства

- **Серверная часть (только x64):** [`SERVER_BUILD.md`](./SERVER_BUILD.md)
- **Клиенты и просмотрщик (x32 и x64):** [`CLIENTS_BUILD.md`](./CLIENTS_BUILD.md)
- **Развертывание и эксплуатация (PostgreSQL, systemd, Nginx + WebSocket, бэкапы):** [`DEPLOY.md`](./DEPLOY.md)
