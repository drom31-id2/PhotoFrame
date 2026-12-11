// Одна сквозная проверка релизного EXE; только отдельный синтетический каталог.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');

const root = path.resolve(__dirname, '..');
const exe = path.resolve(process.argv[2] || path.join(root, 'target', 'release', 'photoframe-sync.exe'));
const run = fs.mkdtempSync(path.join(root, 'target', 'accept-library-'));
const source = path.join(run, 'photos'), data = path.join(run, 'data');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hex = bytes => createHash('sha256').update(bytes).digest('hex');
const fixtures = new Map();
let server;
function segment(jpeg, marker, payload) {
  assert.equal(jpeg.readUInt16BE(0), 0xffd8);
  const offset = jpeg.readUInt16BE(2) === 0xffe0 ? 4 + jpeg.readUInt16BE(4) : 2;
  const header = Buffer.from([255, marker, (payload.length + 2) >> 8, (payload.length + 2) & 255]);
  return Buffer.concat([jpeg.subarray(0, offset), header, payload, jpeg.subarray(offset)]);
}
function fixture(folder, name, bytes) {
  const dir = path.join(source, folder), file = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, bytes, { flag: 'wx' });
  const mtime = new Date('2024-01-02T12:00:00Z');
  fs.utimesSync(file, mtime, mtime);
  fixtures.set(name, { folder, bytes, file });
}
function prepare() {
  const seed = fs.readFileSync(path.join(root, 'demo', 'photos', 'synthetic.jpg'));
  const exif = Buffer.concat([
    Buffer.from('Exif\0\0'),
    Buffer.from([
      0x49,0x49,0x2a,0,8,0,0,0,2,0,
      0x0f,1,2,0,12,0,0,0,76,0,0,0,
      0x69,0x87,4,0,1,0,0,0,38,0,0,0,0,0,0,0,
      1,0,3,0x90,2,0,20,0,0,0,56,0,0,0,0,0,0,0,
    ]),
    Buffer.from('2012:03:04 05:06:07\0PFS Fixture\0'),
  ]);
  const dated = segment(seed, 0xe1, exif);
  fixture('', 'dated.jpg', dated); fixture('nested', 'dated-copy.jpg', dated);
  for (let i = 1; i <= 52; i++) {
    const n = String(i).padStart(3, '0');
    fixture(i % 2 ? '' : 'nested/deeper', `sample-${n}.jpg`, segment(seed, 0xfe, Buffer.from(`accept-library fixture ${n}`)));
  }
  fixture('', 'broken.jpg', Buffer.from([255,216,255,224,0,16,74]));
}
function freePort() {
  return new Promise((resolve, reject) => {
    const socket = net.createServer(); socket.on('error', reject);
    socket.listen(0, '127.0.0.1', () => { const { port } = socket.address(); socket.close(error => error ? reject(error) : resolve(port)); });
  });
}
(async () => {
  console.log('Каталог приёмки:', run);
  prepare();
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const stdout = fs.openSync(path.join(run, 'exe-stdout.log'), 'wx'), stderr = fs.openSync(path.join(run, 'exe-stderr.log'), 'wx');
  try {
    server = spawn(exe, [], { cwd: run, windowsHide: true, stdio: ['ignore', stdout, stderr], env: {
      ...process.env, PFS_HEADLESS: '1', PFS_LAN_ENABLED: '0', PFS_DATA_DIR: data, PFS_SOURCE_DIR: source, PFS_PORT: String(port),
    } });
  } finally { fs.closeSync(stdout); fs.closeSync(stderr); }
  let spawnError; server.on('error', err => { spawnError = err; });
  const get = async (url, status = 200) => {
    const response = await fetch(base + url, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, status, `${url}: HTTP ${response.status} вместо ${status}`);
    return response;
  };
  const json = async url => (await get(url)).json();
  let health = null;
  const until = Date.now() + 75000;
  while (Date.now() < until && health?.status !== 'ready') {
    if (spawnError) throw spawnError;
    if (server.exitCode !== null) throw new Error(`EXE завершился до готовности: ${server.exitCode}`);
    try { health = await json('/api/healthz'); } catch (_) {}
    if (health?.status !== 'ready') await sleep(250);
  }
  assert.equal(health?.status, 'ready'); assert.equal(health.api_origin, base); assert.equal(health.source_configured, true);
  assert.ok(fs.existsSync(path.join(data, 'catalog.sqlite3')));
  console.log('Готовность: EXE, локальный HTTP и изолированный SQLite.');
  const prefix = '/api/v1/snapshot';
  const plain = await json(prefix + '?page_size=100');
  assert.equal(plain.total, 55); assert.equal(plain.complete, true);
  for (const item of plain.items) for (const key of ['folder', 'source_id', 'rel_path', 'canonical_root']) assert.ok(!(key in item));
  const items = new Map(), uids = new Set();
  const { library_id, generation, revision } = plain;
  const query = new URLSearchParams({ library_id, generation, revision, page_size: 17, include_folder: true });
  for (const count of [17, 17, 17, 4]) {
    const result = await get(`${prefix}?${query}`);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    const page = await result.json();
    assert.equal(page.items.length, count); assert.equal(page.library_id, library_id); assert.equal(page.generation, generation); assert.equal(page.revision, revision);
    assert.equal(page.complete, count === 4);
    if (count !== 4) { assert.ok(page.next_cursor && page.next_cursor !== query.get('cursor')); query.set('cursor', page.next_cursor); }
    else assert.equal(page.next_cursor, null);
    for (const item of page.items) {
      assert.ok(!uids.has(item.photo_uid)); uids.add(item.photo_uid);
      const expected = fixtures.get(item.name); assert.ok(expected, item.name);
      assert.equal(item.folder, expected.folder); assert.equal(item.source_id, 'default');
      assert.equal(item.sha256, hex(expected.bytes)); assert.equal(item.size, expected.bytes.length);
      assert.equal(item.deleted, false); assert.ok(!('rel_path' in item));
      items.set(item.name, item);
    }
  }
  assert.equal(items.size, 55);
  console.log('Snapshot: 55 записей, четыре страницы API, относительные папки только с локальным флагом.');
  for (const name of ['dated.jpg', 'dated-copy.jpg']) {
    const p = items.get(name);
    assert.equal(p.capture_date, '2012-03-04'); assert.equal(p.capture_date_source, 'exif');
    assert.match(p.exif.make, /PFS Fixture/); assert.equal(p.exif.width, 640); assert.equal(p.exif.height, 480);
  }
  const fallback = items.get('sample-002.jpg');
  assert.equal(fallback.capture_date, '2024-01-02'); assert.equal(fallback.capture_date_source, 'file_mtime');
  const p = items.get('dated.jpg');
  assert.equal(p.preview_url, `/api/v1/previews/${p.photo_uid}`);
  const preview = await get(p.preview_url);
  assert.equal(preview.headers.get('content-type'), 'image/jpeg');
  const jpeg = Buffer.from(await preview.arrayBuffer());
  assert.equal(jpeg.length, p.preview_size); assert.equal(hex(jpeg), p.preview_sha256); assert.notEqual(p.preview_sha256, p.sha256);
  assert.equal(jpeg.readUInt16BE(0), 0xffd8); assert.equal(jpeg.readUInt16BE(jpeg.length - 2), 0xffd9);
  for (const name of ['dated.jpg', 'dated-copy.jpg', 'sample-002.jpg']) {
    const response = await get(`/api/v1/assets/${items.get(name).photo_uid}`);
    assert.equal(response.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), fixtures.get(name).bytes);
  }
  console.log('EXIF, резервная дата mtime, целостность JPEG и совпадение байтов оригиналов подтверждены.');
  const bad = items.get('broken.jpg'), missing = randomUUID();
  assert.equal(bad.media_kind, 'image_unsupported'); assert.equal(bad.preview_url, null);
  for (const [url, status] of [
    [`/api/v1/previews/${bad.photo_uid}`, 404], [`/api/v1/previews/${missing}`, 404], [`/api/v1/assets/${missing}`, 404],
    [`${prefix}?library_id=${library_id}`, 400], [`${prefix}?cursor=not-a-cursor`, 409], [`${prefix}?page_size=0`, 409],
  ]) await (await get(url, status)).arrayBuffer();
  const child = spawn(process.execPath, [path.join(__dirname, 'accept-library-browser.cjs'), base, run], { stdio: 'inherit', windowsHide: true });
  const browserCode = await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve); });
  for (const f of fixtures.values()) assert.deepEqual(fs.readFileSync(f.file), f.bytes, f.file);
  assert.equal(browserCode, 0, 'Браузерная часть не пройдена; проверки API завершены успешно.');
  console.log('ПРОЙДЕНО: API и браузерный интерфейс. Исходные синтетические файлы не изменились.');
})().catch(error => { console.error('НЕ ПРОЙДЕНО:', error.message); process.exitCode = 1; }).finally(() => { if (server && server.exitCode === null) server.kill(); });
