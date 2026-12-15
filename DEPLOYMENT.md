# Развёртывание Yeah Video Call

Основной вариант: **Ubuntu 24.04 LTS, публичный IPv4, Docker, HAProxy и coturn**. Домен не требуется: для сайта и TURN/TLS выпускается доверенный сертификат на IP.

Примеры не содержат параметров действующей установки. Везде замените `PUBLIC_IPV4` своим адресом. Команды установки выполняются **на вашем сервере** от root либо в root-shell после `sudo -i`. Репозиторий не содержит паролей и рабочих секретов.

## 1. Что потребуется

Для начального использования одной комнаты до 10 человек: ориентир 1–2 vCPU,2–4 ГБ RAM и 20 ГБ диска. Это стартовая оценка, а не результат десятистороннего нагрузочного теста. GPU и база данных не нужны.

Пропускная способность важнее диска: при ретрансляции через TURN весь соответствующий медиатрафик проходит через сервер. В mesh каждый участник имеет до 9 соединений. Камеры и демонстрация требуют заметного исходящего канала также у отправителя.

Понадобятся:

- Постоянный публичный IPv4, назначенный интерфейсу сервера. Если сервер за NAT, эта инструкция требует адаптации relay/external IP и проброса портов.
- SSH-доступ с административными правами и доступ к консоли провайдера на случай ошибки сетевой настройки.
- Входящие и исходящие соединения, разрешённые firewall провайдера и ОС.
- Исходящий HTTPS к реестрам Docker, PyPI и ACME-сервису.

### Порты

| Порт | Назначение | Доступ |
|---|---|---|
| TCP80 | редирект HTTP и ACME-проверка сертификата | интернет |
| TCP443 | HTTPS приложения и TURN/TLS через HAProxy | интернет |
| UDP3478 | STUN/TURN | интернет |
| TCP3478 | запасной TURN/TCP | интернет |
| UDP49160–49559 | relay-порты coturn | интернет |
| TCP3000 | Node.js | только 127.0.0.1 |
| TCP8080 | ACME webroot | только 127.0.0.1 |
| TCP22 или ваш SSH-порт | администрирование | по вашей политике доступа |

Не открывайте 3000 и 8080 в интернет. Не сбрасывайте firewall и не перезапускайте Docker/VPN целиком. Если на машине уже работает VPN или другой сайт, сначала проверьте занятые порты и правила. Не меняйте существующие VPN-порты.

```sh
ss -lntup
docker ps
free -h
df -h /
```

Порты 80/443 в этом варианте должны быть свободны. Если их занимает другой reverse proxy, потребуется объединённая конфигурация; не запускайте два сервиса на одном порту.

## 2. Подготовить систему и Docker

```sh
apt-get update
NEEDRESTART_MODE=l apt-get install -y --no-install-recommends \
  ca-certificates curl git python3-venv haproxy
```

Если Docker уже установлен и обслуживает другие приложения, сохраните его и проверьте `docker version`. Следующие команды нужны **только для новой установки Docker**; они запускают Docker service.

```sh
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
. /etc/os-release
cat > /etc/apt/sources.list.d/docker.sources <<DOCKER_REPO
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: ${UBUNTU_CODENAME:-$VERSION_CODENAME}
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
DOCKER_REPO
apt-get update
NEEDRESTART_MODE=l apt-get install -y docker-ce docker-ce-cli containerd.io \
  docker-buildx-plugin docker-compose-plugin
systemctl enable --now docker
docker version
```

Если пакеты конфликтуют с существующей установкой, остановитесь и используйте [инструкцию Docker для Ubuntu](https://docs.docker.com/engine/install/ubuntu/). Не удаляйте рабочие пакеты вслепую. Доступ к Docker фактически даёт административные права; не добавляйте посторонних пользователей в группу docker.

## 3. Получить код и собрать образ

Фиксированная директория конфигураций — `/opt/yeah-call`.

```sh
git clone https://github.com/lexlobov/yeah-video-call.git /opt/yeah-call
cd /opt/yeah-call
export YEAH_APP_IMAGE="yeah-call:$(git rev-parse --short HEAD)"
docker build -t "$YEAH_APP_IMAGE" .
```

Для воспроизводимого выпуска выберите проверенный commit/tag перед сборкой. Не заменяйте чужую директорию: если `/opt/yeah-call` уже существует, сначала выясните, что в ней находится.

Проверить приложение в образе без публикации порта:

```sh
docker run --rm --network none --cap-drop ALL --memory 256m \
  -v /opt/yeah-call/test:/app/test:ro \
  "$YEAH_APP_IMAGE" node --test 'test/*.test.mjs'
```

Node.js24 поддерживает glob аргумент тестов. Если оболочка или версия Node его не раскрывает, выполните `node --test test` внутри образа.

## 4. Создать закрытую конфигурацию

```sh
cd /opt/yeah-call
read -r -p 'Публичный IPv4 сервера: ' YEAH_PUBLIC_IP
python3 deploy/ip/create-config.py "$YEAH_PUBLIC_IP"
```

`read -p` приведён для Bash, стандартного root-shell Ubuntu. Скрипт проверяет формат и публичность IPv4 и отказывается перезаписывать существующие файлы.

Будут созданы:

- `server.env` — origin, ICE/TURN URL и общий секрет; права 0600.
- `turnserver.conf` — тот же секрет и настройки coturn; права 0640, группа контейнера 65532.

Секрет генерируется случайно на сервере и не печатается. Никогда не добавляйте эти файлы в Git, не присылайте их в чат и не сохраняйте в публичных отчётах. Для восстановления нужен их **закрытый** backup.

Не запускайте генератор поверх действующей установки ради обновления приложения. Ротация секрета — отдельная операция, требующая согласованного изменения приложения и TURN.

Квоты coturn в примере:20 allocations на пользователя,200 суммарно и ограничение пропускной способности. Это защита от неограниченного расхода, а не обещание вместимости. При планировании нескольких комнат квоты и сеть нужно пересчитать.

## 5. Подготовить HTTPS по IP

В этом варианте HAProxy завершает TLS и различает HTTP и TURN по первым байтам расшифрованного запроса. Для TURN используется STUN magic cookie. Это совместное использование порта 443, не маскировка трафика и не гарантия обхода блокировок.

Certbot должен быть версии **5.4 или новее** для IP/webroot. Дистрибутивный пакет может быть старее, поэтому используется отдельный venv.

```sh
python3 -m venv /opt/yeah-certbot
/opt/yeah-certbot/bin/pip install --upgrade 'certbot>=5.4,<6'
/opt/yeah-certbot/bin/certbot --version
install -d -m 0755 /var/lib/yeah-acme/.well-known/acme-challenge
install -m 0644 deploy/ip/yeah-acme.service /etc/systemd/system/
```

На **новой** установке сначала запустите HTTP-часть HAProxy без TLS: сертификата ещё нет. Сохраните имеющуюся конфигурацию перед заменой; не применяйте этот шаг поверх другого работающего сайта.

```sh
cp /etc/haproxy/haproxy.cfg /etc/haproxy/haproxy.cfg.before-yeah
python3 - <<'PY'
from pathlib import Path
source = Path('/opt/yeah-call/deploy/ip/haproxy.cfg').read_text()
Path('/etc/haproxy/haproxy.cfg').write_text(source.split('frontend tls')[0])
PY
haproxy -c -f /etc/haproxy/haproxy.cfg
systemctl daemon-reload
systemctl enable --now yeah-acme.service haproxy.service
systemctl reload haproxy
```

Проверьте порт 80 с другого устройства/сети. HTTP-страница будет перенаправлять на пока ещё неработающий HTTPS; это нормально на этом этапе. Доступность challenge можно проверить временным несекретным файлом:

```sh
printf 'acme-check\n' > /var/lib/yeah-acme/.well-known/acme-challenge/health-check
curl "http://$YEAH_PUBLIC_IP/.well-known/acme-challenge/health-check"
rm /var/lib/yeah-acme/.well-known/acme-challenge/health-check
```

Внешняя проверка должна вернуть `acme-check`. Проверка только с самого VPS не доказывает доступность извне.

### Получить сертификат

Let’s Encrypt выдаёт IP-сертификаты по короткоживущему профилю `shortlived`. Флаг `--agree-tos` означает принятие условий ACME-провайдера; ознакомьтесь с ними перед выполнением. Здесь используется регистрация без email. При желании замените `--register-unsafely-without-email` на `--email ВАШ_EMAIL`, указав его только на сервере.

```sh
/opt/yeah-certbot/bin/certbot certonly --non-interactive \
  --agree-tos --register-unsafely-without-email \
  --preferred-profile shortlived \
  --webroot --webroot-path /var/lib/yeah-acme \
  --ip-address "$YEAH_PUBLIC_IP" --cert-name yeah-ip
```

Для предварительной проверки можно добавить `--staging` **и другое имя**, например `--cert-name yeah-ip-staging`. Staging-сертификат недоверенный: не устанавливайте его в рабочий HAProxy и не просите пользователей обходить предупреждения браузера. После проверки получите production-сертификат командой выше.

### Включить TLS и hook продления

```sh
install -m 0644 deploy/ip/haproxy.cfg /etc/haproxy/haproxy.cfg
install -d -m 0755 /etc/letsencrypt/renewal-hooks/deploy
install -m 0750 deploy/ip/renew-haproxy.sh \
  /etc/letsencrypt/renewal-hooks/deploy/yeah-haproxy
RENEWED_LINEAGE=/etc/letsencrypt/live/yeah-ip \
  /etc/letsencrypt/renewal-hooks/deploy/yeah-haproxy
```

Hook создаёт закрытый PEM bundle для HAProxy, проверяет конфигурацию и выполняет плавную перезагрузку прокси. На этом этапе `/health` ещё может не отвечать, пока приложение не запущено.

## 6. Включить автоматическое продление

```sh
install -m 0644 deploy/ip/yeah-cert-renew.service \
  deploy/ip/yeah-cert-renew.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now yeah-cert-renew.timer
systemctl list-timers yeah-cert-renew.timer
/opt/yeah-certbot/bin/certbot renew --dry-run --no-random-sleep-on-renew
```

Проверка выполняется дважды в сутки со случайным сдвигом до 30 минут. У IP-сертификата небольшой срок действия, поэтому не отключайте порт 80 и следите за ошибками timer/service. `--dry-run` проверяет обновление через staging; сам по себе он не заменяет проверку установленного сертификата и hook. Не используйте постоянный `--force-renewal`: это может упереться в лимиты CA.

```sh
openssl x509 -in /etc/letsencrypt/live/yeah-ip/fullchain.pem \
  -noout -dates -issuer -ext subjectAltName
journalctl -u yeah-cert-renew.service --since '7 days ago'
```

Справка: [IP-сертификаты и Certbot](https://letsencrypt.org/2026/03/11/shorter-certs-certbot).

## 7. Запустить приложение и TURN

```sh
cd /opt/yeah-call
# Если это новая SSH-сессия, заново задайте тег именно собранного образа.
export YEAH_APP_IMAGE="yeah-call:$(git rev-parse --short HEAD)"
sh deploy/ip/start-containers.sh
docker ps
curl -fsS "https://$YEAH_PUBLIC_IP/health"
```

`YEAH_PUBLIC_IP` также нужно заново задать после переподключения; считайте его из своей документации, а не выводите секретный server.env целиком.

Скрипт предназначен для **первого запуска** и отказывается работать, если контейнер `yeah-app` или `yeah-turn` уже существует. Если TURN был создан, а приложение не запустилось, сначала изучите `docker logs`/причину и затем запустите только приложение через `sh deploy/ip/start-app.sh`. Не удаляйте чужие контейнеры.

Приложение публикуется только на 127.0.0.1:3000. TURN использует host network, фиксированный публичный relay IPv4 и выбранный диапазон UDP-портов. Его TLS завершается в HAProxy, поэтому внутренний coturn не требует собственного сертификата. `no-tcp-relay` запрещает TCP **peer allocations**, но не клиентский TURN/TCP и TURN/TLS: в WebRTC relay остаётся UDP.

Контейнеры имеют restart policy `unless-stopped`, ограниченную память/число процессов, read-only rootfs и ограниченные логи. coturn получает только `NET_BIND_SERVICE`, поскольку официальный бинарник имеет file capability; это требуется для его запуска даже при порте 3478. Приватные файлы доступны контейнерам только в необходимом виде.

### Проверка установки

- `https://PUBLIC_IPV4/` открывается без предупреждения сертификата.
- `/health` возвращает `{"ok":true}`.
- Встреча доступна на двух реальных устройствах в разных сетях.
- Голос слышен в обоих направлениях, работает mute/unmute и камера.
- Чат работает, лишний участник сверх 10 получает понятную ошибку.
- Экран передаётся отдельно; камера и микрофон продолжают работать, показ останавливается.
- Вход через другую вкладку переносит участие; обновление возвращает на подготовку.
- TURN проверен отдельно: в диагностике браузера выбран relay, а не только прямой маршрут. Просто заполненный список ICE-серверов этого не доказывает.
- По согласованию проверены автозапуск, длительный звонок и целевые операторы без VPN.

Готовый чек-лист: [QA.md](QA.md). Доступность WebRTC из разных сетей и физическая слышимость требуют реальных проверок.

## 8. Обновить только приложение

Проводите обновление в согласованное время: **перезапуск Node разрывает активные звонки**, комнаты и состояния находятся в памяти. TURN и VPN для обычного обновления приложения перезапускать не нужно.

```sh
cd /opt/yeah-call
git status --short
# Рабочее дерево должно содержать только понятные вам изменения.
git pull --ff-only
export YEAH_APP_IMAGE="yeah-call:$(git rev-parse --short HEAD)"
docker build -t "$YEAH_APP_IMAGE" .
# Сборка завершена до остановки рабочего контейнера.
previous_container="yeah-app-backup-$(date -u +%Y%m%dT%H%M%SZ)"
docker update --restart=no yeah-app
docker stop --time 10 yeah-app
docker rename yeah-app "$previous_container"
sh deploy/ip/start-app.sh
curl --retry 5 --retry-connrefused --retry-delay 1 -fsS \
  "https://$YEAH_PUBLIC_IP/health"
docker ps
```

Сохраните имя `previous_container` и старый image/tag в своём закрытом журнале выпуска. Проверяйте не только `/health`, но и вход/чат/звук. Не перезаписывайте `server.env` и `turnserver.conf` при получении нового кода.

### Откат

В той же SSH-сессии либо после восстановления точного имени предыдущего контейнера:

```sh
docker stop --time 10 yeah-app
docker rename yeah-app "yeah-app-failed-$(date -u +%Y%m%dT%H%M%SZ)"
docker rename "$previous_container" yeah-app
docker update --restart=unless-stopped yeah-app
docker start yeah-app
curl -fsS "https://$YEAH_PUBLIC_IP/health"
```

Если новый контейнер вообще не был создан, шаги остановки/переименования нового пропустите. Не используйте случайный backup и не удаляйте все контейнеры через prune. Старые остановленные версии очищайте по точным именам только после успешной приёмки.

## 9. Эксплуатация и резервные копии

```sh
docker stats --no-stream
docker logs --tail 100 yeah-app
docker logs --tail 100 yeah-turn
systemctl status haproxy yeah-acme yeah-cert-renew.timer
haproxy -c -f /etc/haproxy/haproxy.cfg
ss -lntup
free -h
df -h /
```

Перезапускать только необходимый компонент: изменение конфигурации HAProxy — проверка и `systemctl reload haproxy`; обновление Node — процедура выше. Изменение TURN может разорвать использующие его звонки, поэтому планируйте отдельно.

В **закрытой зашифрованной копии** храните `server.env`, `turnserver.conf`, каталог `/etc/letsencrypt`, конфигурацию HAProxy и созданные systemd units. Это материалы с ключами и секретами: не кладите backup в репозиторий, публичное хранилище или отчёт. Код восстанавливается из Git; рабочие секреты — из backup либо через контролируемую ротацию.

Публичного мониторинга/алертов в проекте нет. Настройте внешний HTTPS health check и уведомления об ошибках продления средствами своей инфраструктуры. Один только Docker health status не перезапускает зависший контейнер автоматически; restart policy работает при завершении процесса и старте Docker.

## 10. Диагностика

| Симптом | Что проверить |
|---|---|
| `Connection refused` | слушающие 80/443, HAProxy, firewall провайдера/ОС, доступ по SSH; сравнить другую сеть |
| Сайт доступен внутри VPS, но не снаружи | внешний firewall, NAT, маршруты клиента/роутера/VPN; внутренний curl не доказывает внешний доступ |
| Ошибка сертификата | SAN с вашим IPv4, срок, production вместо staging, hook и загрузка PEM в HAProxy |
| Сайт открывается, но вход не работает | `PUBLIC_ORIGIN` точно совпадает с адресом браузера, cookies разрешены, WebSocket upgrade проходит через proxy |
| Чат работает, медиа нет | TURN URL/общий секрет, клиентские 3478/443 и relay UDP-порты, квоты, выбор relay в ICE |
| Звук только в одну сторону | локальный уровень микрофона, выбранные устройства, «Включить звук участников» и диагностика пакетов с обеих сторон |
| Экран не начинается | поддержка браузера/ОС, разрешение на захват, другой активный докладчик |
| Неожиданный выход при второй вкладке | штатный перенос участия в одном браузерном профиле |
| После перезапуска исчезла встреча/история | данные эфемерны, перезапуск разрывает соединения; это не хранилище записей |

При диагностике не выключайте проверку TLS и не публикуйте приватные файлы/полные дампы среды. Если рабочее приложение отвечает через другой маршрут, сначала исследуйте маршрут проблемного клиента, а не перезапускайте VPS вслепую.

## Альтернатива: домен и Compose/Caddy

В корне есть `compose.yaml` и `Caddyfile`. Для них нужны домен с DNS-записью на сервер, закрытый `.env` с `DOMAIN`, точный HTTPS origin и внешний TURN. Compose запускает приложение и Caddy, **не TURN**. Этот путь нельзя запускать одновременно с HAProxy на тех же 80/443. Перед выбором ознакомьтесь с конфигурацией и отдельно спланируйте TURN/TLS; основная инструкция выше уже решает совместное использование 443 без домена.
