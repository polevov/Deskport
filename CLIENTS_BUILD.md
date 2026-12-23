# Сборка и развертывание клиентов «Дескпорт» через Docker

Клиентский агент **Дескпорт** (`client/main.go`) написан на Go 1.23 с использованием только стандартной библиотеки (`CGO_ENABLED=0`). Это позволяет из одного Docker-контейнера собирать полностью автономные статические бинарники и нативные пакеты для **Windows**, **Linux Ubuntu** и **Linux openSUSE** под архитектуры **x32** и **x64** — без зависимостей от версий `glibc`, `.NET` или внешних библиотек.

---

## 1. Поддерживаемые платформы и артефакты

| ОС | Разрядность | Цель `TARGETS` | Архитектура Go / пакета | Готовые артефакты в `dist-clients/` |
| --- | --- | --- | --- | --- |
| **Windows** (7 / 10 / 11 / Server) | **x64** (64-bit) | `windows-x64` | `amd64` / `x64` | `windows/deskport-agent-<V>-windows-x64-setup.exe` (NSIS), `.zip`, `.exe` |
| **Windows** (7 / 10 / 11 / Server) | **x32** (32-bit) | `windows-x32` | `386` / `x86` | `windows/deskport-agent-<V>-windows-x32-setup.exe` (NSIS), `.zip`, `.exe` |
| **Linux Ubuntu** (18.04–24.04 LTS) | **x64** (64-bit) | `ubuntu-x64` | `amd64` / `amd64` | `ubuntu/deskport-agent_<V>_amd64.deb`, `.tar.gz` |
| **Linux Ubuntu** (i386) | **x32** (32-bit) | `ubuntu-x32` | `386` / `i386` | `ubuntu/deskport-agent_<V>_i386.deb`, `.tar.gz` |
| **Linux openSUSE** (Leap / Tumbleweed) | **x64** (64-bit) | `opensuse-x64` | `amd64` / `x86_64` | `opensuse/deskport-agent-<V>-1.opensuse.x86_64.rpm`, `.tar.gz` |
| **Linux openSUSE** (32-bit) | **x32** (32-bit) | `opensuse-x32` | `386` / `i586` | `opensuse/deskport-agent-<V>-1.opensuse.i586.rpm`, `.tar.gz` |

По завершении сборки дополнительно формируется файл контрольных сумм `dist-clients/SHA256SUMS.txt`.

---

## 2. Требования на сборочной машине

- **Docker Engine 24+** (и плагин `docker compose` v2)
- Устанавливать Go, NSIS, `dpkg` или `rpmbuild` на хост **не требуется** — весь инструментарий упакован в `client/Dockerfile.builder`.

---

## 3. Быстрая сборка всех 6 клиентов через Docker

### Вариант А: Через Docker Compose (рекомендуется)

Из корневого каталога проекта выполните:

```bash
docker compose -f client/docker-compose.build.yml run --rm --build client-builder
```

Готовые установщики появятся в каталоге `./dist-clients/`:

```text
dist-clients/
├── SHA256SUMS.txt
├── windows/
│   ├── deskport-agent-1.4.0-windows-x64-setup.exe
│   ├── deskport-agent-1.4.0-windows-x64.zip
│   ├── deskport-agent-1.4.0-windows-x64.exe
│   ├── deskport-agent-1.4.0-windows-x32-setup.exe
│   ├── deskport-agent-1.4.0-windows-x32.zip
│   └── deskport-agent-1.4.0-windows-x32.exe
├── ubuntu/
│   ├── deskport-agent_1.4.0_amd64.deb
│   ├── deskport-agent-1.4.0-ubuntu-x64.tar.gz
│   ├── deskport-agent_1.4.0_i386.deb
│   └── deskport-agent-1.4.0-ubuntu-x32.tar.gz
└── opensuse/
    ├── deskport-agent-1.4.0-1.opensuse.x86_64.rpm
    ├── deskport-agent-1.4.0-opensuse-x64.tar.gz
    ├── deskport-agent-1.4.0-1.opensuse.i586.rpm
    └── deskport-agent-1.4.0-opensuse-x32.tar.gz
```

### Вариант Б: Через чистый `docker build` и `docker run`

```bash
# 1. Сборка сборочного образа
docker build -f client/Dockerfile.builder -t deskport-client-builder:latest ./client

# 2. Запуск компиляции и упаковки всех 6 платформ
mkdir -p ./dist-clients
docker run --rm \
  -e VERSION=1.4.0 \
  -e DEFAULT_SERVER_URL=https://deskport.corp.local \
  -e DEFAULT_RELAY_SERVER=relay-hq.corp.local:21117 \
  -e DEFAULT_GROUP_CODE=WS-HQ-LAN \
  -v "$(pwd)/dist-clients:/out" \
  deskport-client-builder:latest
```

### Выборочная сборка конкретных платформ

Передайте нужные цели через пробел в переменной `TARGETS`:

```bash
TARGETS="windows-x32 windows-x64" \
VERSION="1.4.1" \
docker compose -f client/docker-compose.build.yml run --rm client-builder
```

Или только для Linux:

```bash
TARGETS="ubuntu-x32 ubuntu-x64 opensuse-x32 opensuse-x64" \
docker compose -f client/docker-compose.build.yml run --rm client-builder
```

### Доступные переменные сборки

| Переменная | По умолчанию | Назначение |
| --- | --- | --- |
| `VERSION` | `1.4.0` | Версия агента и пакетов (`.deb`, `.rpm`, NSIS) |
| `TARGETS` | `all` | `all` или список через пробел (`windows-x64`, `windows-x32`, `ubuntu-x64`, `ubuntu-x32`, `opensuse-x64`, `opensuse-x32`) |
| `DEFAULT_SERVER_URL` | `https://deskport.corp.local` | URL консоли Дескпорт, вшиваемый в бинарник |
| `DEFAULT_RELAY_SERVER` | `relay.corp.local:21117` | Relay-сервер по умолчанию |
| `DEFAULT_GROUP_CODE` | *(пусто)* | Код группы компьютеров (например, `WS-HQ-LAN`) |

Все вшитые значения можно в любой момент переопределить файлом `agent.json` на хосте без пересборки пакета.

---

## 4. Сборка в изолированном (air-gapped) контуре

Так как агент не использует внешние Go-модули, достаточно один раз собрать образ `deskport-client-builder` в сети с доступом к реестру Docker и перенести его в закрытый контур:

```bash
# На машине с доступом к реестру
docker build -f client/Dockerfile.builder -t deskport-client-builder:latest ./client
docker save deskport-client-builder:latest | gzip > deskport-client-builder.tar.gz

# В изолированном контуре
docker load < deskport-client-builder.tar.gz
docker run --rm \
  -v "$(pwd)/client:/src:ro" \
  -v "$(pwd)/dist-clients:/out" \
  -e VERSION=1.4.0 \
  -e DEFAULT_SERVER_URL=https://deskport.corp.local \
  deskport-client-builder:latest
```

---

## 5. Подготовка сервера Дескпорт к приёму агентов

Для автоматической регистрации машин и обновления статуса `online` задайте на сервере переменную окружения `AGENT_ENROLLMENT_TOKEN` (в `.env` или systemd/Docker Compose) и перезапустите сервер:

```bash
# Генерация стойкого токена
openssl rand -hex 32
```

Добавьте его в `.env` сервера:

```env
AGENT_ENROLLMENT_TOKEN=<сгенерированный_токен>
```

Этот же токен указывается в `agent.json` на клиентских машинах (или формируется в разделе консоли **«Клиенты и сборка»**).

---

## 6. Установка на целевые ОС

### 6.1. Windows (x64 и x32)

#### Через установщик NSIS (подходит для GPO / SCCM / тихой установки)

Выберите `deskport-agent-1.4.0-windows-x64-setup.exe` (для 64-битной Windows) или `deskport-agent-1.4.0-windows-x32-setup.exe` (для 32-битной Windows):

```powershell
# Тихая установка от имени администратора
.\deskport-agent-1.4.0-windows-x64-setup.exe /S
```

Разместите файл конфигурации `agent.json` (можно скачать из консоли в разделе **«Клиенты и сборка»**) по пути:

```text
C:\ProgramData\Deskport\agent.json
```

Запустите задачу немедленно и проверьте 9-значный ID устройства:

```powershell
Start-ScheduledTask -TaskName "DeskportAgent"
& "$env:ProgramFiles\Deskport\deskport-agent.exe" --show-id
& "$env:ProgramFiles\Deskport\deskport-agent.exe" --once
```

#### Через портативный ZIP-архив

```powershell
Expand-Archive .\deskport-agent-1.4.0-windows-x64.zip -DestinationPath C:\Temp\deskport
cd C:\Temp\deskport
.\install-service.ps1 `
  -ServerUrl "https://deskport.corp.local" `
  -Token "<AGENT_ENROLLMENT_TOKEN>" `
  -GroupCode "WS-HQ-LAN" `
  -RelayServer "relay-hq.corp.local:21117"
```

Удаление: запустите `Uninstall.exe` из каталога установки или `.\uninstall-service.ps1`.

---

### 6.2. Linux Ubuntu (x64 `amd64` и x32 `i386`)

```bash
# Для Ubuntu x64:
sudo apt-get install -y ./deskport-agent_1.4.0_amd64.deb

# Для Ubuntu x32 (i386):
sudo apt-get install -y ./deskport-agent_1.4.0_i386.deb
```

Скопируйте `agent.json` и перезапустите службу:

```bash
sudo install -m 600 ./agent.json /etc/deskport/agent.json
sudo systemctl restart deskport-agent.service
sudo systemctl status deskport-agent.service --no-pager
```

Проверка ID и логов:

```bash
sudo deskport-agent --show-id
sudo journalctl -u deskport-agent.service -n 30 --no-pager
```

Удаление:

```bash
sudo apt-get remove -y deskport-agent
```

---

### 6.3. Linux openSUSE (x64 `x86_64` и x32 `i586`)

```bash
# Для openSUSE x64 (Leap / Tumbleweed):
sudo zypper --no-gpg-checks install -y ./deskport-agent-1.4.0-1.opensuse.x86_64.rpm

# Для openSUSE x32 (i586):
sudo zypper --no-gpg-checks install -y ./deskport-agent-1.4.0-1.opensuse.i586.rpm
```

Настройка и запуск службы:

```bash
sudo install -m 600 ./agent.json /etc/deskport/agent.json
sudo systemctl restart deskport-agent.service
sudo systemctl status deskport-agent.service --no-pager
```

Удаление:

```bash
sudo zypper remove -y deskport-agent
```

---

## 7. Конфигурация `agent.json`, TLS и диагностика

Пример `/etc/deskport/agent.json` (Linux) или `C:\ProgramData\Deskport\agent.json` (Windows):

```json
{
  "serverUrl": "https://deskport.corp.local",
  "enrollmentToken": "<AGENT_ENROLLMENT_TOKEN>",
  "groupCode": "WS-HQ-LAN",
  "relayServer": "relay-hq.corp.local:21117",
  "tags": "workstation, office",
  "heartbeatIntervalSeconds": 60,
  "caCertPath": "/etc/ssl/certs/corp-root-ca.pem",
  "insecureSkipVerify": false
}
```

- **Корпоративный УЦ (CA):** укажите путь к PEM-сертификату в `caCertPath` — агент добавит его к системному хранилищу доверенных сертификатов.
- **Проверка целостности пакетов:**
  ```bash
  cd dist-clients && sha256sum -c SHA256SUMS.txt
  ```
- **Полезные флаги CLI:**
  - `deskport-agent --version` — версия, ОС и разрядность сборки (`x64`/`x32`)
  - `deskport-agent --show-id` — вывод постоянного 9-значного ID устройства
  - `deskport-agent --once` — разовая отправка heartbeat с диагностикой ответа сервера
  - `deskport-agent --init-config` — создание шаблонного `agent.json`
