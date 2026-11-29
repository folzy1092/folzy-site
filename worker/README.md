# folzy-music

Endpoint для блока «Сейчас играет» и статистики музыки на folzy.ru. Работает как Cloudflare Worker:
бесплатно, по HTTPS, секреты лежат в Cloudflare и в браузер не попадают.

- **Сейчас играет** — тот же трек, что selfbot ставит в пост канала. Бот сам шлёт его сюда (`site_push.py`)
  при смене трека, при перемотке и раз в минуту пульсом. Хранится в Durable Object `NOW`: читается сразу,
  без задержки. Пульса нет 3 минуты (бот лежит) — «не играет» и последний известный трек.
- **Статистика** — её считает selfbot по своему журналу прослушиваний (`plays_log`) и раз в 10 минут шлёт
  готовый ответ `POST /stats`; воркер хранит его в том же Durable Object. Last.fm больше не используется.

| Путь        | Что                                                                                    | Кэш    |
|-------------|----------------------------------------------------------------------------------------|--------|
| `GET /`     | `{ now, stats }`                                                                       | 5 с    |
| `GET /now`  | `playing`, `track` (+ `duration`, `position` на `server_time`), `last`, `source`       | 5 с    |
| `GET /stats`| `today`, `week`, `month`, `avg_day` (треки и секунды), `top`, `estimated` — от selfbot | 1 мин  |
| `POST /now` | от selfbot, `Authorization: Bearer PUSH_TOKEN`                                         | —      |
| `POST /stats`| от selfbot (`site_push.stats_loop`), тот же токен                                     | —      |

Сутки, неделя (с понедельника) и месяц — по МСК, считает бот (`site_push.compute_site_stats`).
Время прослушивания — сумма длительностей треков; неизвестные считаются по медиане, и тогда в ответе
`estimated: true` (на сайте стоит «≈»).

## Запуск одной командой

```bash
cd worker
python setup.py
```

`setup.py` сам (нужны Python 3.9+ и Node.js): создаёт `PUSH_TOKEN` и показывает его, входит в Cloudflare
(браузер), создаёт KV и вписывает id в `wrangler.toml`, деплоит воркер, кладёт секреты, проверяет
`/now` и `/stats`, вписывает адрес в `assets/js/config.js` и пушит сайт. Потом через API панели
Pterodactyl дописывает в `.env` контейнера `SITE_NOW_URL` и `SITE_PUSH_TOKEN` (копия до правки —
`/.env.site-backup`) и по твоему «y» перезапускает сервер.

Ключи ищет в переменных окружения, `../../selfbot/code/.env`, `../../lengu/.env` и `.env` на сервере;
чего не нашёл — спросит.

Тесты: `npm test`.
