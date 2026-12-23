# Дескпорт

Корпоративная консоль управления пользователями, группами доступа, группами компьютеров и матрицей прав для удалённого доступа в закрытом контуре компании.

Приложение работает полностью автономно — без внешних облачных провайдеров аутентификации, OAuth и внешних CDN. Все данные и сессии хранятся во внутренней базе данных PostgreSQL.

---

## Возможности

- **Пользователи:** создание, редактирование, отключение и удаление учётных записей; роли (`Администратор`, `Менеджер`, `Пользователь`); управление флагом MFA/2FA; назначение и сброс локальных паролей; поиск, фильтрация и массовый перенос между группами доступа.
- **Группы доступа:** настройка кодов, режимов доступа (`Полный`, `По политикам`, `Только просмотр`), межгруппового взаимодействия и базовых прав удалённых сессий (управление экраном, передача файлов, буфер обмена, аудио, перезагрузка, запись сессий, TCP-туннели); управление составом участников; экспорт политики группы в JSON для синхронизации с сервером доступа.
- **Группы компьютеров и хосты:** группировка машин по сетевым зонам (`production`, `corp-lan`, `branch-vpn`, `dmz`), настройка relay-серверов и обязательного требования 2FA; учёт 9-значных ID устройств (генерация и копирование в один клик), ОС, IP-адресов, версий клиента, ответственных и тегов; массовый перенос устройств между группами.
- **Матрица доступа и проверка прав:** интерактивная таблица `Группы доступа × Группы компьютеров` с гранулярной настройкой прав (управление, файлы, буфер, звук, перезагрузка, запрос подтверждения на удалённом экране) и встроенный симулятор **«Проверка эффективного доступа»** для любой пары «пользователь → компьютер».
- **Дистрибутивы и сборка (Windows, Ubuntu, openSUSE):** генератор конфигурации и команд Docker-сборки для клиентских агентов (x32 и x64) и серверной части (только x64), а также нативная **совместимость с официальными клиентами RustDesk** (вход, адресные книги по Матрице доступа, `sysinfo`, `heartbeat`, аудит сессий и генератор строки `--config`).
- **Журнал аудита:** сохраняемая история всех операций с пользователями, группами, компьютерами, политиками и паролями с фильтрацией по типу объекта и поиску.
- **Авторизация в закрытом контуре:** локальный вход по логину и паролю (`scrypt` с солью), одноразовая форма первичной настройки главного администратора (автоматически блокируется после инициализации), серверные сессии на 12 часов, смена пароля из интерфейса и защита от подбора пароля.

---

## Стек технологий

- **Фронтенд:** React 19, TypeScript, Vite, Tailwind CSS v4, Lucide Icons
- **Бэкенд:** Node.js 22+, Express, TypeScript (`tsx`)
- **База данных:** PostgreSQL 14+, Drizzle ORM, `pg` (connection pool)
- **Безопасность:** встроенный `crypto` (`scrypt`, `timingSafeEqual`, SHA-256 хеширование сессионных токенов), Bearer-токен в оперативной памяти браузера

---

## Структура проекта

```text
├── server.ts                  # Express API-сервер и раздача SPA
├── index.html                 # HTML-точка входа (без внешних CDN)
├── DEPLOY.md                  # Подробное руководство по развертыванию сервера (PostgreSQL, systemd, Nginx, бэкапы)
├── SERVER_BUILD.md            # Сборка серверной части (только x64: Windows, Ubuntu, openSUSE, Docker)
├── CLIENTS_BUILD.md           # Сборка клиентов Windows / Ubuntu / openSUSE (x32 и x64) через Docker
├── RUSTDESK_COMPAT.md         # Совместимость с официальными клиентами RustDesk (API, hbbs/hbbr, --config)
├── .env.example               # Шаблон переменных окружения
├── server-build/              # Docker-сборка серверных пакетов x64 (.exe/.zip, .deb, .rpm, Docker-образ)
│   ├── Dockerfile.builder     # Сборщик Node.js 22 + esbuild + NSIS + dpkg-deb + rpmbuild (linux/amd64)
│   ├── Dockerfile.runtime     # Промышленный минимальный образ сервера (node:22-alpine, linux/amd64)
│   ├── docker-compose.build.yml
│   ├── docker-compose.prod.yml
│   ├── build-server-x64.sh    # Скрипт упаковки серверных дистрибутивов x64
│   ├── db/schema.sql          # Идемпотентная SQL-схема PostgreSQL
│   └── packaging/             # systemd-юнит, PowerShell-скрипты и NSIS-установщик x64
├── client/                    # Кроссплатформенный агент Дескпорт (Go) и Docker-сборка пакетов
│   ├── main.go                # Исходный код статического агента (Windows, Ubuntu, openSUSE)
│   ├── Dockerfile.builder     # Docker-образ со сборщиками Go, NSIS, dpkg-deb и rpmbuild
│   ├── docker-compose.build.yml
│   ├── build-all.sh           # Скрипт компиляции и упаковки всех 6 целевых платформ
│   └── packaging/             # systemd-юнит, PowerShell-скрипты и NSIS-установщик
└── src/
    ├── App.tsx                # Оболочка консоли, навигация и смена пароля
    ├── types.ts               # Общие TypeScript-типы домена
    ├── context/
    │   └── AuthContext.tsx    # Состояние локальной авторизации и сессии
    ├── lib/
    │   ├── api.ts             # Клиент REST API с Bearer-токеном в памяти
    │   └── crypto.ts          # Хеширование паролей (scrypt) и генерация токенов
    ├── middleware/
    │   └── auth.ts            # Проверка серверных сессий на защищённых маршрутах
    ├── db/
    │   ├── schema.ts          # Схема таблиц PostgreSQL (Drizzle ORM)
    │   ├── drizzle.config.ts  # Конфигурация миграций Drizzle Kit
    │   ├── index.ts           # Пул подключений PostgreSQL
    │   ├── auth-repository.ts # Локальная аутентификация, сессии и смена паролей
    │   └── repository.ts      # CRUD-операции, аудит и начальное наполнение
    └── components/
        ├── LoginScreen.tsx          # Вход и первичная настройка администратора
        ├── OverviewSection.tsx      # Сводка и KPI
        ├── UsersSection.tsx         # Управление пользователями
        ├── AccessGroupsSection.tsx  # Управление группами доступа и экспорт JSON
        ├── DeviceGroupsSection.tsx  # Группы компьютеров и каталог хостов
        ├── AccessMatrixSection.tsx  # Матрица прав и проверка эффективного доступа
        ├── ClientsSection.tsx       # Конфигуратор клиентов и команды сборки Docker
        ├── AuditSection.tsx         # Журнал аудита
        └── Modal.tsx                # Модальные окна и диалоги подтверждения
```

---

## Быстрый старт

### 1. Требования
- Node.js 22+
- PostgreSQL 14+

### 2. Установка зависимостей
```bash
npm install
```

### 3. Переменные окружения
Скопируйте `.env.example` в `.env` и заполните параметры подключения к PostgreSQL:

| Переменная | Назначение |
| --- | --- |
| `PORT` | Порт HTTP-сервера (по умолчанию `3000`) |
| `NODE_ENV` | `development` или `production` |
| `SQL_HOST` | Хост или Unix-сокет PostgreSQL |
| `SQL_DB_NAME` | Имя базы данных |
| `SQL_USER` | Пользователь БД для работы приложения (`SELECT/INSERT/UPDATE/DELETE`) |
| `SQL_PASSWORD` | Пароль пользователя приложения |
| `SQL_ADMIN_USER` | Администратор БД (только для применения схемы через `drizzle-kit`) |
| `SQL_ADMIN_PASSWORD` | Пароль администратора БД |
| `ADMIN_USERNAME` | *(Опционально)* Логин фиксированного администратора из окружения |
| `ADMIN_PASSWORD` | *(Опционально)* Пароль фиксированного администратора из окружения |

### 4. Применение схемы БД
```bash
npx drizzle-kit push --config=src/db/drizzle.config.ts
```

### 5. Запуск

**Режим разработки:**
```bash
npm run dev
```

**Промышленная сборка и запуск:**
```bash
npm run lint
npm run build
NODE_ENV=production npx tsx server.ts
```

После запуска откройте `http://localhost:3000`. Если `ADMIN_PASSWORD` не задан в `.env`, отобразится форма **«Первичная настройка администратора»** для создания главного аккаунта. При первом входе рабочее пространство автоматически заполняется примером корпоративной инфраструктуры, который можно редактировать или очистить.

---

## Основные API-эндпоинты

### Авторизация
- `GET /api/auth/status` — проверка состояния инициализации консоли
- `POST /api/auth/setup` — одноразовая первичная настройка главного администратора
- `POST /api/auth/login` — вход по логину и паролю (ограничение: 10 неудачных попыток / 15 мин)
- `GET /api/auth/me` — данные текущей сессии
- `POST /api/auth/logout` — отзыв активной сессии на сервере
- `POST /api/auth/change-password` — смена собственного пароля

### Управление данными (требуется `Authorization: Bearer <token>`)
- `GET /api/workspace` — загрузка пользователей, групп доступа, групп компьютеров, хостов, политик и журнала аудита
- `POST /api/users`, `PATCH /api/users/:id`, `DELETE /api/users/:id`, `POST /api/users/bulk-move`
- `POST /api/access-groups`, `PATCH /api/access-groups/:id`, `DELETE /api/access-groups/:id`
- `POST /api/device-groups`, `PATCH /api/device-groups/:id`, `DELETE /api/device-groups/:id`
- `POST /api/devices`, `PATCH /api/devices/:id`, `DELETE /api/devices/:id`, `POST /api/devices/bulk-move`
- `PUT /api/policies`, `DELETE /api/policies/:id`

### Клиентские агенты (требуется `Authorization: Bearer <AGENT_ENROLLMENT_TOKEN>`)
- `POST /api/client/heartbeat` — авторегистрация и обновление статуса хоста от агентов Windows / Ubuntu / openSUSE (x32 и x64)

### Совместимость с официальными клиентами RustDesk
- `GET /api/login-options`, `POST /api/login`, `POST /api/logout`, `GET/POST /api/currentUser`, `GET /api/users`
- `GET /api/device-group/accessible`, `GET/POST /api/peers`
- `GET /api/ab/settings`, `GET /api/ab/personal`, `GET /api/ab/shared/profiles`, `GET/POST /api/ab/peers`, `GET/POST /api/ab/tags`, `GET/POST /api/ab`
- `POST /api/heartbeat`, `POST /api/sysinfo`, `POST /api/audit/conn`, `POST /api/audit/file`

---

## Сборка и развертывание в промышленном контуре

- **Совместимость с официальными клиентами RustDesk (API + Docker `hbbs`/`hbbr`):** [`RUSTDESK_COMPAT.md`](./RUSTDESK_COMPAT.md)
- **Серверная часть (только x64 — Windows, Ubuntu, openSUSE, Docker):** [`SERVER_BUILD.md`](./SERVER_BUILD.md)
- **Клиенты (x32 и x64 — Windows, Ubuntu, openSUSE через Docker):** [`CLIENTS_BUILD.md`](./CLIENTS_BUILD.md)
- **Администрирование и эксплуатация (PostgreSQL, systemd, Nginx, бэкапы):** [`DEPLOY.md`](./DEPLOY.md)

