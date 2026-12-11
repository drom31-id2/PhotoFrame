// Приёмка режима --browser на свежем каталоге. Браузер не запускается.
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

const root = path.resolve(__dirname, '..');
const exe = path.resolve(process.argv[2] || path.join(root, 'target', 'release', 'photoframe-sync.exe'));
const host = '127.0.0.1';
const openLine = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})(\/__pfs_browser\/open\/[a-f0-9]+)$/i;
const demo = path.join(root, 'demo', 'photos', 'synthetic.jpg');

function request(port, route, { status = 200, method = 'GET', headers = {}, body, label = route } = {}) {
  return new Promise((resolve, reject) => {
    // Подключаемся только к IPv4 loopback; Host можно проверить независимо от адреса.
    const req = http.request({ hostname: host, port, path: route, method, headers, agent: false,
      signal: AbortSignal.timeout(5000) }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', error => reject(new Error(`${label}: ${error.message}`)));
      res.on('end', () => {
        if (res.statusCode !== status) {
          reject(new Error(`${label}: HTTP ${res.statusCode} вместо ${status}`));
        } else {
          resolve({ headers: res.headers, body: Buffer.concat(chunks) });
        }
      });
    });
    req.on('error', error => {
      const wrapped = new Error(`${label}: ${error.message}`);
      wrapped.code = error.code;
      reject(wrapped);
    });
    req.end(body);
  });
}

function assertLoopbackListener(pid, port, dir) {
  // netstat -n читает локальную таблицу сокетов без DNS и сетевых запросов.
  const file = path.join(dir, 'listener.log');
  const fd = fs.openSync(file, 'wx');
  try {
    const result = spawnSync('netstat.exe', ['-ano'], {
      windowsHide: true, stdio: ['ignore', fd, fd], timeout: 5000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, 'Не удалось прочитать локальную таблицу сокетов');
  } finally {
    fs.closeSync(fd);
  }
  const endpoints = fs.readFileSync(file, 'utf8').split(/\r?\n/)
    .map(line => line.trim().split(/\s+/))
    .filter(parts => parts[0] === 'TCP' && parts.at(-1) === String(pid)
      && parts[1]?.endsWith(`:${port}`) && /^(?:0\.0\.0\.0|\[::\]):0$/.test(parts[2]))
    .map(parts => parts[1]);
  assert.deepEqual(endpoints, [`${host}:${port}`], 'EXE должен слушать этот порт только на 127.0.0.1');
}

async function main() {
  assert.ok(fs.statSync(exe).isFile(), 'Укажите путь к релизному EXE');
  const dir = fs.mkdtempSync(path.join(root, 'target', 'accept-browser-fallback-'));
  const data = path.join(dir, 'data');
  const source = path.join(dir, 'photos');
  const log = path.join(dir, 'startup');
  const stdout = path.join(dir, 'exe-stdout.log');
  const stderr = path.join(dir, 'exe-stderr.log');
  console.log('Каталог приёмки:', dir);
  fs.mkdirSync(source);
  fs.copyFileSync(demo, path.join(source, 'synthetic.jpg'));
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (['PFS_PORT', 'PFS_HEADLESS', 'PFS_DATA_DIR', 'PFS_SOURCE_DIR', 'PFS_STARTUP_LOG_DIR', 'PFS_LAN_ENABLED']
      .includes(key.toUpperCase())) delete env[key];
  }
  Object.assign(env, { PFS_DATA_DIR: data, PFS_STARTUP_LOG_DIR: log, PFS_SOURCE_DIR: source, PFS_LAN_ENABLED: '1' });

  let child, spawnError;
  let closed = false;
  let childClosed;
  const checkAlive = () => {
    if (spawnError) throw spawnError;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`EXE завершился: ${child.exitCode ?? child.signalCode}`);
    }
  };
  try {
    const out = fs.openSync(stdout, 'wx');
    try {
      const err = fs.openSync(stderr, 'wx');
      try {
        child = spawn(exe, ['--browser'], { cwd: dir, env, windowsHide: true, stdio: ['ignore', out, err] });
      } finally {
        fs.closeSync(err);
      }
    } finally {
      fs.closeSync(out);
    }
    child.on('error', error => { spawnError = error; });
    childClosed = new Promise(resolve => child.once('close', () => { closed = true; resolve(); }));

    let launch;
    const startupDeadline = Date.now() + 90000;
    while (Date.now() < startupDeadline) {
      checkAlive();
      // Берём только завершённые строки, чтобы не принять частично записанный ключ.
      const lines = fs.readFileSync(stdout, 'utf8').split(/\r?\n/).slice(0, -1);
      const urls = lines.map(line => line.trim().match(openLine)).filter(Boolean);
      assert.ok(urls.length <= 1, 'В stdout больше одной ссылки запуска');
      if (urls.length === 1) { [launch] = urls; break; }
      await sleep(150);
    }
    assert.ok(launch, 'Не дождались одноразовой loopback-ссылки в stdout');
    const port = Number(launch[1]);
    assert.ok(port <= 65535, 'Недопустимый порт в ссылке запуска');
    const origin = `http://${host}:${port}`;
    const startupRoute = launch[2];
    const healthRoute = '/api/healthz';
    const snapshotRoute = '/api/v1/snapshot';
    for (;;) {
      checkAlive();
      try {
        await request(port, healthRoute, { status: 401 });
        break;
      } catch (error) {
        if (error.code !== 'ECONNREFUSED' || Date.now() >= startupDeadline) throw error;
        await sleep(150);
      }
    }
    assertLoopbackListener(child.pid, port, dir);
    for (const route of [snapshotRoute, '/', '/app.js', '/app.css']) {
      await request(port, route, { status: 401 });
    }
    await request(port, healthRoute, { status: 403, headers: { Host: `localhost:${port}` }, label: 'Неверный Host' });
    await request(port, healthRoute, { status: 403, headers: { Origin: `http://localhost:${port}` }, label: 'Неверный Origin' });

    const open = await request(port, startupRoute, { status: 303, label: 'Одноразовая ссылка' });
    assert.equal(open.headers.location, '/', 'Одноразовая ссылка должна вести на /');
    const cookies = open.headers['set-cookie'] || [];
    assert.equal(cookies.length, 1, 'Одноразовая ссылка должна установить одну cookie');
    const [cookie, ...flags] = cookies[0].split(';').map(part => part.trim());
    assert.ok(/^[^=\s]+=[^=\s]+$/.test(cookie), 'Некорректная сессионная cookie');
    assert.ok(flags.some(flag => /^httponly$/i.test(flag)), 'У cookie нет флага HttpOnly');
    assert.ok(flags.some(flag => /^samesite=strict$/i.test(flag)), 'У cookie нет SameSite=Strict');
    const replay = await request(port, startupRoute, { status: 401, label: 'Повтор одноразовой ссылки' });
    assert.ok(!replay.headers['set-cookie'], 'Повтор одноразовой ссылки выдал cookie');
    await request(port, '/', { status: 401, label: 'HTML без сессионной cookie после открытия ссылки' });

    const auth = { Cookie: cookie };
    await request(port, '/', { status: 403, headers: { ...auth, 'Sec-Fetch-Site': 'cross-site' }, label: 'Межсайтовый запрос с действующей cookie' });
    const get = route => request(port, route, { headers: auth });
    const json = async route => JSON.parse((await get(route)).body.toString('utf8'));
    let health;
    const catalogDeadline = Date.now() + 75000;
    do {
      checkAlive();
      health = await json(healthRoute);
      if (health.status === 'ready') break;
      await sleep(250);
    } while (Date.now() < catalogDeadline);
    assert.equal(health.status, 'ready', 'Каталог не перешёл в состояние ready');
    assert.equal(health.api_origin, origin, 'API объявило другой адрес');
    assert.equal(health.source_configured, true, 'Демонстрационный источник не настроен');
    assert.ok(fs.existsSync(path.join(data, 'catalog.sqlite3')), 'Каталог не создан в PFS_DATA_DIR');

    for (const [route, mime, marker] of [
      ['/', /^text\/html\b/i, /<title>PhotoFrame Sync<\/title>/],
      ['/app.js', /^(?:application|text)\/javascript\b/i],
      ['/app.css', /^text\/css\b/i],
    ]) {
      const page = await get(route);
      assert.match(page.headers['content-type'] || '', mime, `${route}: неправильный MIME-тип`);
      assert.ok(page.body.length > 0, `${route}: пустой ответ`);
      if (marker) assert.match(page.body.toString('utf8'), marker, `${route}: нет встроенного интерфейса`);
    }
    const snapshot = await json(snapshotRoute);
    assert.equal(snapshot.total, 1, 'В свежем каталоге должен быть один снимок');
    const item = snapshot.items.find(photo => photo.name === 'synthetic.jpg');
    assert.ok(item && typeof item.photo_uid === 'string' && item.photo_uid, 'Снимок demo отсутствует в каталоге');
    assert.equal(item.favorite, false, 'Новый снимок не должен быть избранным');
    const photoPath = encodeURIComponent(item.photo_uid);
    const jpeg = await get(`/api/v1/assets/${photoPath}`);
    assert.match(jpeg.headers['content-type'] || '', /^image\/jpeg\b/i, 'Оригинал не отдан как JPEG');
    assert.ok(jpeg.body.equals(fs.readFileSync(demo)), 'Байты оригинала отличаются от demo');

    const favoriteRoute = `/api/v1/photos/${photoPath}/favorite`;
    const updateFavorite = (sentOrigin, status, label) => request(port, favoriteRoute, {
      status, label, method: 'PUT', body: '{"favorite":true}',
      headers: { ...auth, 'Content-Type': 'application/json', ...(sentOrigin ? { Origin: sentOrigin } : {}) },
    });
    const isFavorite = async () => (await json(snapshotRoute)).items.find(photo => photo.photo_uid === item.photo_uid)?.favorite;
    await updateFavorite(undefined, 403, 'Избранное без Origin');
    await updateFavorite('http://tauri.localhost', 403, 'Избранное с неточным Origin');
    assert.equal(await isFavorite(), false, 'Запрещённые запросы изменили избранное');
    await updateFavorite(origin, 204, 'Избранное с точным Origin');
    assert.equal(await isFavorite(), true, 'Снимок не стал избранным');

    const virtualCreate = await request(port, '/api/v1/virtual-albums', {
      status: 201, method: 'POST', label: 'Создание персистентного умного альбома',
      body: JSON.stringify({ name: 'Избранные синтетические кадры', rule: { favorite: true } }),
      headers: { ...auth, Origin: origin, 'Content-Type': 'application/json' },
    });
    const virtualAlbum = JSON.parse(virtualCreate.body.toString('utf8'));
    assert.ok(virtualAlbum.album_id, 'Умный альбом не получил постоянный идентификатор');
    const virtualRows = await json('/api/v1/virtual-albums');
    assert.ok(virtualRows.some(album => album.album_id === virtualAlbum.album_id && album.photo_count === 1), 'Умный альбом не сохранился/не отфильтровал избранное');
    const virtualMembers = await json(`/api/v1/virtual-albums/${encodeURIComponent(virtualAlbum.album_id)}/photos?offset=0&page_size=10`);
    assert.deepEqual(virtualMembers, [item.photo_uid], 'Состав умного альбома неверен');
    const memories = await json('/api/v1/memories?month_day=12-10&before_year=2026');
    assert.ok(Array.isArray(memories), 'EXIF-воспоминания не вернули список');
    const appJs = (await get('/app.js')).body.toString('utf8');
    for (const marker of ['photoframe.preferences.v1', 'memoryCaptureDate', 'function restorePreferences', 'function savePreferences']) {
      assert.ok(appJs.includes(marker), `В интерфейсе отсутствует сохранение предпочтений: ${marker}`);
    }
    checkAlive();
  } finally {
    if (child && !closed) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      if (childClosed) {
        const abort = new AbortController();
        try {
          await Promise.race([childClosed, sleep(5000, undefined, { signal: abort.signal }).then(() => {
            throw new Error('EXE не завершился после остановки');
          })]);
        } finally {
          abort.abort();
        }
      }
    }
  }
  const urls = fs.readFileSync(stdout, 'utf8').split(/\r?\n/).filter(line => openLine.test(line.trim()));
  assert.equal(urls.length, 1, 'В stdout должна быть ровно одна ссылка запуска');
  const trace = fs.readFileSync(path.join(log, 'startup.log'), 'utf8');
  assert.match(trace, new RegExp(`^\\d+ pid=${child.pid} browser\\.ready\\b`, 'm'), 'В журнале нет записи о готовности browser fallback');
  assert.ok(!/\bwebview\.begin\b/.test(trace), 'Режим --browser начал запуск WebView');
  const token = trace.match(/\bstartup\.token (TokenIntegrityLevel=S-1-16-\d+; TokenIsAppContainer=(?:true|false))/);
  assert.ok(token, 'В журнале нет измеренного токена процесса');
  console.log('Токен PhotoFrame:', token[1]);
  console.log('ПРОЙДЕНО: loopback, одноразовая ссылка, cookie, встроенный интерфейс, каталог, JPEG и избранное.');
}

main().catch(error => {
  console.error('НЕ ПРОЙДЕНО:', error.message);
  process.exitCode = 1;
});
