// folzy-music: endpoint «сейчас слушаю» + статистика прослушиваний для folzy.ru.
//
// Всё приходит от selfbot (общий токен PUSH_TOKEN), Last.fm больше не используется:
// «сейчас играет» — тот же трек, что бот ставит в пост канала: POST /now при смене трека и раз в минуту
// «пульсом». Состояние лежит в Durable Object NOW — он отдаёт свежее сразу, без задержки KV. Пульса нет
// дольше PUSH_FRESH секунд (бот лежит, сервер перезапускается) — «не играет» и последний известный трек.
// Статистику считает сам бот по своему журналу прослушиваний (сутки, неделя и месяц — по МСК) и раз
// в 10 минут шлёт готовый ответ POST /stats; воркер хранит его в том же Durable Object и отдаёт как есть.
//
//   GET  /       → { now, stats }
//   GET  /now    → что играет сейчас; у трека от бота есть duration и position (секунда на server_time)
//   GET  /stats  → сегодня / неделя / месяц / в среднем за день + топ треков месяца (от бота)
//   POST /presence → { id[, leave] } от вкладки сайта; отвечает { online } — сколько человек на сайте
//   POST /now    → от selfbot: { playing, track: { title, artist, cover, link, duration, position, at } }
//   POST /stats  → от selfbot: { today, week, month, avg_day: {tracks, seconds}, top: [...], estimated, tz, updated }
//
// Обложки и прямые ссылки SoundCloud для «сейчас» и «последнего» трека: от бота (KV cover:*), иначе поиском SoundCloud.

const TOP_LIMIT = 6;
const PUSH_FRESH = 180;         // бот шлёт пульс раз в минуту; три пропуска — считаем, что он лежит
const COVER_TTL = 60 * 60 * 24 * 180;   // обложка от бота живёт в KV полгода с последнего обновления
const SC_MISS_TTL = 60 * 60 * 24 * 7;   // в SoundCloud не нашли — повторим поиск через неделю
const SC_ID_TTL = 60 * 60 * 24;         // client_id SoundCloud перечитываем раз в сутки
const SC_SCRIPTS = 4;                   // client_id лежит в последних бандлах soundcloud.com

const PRESENCE_TTL = 75 * 1000;  // вкладка отмечается раз в 30 с; две пропущенные отметки — ушла
const PRESENCE_MAX = 5000;

const memory = new Map();       // запасной кэш, если KV не привязан

// Хранилище «что играет» от бота: один объект на весь сайт, читается и пишется сразу.
export class NowState {
  constructor(state) {
    this.state = state;
    this.value = undefined;
    this.seen = new Map();      // онлайн: id вкладки → когда отметилась (только в памяти, рестарт = ноль)
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/presence') return this.presence(request);
    if (path === '/stats') {
      if (request.method === 'PUT') {
        this.stats = await request.text();
        await this.state.storage.put('stats', this.stats);
        return new Response('ok');
      }
      if (this.stats === undefined) this.stats = (await this.state.storage.get('stats')) || null;
      return new Response(this.stats || 'null', { headers: { 'Content-Type': 'application/json' } });
    }
    if (request.method === 'PUT') {
      this.value = await request.text();
      await this.state.storage.put('now', this.value);
      return new Response('ok');
    }
    if (this.value === undefined) this.value = (await this.state.storage.get('now')) || null;
    return new Response(this.value || 'null', { headers: { 'Content-Type': 'application/json' } });
  }

  async presence(request) {
    const now = Date.now();
    if (request.method === 'POST') {
      const { id, leave } = await request.json().catch(() => ({}));
      if (typeof id === 'string' && /^[a-z0-9]{8,32}$/.test(id)) {
        if (leave) this.seen.delete(id);
        else if (this.seen.has(id) || this.seen.size < PRESENCE_MAX) this.seen.set(id, now);
      }
    }
    for (const [id, at] of this.seen) if (now - at > PRESENCE_TTL) this.seen.delete(id);
    return new Response(JSON.stringify({ online: this.seen.size }), { headers: { 'Content-Type': 'application/json' } });
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors() });
    const path = new URL(request.url).pathname.replace(/\/+$/, '') || '/';
    if (request.method === 'POST' && path === '/now') return receivePush(request, env);
    if (request.method === 'POST' && path === '/stats') return receiveStats(request, env);
    if (path === '/presence' && (request.method === 'POST' || request.method === 'GET')) {
      // сколько человек сейчас на сайте: вкладка шлёт {id} раз в 30 с, при уходе — {id, leave: true}
      const stub = nowStub(env);
      if (!stub) return json({ online: 0 });
      const res = await stub.fetch('https://now/presence', { method: request.method, body: request.method === 'POST' ? await request.text() : undefined });
      return json(await res.json(), 200, 0);
    }
    if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405);
    try {
      if (path === '/now') return json(await now(env), 200, 5);
      if (path === '/stats') return json(await storedStats(env), 200, 60);
      if (path === '/') {
        const [n, st] = await Promise.all([now(env), storedStats(env)]);
        return json({ now: n, stats: st }, 200, 5);
      }
      return json({ error: 'not found' }, 404);
    } catch (err) {
      return json({ error: String(err && err.message || err) }, 502);
    }
  },
};

// ── «Сейчас играет» от бота ─────────────────────────────────────────────

function nowStub(env) {
  return env.NOW ? env.NOW.get(env.NOW.idFromName('folzy')) : null;
}

function text(value, max = 300) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function number(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

// ссылки только на SoundCloud и song.link; обложка — только https
export function cleanTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = text(raw.title);
  const artist = text(raw.artist);
  if (!title) return null;
  // бот шлёт song.link для поста канала; кнопка на сайте — «Открыть в SoundCloud», поэтому разворачиваем
  const link = text(raw.link, 600).replace(/^https:\/\/song\.link\/(?=https:\/\/(on\.)?soundcloud\.com\/)/, '');
  const cover = text(raw.cover, 600);
  return {
    title,
    artist,
    cover: /^https:\/\//.test(cover) ? cover : null,
    link: /^https:\/\/(soundcloud\.com|song\.link|on\.soundcloud\.com)\//.test(link) ? link : linkFor(artist, title),
    artist_link: /^https:\/\/soundcloud\.com\//.test(text(raw.artist_link, 600)) ? text(raw.artist_link, 600) : artistLinkFor(artist),
    duration: Math.round(number(raw.duration)),
    position: number(raw.position),
    at: number(raw.at),
  };
}

async function receivePush(request, env) {
  if (!authorized(request, env)) return json({ error: 'unauthorized' }, 401);
  const stub = nowStub(env);
  if (!stub) return json({ error: 'Durable Object NOW не привязан' }, 500);
  const body = await request.json().catch(() => null);
  if (!body || typeof body.playing !== 'boolean') return json({ error: 'bad payload' }, 400);
  const track = body.playing ? cleanTrack(body.track) : null;
  const last = cleanTrack(body.last);
  const state = {
    playing: Boolean(track),
    track,
    last: last ? { ...last, ts: Math.round(number(body.last.ts)) } : null,
    received: Math.floor(Date.now() / 1000),
  };
  if (!track) {
    // плеер часто обрывает трек посреди — как selfbot (hold_until_end), держим последний трек,
    // пока он по часам не доиграет. Новый трек от бота сразу заменяет удерживаемый.
    const prev = await pushed(env).catch(() => null);
    const held = prev && (prev.track || prev.held);
    if (held && held.duration > 0 && held.at > 0) state.held = held;
  }
  await stub.fetch('https://now/', { method: 'PUT', body: JSON.stringify(state) });
  await rememberCovers(env, [track, state.last]);
  return json({ ok: true });
}

function authorized(request, env) {
  const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  return Boolean(env.PUSH_TOKEN) && token === env.PUSH_TOKEN;
}

function cleanWindow(raw) {
  return raw && typeof raw === 'object'
    ? { tracks: Math.round(number(raw.tracks)), seconds: Math.round(number(raw.seconds)) }
    : { tracks: 0, seconds: 0 };
}

// статистика от бота: только известные поля, треки топа — через ту же чистку, что и «сейчас играет»
export function cleanStats(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const top = (Array.isArray(raw.top) ? raw.top : []).slice(0, TOP_LIMIT).map((t) => {
    const clean = cleanTrack(t);
    return clean && { title: clean.title, artist: clean.artist, cover: clean.cover, link: clean.link,
      artist_link: clean.artist_link, plays: Math.round(number(t.plays)) };
  }).filter(Boolean);
  return {
    today: cleanWindow(raw.today), week: cleanWindow(raw.week), month: cleanWindow(raw.month),
    avg_day: cleanWindow(raw.avg_day), top, estimated: Boolean(raw.estimated),
    tz: text(raw.tz, 60) || 'Europe/Moscow', updated: Math.round(number(raw.updated)),
  };
}

async function receiveStats(request, env) {
  if (!authorized(request, env)) return json({ error: 'unauthorized' }, 401);
  const stub = nowStub(env);
  if (!stub) return json({ error: 'Durable Object NOW не привязан' }, 500);
  const stats = cleanStats(await request.json().catch(() => null));
  if (!stats) return json({ error: 'bad payload' }, 400);
  await stub.fetch('https://now/stats', { method: 'PUT', body: JSON.stringify(stats) });
  return json({ ok: true });
}

// пока бот ничего не прислал — нули, а не ошибка: сайт рисует пустую статистику
export async function storedStats(env) {
  const stub = nowStub(env);
  const stored = stub ? await (await stub.fetch('https://now/stats')).json().catch(() => null) : null;
  return stored || cleanStats({});
}

// ── Обложки ─────────────────────────────────────────────────────────────
// Обложку из пуша бота запоминаем по «артист|название»: «последний трек» после паузы приходит без неё.

function coverKey(t) {
  return `cover:${trackKey(t.artist, t.title)}`;
}

export async function rememberCovers(env, tracks) {
  for (const t of tracks) {
    if (!t || !t.cover) continue;
    if ((await kvGet(env, coverKey(t))) === t.cover) continue;     // не тратим лимит записей KV
    await kvPut(env, coverKey(t), t.cover, COVER_TTL);
  }
}

// Обложка: от бота (cover:*), иначе из SoundCloud (sc:*, поиск по «артист название»).
// Найденный в SoundCloud трек заодно даёт прямую ссылку вместо ссылки на поиск.
export async function withCovers(env, tracks) {
  await Promise.all(tracks.map(async (t) => {
    if (!t) return;
    if (!t.cover) t.cover = (await kvGet(env, coverKey(t))) || null;
    const sc = await scTrack(env, t.artist, t.title).catch(() => null);
    if (!sc) return;
    if (!t.cover) t.cover = sc.cover;
    if (sc.link) t.link = sc.link;
    if (sc.artist_link) t.artist_link = sc.artist_link;
  }));
  return tracks;
}

// ── SoundCloud ──────────────────────────────────────────────────────────

const SC_SCRIPT_RE = /<script[^>]+src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g;
const SC_CLIENT_ID_RE = /client_id\s*[:=]\s*["']([A-Za-z0-9]{32})["']/;
const SC_HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36' };

// client_id нет в официальном API: берём из js-бандлов soundcloud.com, как selfbot (sc_api.py)
let clientIdLoading = null;      // параллельные поиски ждут один и тот же разбор страницы

function scClientId(env, fresh = false) {
  if (fresh || !clientIdLoading) {
    clientIdLoading = loadScClientId(env, fresh).catch((e) => { clientIdLoading = null; throw e; });
  }
  return clientIdLoading;
}

async function loadScClientId(env, fresh) {
  if (!fresh) {
    const cachedId = await kvGet(env, 'sc:client_id');
    if (cachedId) return cachedId;
  }
  const page = await (await fetch('https://soundcloud.com/', { headers: SC_HEADERS })).text();
  const scripts = [...page.matchAll(SC_SCRIPT_RE)].map((m) => m[1]).reverse().slice(0, SC_SCRIPTS);
  for (const src of scripts) {
    const found = (await (await fetch(src, { headers: SC_HEADERS })).text()).match(SC_CLIENT_ID_RE);
    if (found) {
      await kvPut(env, 'sc:client_id', found[1], SC_ID_TTL);
      return found[1];
    }
  }
  throw new Error('SoundCloud: client_id не найден');
}

function norm(s) {
  return String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

export function artwork(t) {
  const src = t.artwork_url || (t.user && t.user.avatar_url) || '';
  return src ? src.replace(/-large(\.\w+)$/, '-t500x500$1') : null;
}

// Лучший результат поиска: название совпадает (или одно содержит другое), бонус за автора.
// Без совпадения названия — ничего: чужая обложка хуже пустой.
export function pickScTrack(results, artist, title) {
  const nt = norm(title);
  const na = norm(artist);
  let best = null;
  let bestScore = 0;
  for (const t of results || []) {
    const tt = norm(t.title);
    if (!tt || !nt) continue;
    const titleScore = tt === nt ? 4 : (tt.includes(nt) || nt.includes(tt)) ? 2 : 0;
    if (!titleScore) continue;
    const authors = [t.user && t.user.username, t.publisher_metadata && t.publisher_metadata.artist].map(norm);
    const artistScore = authors.some((a) => a && (a === na || (na && (a.includes(na) || na.includes(a))))) ? 3 : 0;
    const score = titleScore + artistScore;
    if (score > bestScore) {
      best = t;
      bestScore = score;
    }
  }
  return best ? {
    cover: artwork(best),
    link: best.permalink_url || null,
    artist_link: (best.user && best.user.permalink_url) || null,
    duration: Math.round(Number(best.full_duration || best.duration || 0) / 1000),
  } : null;
}

async function scSearch(env, query) {
  for (const fresh of [false, true]) {
    const id = await scClientId(env, fresh);
    const url = `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(query)}&limit=10&client_id=${id}`;
    const res = await fetch(url, { headers: SC_HEADERS });
    if (res.status === 401 || res.status === 403) continue;      // client_id сменился — берём свежий
    if (!res.ok) throw new Error(`SoundCloud search: ${res.status}`);
    return (await res.json()).collection || [];
  }
  throw new Error('SoundCloud: client_id не принят');
}

// {cover, link} из кэша или поиска; null — не нашли (запоминаем на неделю)
async function scTrack(env, artist, title) {
  const key = `sc3:${trackKey(artist, title)}`;      // sc3: — с artist_link и duration
  const hit = await kvGet(env, key);
  if (hit !== null) {
    const value = JSON.parse(hit);
    return value.none ? null : value;
  }
  const found = pickScTrack(await scSearch(env, `${artist} ${title}`.trim()), artist, title);
  await kvPut(env, key, JSON.stringify(found || { none: true }), found ? COVER_TTL : SC_MISS_TTL);
  return found;
}

async function pushed(env) {
  const stub = nowStub(env);
  if (!stub) return null;
  const res = await stub.fetch('https://now/');
  return res.json().catch(() => null);
}

// позицию переводим на время ответа: браузер дальше считает сам от server_time, без часов бота
export function fromPush(state, nowTs) {
  let base = state.track;
  if (!base && state.held) {
    const pos = state.held.position + Math.max(0, nowTs - state.held.at);
    if (pos < state.held.duration) base = state.held;       // ещё не доиграл — показываем как играющий
  }
  const track = base ? { ...base } : null;
  if (track) {
    const position = track.position + Math.max(0, nowTs - (track.at || nowTs));
    track.position = track.duration ? Math.min(position, track.duration) : position;
    delete track.at;
  }
  return { playing: Boolean(track), track, last: state.last, source: 'bot', updated: state.received, server_time: nowTs };
}

async function now(env) {
  const nowTs = Date.now() / 1000;
  const state = await pushed(env).catch(() => null);
  let answer;
  if (state && nowTs - state.received <= PUSH_FRESH) {
    answer = fromPush(state, nowTs);
  } else {
    // бот молчит: «не играет», последний известный трек — тот, что играл, или прошлый
    const last = state && (state.track || state.held || state.last);
    answer = { playing: false, track: null, last: last ? { ...last } : null, source: 'bot',
      updated: state ? state.received : 0, server_time: nowTs };
    if (answer.last) delete answer.last.at;
  }
  await withCovers(env, [answer.track, answer.last]);
  return answer;
}

// ── Ссылки ──────────────────────────────────────────────────────────────

export function artistLinkFor(artist) {
  return `https://soundcloud.com/search/people?q=${encodeURIComponent(String(artist || '').trim())}`;
}

export function linkFor(artist, title) {
  return `https://soundcloud.com/search?q=${encodeURIComponent(`${artist} ${title}`.trim())}`;
}

export function trackKey(artist, title) {
  return `${(artist || '').toLowerCase().trim()}|${(title || '').toLowerCase().trim()}`;
}

// ── Кэш и ответы ────────────────────────────────────────────────────────

async function kvGet(env, key) {
  if (env.CACHE) return env.CACHE.get(key);
  const hit = memory.get(key);
  return hit && hit.until > Date.now() ? hit.value : null;
}

async function kvPut(env, key, value, ttl) {
  if (env.CACHE) return env.CACHE.put(key, value, { expirationTtl: Math.max(60, ttl) });
  memory.set(key, { value, until: Date.now() + ttl * 1000 });
}

function cors() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  };
}

function json(body, status = 200, maxAge = 0) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': maxAge ? `public, max-age=${maxAge}` : 'no-store',
      ...cors(),
    },
  });
}
