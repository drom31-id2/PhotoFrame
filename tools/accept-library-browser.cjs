// Проверка встроенного интерфейса через локальный Chrome DevTools Protocol.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const [baseUrl, run] = process.argv.slice(2);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const browser = [
  process.env.PFS_ACCEPT_BROWSER,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find(value => value && fs.existsSync(value));
const profile = fs.mkdtempSync(path.resolve(run, 'browser-'));
let proc, ws;
async function until(fn, label, ms = 10000) {
  const end = Date.now() + ms;
  do { const result = await fn(); if (result) return result; await delay(100); } while (Date.now() < end);
  throw new Error('Истекло ожидание: ' + label);
}
(async () => {
  assert.ok(browser, 'Установленный Chromium не найден');
  proc = spawn(browser, ['--headless=new', '--remote-debugging-port=0', '--no-first-run', '--disable-background-networking', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore', windowsHide: true });
  let spawnError; proc.on('error', error => { spawnError = error; });
  const portFile = path.join(profile, 'DevToolsActivePort');
  const port = await until(() => {
    if (spawnError) throw spawnError;
    if (proc.exitCode !== null) throw new Error(`Браузер завершился до запуска CDP: ${proc.exitCode}`);
    try { return fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0]; } catch (_) { return null; }
  }, 'локальный CDP браузера', 12000);
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target = targets.find(item => item.type === 'page');
  assert.ok(target);
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); });
  let id = 0; const pending = new Map(), exceptions = [];
  ws.addEventListener('message', event => {
    const packet = JSON.parse(event.data);
    if (packet.method === 'Runtime.exceptionThrown') exceptions.push(packet.params.exceptionDetails.exception?.description || packet.params.exceptionDetails.text);
    if (packet.id && pending.has(packet.id)) { const done = pending.get(packet.id); pending.delete(packet.id); done(packet); }
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const current = ++id;
    const timer = setTimeout(() => { pending.delete(current); reject(new Error('Тайм-аут CDP: ' + method)); }, 10000);
    pending.set(current, packet => { clearTimeout(timer); if (packet.error) reject(new Error(JSON.stringify(packet.error))); else resolve(packet.result); });
    ws.send(JSON.stringify({ id: current, method, params }));
  });
  const js = async expression => {
    const result = await call('Runtime.evaluate', { expression, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  const wait = (expression, label = expression) => until(() => js(expression), label);
  const click = selector => js(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const set = (selector, value, event) => js(`(el=>{el.value=${JSON.stringify(value)};el.dispatchEvent(new Event(${JSON.stringify(event)},{bubbles:true}));})(document.querySelector(${JSON.stringify(selector)}))`);
  const cards = () => js(`document.querySelectorAll('.photo-card').length`);
  const shot = async (name, width, height) => {
    await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await js('window.scrollTo(0,0)'); await delay(120);
    assert.ok(await js('document.documentElement.scrollWidth <= innerWidth + 1'), 'Горизонтальное переполнение: ' + name);
    const { data } = await call('Page.captureScreenshot', { format: 'png', fromSurface: true });
    fs.writeFileSync(path.join(run, name), Buffer.from(data, 'base64'));
  };
  await call('Runtime.enable');
  await call('Page.navigate', { url: baseUrl });
  await wait(`document.querySelector('#all-count')?.textContent==='55' && document.querySelectorAll('.photo-card').length===48`, 'первая страница');
  await wait(`Array.from(document.querySelectorAll('.photo-thumb img')).some(img=>img.naturalWidth>0)`, 'загрузка миниатюры');
  await shot('desktop.png', 1440, 900);
  await click('#page-next'); assert.equal(await cards(), 7);
  assert.match(await js(`document.querySelector('#page-range').textContent`), /49–55/);
  await click('#page-prev'); assert.equal(await cards(), 48);
  await set('#sort-select', 'oldest', 'change');
  assert.equal(await js(`document.querySelector('.photo-name').textContent`), 'dated-copy.jpg');
  await set('#sort-select', 'name', 'change');
  assert.equal(await js(`document.querySelector('.photo-name').textContent`), 'broken.jpg');
  await set('#search-input', 'sample-002', 'input');
  await wait(`document.querySelectorAll('.photo-card').length===1`, 'поиск');
  assert.equal(await js(`document.querySelector('.photo-name').textContent`), 'sample-002.jpg');
  await set('#media-filter', 'video', 'change'); assert.equal(await cards(), 0);
  assert.ok(await js(`!document.querySelector('#empty-state').hidden`));
  await set('#media-filter', 'image', 'change'); assert.equal(await cards(), 1);
  await click('#clear-search');
  await click('[data-view="timeline"]');
  await set('#date-filter', 'exif', 'change'); assert.equal(await cards(), 2);
  assert.match(await js(`document.querySelector('.date-group').textContent`), /2012/);
  await click('[data-view="folders"]');
  await click('#folder-list .folder-entry');
  assert.match(await js(`document.querySelector('#folder-list').textContent`), /nested/);
  await click('#folder-list .folder-entry');
  assert.equal(await cards(), 1);
  await click('#folder-list .folder-entry');
  assert.match(await js(`document.querySelector('#folder-crumbs [aria-current]').textContent`), /deeper/);
  assert.equal(await cards(), 26);
  await set('#search-input', 'NESTED/DEEPER', 'input'); await delay(150); assert.equal(await cards(), 26);
  await click('[data-open-photo]');
  await wait(`document.querySelector('#viewer-stage').dataset.mode==='original'`, 'загрузка оригинала в просмотрщике');
  assert.equal(await js(`document.querySelector('#viewer-image').naturalWidth`), 640);
  assert.match(await js(`document.querySelector('#viewer-image').src`), /\/api\/v1\/assets\//);
  await click('#viewer-zoom'); assert.ok(await js(`document.querySelector('#viewer-stage').classList.contains('zoomed')`));
  await click('#viewer-next'); await wait(`document.querySelector('#viewer-stage').dataset.mode==='original'`, 'следующее фото');
  await click('#viewer-close'); assert.ok(await js(`!document.querySelector('#viewer').open`));
  await click('#clear-search');
  await click('[data-view="all"]');
  await click('#theme-toggle'); assert.ok(await js(`document.body.classList.contains('dark')`));
  await click('#theme-toggle');
  await shot('narrow.png', 390, 844);
  assert.deepEqual(exceptions, []);
  console.log('Браузер: миниатюры, две страницы, поиск, сортировка, фильтры, EXIF, папки, оригинал, масштаб и навигация проверены.');
})().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => { if (ws) ws.close(); if (proc && proc.exitCode === null) proc.kill(); });
