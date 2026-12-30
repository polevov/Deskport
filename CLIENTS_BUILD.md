# Сборка и развертывание клиентов «Дескпорт» (v2.0.0.2) через Docker

Клиентский комплект **Дескпорт** написан на Go 1.23 с использованием только стандартной библиотеки (`CGO_ENABLED=0`) и включает два бинарника:

1. **Хост-агент** (`client/main.go`) — служба удалённого доступа по TLS 1.3 + RFB 3.8 + расширение Deskport `249` (Tight Solid Fill `0x80`, Tight JPEG `0x90`, потоковый Zlib `-1001`, diff-захват экрана, адаптивное качество/FPS, мультимониторность и режим `-1` «Все мониторы», блокировка экрана, режим приватности, перезагрузка, Unicode-ввод текста, буфер обмена и файлы).
2. **Десктопный просмотрщик** (`client/cmd/viewer/`) — локальный GUI и CLI клиент, который получает от сервера только разрешение на авторизацию и одноразовый тикет, а затем подключается напрямую к хост-агенту по TLS 1.3 (минуя передачу видеопотока через сервер).

Автономная статическая сборка работает на **Windows**, **Linux Ubuntu** и **Linux openSUSE** под архитектуры **x32** и **x64** — без зависимостей от `glibc`, `.NET` или внешних библиотек.

---

## 1. Поддерживаемые платформы и артефакты

| ОС | Разрядность | Цель `TARGETS` | Артефакты в `dist-clients/` |
| --- | --- | --- | --- |
| **Windows** (7 / 10 / 11 / Server) | **x64** | `windows-x64` | `windows/deskport-vnc-agent-<V>-windows-x64-setup.exe` (NSIS), `windows/deskport-vnc-viewer-<V>-windows-x64-setup.exe` (NSIS), `.zip`, portable `.exe` |
| **Windows** (7 / 10 / 11 / Server) | **x32** | `windows-x32` | `windows/deskport-vnc-agent-<V>-windows-x32-setup.exe` (NSIS), `windows/deskport-vnc-viewer-<V>-windows-x32-setup.exe` (NSIS), `.zip`, portable `.exe` |
| **Linux Ubuntu** (18.04–24.04 LTS) | **x64** | `ubuntu-x64` | `ubuntu/deskport-agent_<V>_amd64.deb`, `ubuntu/deskport-viewer_<V>_amd64.deb`, portable-бинарники и `.tar.gz` |
| **Linux Ubuntu** (i386) | **x32** | `ubuntu-x32` | `ubuntu/deskport-agent_<V>_i386.deb`, `ubuntu/deskport-viewer_<V>_i386.deb`, portable-бинарники и `.tar.gz` |
| **Linux openSUSE** (Leap / Tumbleweed) | **x64** | `opensuse-x64` | `opensuse/deskport-agent-<V>-1.opensuse.x86_64.rpm`, `opensuse/deskport-viewer-<V>-1.opensuse.x86_64.rpm`, portable-бинарники и `.tar.gz` |
| **Linux openSUSE** (32-bit) | **x32** | `opensuse-x32` | `opensuse/deskport-agent-<V>-1.opensuse.i586.rpm`, `opensuse/deskport-viewer-<V>-1.opensuse.i586.rpm`, portable-бинарники и `.tar.gz` |

По завершении сборки дополнительно формируется файл контрольных сумм `dist-clients/SHA256SUMS.txt`.

---

## 2. Требования на сборочной машине

- **Docker Engine 24+** и плагин `docker compose` v2.
- Устанавливать Go, NSIS, `dpkg` или `rpmbuild` на хост **не требуется**.

---

## 3. Сборка клиентов через Docker

### Основной способ — Docker Compose (рекомендуется)

```bash
docker compose -f client/docker-compose.build.yml run --rm --build client-builder
```

Готовые артефакты сохраняются в `dist-clients/{windows,ubuntu,opensuse}/` и автоматически раздаются сервером со страницы авторизации (установщики и пакеты `*-setup.exe`, `*.deb`, `*.rpm`).

### Значения по умолчанию при сборке (через `.env` или переменные окружения)

Можно скопировать шаблон `client/.env.build.example` в `client/.env` (Docker Compose подхватит его автоматически) либо передать параметры через `--env-file`:

```bash
cp client/.env.build.example client/.env.build
# отредактируйте client/.env.build
docker compose --env-file client/.env.build -f client/docker-compose.build.yml run --rm --build client-builder
```

Или напрямую в команде сборки (например, для выборочных платформ):

```bash
TARGETS="windows-x64 opensuse-x64" \
VERSION="2.0.0.2" \
DEFAULT_SERVER_URL="https://deskport.corp.local" \
DEFAULT_GROUP_CODE="WS-HQ-LAN" \
DEFAULT_TAGS="workstation, office" \
docker compose -f client/docker-compose.build.yml run --rm --build client-builder
```

### Альтернативный способ — `docker build` и `docker run`

```bash
docker build -f client/Dockerfile.builder -t deskport-client-builder:latest ./client

mkdir -p ./dist-clients
docker run --rm \
  -e VERSION=2.0.0.2 \
  -e DEFAULT_SERVER_URL=https://deskport.corp.local \
  -e DEFAULT_VNC_PORT=5950 \
  -e DEFAULT_GROUP_CODE=WS-HQ-LAN \
  -e DEFAULT_TAGS="workstation, office" \
  -e DEFAULT_HEARTBEAT_INTERVAL=60 \
  -e DEFAULT_INSECURE_SKIP_VERIFY=false \
  -v "$(pwd)/dist-clients:/out" \
  deskport-client-builder:latest
```

### Переменные сборки

| Переменная | По умолчанию | Назначение |
| --- | --- | --- |
| `VERSION` | `2.0.0.2` | Версия агента, просмотрщика и пакетов |
| `TARGETS` | `all` | `all` или список через пробел (`windows-x64`, `windows-x32`, `ubuntu-x64`, `ubuntu-x32`, `opensuse-x64`, `opensuse-x32`) |
| `DEFAULT_SERVER_URL` | `https://deskport.corp.local` | URL консоли Дескпорт, вшиваемый в агент, просмотрщик и установщики |
| `DEFAULT_GROUP_CODE` | *(пусто)* | Код/ключ группы компьютеров при авторегистрации (вшивается в агент, `agent.example.json` и мастер Windows NSIS) |
| `DEFAULT_VNC_PORT` | `5950` | TCP-порт TLS 1.3 VNC-агента по умолчанию |
| `DEFAULT_TAGS` | `workstation` | Теги устройства по умолчанию |
| `DEFAULT_HEARTBEAT_INTERVAL` | `60` | Интервал heartbeat в секундах (минимум `10`) |
| `DEFAULT_CA_CERT_PATH` | *(пусто)* | Путь к корневому CA-сертификату (PEM) на клиентской машине |
| `DEFAULT_INSECURE_SKIP_VERIFY` | `false` | Пропуск проверки TLS-сертификата (`true`/`false`, также предвыбирает флаг в установщиках NSIS и просмотрщике) |
| `DEFAULT_SILENT_MODE` | `true` | Тихий режим агента по умолчанию (`true`/`false`) |
| `DEFAULT_ADMIN_PASSWORD_HASH` | *(пусто)* | Готовый SHA-256 хэш пароля локальных настроек агента (генерируется командой `printf 'deskport-agent-settings-v1:%s' 'ПАРОЛЬ' \| sha256sum \| awk '{print $1}'`) |

При сборке `build-all.sh` автоматически генерирует `agent.example.json` со всеми указанными значениями (с экранированием строк для JSON) и вшивает их в бинарники и установщики. Вшитые значения всегда можно переопределить при установке, в `agent.json` или флагами CLI без пересборки.

---

## 4. Сборка в изолированном (air-gapped) контуре

```bash
# На машине с доступом к реестру Docker
docker build -f client/Dockerfile.builder -t deskport-client-builder:latest ./client
docker save deskport-client-builder:latest | gzip > deskport-client-builder.tar.gz

# В закрытом контуре
docker load < deskport-client-builder.tar.gz
docker run --rm \
  -v "$(pwd)/client:/src:ro" \
  -v "$(pwd)/dist-clients:/out" \
  -e VERSION=2.0.0.2 \
  -e DEFAULT_SERVER_URL=https://deskport.corp.local \
  -e DEFAULT_VNC_PORT=5950 \
  deskport-client-builder:latest
```

---

## 5. Подготовка сервера Дескпорт

Задайте постоянный `DESKPORT_TICKET_SECRET` на сервере:

```bash
openssl rand -hex 32
```

Добавьте в `.env` сервера и перезапустите сервис:

```env
DESKPORT_TICKET_SECRET=<сгенерированный_секрет_тикетов>
```

---

## 6. Установка на целевые ОС

### 6.1. Windows (x64 и x32)

При запуске без `/S` откроется графический мастер NSIS с предзаполненными значениями сервера, порта и группы (`DEFAULT_GROUP_CODE`). Для тихой массовой установки от имени администратора:

```powershell
# Тихая установка службы DeskportAgent от имени администратора
.\deskport-vnc-agent-2.0.0.2-windows-x64-setup.exe /S `
  /SERVER="https://deskport.corp.local" `
  /GROUP="WS-HQ-LAN" `
  /PORT=5950
# Для самоподписанного TLS-сертификата на стенде добавьте: /INSECURE=1
```

Также доступна установка из ZIP через `install-service.ps1` (подтягивает значения по умолчанию из `agent.example.json` или существующего `agent.json`, включая `serverUrl`, `groupCode`, `vncPort`, `caCertPath` и `insecureSkipVerify`) либо через CLI-команду:

```powershell
& "$env:ProgramFiles\Deskport\deskport-agent.exe" --install-service `
  --server "https://deskport.corp.local" `
  --group "WS-HQ-LAN" `
  --port 5950
```

Проверка:
```powershell
& "$env:ProgramFiles\Deskport\deskport-agent.exe" --check-server
& "$env:ProgramFiles\Deskport\deskport-agent.exe" --show-id
& "$env:ProgramFiles\Deskport\deskport-agent.exe" --once
Get-Service DeskportAgent
# Журнал службы: C:\ProgramData\Deskport\agent.log
```

Удаление: `Uninstall.exe`, `uninstall-service.ps1` или `--uninstall-service`.

**Установка просмотрщика оператора на Windows (`deskport-vnc-viewer-...-setup.exe`):**

```powershell
# Интерактивный мастер (без /S) или тихая установка с ярлыками и адресом сервера:
.\deskport-vnc-viewer-2.0.0.2-windows-x64-setup.exe /S `
  /SERVER="https://deskport.corp.local"
# Необязательные параметры: /NODESKTOP=1 /NOSTARTMENU=1 /INSECURE=1
```

Устанавливается в `C:\Program Files\Deskport Viewer` (или `Program Files (x86)\Deskport Viewer` для x32), создаёт ярлыки в меню «Пуск» и на рабочем столе (запуск без окна консоли) и регистрирует деинсталлятор в «Установленных приложениях» Windows.

### 6.2. Linux Ubuntu (x64 `amd64` и x32 `i386`)

Скрипт `postinstall.sh` поддерживает неинтерактивную настройку через переменные окружения (а в интерактивном терминале запрашивает URL сервера и код группы):

```bash
sudo DESKPORT_SERVER_URL="https://deskport.corp.local" \
  DESKPORT_GROUP_CODE="WS-HQ-LAN" \
  DESKPORT_VNC_PORT="5950" \
  apt-get install -y ./deskport-agent_2.0.0.2_amd64.deb
# Для самоподписанного TLS на стенде добавьте DESKPORT_INSECURE_TLS=1

sudo deskport-agent --check-server
sudo systemctl status deskport-agent.service --no-pager

# Установка десктопного просмотрщика (ярлык «Дескпорт» получает параметры сборки по умолчанию;
# при необходимости их можно переопределить переменными окружения):
sudo DESKPORT_SERVER_URL="https://deskport.corp.local" \
  DESKPORT_INSECURE_TLS="0" \
  apt-get install -y ./deskport-viewer_2.0.0.2_amd64.deb
```

### 6.3. Linux openSUSE (x64 `x86_64` и x32 `i586`)

```bash
sudo DESKPORT_SERVER_URL="https://deskport.corp.local" \
  DESKPORT_GROUP_CODE="WS-HQ-LAN" \
  DESKPORT_VNC_PORT="5950" \
  zypper --no-gpg-checks install -y ./deskport-agent-2.0.0.2-1.opensuse.x86_64.rpm
# Для самоподписанного TLS на стенде добавьте DESKPORT_INSECURE_TLS=1

sudo deskport-agent --check-server
sudo systemctl status deskport-agent.service --no-pager

# Установка десктопного просмотрщика (ярлык «Дескпорт» получает параметры сборки по умолчанию;
# при необходимости их можно переопределить переменными окружения):
sudo DESKPORT_SERVER_URL="https://deskport.corp.local" \
  DESKPORT_INSECURE_TLS="0" \
  zypper --no-gpg-checks install -y ./deskport-viewer-2.0.0.2-1.opensuse.x86_64.rpm
```

---

## 7. Сетевые требования и брандмауэр

- **От хоста к серверу:** исходящий `443/TCP` (HTTPS) для `/api/client/heartbeat` и `/api/vnc/tickets/verify`.
- **К хост-агенту:** входящий `5950/TCP` (или иной настроенный `vncPort`) — TLS 1.3 для подключений от веб-прокси сервера и/или напрямую от `deskport-vnc-viewer`.
- **Wake-on-LAN:** исходящий `9/UDP` broadcast с сервера в подсеть целевого ПК (в `tags` можно указать `mac=AA:BB:CC:DD:EE:FF`).

---

## 8. Конфигурация `agent.json` и флаги CLI

### Пример `agent.json`
```json
{
  "serverUrl": "https://deskport.corp.local",
  "groupCode": "WS-HQ-LAN",
  "vncPort": 5950,
  "tags": "workstation, office",
  "heartbeatIntervalSeconds": 60,
  "caCertPath": "/etc/ssl/certs/corp-root-ca.pem",
  "insecureSkipVerify": false
}
```

### Основные флаги хост-агента (`deskport-agent`)
- `--version` — версия, ОС и архитектура сборки
- `--show-id` — постоянный 9-значный ID устройства
- `--check-server` — проверка доступности `/api/client/ping`
- `--once` — разовая отправка heartbeat с диагностикой
- `--init-config` — создание шаблонного `agent.json`
- `--config`, `--server`, `--group`, `--port`, `--interval`, `--ca-cert`, `--insecure` — переопределение параметров
- `--set-admin-password` / `--check-admin-password` — локальный пароль настроек агента
- `--install-service` / `--uninstall-service` / `--service` — управление системной службой Windows

### Основные флаги десктопного просмотрщика (`deskport-vnc-viewer`)
- Без аргументов (или `--gui`) — запуск графического интерфейса с поиском, избранным, переключением мониторов (`-1` — все мониторы), быстрыми действиями, Unicode-вводом, горячими клавишами, снимками экрана и телеметрией
- `--version` — версия, ОС и архитектура сборки (`deskport-vnc-viewer <Version> (<os>/<arch>)`)
- `--cli --user <логин> --list` — список разрешённых рабочих станций (`--search <запрос>`)
- `--cli --user <логин> --connect <ID>` — **тест рукопожатия** (прямое TLS 1.3 + одноразовый билет + RFB 3.8 без открытия окна; сессия сразу закрывается; пароль лучше передавать через `DESKPORT_PASSWORD`)
- `--server <URL>` — адрес консоли Дескпорт
- `--insecure` — пропуск проверки CA-сертификата API (только для тестового стенда)
- `--install-menu` — добавить ярлык «Дескпорт» в меню приложений Linux (`~/.local/share/applications`, корректно экранирует пути с пробелами)

### Проверка контрольных сумм пакетов
```bash
cd dist-clients && sha256sum -c SHA256SUMS.txt
```
