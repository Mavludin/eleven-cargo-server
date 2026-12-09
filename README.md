# Orders Import Backend

Сервис читает данные из Google Sheet и импортирует в Firestore по расписанию.

## Setup

1. Создай файл `.env` на основе `.env.example`.
2. Установи зависимости:

```bash
npm install
```

3. Запуск в dev-режиме:

```bash
npm run dev
```

4. Запуск в prod-режиме:

```bash
npm run build
npm run start
```

## Endpoints

- `GET /` - базовый health endpoint
- `GET /health` - healthcheck
- `GET /status` - состояние импорта для внешнего монитора: 200 или 503 с `problem` (`import_failed`, `import_stale`)
- `POST /admin/errors` - отчёт об ошибке из админки (Bearer ID-токен админа) → лог и Telegram
- `POST /jobs/import-orders/run` - ручной запуск импорта  
  Нужен header `x-job-token` со значением `JOB_TOKEN`. Без `JOB_TOKEN` ручные запуски отключены.  
  `?maxUserReassignments=<N>` - порог смены клиента у грузов для этого запуска (по умолчанию 20, см. Import logic).
- `POST /jobs/cny-rate/run` - ручное обновление курса юаня (тот же `x-job-token`); `?maxRateChangePercent=<N>` - на сколько процентов новый курс может отличаться от сохранённого в этом запуске (по умолчанию 10, см. CNY rate).

## Admins

Админ - аккаунт Firebase Auth с входом по email и паролю и custom claim `admin: true`. Сервер пускает на `/admin/*` только с этим claim и отклоняет отозванные токены.

Аккаунт создаётся в консоли Firebase (Authentication → Add user), claim выдаётся и снимается скриптом:

```bash
npx tsx scripts/admin-claim.ts --env=.env --email=<email> --admin=true --confirm-project=<id>
npx tsx scripts/admin-claim.ts --env=.env --email=<email> --admin=false --confirm-project=<id>
```

Без `--confirm-project` скрипт только показывает, что изменится. Claim попадает в админку в течение часа или после повторного входа. При снятии сервер сразу перестаёт принимать запросы аккаунта, а в Firestore права админа действуют, пока не истечёт уже выданный токен (до часа).

## Firestore rules

Правила - `firestore.rules`, тесты - `tests/firestore.rules.test.ts` в эмуляторе Firestore (нужна Java 17+; `firebase-tools@14`, потому что 15 требует Java 21):

```bash
npm run test:rules
```

- Клиент читает свой профиль, свои заказы и заказы из `linkedUsersIds`, меняет только свои `pushTokens`.
- Админ (claim `admin`) читает и пишет `users`, `orders`, `orderInternals`, `screens`. В `orderInternals/{orderId}` - служебные поля заказа, которые клиенту видеть нельзя (ставка и сумма транспортной компании, прибыль): правила защищают документ целиком, а не отдельные поля. Записать эти поля в `orders` (`internals`, старые `hiddenInvoice` и `invoice.price`) правила не дают.
- `config` читается без входа (проверка версии приложения до логина), пишет его только сервер. `credentials` закрыт для всех.
- Сервер работает через Admin SDK и правилами не ограничен.

Выкатка - сначала dev, проверить приложение и админку, затем prod. Командой (нужен `firebase login` с доступом к проекту) или вставкой файла в консоли Firebase (Firestore → Rules → Publish):

```bash
npx firebase-tools@14 deploy --only firestore:rules --project <id>
```

Откат - предыдущая версия в истории правил в консоли Firebase.

## CNY rate

- Раз в час с 9 до 21 (`CRON_TZ`) сервер читает публичную ленту канала по `CNY_RATE_SOURCE_URL` и берёт самый свежий пост с датой и курсом «от 1 000 ¥». В prod это Cloudflare Worker, который проксирует `https://t.me/s/elvnpay`: `t.me` с хостинга недоступен.
- Курс берётся из текста самого поста (цитата поста, на который он отвечает, не учитывается); посты с датой позже сегодняшней (`CRON_TZ`) пропускаются.
- Курс пишется в Firestore `config/cnyRate` (`rate` - ₽ за 1 ¥, `rateDate`, `postUrl`, `updatedAt`), только если изменился и не старше сохранённого.
- Предохранитель от опечаток: курс, который отличается от сохранённого больше чем на 10%, не пишется, и сразу уходит alert с причиной - один на каждый такой курс; alert «не обновлён» в этот день уже не приходит. Если курс верный - ручной запуск `POST /jobs/cny-rate/run?maxRateChangePercent=<N>` (значение - в тексте alert'а).
- Если с 16:00 курса за сегодня нет или лента не разбирается, уходит один alert в Telegram за день.
- Без `CNY_RATE_SOURCE_URL` или при `CRON_ENABLED=false` обновление по расписанию выключено.

## Import logic

- Валидируются обязательные колонки таблицы.
- Клиент ищется по колонке `КОД`; пробелы по краям не учитываются ни в таблице, ни в `users`.
- Строки без клиента в `users` пропускаются.
- Если один код у нескольких клиентов, строки с этим кодом пропускаются, а в Telegram уходит alert со списком кодов - их нужно исправить в админке.
- Предохранитель: если у существующих грузов меняется клиент больше чем у 20 (например, сдвинули столбец `КОД`), импорт ничего не пишет и падает с alert'ом и примерами. Если смена намеренная - ручной запуск с `?maxUserReassignments=<N>`.
- Если заказ с таким `Номер накладной` уже есть, он обновляется.
- Если нет - создается новый заказ и запись `pushQueue/{orderId}` (одним батчем).
- Пуши о новых грузах шлёт только успешный импорт по расписанию: он рассылает всю очередь `pushQueue` и очищает её. Если не доставлен ни один пуш (например, FCM недоступен), очередь остаётся до следующего запуска. Грузы ручного запуска, упавшего импорта или остановленного процесса получат пуш при ближайшем успешном запуске по расписанию.
- Служебные колонки (плотность, ставка и сумма транспортной компании, прибыль) пишутся в `orderInternals/{orderId}`, остальные - в `orders/{orderId}`.
- При ошибках отправляется alert в Telegram (если настроен).
- При успешной выгрузке (created + updated > 0) или рассылке пушей отправляется alert в Telegram.

## Production deploy (Timeweb Cloud)

Сервер работает в Timeweb Cloud (App Platform): `https://mavludin-eleven-cargo-server-8f6b.twc1.net`.

1. Сборка и запуск:
   - **Build Command**: `npm run build`
   - **Start Command**: `npm run start`
2. Сервер слушает `PORT` (по умолчанию `4000`) на `0.0.0.0` - порт в настройках приложения Timeweb должен совпадать.
3. Переменные окружения задаются в панели Timeweb, список - в `.env.example`:
   - Firebase credentials
   - Google Sheet settings
   - Telegram alert settings; `ALERT_TELEGRAM_API_URL` - адрес relay, если `api.telegram.org` с хостинга недоступен
   - `CORS_ORIGIN` с доменом админки (без завершающего `/`)
   - `TRUST_PROXY` - адреса прокси платформы, которым доверяется `X-Forwarded-For` (по умолчанию частные сети). IP клиента - первый недоверенный адрес справа, по нему считается лимит входа. Проверка после смены хостинга или прокси - по счётчику лимита, а не по логам (Timeweb показывает только текст сообщения, без полей вроде `remoteAddress`): `curl -si -X POST -H 'content-type: application/json' -d '{}' https://<your-backend-domain>/auth/login` по 2-3 раза вперемешку из двух разных сетей (например, с VPN и без) - у каждой свой счётчик `x-ratelimit-remaining`, и он уменьшается только от её запросов, а с заголовком `X-Forwarded-For: 203.0.113.7` счётчик продолжается, а не начинается заново. Если у разных сетей счётчик общий - сервер видит адрес прокси, его нужно добавить в `TRUST_PROXY`; если подделанный заголовок начинает новый счётчик - сервер верит заголовку от клиента, `TRUST_PROXY` нужно сузить до адресов прокси
4. Для прода включи cron:
   - `CRON_ENABLED=true`
5. Для ручного запуска импорта (`POST /jobs/import-orders/run`) задай `JOB_TOKEN`.
6. Внешний монитор (UptimeRobot) проверяет `/status`; `/health` - только что процесс жив.
7. Остановка (`SIGTERM`/`SIGINT`, в том числе при деплое): сервер перестаёт запускать cron, ждёт идущий импорт по расписанию (до 60 с) и текущие HTTP-запросы и выходит с кодом 0 - в логе `Shutting down`, затем `Shutdown complete`; если импорт не уложился, перед этим `Orders import interrupted by shutdown`. Если платформа убьёт процесс раньше, импорт допишет следующий запуск, а пуши по новым грузам останутся в `pushQueue`. `exec` в скрипте `start` нужен, чтобы сигнал дошёл до node: `sh` в образе Timeweb без него запускает node дочерним процессом, сам умирает от `SIGTERM`, и в логе только `npm error signal SIGTERM`.

## Smoke test after deploy

Проверка доступности:

```bash
curl -i "https://<your-backend-domain>/health"
```

Ручной запуск:

```bash
curl -i -X POST "https://<your-backend-domain>/jobs/import-orders/run" \
  -H "x-job-token: <JOB_TOKEN>"
```
