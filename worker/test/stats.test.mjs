import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { NowState, artwork, cleanStats, cleanTrack, fromPush, pickScTrack, rememberCovers, withCovers } from '../src/index.js';

// тесты без сети: всё, что не подменено в самом тесте, получает 404
globalThis.fetch = async () => new Response('', { status: 404 });

// Durable Object в памяти: тот же NowState, хранилище — Map
function fakeNow() {
  const store = new Map();
  const obj = new NowState({ storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, v); } } });
  return { idFromName: () => 'id', get: () => ({ fetch: (url, init = {}) => obj.fetch(new Request(url, init)) }) };
}

const push = (env, body, token = 'secret') => worker.fetch(new Request('https://w/now', {
  method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}), env, {});

test('бот: без токена — 401, с токеном трек отдаётся с позицией на сейчас', async () => {
  const env = { PUSH_TOKEN: 'secret', NOW: fakeNow() };
  const at = Date.now() / 1000 - 10;
  const track = { title: 'T', artist: 'A', cover: 'https://i/c.jpg', link: 'https://soundcloud.com/a/t', duration: 200, position: 30, at };
  assert.equal((await push(env, { playing: true, track }, 'wrong')).status, 401);
  assert.equal((await push(env, { playing: true, track })).status, 200);
  const body = await (await worker.fetch(new Request('https://w/now'), env, {})).json();
  assert.equal(body.source, 'bot');
  assert.equal(body.playing, true);
  assert.equal(body.track.title, 'T');
  assert.ok(body.track.position >= 39 && body.track.position <= 42, body.track.position);
  assert.ok(body.server_time > 0);
});

test('бот: «не играет» + последний трек — без сети', async () => {
  const env = { PUSH_TOKEN: 'secret', NOW: fakeNow() };
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('сеть не должна вызываться'); };
  try {
    await push(env, { playing: false, last: { title: 'Prev', artist: 'B', ts: 100 } });
    const body = await (await worker.fetch(new Request('https://w/now'), env, {})).json();
    assert.equal(body.playing, false);
    assert.equal(body.last.title, 'Prev');
    assert.equal(body.source, 'bot');
  } finally {
    globalThis.fetch = original;
  }
});

test('чистка трека от бота: чужие ссылки и http-обложки не проходят', () => {
  const t = cleanTrack({ title: 'X', artist: 'Y', link: 'https://evil.example/x', cover: 'http://i/c.jpg', duration: -5 });
  assert.equal(t.link, 'https://soundcloud.com/search?q=Y%20X');
  assert.equal(t.cover, null);
  assert.equal(t.duration, 0);
  assert.equal(cleanTrack({ artist: 'no title' }), null);
});

test('позиция не уходит за длительность', () => {
  const r = fromPush({ track: { title: 'T', duration: 100, position: 90, at: 900 }, received: 900 }, 1000);
  assert.equal(r.track.position, 100);
  assert.equal(r.track.at, undefined);
});

// KV в памяти
function fakeKv() {
  const store = new Map();
  const writes = [];
  return {
    store, writes,
    get: async (k, type) => { const v = store.get(k); return v === undefined ? null : (type === 'json' ? JSON.parse(v) : v); },
    put: async (k, v) => { writes.push(k); store.set(k, v); },
  };
}

test('обложки: запоминаются от бота, повторно не пишутся, подставляются по артисту и названию', async () => {
  const env = { CACHE: fakeKv() };
  const t = { title: 'Zombie', artist: 'cowboyclicker', cover: 'https://i1.sndcdn.com/z.jpg' };
  await rememberCovers(env, [t, null, { title: 'x', artist: 'y', cover: null }]);
  await rememberCovers(env, [t]);
  assert.deepEqual(env.CACHE.writes, ['cover:cowboyclicker|zombie']);
  const top = [{ title: 'zombie ', artist: 'CowboyClicker', cover: null }, { title: 'other', artist: 'z', cover: null }];
  await withCovers(env, top);
  assert.equal(top[0].cover, 'https://i1.sndcdn.com/z.jpg');
  assert.equal(top[1].cover, null);
});

// ── SoundCloud ──

const scResults = [
  { title: 'de_survivor onda andar (instrumental)', user: { username: 'lokep23' }, artwork_url: 'https://i1.sndcdn.com/artworks-x-large.jpg', permalink_url: 'https://soundcloud.com/m/x' },
  { title: 'de_survivor', full_duration: 196123, user: { username: 'ONDA ANDAR', permalink_url: 'https://soundcloud.com/onda_andar' }, publisher_metadata: { artist: 'ONDA ANDAR' }, artwork_url: 'https://i1.sndcdn.com/artworks-VClI-large.png', permalink_url: 'https://soundcloud.com/onda_andar/de_survivor-9' },
];

test('SoundCloud: берётся трек с тем же названием и автором, обложка 500x500', () => {
  const r = pickScTrack(scResults, 'onda andar', 'de_survivor');
  assert.equal(r.cover, 'https://i1.sndcdn.com/artworks-VClI-t500x500.png');
  assert.equal(r.link, 'https://soundcloud.com/onda_andar/de_survivor-9');
  assert.equal(r.artist_link, 'https://soundcloud.com/onda_andar');
  assert.equal(r.duration, 196);
  assert.equal(pickScTrack(scResults, 'onda andar', 'совсем другое'), null);
  assert.equal(artwork({ user: { avatar_url: 'https://i1.sndcdn.com/avatars-a-large.jpg' } }), 'https://i1.sndcdn.com/avatars-a-t500x500.jpg');
});

test('SoundCloud: client_id со страницы, поиск, кэш и «не нашли» без повторных запросов', async () => {
  const env = { CACHE: fakeKv() };
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    url = String(url);
    calls.push(url.split('?')[0]);
    if (url === 'https://soundcloud.com/') return new Response('<script crossorigin src="https://a-v2.sndcdn.com/assets/1.js"></script>');
    if (url.endsWith('/1.js')) return new Response('x={client_id:"abcdefghijklmnopqrstuvwxyz012345"}');
    if (url.includes('search/tracks')) {
      assert.match(url, /client_id=abcdefghijklmnopqrstuvwxyz012345/);
      return new Response(JSON.stringify({ collection: url.includes('de_survivor') ? scResults : [] }));
    }
    throw new Error(`лишний запрос ${url}`);
  };
  try {
    const top = [
      { title: 'de_survivor', artist: 'onda andar', cover: null, link: 'https://soundcloud.com/search?q=x' },
      { title: 'нет такого', artist: 'никто', cover: null, link: 'https://soundcloud.com/search?q=y' },
    ];
    await withCovers(env, top);
    assert.equal(top[0].cover, 'https://i1.sndcdn.com/artworks-VClI-t500x500.png');
    assert.equal(top[0].link, 'https://soundcloud.com/onda_andar/de_survivor-9');
    assert.equal(top[1].cover, null);
    assert.equal(top[1].link, 'https://soundcloud.com/search?q=y');
    const before = calls.length;
    await withCovers(env, [{ ...top[0], cover: null }, { ...top[1] }]);     // всё из кэша
    assert.equal(calls.length, before);
  } finally {
    globalThis.fetch = original;
  }
});

test('SoundCloud: обложка от бота важнее найденной, ссылка — прямая', async () => {
  const env = { CACHE: fakeKv() };
  await env.CACHE.put('cover:onda andar|de_survivor', 'https://bot/cover.jpg');
  await env.CACHE.put('sc3:onda andar|de_survivor', JSON.stringify({ cover: 'https://sc/cover.jpg', link: 'https://soundcloud.com/onda_andar/de_survivor-9' }));
  const [t] = await withCovers(env, [{ title: 'de_survivor', artist: 'onda andar', cover: null, link: '' }]);
  assert.equal(t.cover, 'https://bot/cover.jpg');
  assert.equal(t.link, 'https://soundcloud.com/onda_andar/de_survivor-9');
});

test('song.link с SoundCloud внутри разворачивается в прямую ссылку', () => {
  assert.equal(cleanTrack({ title: 'X', link: 'https://song.link/https://soundcloud.com/onda_andar/x' }).link, 'https://soundcloud.com/onda_andar/x');
  assert.equal(cleanTrack({ title: 'X', link: 'https://song.link/ya/123' }).link, 'https://song.link/ya/123');
});

test('онлайн: вкладки считаются, ушедшие и мусорные id — нет', async () => {
  const env = { NOW: fakeNow() };
  const hit = async (body) => (await worker.fetch(new Request('https://w/presence', { method: 'POST', body: JSON.stringify(body) }), env, {})).json();
  assert.equal((await hit({ id: 'aaaaaaaa1' })).online, 1);
  assert.equal((await hit({ id: 'bbbbbbbb2' })).online, 2);
  assert.equal((await hit({ id: 'aaaaaaaa1' })).online, 2);
  assert.equal((await hit({ id: 'BAD id!' })).online, 2);
  assert.equal((await hit({ id: 'aaaaaaaa1', leave: true })).online, 1);
  const res = await worker.fetch(new Request('https://w/presence'), env, {});
  assert.equal((await res.json()).online, 1);
});

test('плеер оборвал трек посреди — сайт доигрывает его по часам до конца', async () => {
  const env = { PUSH_TOKEN: 'secret', NOW: fakeNow() };
  const now = Date.now() / 1000;
  await push(env, { playing: true, track: { title: 'Long', artist: 'A', duration: 200, position: 50, at: now - 10 } });
  await push(env, { playing: false });
  let body = await (await worker.fetch(new Request('https://w/now'), env, {})).json();
  assert.equal(body.playing, true);
  assert.equal(body.track.title, 'Long');
  assert.ok(body.track.position >= 59 && body.track.position <= 62, body.track.position);
  // повторное «не играет» не теряет удерживаемый трек
  await push(env, { playing: false });
  body = await (await worker.fetch(new Request('https://w/now'), env, {})).json();
  assert.equal(body.track.title, 'Long');
});

test('удерживаемый трек доиграл — тишина; новый трек заменяет сразу', () => {
  const held = { title: 'Old', artist: 'A', duration: 100, position: 90, at: 1000 };
  assert.equal(fromPush({ track: null, held, received: 1000 }, 1005).playing, true);
  assert.equal(fromPush({ track: null, held, received: 1000 }, 1011).playing, false);
  const fresh = { title: 'New', artist: 'B', duration: 100, position: 1, at: 1005 };
  assert.equal(fromPush({ track: fresh, held, received: 1005 }, 1006).track.title, 'New');
});

test('бот замолчал дольше PUSH_FRESH — «не играет» и последний трек, без Last.fm', async () => {
  const env = { PUSH_TOKEN: 'secret', NOW: fakeNow(), CACHE: fakeKv() };
  await env.CACHE.put('cover:a|old', 'https://i/old.jpg');
  await env.CACHE.put('sc3:a|old', JSON.stringify({ none: true }));
  await env.NOW.get().fetch('https://now/', { method: 'PUT', body: JSON.stringify({
    playing: true, track: { title: 'Old', artist: 'A', duration: 100, position: 5, at: 1 }, received: 1 }) });
  const body = await (await worker.fetch(new Request('https://w/now'), env, {})).json();
  assert.equal(body.source, 'bot');
  assert.equal(body.playing, false);
  assert.equal(body.track, null);
  assert.equal(body.last.title, 'Old');
  assert.equal(body.last.cover, 'https://i/old.jpg');
  assert.equal(body.last.at, undefined);
});

test('бот ни разу не писал — «не играет» без ошибки', async () => {
  const body = await (await worker.fetch(new Request('https://w/now'), { NOW: fakeNow() }, {})).json();
  assert.equal(body.playing, false);
  assert.equal(body.last, null);
});

const sendStats = (env, body, token = 'secret') => worker.fetch(new Request('https://w/stats', {
  method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}), env, {});

test('статистика: от бота с токеном хранится и отдаётся, без токена — 401', async () => {
  const env = { PUSH_TOKEN: 'secret', NOW: fakeNow() };
  const stats = {
    today: { tracks: 2, seconds: 400 }, week: { tracks: 3, seconds: 500 }, month: { tracks: 4, seconds: 700 },
    avg_day: { tracks: 1, seconds: 88 }, estimated: true, tz: 'Europe/Moscow', updated: 1700000000,
    top: [{ title: 'x', artist: 'A', cover: 'https://i1.sndcdn.com/x.jpg', link: 'https://soundcloud.com/a/x', plays: 2 }],
  };
  assert.equal((await sendStats(env, stats, 'wrong')).status, 401);
  assert.equal((await sendStats(env, 'мусор')).status, 400);
  assert.equal((await sendStats(env, stats)).status, 200);
  const got = await (await worker.fetch(new Request('https://w/stats'), env, {})).json();
  assert.deepEqual(got.month, { tracks: 4, seconds: 700 });
  assert.equal(got.top[0].plays, 2);
  assert.equal(got.top[0].link, 'https://soundcloud.com/a/x');
  const root = await (await worker.fetch(new Request('https://w/'), env, {})).json();
  assert.equal(root.stats.today.tracks, 2);
});

test('статистика: пока бот не прислал — нули; чужие ссылки и лишние поля отбрасываются', async () => {
  const empty = await (await worker.fetch(new Request('https://w/stats'), { NOW: fakeNow() }, {})).json();
  assert.deepEqual(empty.today, { tracks: 0, seconds: 0 });
  assert.deepEqual(empty.top, []);
  const clean = cleanStats({ today: { tracks: -3, seconds: 'x' }, evil: 1,
    top: [{ title: 'T', artist: 'A', link: 'https://evil.example/x', plays: 5 }, { artist: 'без названия' }] });
  assert.deepEqual(clean.today, { tracks: 0, seconds: 0 });
  assert.equal(clean.evil, undefined);
  assert.equal(clean.top.length, 1);
  assert.equal(clean.top[0].link, 'https://soundcloud.com/search?q=A%20T');
});
