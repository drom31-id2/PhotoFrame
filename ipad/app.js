/* ES5-only client code for Safari 12. */
(function () {
  'use strict';
  var DB_NAME = 'photoframe-ipad-v1';
  var DB_VERSION = 4;
  var PAGE_SIZE = 100;
  var MAX_PAGES = 200;
  var ALBUM_PAGE_SIZE = 500;
  var MAX_ALBUM_MEMBERS = 20000;
  var db = null;
  var photos = [];
  var albums = [];
  var albumsLoaded = false;
  var albumLoading = false;
  var albumLoadToken = 0;
  var selectedAlbum = null;
  var albumMemberIds = [];
  var albumMemberLoading = false;
  var albumMemberToken = 0;
  var albumOffsetLimit = 20000;
  var objectUrls = {};
  var thumbnailUrls = Object.create(null);
  var thumbnailRenderToken = 0;
  var selectedIndex = 0;
  var libraryPage = 0;
  var PAGE_VIEW = 24;
  var activeFrameKey = null;
  var frameToken = 0;
  var playing = true;
  var slideshowTimer = null;
  var controlsTimer = null;
  var clockTimer = null;
  var periodicSyncTimer = null;
  var weatherTimer = null;
  var weatherBusy = false;
  var busy = false;
  var runToken = 0;
  var leaseOwner = String(new Date().getTime()) + '-' + String(Math.random()).slice(2);
  var activeFence = 0;
  var LEASE_MS = 30000;
  var MAX_ASSET_BYTES = 64 * 1024 * 1024;
  /* Conservative logical budget; Safari 12 has no dependable quota estimate API. */
  var LOGICAL_CACHE_BUDGET = 448 * 1024 * 1024;
  var config = { serverUrl: window.location.origin };
  var statusNode = document.getElementById('status');

  function byId(id) { return document.getElementById(id); }
  function showStatus(text, error) { statusNode.textContent = text; statusNode.className = error ? 'status error' : 'status'; }
  /* SHA-256: standard FIPS 180-4 compression, ES5/typed-array only. */
  function sha256(buffer) {
    var K = [1116352408,1899447441,3049323471,3921009573,961987163,1508970993,2453635748,2870763221,3624381080,310598401,607225278,1426881987,1925078388,2162078206,2614888103,3248222580,3835390401,4022224774,264347078,604807628,770255983,1249150122,1555081692,1996064986,2554220882,2821834349,2952996808,3210313671,3336571891,3584528711,113926993,338241895,666307205,773529912,1294757372,1396182291,1695183700,1986661051,2177026350,2456956037,2730485921,2820302411,3259730800,3345764771,3516065817,3600352804,4094571909,275423344,430227734,506948616,659060556,883997877,958139571,1322822218,1537002063,1747873779,1955562222,2024104815,2227730452,2361852424,2428436474,2756734187,3204031479,3329325298];
    var bytes = new Uint8Array(buffer), bitHi = Math.floor(bytes.length / 0x20000000), bitLo = (bytes.length << 3) >>> 0;
    var len = ((bytes.length + 9 + 63) >> 6) << 6, data = new Uint8Array(len), H = [1779033703,3144134277,1013904242,2773480762,1359893119,2600822924,528734635,1541459225], w = [], i, j, t, a,b,c,d,e,f,g,h,s0,s1,ch,maj,T1,T2;
    data.set(bytes); data[bytes.length] = 128; data[len-8]=(bitHi>>>24)&255; data[len-7]=(bitHi>>>16)&255; data[len-6]=(bitHi>>>8)&255; data[len-5]=bitHi&255; data[len-4]=(bitLo>>>24)&255; data[len-3]=(bitLo>>>16)&255; data[len-2]=(bitLo>>>8)&255; data[len-1]=bitLo&255;
    function rotr(x,n){return (x>>>n)|(x<<(32-n));}
    for(i=0;i<len;i+=64){ for(j=0;j<16;j+=1){t=i+j*4;w[j]=((data[t]<<24)|(data[t+1]<<16)|(data[t+2]<<8)|data[t+3])>>>0;} for(j=16;j<64;j+=1){s0=rotr(w[j-15],7)^rotr(w[j-15],18)^(w[j-15]>>>3);s1=rotr(w[j-2],17)^rotr(w[j-2],19)^(w[j-2]>>>10);w[j]=(w[j-16]+s0+w[j-7]+s1)>>>0;} a=H[0];b=H[1];c=H[2];d=H[3];e=H[4];f=H[5];g=H[6];h=H[7]; for(j=0;j<64;j+=1){s1=rotr(e,6)^rotr(e,11)^rotr(e,25);ch=(e&f)^(~e&g);T1=(h+s1+ch+K[j]+w[j])>>>0;s0=rotr(a,2)^rotr(a,13)^rotr(a,22);maj=(a&b)^(a&c)^(b&c);T2=(s0+maj)>>>0;h=g;g=f;f=e;e=(d+T1)>>>0;d=c;c=b;b=a;a=(T1+T2)>>>0;} H[0]=(H[0]+a)>>>0;H[1]=(H[1]+b)>>>0;H[2]=(H[2]+c)>>>0;H[3]=(H[3]+d)>>>0;H[4]=(H[4]+e)>>>0;H[5]=(H[5]+f)>>>0;H[6]=(H[6]+g)>>>0;H[7]=(H[7]+h)>>>0; }
    return H.map(function(x){return ('00000000'+x.toString(16)).slice(-8);}).join('');
  }
  function verifyShaImplementation() {
    function bytes(text) { var a=new Uint8Array(text.length), i; for(i=0;i<text.length;i+=1){a[i]=text.charCodeAt(i);} return a.buffer; }
    if (sha256(bytes('')) !== 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' || sha256(bytes('abc')) !== 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad') { throw new Error('Не прошла встроенная проверка SHA-256.'); }
  }
  function requestResult(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error || new Error('Ошибка запроса к локальной базе данных.')); };
    });
  }
  function openDatabase() {
    return new Promise(function (resolve, reject) {
      if (!window.indexedDB) { reject(new Error('В этом браузере недоступно локальное хранилище IndexedDB.')); return; }
      var request = window.indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = function () {
        var database = request.result;
        if (!database.objectStoreNames.contains('metadata')) { database.createObjectStore('metadata', { keyPath: 'uid' }); }
        if (!database.objectStoreNames.contains('assets')) { database.createObjectStore('assets', { keyPath: 'uid' }); }
        if (!database.objectStoreNames.contains('state')) { database.createObjectStore('state', { keyPath: 'key' }); }
        var stagingStore;
        if (!database.objectStoreNames.contains('staging')) { stagingStore = database.createObjectStore('staging', { keyPath: 'key' }); }
        else { stagingStore = request.transaction.objectStore('staging'); }
        if (!stagingStore.indexNames.contains('uid')) { stagingStore.createIndex('uid', 'uid', { unique: false }); }
        if (!database.objectStoreNames.contains('assetVersions')) { var versions = database.createObjectStore('assetVersions', { keyPath: 'key' }); versions.createIndex('uid', 'uid', { unique: false }); }
      };
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error || new Error('Не удалось открыть локальную базу данных.')); };
      request.onblocked = function () { reject(new Error('Обновление базы заблокировано другой вкладкой.')); };
    });
  }
  function allMetadata() {
    return requestResult(db.transaction(['metadata'], 'readonly').objectStore('metadata').getAll());
  }
  function readAsset(uid, previewSha256) {
    var key = uid + ':' + String(previewSha256 || '');
    return requestResult(db.transaction(['assetVersions'], 'readonly').objectStore('assetVersions').get(key)).then(function (record) {
      if (record) { return record; }
      return requestResult(db.transaction(['assets'], 'readonly').objectStore('assets').get(uid)).then(function (legacy) { if (legacy) { legacy.legacy = true; } return legacy; });
    });
  }
  function clearThumbnailUrls() {
    var key;
    for (key in thumbnailUrls) { if (Object.prototype.hasOwnProperty.call(thumbnailUrls, key)) { window.URL.revokeObjectURL(thumbnailUrls[key]); delete thumbnailUrls[key]; } }
  }
  function beginThumbnailRender() {
    thumbnailRenderToken += 1;
    clearThumbnailUrls();
    return thumbnailRenderToken;
  }
  function verifiedPreviewMatches(asset, item) {
    return !!asset && !!item && asset.verified === true && !!asset.blob && asset.preview_sha256 === item.preview_sha256 && asset.preview_size === item.preview_size && asset.blob.size === item.preview_size;
  }
  function renderSmallThumbnail(item, image, token) {
    if (!item || item.media_kind !== 'image' || !item.preview_sha256 || !item.preview_size) { return; }
    var key = item.uid + ':' + item.preview_sha256;
    readAsset(item.uid, item.preview_sha256).then(function (asset) {
      if (token !== thumbnailRenderToken || !verifiedPreviewMatches(asset, item)) { return; }
      var url = window.URL.createObjectURL(asset.blob);
      thumbnailUrls[key] = url;
      image.src = url;
      image.className = 'photo-thumb';
    }).catch(function () {});
  }
  function acquireLease() {
    return new Promise(function (resolve, reject) {
      var tx=db.transaction(['state'],'readwrite'), st=tx.objectStore('state'), get=st.get('lease'), fence=st.get('fence'), next=0, ready=0, failed=false;
      get.onsuccess=function(){ready+=1;if(ready===2&&!failed) writeLease();};
      fence.onsuccess=function(){ready+=1;if(ready===2&&!failed) writeLease();};
      function writeLease(){var old=get.result;if(old&&old.expires>Date.now()&&old.owner!==leaseOwner){failed=true;try{tx.abort();}catch(ignore){}reject(new Error('Синхронизация выполняется в другой вкладке. Попробуйте позже.'));return;}next=old&&old.fence||0;activeFence=Math.max(next,fence.result&&fence.result.value||0)+1;st.put({key:'fence',value:activeFence});st.put({key:'lease',owner:leaseOwner,fence:activeFence,expires:Date.now()+LEASE_MS});}
      tx.oncomplete=function(){if(!failed){activeFence=activeFence||0;resolve(activeFence);}}; tx.onerror=tx.onabort=function(){if(!failed)reject(tx.error||new Error('Не удалось получить блокировку синхронизации.'));};
    });
  }
  function checkLeaseRequest(tx, callback, token) {
    var expectedRun = typeof token === 'number' ? token : runToken;
    var r=tx.objectStore('state').get('lease');
    r.onsuccess=function(){var lease=r.result;if(expectedRun !== runToken || !lease||lease.owner!==leaseOwner||lease.fence!==activeFence||lease.expires<Date.now()){try{tx.abort();}catch(ignore){}return;} lease.expires=Date.now()+LEASE_MS;tx.objectStore('state').put(lease);callback();};
  }
  function savePage(items, identity, token) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(['staging', 'state'], 'readwrite');
      var staging = tx.objectStore('staging');
      var i, item;
      checkLeaseRequest(tx, function () {
        for (i = 0; i < items.length; i += 1) {
          item = items[i];
          if (!item || typeof item.uid !== 'string' || !item.uid) { tx.abort(); reject(new Error('В снимке отсутствует UID фотографии.')); return; }
          staging.put({ key: String(token) + ':' + item.uid, uid: item.uid, run: token, item: item });
        }
      }, token);
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error || new Error('Не удалось сохранить страницу снимка.')); };
      tx.onabort = function () { reject(tx.error || new Error('Страница снимка не сохранена.')); };
    });
  }
  function clearStaging(token) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(['staging', 'state'], 'readwrite');
      checkLeaseRequest(tx, function () { tx.objectStore('staging').clear(); }, token);
      tx.oncomplete = function () { resolve(); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error('Не удалось очистить незавершённый снимок.')); };
    });
  }
  function initializeAssetAccounting(token) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(['assets', 'assetVersions', 'state'], 'readwrite');
      var state = tx.objectStore('state');
      checkLeaseRequest(tx, function () {
        var saved = state.get('assetBytes');
        saved.onsuccess = function () {
          if (saved.result && typeof saved.result.value === 'number') { return; }
          var total = 0;
          function countStore(name, done) {
            var cursorRequest = tx.objectStore(name).openCursor();
            cursorRequest.onsuccess = function () {
              var cursor = cursorRequest.result;
              if (cursor) { if (cursor.value && cursor.value.blob) { total += cursor.value.blob.size || 0; } cursor.continue(); }
              else { done(); }
            };
          }
          countStore('assets', function () { countStore('assetVersions', function () { state.put({ key: 'assetBytes', value: total }); }); });
        };
      }, token);
      tx.oncomplete = function () { resolve(); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error('Не удалось проверить размер локального кэша.')); };
    });
  }
  function shouldPruneAssetRecord(record, current, tombstoned, stagedItem, activeVerified, removeLegacy, legacy) {
    if (stagedItem && isPreviewableStill(stagedItem) && hasPreviewMetadata(stagedItem) && stagedItem.preview_sha256 === record.preview_sha256) { return false; }
    if (!current) { return tombstoned === true; }
    if (current.media_kind !== 'image' || previewMetadataState(current) !== 'valid') { return true; }
    if (legacy) { return removeLegacy === true; }
    if (current.preview_sha256 === record.preview_sha256) { return false; }
    return activeVerified === true;
  }
  function pruneObsoleteAssets(token, removeLegacy) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(['metadata', 'assets', 'assetVersions', 'state', 'staging'], 'readwrite');
      var metadata = tx.objectStore('metadata'), state = tx.objectStore('state'), staging = tx.objectStore('staging');
      checkLeaseRequest(tx, function () {
        var bytesRequest = state.get('assetBytes');
        bytesRequest.onsuccess = function () {
          var total = bytesRequest.result && Number(bytesRequest.result.value) || 0;
          function pruneStore(name, done) {
            var store = tx.objectStore(name), cursorRequest = store.openCursor();
            cursorRequest.onsuccess = function () {
              var cursor = cursorRequest.result;
              if (!cursor) { done(); return; }
              var record = cursor.value, uid = record.uid || record.key;
              var lookup = metadata.get(uid);
              lookup.onsuccess = function () {
                var current = lookup.result;
                var tombstoneRequest = state.get('deleted:' + uid);
                tombstoneRequest.onsuccess = function () {
                  var stagedRequest = staging.index('uid').get(uid);
                  stagedRequest.onsuccess = function () {
                    var stagedRecord = stagedRequest.result, stagedItem = stagedRecord && stagedRecord.item;
                    function decide(activeVerified) {
                      if (shouldPruneAssetRecord(record, current, !!tombstoneRequest.result, stagedItem, activeVerified, removeLegacy, name === 'assets')) {
                        total = Math.max(0, total - (record.blob ? record.blob.size : record.size || 0));
                        cursor.delete();
                      }
                      cursor.continue();
                    }
                    if (name === 'assetVersions' && current && current.media_kind === 'image' && previewMetadataState(current) === 'valid' && current.preview_sha256 !== record.preview_sha256) {
                      var activeRequest = store.get(uid + ':' + current.preview_sha256);
                      activeRequest.onsuccess = function () { var active = activeRequest.result; decide(!!(active && active.verified === true && active.blob)); };
                    } else { decide(false); }
                  };
                };
              };
            };
          }
          pruneStore('assets', function () { pruneStore('assetVersions', function () { state.put({ key: 'assetBytes', value: total }); }); });
        };
      }, token);
      tx.oncomplete = function () { resolve(); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error('Не удалось очистить устаревшие версии кэша.')); };
    });
  }
  function commitSnapshot(identity, token) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(['metadata', 'staging', 'state'], 'readwrite');
      var metadata = tx.objectStore('metadata');
      var staging = tx.objectStore('staging');
      var state = tx.objectStore('state');
      checkLeaseRequest(tx, function () {
        var cursorRequest = staging.openCursor();
        cursorRequest.onsuccess = function () {
          var cursor = cursorRequest.result;
          if (!cursor) { return; }
          var record = cursor.value;
          if (record.run === token) {
            if (record.item.deleted === true || record.item.tombstone === true) {
              metadata.delete(record.item.uid);
              state.put({ key: 'deleted:' + record.item.uid, uid: record.item.uid, source: identity.source, library_id: identity.library_id, generation: identity.generation, revision: identity.revision });
            } else { metadata.put(record.item); state.delete('deleted:' + record.item.uid); }
            cursor.delete();
          }
          cursor.continue();
        };
        tx.objectStore('state').put({ key: 'pinned', value: identity });
        tx.objectStore('state').put({ key: 'current', value: identity });
      }, token);
      tx.oncomplete = function () { resolve(); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error('Не удалось атомарно завершить снимок.')); };
    });
  }
  function readAssetForSync(uid, previewSha256, token) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(['assetVersions', 'state'], 'readwrite');
      var store = tx.objectStore('assetVersions'), result = null;
      checkLeaseRequest(tx, function () {
        var request = store.get(uid + ':' + previewSha256);
        request.onsuccess = function () {
          result = request.result || null;
          if (result && result.verified === true) { result.lastUsed = Date.now(); store.put(result); }
        };
      }, token);
      tx.oncomplete = function () { resolve(result); };
      tx.onerror = tx.onabort = function () { reject(tx.error || new Error('Не удалось проверить локальный preview.')); };
    });
  }
  function saveAsset(uid, blob, item, token) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(['assetVersions', 'metadata', 'staging', 'state'], 'readwrite');
      var versions = tx.objectStore('assetVersions'), metadata = tx.objectStore('metadata'), staging = tx.objectStore('staging'), state = tx.objectStore('state');
      var key = uid + ':' + item.preview_sha256;
      checkLeaseRequest(tx, function () {
        var oldRequest = versions.get(key), bytesRequest = state.get('assetBytes'), ready = 0;
        function writeWhenReady() {
          ready += 1;
          if (ready !== 2) { return; }
          var old = oldRequest.result;
          var savedBytes = bytesRequest.result && Number(bytesRequest.result.value) || 0;
          var nextBytes = Math.max(0, savedBytes - (old && old.blob ? old.blob.size : 0)) + blob.size;
          function storeNew() {
            if (nextBytes > LOGICAL_CACHE_BUDGET) { tx.abort(); reject(new Error('Лимит кэша достигнут: нет безопасной LRU-записи для замены; текущая офлайн-копия сохранена.')); return; }
            versions.put({ key: key, uid: uid, blob: blob, preview_sha256: item.preview_sha256, preview_size: item.preview_size, verified: true, lastUsed: Date.now() });
            state.put({ key: 'assetBytes', value: nextBytes });
          }
          if (nextBytes <= LOGICAL_CACHE_BUDGET) { storeNew(); return; }
          var candidates = [], cursorRequest = versions.openCursor();
          cursorRequest.onsuccess = function () {
            var cursor = cursorRequest.result;
            if (!cursor) {
              candidates.sort(function (a, b) { return a.lastUsed - b.lastUsed; });
              var i;
              for (i = 0; i < candidates.length && nextBytes > LOGICAL_CACHE_BUDGET; i += 1) {
                versions.delete(candidates[i].key);
                nextBytes -= candidates[i].size;
              }
              storeNew();
              return;
            }
            var candidate = cursor.value;
            if (candidate.key === key || candidate.verified !== true || !candidate.blob) { cursor.continue(); return; }
            var stagedRequest = staging.get(String(token) + ':' + candidate.uid);
            stagedRequest.onsuccess = function () {
              var staged = stagedRequest.result;
              if (staged && staged.item && isPreviewableStill(staged.item) && staged.item.preview_sha256 === candidate.preview_sha256) { cursor.continue(); return; }
              var currentRequest = metadata.get(candidate.uid);
              currentRequest.onsuccess = function () {
                var current = currentRequest.result;
                if (!current || !current.preview_sha256 || current.preview_sha256 === candidate.preview_sha256) { cursor.continue(); return; }
                var activeRequest = versions.get(candidate.uid + ':' + current.preview_sha256);
                activeRequest.onsuccess = function () {
                  var active = activeRequest.result;
                  if (active && active.verified === true && active.blob) { candidates.push({ key: candidate.key, size: candidate.blob.size || 0, lastUsed: Number(candidate.lastUsed) || 0 }); }
                  cursor.continue();
                };
              };
            };
          };
        }
        oldRequest.onsuccess = writeWhenReady;
        bytesRequest.onsuccess = writeWhenReady;
      }, token);
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error || new Error('Не удалось сохранить preview в кэш.')); };
      tx.onabort = function () { reject(tx.error || new Error('Preview не сохранён; прежняя офлайн-копия оставлена.')); };
    });
  }
  function endpoint(path) {
    var base = config.serverUrl.replace(/\/$/, '');
    var url = new URL(base + path, window.location.href);
    if (url.origin !== window.location.origin) { throw new Error('Для безопасности клиент и сервер должны иметь один источник браузера.'); }
    return url.toString();
  }
  function apiHeaders(accept) {
    var headers = {};
    var token = typeof config.pairingToken === 'string' ? config.pairingToken.replace(/^\s+|\s+$/g, '') : '';
    if (accept) { headers.Accept = accept; }
    if (token) { headers.Authorization = 'Bearer ' + token; }
    return headers;
  }
  function fetchTimed(url, options, consume, token) {
    return new Promise(function (resolve, reject) {
      if (typeof token === 'number' && token !== runToken) { reject(new Error('Синхронизация уже отменена.')); return; }
      var controller = typeof window.AbortController === 'function' ? new window.AbortController() : null;
      var requestOptions = {}, key, settled = false;
      for (key in options) { if (Object.prototype.hasOwnProperty.call(options, key)) { requestOptions[key] = options[key]; } }
      if (controller) { requestOptions.signal = controller.signal; }
      var timer = window.setTimeout(function () {
        if (settled) { return; }
        settled = true;
        if (controller) { controller.abort(); }
        var timeoutError = new Error('Истекло время ожидания ответа сервера.'); timeoutError.retryable = true;
        reject(timeoutError);
      }, 30000);
      window.fetch(url, requestOptions).then(function (response) {
        if (settled) { return null; }
        if (typeof token === 'number' && token !== runToken) { throw new Error('Синхронизация уже отменена.'); }
        return consume ? consume(response) : response;
      }).then(function (result) {
        if (settled) { return; }
        settled = true; window.clearTimeout(timer); resolve(result);
      }, function (error) {
        if (settled) { return; }
        settled = true; window.clearTimeout(timer); reject(error);
      });
    });
  }
  function isTransientFetchError(error, token) {
    if (typeof token === 'number' && token !== runToken) { return false; }
    if (error && typeof error.status === 'number') { return error.status === 408 || error.status === 429 || error.status >= 500; }
    return !error || error.retryable === true || !error.name || error.name === 'TypeError';
  }
  function retryFetch(operation, token, attempt) {
    attempt = attempt || 0;
    if (typeof token === 'number' && token !== runToken) { return Promise.reject(new Error('Синхронизация уже отменена.')); }
    return operation().catch(function (error) {
      if (attempt >= 2 || !isTransientFetchError(error, token)) { throw error; }
      return new Promise(function (resolve) { window.setTimeout(resolve, attempt === 0 ? 250 : 750); }).then(function () {
        if (typeof token === 'number' && token !== runToken) { throw new Error('Синхронизация уже отменена.'); }
        return retryFetch(operation, token, attempt + 1);
      });
    });
  }
  function httpError(response, message) {
    var error = new Error(message + ' (' + response.status + ').');
    error.status = response.status;
    return error;
  }
  function fetchJson(url, token) {
    return retryFetch(function () {
      return fetchTimed(url, { credentials: 'same-origin', headers: apiHeaders('application/json') }, function (response) {
        if (!response.ok) { throw httpError(response, 'Ошибка получения данных сервера'); }
        return response.json();
      }, token);
    }, token);
  }
  function hashBlob(blob) {
    return new Promise(function(resolve,reject){var reader=new FileReader();reader.onload=function(){var bytes=new Uint8Array(reader.result);if(bytes.length<2||bytes[0]!==255||bytes[1]!==216){reject(new Error('Полученный preview не является корректным JPEG.'));return;}resolve(sha256(reader.result));};reader.onerror=function(){reject(new Error('Не удалось прочитать preview для проверки SHA-256.'));};reader.readAsArrayBuffer(blob);});
  }
  function previewEndpoint(item) {
    if (typeof item.preview_url !== 'string' || !item.preview_url) { throw new Error('Для этой записи сервер не предоставил preview JPEG; снимок не будет подтверждён.'); }
    var expected = new URL(endpoint('/api/v1/previews/' + encodeURIComponent(item.uid)), window.location.href);
    var supplied = new URL(item.preview_url, config.serverUrl + '/');
    if (supplied.origin !== expected.origin || supplied.pathname !== expected.pathname || supplied.search || supplied.hash) { throw new Error('URL preview не соответствует разрешённому адресу для этой фотографии.'); }
    return supplied.toString();
  }
  function downloadAsset(item, token) {
    var url;
    try { url = previewEndpoint(item); }
    catch (error) { return Promise.reject(error); }
    if (!hasPreviewMetadata(item)) {
      return Promise.reject(new Error('В метаданных нет корректной контрольной суммы или размера preview.'));
    }
    return retryFetch(function () {
      return fetchTimed(url, { credentials: 'same-origin', headers: apiHeaders('image/jpeg') }, function (response) {
        if (!response.ok) { throw httpError(response, 'Ошибка загрузки preview'); }
        var contentLength = response.headers && response.headers.get('Content-Length');
        if (contentLength && (Number(contentLength) > MAX_ASSET_BYTES || Number(contentLength) !== item.preview_size)) { throw new Error('Размер preview не совпадает с каталогом.'); }
        var contentType = response.headers && response.headers.get('Content-Type');
        if (contentType && !/^image\/jpeg(?:\s*;|\s*$)/i.test(contentType)) { throw new Error('Сервер вернул не JPEG preview.'); }
        return response.blob();
      }, token);
    }, token).then(function (blob) { if (token !== runToken) { throw new Error('Синхронизация уже отменена.'); }
      if (blob.size !== item.preview_size) { throw new Error('Размер preview не совпадает с каталогом.'); }
      return hashBlob(blob).then(function (digest) { if (digest.toLowerCase() !== item.preview_sha256.toLowerCase()) { throw new Error('SHA-256 preview не совпадает с каталогом.'); } return saveAsset(item.uid, blob, item, token); });
    });
  }
  function snapshotTupleMatches(payload, identity, total) {
    return !!payload && payload.library_id === identity.library_id && payload.generation === identity.generation && payload.revision === identity.revision && payload.total === total;
  }
  function isPreviewableStill(item) {
    return !!item && item.deleted !== true && item.tombstone !== true && item.media_kind === 'image';
  }
  function previewMetadataState(item) {
    if (!item) { return 'invalid'; }
    if (item.preview_url == null && item.preview_sha256 == null && item.preview_size == null) { return 'missing'; }
    if (typeof item.preview_url === 'string' && !!item.preview_url && typeof item.preview_sha256 === 'string' && /^[a-f0-9]{64}$/i.test(item.preview_sha256) && typeof item.preview_size === 'number' && item.preview_size >= 4 && item.preview_size <= MAX_ASSET_BYTES && Math.floor(item.preview_size) === item.preview_size) { return 'valid'; }
    return 'invalid';
  }
  function hasPreviewMetadata(item) { return previewMetadataState(item) === 'valid'; }
  function normalizeItem(item) {
    var normalized = {};
    var key;
    if (!item || typeof item !== 'object') { return normalized; }
    for (key in item) { if (Object.prototype.hasOwnProperty.call(item, key)) { normalized[key] = item[key]; } }
    normalized.uid = item.photo_uid;
    return normalized;
  }
  function sync() {
    if (busy) { return; }
    busy = true;
    var thisRun = ++runToken;
    byId('sync-button').disabled = true;
    showStatus('Подключение к серверу…');
    var cursor = null;
    var seen = {};
    var seenUid = Object.create(null);
    var pages = 0;
    var itemCount = 0;
    var expectedAssets = 0;
    var verifiedAssets = 0;
    var skippedMedia = 0;
    var expectedIdentity = null;
    var expectedTotal = null;
    var pinnedIdentity = null;
    function nextPage() {
      if (pages >= MAX_PAGES) { fail(new Error('Достигнут предел страниц; снимок не подтверждён.')); return; }
      var path = '/api/v1/snapshot?page_size=' + PAGE_SIZE;
      if (cursor !== null) { path += '&cursor=' + encodeURIComponent(cursor); }
      if (expectedIdentity) {
        path += '&library_id=' + encodeURIComponent(expectedIdentity.library_id) +
          '&generation=' + encodeURIComponent(expectedIdentity.generation) +
          '&revision=' + encodeURIComponent(String(expectedIdentity.revision));
      }
      var requestUrl;
      try { requestUrl = endpoint(path); } catch (error) { fail(error); return; }
      fetchJson(requestUrl, thisRun).then(function (payload) {
        if (!payload || Object.prototype.toString.call(payload.items) !== '[object Array]') { throw new Error('Ответ снимка не содержит список записей.'); }
        if (typeof payload.library_id !== 'string' || typeof payload.generation !== 'string' || typeof payload.revision !== 'number' || typeof payload.total !== 'number' || typeof payload.complete !== 'boolean') {
          throw new Error('В ответе снимка нет идентификатора библиотеки, ревизии, количества или признака завершения.');
        }
        if (!expectedIdentity) {
          expectedIdentity = {source: config.serverUrl, library_id: payload.library_id, generation: payload.generation, revision: payload.revision};
          expectedTotal = payload.total;
          if (pinnedIdentity && (pinnedIdentity.source !== expectedIdentity.source || pinnedIdentity.library_id !== expectedIdentity.library_id || pinnedIdentity.generation !== expectedIdentity.generation)) { throw new Error('Этот iPad закреплён за другим сервером или поколением каталога. Автопереключение отключено.'); }
        } else if (payload.library_id !== expectedIdentity.library_id || payload.generation !== expectedIdentity.generation || payload.revision !== expectedIdentity.revision || payload.total !== expectedTotal) {
          throw new Error('Каталог изменился во время синхронизации; кэш сохранён.');
        }
        if (payload.items.length > PAGE_SIZE || itemCount + payload.items.length > 20000) { throw new Error('Снимок превышает установленный предел синхронизации.'); }
        var normalized = [];
        var i, item;
        for (i = 0; i < payload.items.length; i += 1) {
          item = normalizeItem(payload.items[i]);
          if (!item.uid || typeof item.uid !== 'string') { throw new Error('В записи снимка отсутствует стабильный photo_uid.'); }
          if (item.deleted !== true && item.tombstone !== true && (typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(item.sha256) || typeof item.size !== 'number' || item.size < 0 || Math.floor(item.size) !== item.size)) { throw new Error('В записи отсутствуют корректные исходные SHA-256 или размер каталога.'); }
          if (seenUid[item.uid]) { throw new Error('Снимок содержит повторяющийся UID фотографии.'); }
          seenUid[item.uid] = true;
          normalized.push(item);
        }
        itemCount += normalized.length;
        for (i = 0; i < normalized.length; i += 1) {
          item = normalized[i];
          if (item.deleted === true || item.tombstone === true) { continue; }
          if (isPreviewableStill(item)) {
            var previewState = previewMetadataState(item);
            if (previewState === 'invalid') { throw new Error('У изображения есть неполные или повреждённые metadata preview JPEG; снимок оставлен неподтверждённым.'); }
            if (previewState === 'missing') { item.preview_unavailable = true; skippedMedia += 1; }
            else { expectedAssets += 1; }
          } else { skippedMedia += 1; }
        }
        if (payload.complete && (payload.next_cursor !== null && typeof payload.next_cursor !== 'undefined' && payload.next_cursor !== '')) { throw new Error('У последней страницы неожиданно указан следующий курсор.'); }
        if (!payload.complete && (typeof payload.next_cursor !== 'string' || payload.next_cursor === '')) { throw new Error('У промежуточной страницы нет курсора продолжения.'); }
        if (payload.complete && itemCount !== expectedTotal) { throw new Error('Число записей не совпадает с объявленным итогом каталога.'); }
        if (!payload.complete && itemCount >= expectedTotal) { throw new Error('Достигнут объявленный итог без признака последней страницы.'); }
        return savePage(normalized, expectedIdentity, thisRun).then(function () {
          pages += 1;
          showStatus('Страница ' + pages + '/200 · записи ' + itemCount + '/' + expectedTotal + ' · preview ' + verifiedAssets + '/' + expectedAssets + ' · пропущено форматов ' + skippedMedia);
          return downloadPageAssets(normalized, thisRun).then(function () { showStatus('Страница ' + pages + '/200 · записи ' + itemCount + '/' + expectedTotal + ' · preview ' + verifiedAssets + '/' + expectedAssets + ' · пропущено форматов ' + skippedMedia); });
        }).then(function () {
          if (payload.complete) {
            if (verifiedAssets !== expectedAssets) { throw new Error('Не все JPEG preview проверены; снимок не будет подтверждён.'); }
            finish('Каталог подтверждён: ' + pages + ' стр.; проверено preview: ' + verifiedAssets + '/' + expectedAssets + '; пропущено неподдерживаемых форматов: ' + skippedMedia + '.');
            return;
          }
          if (seen['cursor:' + payload.next_cursor]) { throw new Error('Обнаружен повтор курсора; синхронизация остановлена.'); }
          seen['cursor:' + payload.next_cursor] = true;
          cursor = payload.next_cursor;
          nextPage();
        });
      }).catch(fail);
    }
    function downloadPageAssets(items, token) {
      var chain = Promise.resolve();
      var i, item;
      for (i = 0; i < items.length; i += 1) {
        item = items[i];
        if (typeof item.uid === 'string' && item.uid && isPreviewableStill(item) && hasPreviewMetadata(item)) {
          (function (assetItem) {
            chain = chain.then(function () {
              return readAssetForSync(assetItem.uid, assetItem.preview_sha256, token).then(function (existing) {
                if (existing && existing.legacy !== true && existing.verified === true && existing.blob && existing.preview_sha256 === assetItem.preview_sha256 && existing.preview_size === assetItem.preview_size && existing.blob.size === assetItem.preview_size) { verifiedAssets += 1; return; }
                return downloadAsset(assetItem, token).then(function () { verifiedAssets += 1; });
              });
            });
          }(item));
        }
      }
      return chain;
    }
    function finish(message) {
      var committed = false;
      var finalCheck = '/api/v1/snapshot?page_size=1&library_id=' + encodeURIComponent(expectedIdentity.library_id) + '&generation=' + encodeURIComponent(expectedIdentity.generation) + '&revision=' + encodeURIComponent(String(expectedIdentity.revision));
      fetchJson(endpoint(finalCheck), thisRun).then(function (payload) {
        if (!snapshotTupleMatches(payload, expectedIdentity, expectedTotal)) { throw new Error('Каталог изменился после загрузки preview; локальный снимок не подтверждён.'); }
        return commitSnapshot(expectedIdentity, thisRun);
      }).then(function () { committed = true; return pruneObsoleteAssets(thisRun, true); })
        .then(function () { return refreshLibrary(); })
        .then(function () { showStatus(message); })
        .catch(function (error) {
          if (committed) {
            return refreshLibrary().then(function () { showStatus('Снимок подтверждён, очистка устаревших файлов отложена: ' + (error.message || error), true); }, function () { showStatus('Снимок подтверждён; отображение локальной библиотеки не удалось обновить.', true); });
          }
          showStatus(error && error.message ? error.message : 'Не удалось подтвердить снимок.', true);
        })
        .then(function () { unlock(thisRun); });
    }
    function fail(error) { showStatus(error && error.message ? error.message : 'Ошибка синхронизации.', true); unlock(thisRun); }
    function releaseLease(token) {
      return new Promise(function (resolve) {
        var tx = db.transaction(['state'], 'readwrite');
        var request = tx.objectStore('state').get('lease');
        request.onsuccess = function () {
          var lease = request.result;
          if (lease && lease.owner === leaseOwner && lease.fence === activeFence && token === runToken) {
            tx.objectStore('state').delete('lease');
          }
        };
        tx.oncomplete = tx.onerror = tx.onabort = function () { resolve(); };
      });
    }
    function unlock(token) {
      busy = false;
      byId('sync-button').disabled = false;
      releaseLease(token);
    }
    acquireLease().then(function(){return requestResult(db.transaction(['state'],'readonly').objectStore('state').get('pinned'));}).then(function(saved){pinnedIdentity=saved&&saved.value;return clearStaging(thisRun);}).then(function(){return initializeAssetAccounting(thisRun);}).then(function(){return pruneObsoleteAssets(thisRun);}).then(function(){return fetchJson(endpoint('/api/healthz'), thisRun);}).then(function(health){if(!health||health.ok!==true){throw new Error('Сканирование источника не подтверждено; локальный кэш оставлен без изменений.');}nextPage();}).catch(fail);
  }
  function refreshLibrary() {
    return allMetadata().then(function (rows) {
      photos = (rows || []).filter(function (item) { return item.deleted !== true && item.tombstone !== true; });
      photos.sort(function (a, b) {
        var aa = Number(a.mtime || 0), bb = Number(b.mtime || 0);
        if (aa !== bb) { return bb - aa; }
        return titleOf(a).localeCompare(titleOf(b), 'ru');
      });
      if (selectedIndex >= photos.length) { selectedIndex = Math.max(0, photos.length - 1); }
      libraryPage = Math.floor(selectedIndex / PAGE_VIEW);
      renderLibrary();
      if (selectedAlbum) { renderAlbumMembers(); }
    });
  }
  function titleOf(item) { return item.title || item.name || item.filename || item.uid; }
  function renderLibrary() {
    var grid = byId('photo-grid');
    var thumbnailToken = byId('library-page').className.indexOf('hidden') === -1 ? beginThumbnailRender() : null;
    while (grid.firstChild) { grid.removeChild(grid.firstChild); }
    byId('library-count').textContent = 'Сохранённых фотографий: ' + photos.length;
    byId('empty-state').className = photos.length ? 'empty hidden' : 'empty';
    var start = libraryPage * PAGE_VIEW;
    var visible = photos.slice(start, start + PAGE_VIEW);
    visible.forEach(function (item, localIndex) {
      var index = start + localIndex;
      var button = document.createElement('button');
      var image, isStill = item.media_kind === 'image' && item.preview_sha256 && item.preview_size;
      var caption = document.createElement('div');
      button.className = 'photo-card' + (index === selectedIndex ? ' selected' : '');
      button.setAttribute('type', 'button');
      if (isStill) {
        image = document.createElement('img');
        image.className = 'photo-thumb';
        image.alt = titleOf(item);
      } else {
        image = document.createElement('div');
        image.className = 'photo-thumb-placeholder';
        image.setAttribute('aria-hidden', 'true');
        image.textContent = item.media_kind === 'video' ? '▶' : '▧';
      }
      caption.className = 'photo-title';
      caption.textContent = titleOf(item);
      button.appendChild(image);
      button.appendChild(caption);
      button.onclick = function () { selectedIndex = index; renderFrame(); renderLibrary(); };
      grid.appendChild(button);
      if (isStill && thumbnailToken !== null) { renderSmallThumbnail(item, image, thumbnailToken); }
    });
    var pager = byId('library-prev').parentNode;
    var pages = Math.max(1, Math.ceil(photos.length / PAGE_VIEW));
    pager.hidden = photos.length <= PAGE_VIEW;
    byId('library-prev').disabled = libraryPage <= 0;
    byId('library-next').disabled = libraryPage >= pages - 1;
    byId('library-page-label').textContent = photos.length ? (libraryPage + 1) + ' / ' + pages : '';
    byId('storage-summary').textContent = 'Фотографий в локальной библиотеке: ' + photos.length;
    renderFrame();
  }
  function renderAlbums() {
    var list = byId('albums-list');
    while (list.firstChild) { list.removeChild(list.firstChild); }
    if (!albums.length && albumsLoaded) { byId('albums-list-status').textContent = 'Альбомов на сервере нет.'; return; }
    albums.forEach(function (album) {
      var button = document.createElement('button'), name = document.createElement('span'), meta = document.createElement('span');
      button.type = 'button'; button.className = 'album-card';
      name.className = 'album-card-name'; name.textContent = album.name;
      meta.className = 'album-card-meta'; meta.textContent = album.kind + ' · фото: ' + album.photo_count;
      button.appendChild(name); button.appendChild(meta);
      button.onclick = function () { selectAlbum(album); };
      list.appendChild(button);
    });
  }
  function normalizeAlbum(album) {
    if (!album || typeof album.album_id !== 'string' || !album.album_id || typeof album.name !== 'string' || typeof album.kind !== 'string' || typeof album.photo_count !== 'number' || !isFinite(album.photo_count) || album.photo_count < 0 || Math.floor(album.photo_count) !== album.photo_count) { throw new Error('Сервер вернул некорректную запись альбома.'); }
    return { album_id: album.album_id, name: album.name, kind: album.kind, photo_count: album.photo_count };
  }
  function loadAlbums() {
    var token = ++albumLoadToken;
    albumLoading = true;
    byId('albums-refresh').disabled = true;
    byId('albums-list-status').textContent = 'Загрузка альбомов…';
    return fetchJson(endpoint('/api/v1/albums')).then(function (payload) {
      if (token !== albumLoadToken) { return; }
      if (Object.prototype.toString.call(payload) !== '[object Array]') { throw new Error('Ответ списка альбомов должен быть массивом.'); }
      albums = payload.map(normalizeAlbum);
      albumsLoaded = true;
      byId('albums-list-status').textContent = albums.length ? 'Альбомы доступны только для просмотра.' : 'Альбомов на сервере нет.';
      renderAlbums();
    }).catch(function (error) {
      if (token === albumLoadToken) { byId('albums-list-status').textContent = 'Не удалось загрузить альбомы: ' + (error && error.message ? error.message : 'ошибка сервера'); }
    }).then(function () {
      if (token === albumLoadToken) { albumLoading = false; byId('albums-refresh').disabled = false; }
    });
  }
  function selectAlbum(album) {
    selectedAlbum = album;
    albumMemberIds = [];
    byId('albums-list-view').className = 'hidden';
    byId('album-members-view').className = '';
    byId('album-members-title').textContent = album.name;
    loadAlbumMembers();
  }
  function loadAlbumMembers() {
    if (!selectedAlbum) { return; }
    var token = ++albumMemberToken, album = selectedAlbum, offset = 0, seen = Object.create(null), ids = [];
    var total = Math.max(0, Math.floor(Number(album.photo_count) || 0));
    var limit = Math.min(total, MAX_ALBUM_MEMBERS);
    albumMemberLoading = true;
    byId('album-members-refresh').disabled = true;
    byId('album-members-status').textContent = 'Загрузка состава альбома…';
    byId('album-photo-grid').textContent = '';
    function fetchNext() {
      if (token !== albumMemberToken || selectedAlbum !== album) { return Promise.resolve(); }
      if (offset >= limit) { finish(); return Promise.resolve(); }
      var count = Math.min(ALBUM_PAGE_SIZE, limit - offset);
      var url = endpoint('/api/v1/albums/' + encodeURIComponent(album.album_id) + '/photos?offset=' + offset + '&page_size=' + count);
      return fetchJson(url).then(function (page) {
        if (token !== albumMemberToken || selectedAlbum !== album) { return; }
        if (Object.prototype.toString.call(page) !== '[object Array]' || page.length > count) { throw new Error('Ответ состава альбома некорректен.'); }
        var i, uid;
        for (i = 0; i < page.length; i += 1) {
          uid = page[i];
          if (typeof uid !== 'string' || !uid) { throw new Error('Список альбома содержит некорректный UID.'); }
          if (!seen[uid]) { seen[uid] = true; ids.push(uid); }
        }
        offset += page.length;
        if (page.length < count || !page.length) { finish(); return; }
        return fetchNext();
      });
    }
    function finish() {
      if (token !== albumMemberToken || selectedAlbum !== album) { return; }
      albumMemberIds = ids;
      albumMemberLoading = false;
      byId('album-members-refresh').disabled = false;
      renderAlbumMembers();
    }
    fetchNext().catch(function (error) {
      if (token === albumMemberToken && selectedAlbum === album) {
        albumMemberLoading = false; byId('album-members-refresh').disabled = false;
        byId('album-members-status').textContent = 'Не удалось загрузить состав альбома: ' + (error && error.message ? error.message : 'ошибка сервера');
      }
    });
  }
  function renderAlbumMembers() {
    if (!selectedAlbum || albumMemberLoading) { return; }
    var galleryVisible = byId('albums-page').className.indexOf('hidden') === -1 && byId('album-members-view').className.indexOf('hidden') === -1;
    var thumbnailToken = galleryVisible ? beginThumbnailRender() : null;
    var map = Object.create(null), memberPhotos = [], grid = byId('album-photo-grid');
    photos.forEach(function (photo, index) { map[photo.uid] = index; });
    albumMemberIds.forEach(function (uid) { if (Object.prototype.hasOwnProperty.call(map, uid)) { memberPhotos.push(photos[map[uid]]); } });
    while (grid.firstChild) { grid.removeChild(grid.firstChild); }
    memberPhotos.forEach(function (photo) {
      var button = document.createElement('button'), thumb, caption = document.createElement('div');
      var isStill = photo.media_kind === 'image' && photo.preview_sha256 && photo.preview_size;
      button.type = 'button'; button.className = 'photo-card';
      if (isStill) { thumb = document.createElement('img'); thumb.className = 'photo-thumb'; thumb.alt = titleOf(photo); }
      else { thumb = document.createElement('div'); thumb.className = 'photo-thumb-placeholder'; thumb.setAttribute('aria-hidden', 'true'); thumb.textContent = photo.media_kind === 'video' ? '▶' : '▧'; }
      caption.className = 'photo-title'; caption.textContent = titleOf(photo);
      button.appendChild(thumb); button.appendChild(caption);
      button.onclick = function () { selectedIndex = photos.indexOf(photo); libraryPage = Math.floor(selectedIndex / PAGE_VIEW); switchPage('frame'); renderFrame(); renderLibrary(); };
      grid.appendChild(button);
      if (isStill && thumbnailToken !== null) { renderSmallThumbnail(photo, thumb, thumbnailToken); }
    });
    var total = Math.max(0, Math.floor(Number(selectedAlbum.photo_count) || 0));
    var missingLocally = Math.max(0, albumMemberIds.length - memberPhotos.length);
    var summary = 'На сервере: ' + total + ' · участников загружено: ' + albumMemberIds.length + ' · сохранено на iPad: ' + memberPhotos.length;
    if (total > MAX_ALBUM_MEMBERS && albumMemberIds.length >= MAX_ALBUM_MEMBERS) { summary += ' · лимит клиента: первые ' + MAX_ALBUM_MEMBERS + ', опущено не менее ' + (total - albumMemberIds.length); }
    else if (albumMemberIds.length < total) { summary += ' · сервер вернул на ' + (total - albumMemberIds.length) + ' записей меньше объявленного количества'; }
    byId('album-members-summary').textContent = summary;
    byId('album-members-status').textContent = memberPhotos.length ? (missingLocally ? 'Некоторые элементы альбома ещё не сохранены в локальной библиотеке.' : 'Показаны только участники альбома, сохранённые на этом iPad.') : 'Сохранённых на этом iPad фотографий из альбома нет.';
  }
  function closeAlbum() {
    albumMemberToken += 1;
    thumbnailRenderToken += 1;
    clearThumbnailUrls();
    selectedAlbum = null;
    albumMemberIds = [];
    byId('album-members-view').className = 'hidden';
    byId('albums-list-view').className = '';
  }
  function renderFrame() {
    var image = byId('frame-image');
    var placeholder = byId('frame-placeholder');
    var token = ++frameToken;
    if (!photos.length) { if (activeFrameKey && objectUrls[activeFrameKey]) { window.URL.revokeObjectURL(objectUrls[activeFrameKey]); delete objectUrls[activeFrameKey]; } activeFrameKey = null; image.className = 'hidden'; placeholder.className = 'frame-placeholder'; byId('frame-caption').textContent = 'Фото не выбрано'; return; }
    if (selectedIndex >= photos.length) { selectedIndex = 0; }
    var item = photos[selectedIndex];
    var assetKey = item.uid + ':' + item.preview_sha256;
    if (activeFrameKey && activeFrameKey !== assetKey && objectUrls[activeFrameKey]) { window.URL.revokeObjectURL(objectUrls[activeFrameKey]); delete objectUrls[activeFrameKey]; }
    activeFrameKey = assetKey;
    byId('frame-caption').textContent = titleOf(item);
    byId('frame-date').textContent = item.capture_date || '';
    if (item.media_kind !== 'image') {
      image.className = 'hidden'; placeholder.className = 'frame-placeholder';
      placeholder.querySelector('p').textContent = item.media_kind === 'video' ? 'Видео хранится в библиотеке, но показ в рамке не поддерживается.' : 'Этот формат не поддерживается фоторамкой.';
      return;
    }
    if (!item.preview_sha256 || !item.preview_size) {
      image.className = 'hidden'; placeholder.className = 'frame-placeholder';
      placeholder.querySelector('p').textContent = 'JPEG preview недоступен; исходный файл не загружался.';
      return;
    }
    placeholder.querySelector('p').textContent = 'Изображение доступно после синхронизации.';
    readAsset(item.uid, item.preview_sha256).then(function (asset) {
      if (token !== frameToken) { return; }
      if (!verifiedPreviewMatches(asset, item)) { image.className = 'hidden'; placeholder.className = 'frame-placeholder'; return; }
      if (!objectUrls[assetKey]) { objectUrls[assetKey] = window.URL.createObjectURL(asset.blob); }
      image.src = objectUrls[assetKey];
      image.className = '';
      placeholder.className = 'frame-placeholder hidden';
    }).catch(function () { if (token === frameToken) { image.className = 'hidden'; placeholder.className = 'frame-placeholder'; } });
  }
  function rotateFrame() {
    if (!photos.length) { return; }
    selectedIndex = (selectedIndex + 1) % photos.length;
    libraryPage = Math.floor(selectedIndex / PAGE_VIEW);
    renderFrame();
    renderLibrary();
  }
  function updatePlayingButton() {
    byId('play-toggle').textContent = playing ? 'Пауза' : 'Продолжить';
    byId('play-toggle').setAttribute('aria-pressed', playing ? 'true' : 'false');
  }
  function startSlideshow() {
    if (slideshowTimer) { window.clearInterval(slideshowTimer); slideshowTimer = null; }
    if (playing && photos.length > 1 && !document.hidden) { slideshowTimer = window.setInterval(rotateFrame, (Number(config.intervalSeconds) || 10) * 1000); }
  }
  function scheduleControlsHide() {
    var wrap = document.querySelector('.frame-wrap');
    wrap.classList.remove('controls-hidden');
    if (controlsTimer) { window.clearTimeout(controlsTimer); }
    controlsTimer = window.setTimeout(function () { wrap.classList.add('controls-hidden'); }, 5000);
  }
  function updateClock() {
    var now = new Date();
    byId('frame-clock').textContent = now.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  }
  function applyTheme(mode) {
    var hour = new Date().getHours();
    var dark = mode === 'dark' || (mode === 'auto' && (hour < 7 || hour >= 21));
    document.body.classList.toggle('light', !dark);
    byId('theme-mode').value = mode;
  }
  function weatherMockEnabled() {
    var queryMock = /(?:^|[?&])weatherMock=1(?:&|$)/.test(window.location.search || '');
    var storedMock = false;
    try { storedMock = window.localStorage.getItem('photoframe-weather-mock') === '1'; } catch (ignore) {}
    return queryMock || storedMock;
  }
  function weatherCodeText(code) {
    if (code === 0) { return 'Ясно'; }
    if (code === 1 || code === 2) { return 'Небольшая облачность'; }
    if (code === 3) { return 'Облачно'; }
    if (code === 45 || code === 48) { return 'Туман'; }
    if (code >= 51 && code <= 67) { return 'Дождь'; }
    if (code >= 71 && code <= 77) { return 'Снег'; }
    if (code >= 80 && code <= 82) { return 'Ливень'; }
    if (code >= 85 && code <= 86) { return 'Снегопад'; }
    if (code >= 95) { return 'Гроза'; }
    return 'Погодные условия';
  }
  function saveClientSettings() {
    try { window.localStorage.setItem('photoframe-ipad-settings', JSON.stringify(config)); } catch (ignore) {}
  }
  function readWeatherCache() {
    try { return JSON.parse(window.localStorage.getItem('photoframe-weather-cache') || 'null'); } catch (ignore) { return null; }
  }
  function showWeather(cached, note) {
    var panel = byId('weather-panel'), city = config.weatherCity;
    if (!panel || !city || !cached || !cached.text || cached.cityKey !== String(city.latitude) + ',' + String(city.longitude)) { if (panel) { panel.className = 'weather-panel hidden'; } return; }
    byId('weather-title').textContent = city.name + (cached.mock ? ' · ТЕСТОВЫЕ ДАННЫЕ' : '');
    byId('weather-summary').textContent = cached.text;
    var age = Math.max(0, Date.now() - Number(cached.savedAt || 0));
    var stale = age > 6 * 60 * 60 * 1000;
    var updated = cached.savedAt ? new Date(cached.savedAt).toLocaleString('ru-RU') : '';
    byId('weather-updated').textContent = (stale ? 'Устарело более 6 часов' : (cached.mock ? 'Тестовый прогноз · не реальные данные' : 'Обновлено ' + updated)) + (note ? ' · ' + note : '');
    panel.className = 'weather-panel' + (stale ? ' weather-stale' : '') + (cached.mock ? ' weather-mock' : '');
  }
  function weatherUnavailable(message) {
    var cached = readWeatherCache();
    if (cached && config.weatherCity && cached.cityKey === String(config.weatherCity.latitude) + ',' + String(config.weatherCity.longitude)) { showWeather(cached, message || 'Нет соединения'); }
    else if (byId('weather-panel')) { byId('weather-panel').className = 'weather-panel hidden'; }
  }
  function refreshWeather() {
    var city = config.weatherCity;
    if (!city || weatherBusy || document.hidden) { return; }
    if (weatherMockEnabled()) {
      var mock = { text: '18° · Переменная облачность', savedAt: Date.now(), cityKey: String(city.latitude) + ',' + String(city.longitude), mock: true };
      showWeather(mock, '');
      return;
    }
    weatherBusy = true;
    var url = 'https://api.open-meteo.com/v1/forecast?latitude=' + encodeURIComponent(city.latitude) + '&longitude=' + encodeURIComponent(city.longitude) + '&current=temperature_2m,weather_code&timezone=auto';
    fetchTimed(url, { credentials: 'omit' }, function (response) {
      if (!response.ok) { throw new Error('Сервис погоды недоступен (' + response.status + ').'); }
      return response.json();
    }).then(function (data) {
      if (!data || !data.current || typeof data.current.temperature_2m !== 'number') { throw new Error('Некорректный ответ погоды.'); }
      var result = { text: Math.round(data.current.temperature_2m) + '° · ' + weatherCodeText(Number(data.current.weather_code)), savedAt: Date.now(), cityKey: String(city.latitude) + ',' + String(city.longitude), mock: false };
      try { window.localStorage.setItem('photoframe-weather-cache', JSON.stringify(result)); } catch (ignore) {}
      showWeather(result, '');
    }).catch(function () { weatherUnavailable('Нет сети; показан кэш'); }).then(function () { weatherBusy = false; });
  }
  function startWeatherTimer() {
    if (weatherTimer) { window.clearInterval(weatherTimer); weatherTimer = null; }
    if (!document.hidden) { weatherTimer = window.setInterval(refreshWeather, 30 * 60 * 1000); }
  }
  function setWeatherCity(city) {
    config.weatherCity = city;
    saveClientSettings();
    byId('weather-city-selected').textContent = city.name + (city.admin1 ? ', ' + city.admin1 : '') + (city.country ? ', ' + city.country : '');
    refreshWeather();
  }
  function searchWeatherCities() {
    var query = byId('weather-city').value.replace(/^\s+|\s+$/g, ''), results = byId('weather-results');
    while (results.firstChild) { results.removeChild(results.firstChild); }
    if (!query) { results.textContent = 'Введите название города.'; return; }
    if (weatherMockEnabled()) {
      var demoCity = { name: query + ' (тестовый город)', admin1: '', country: 'тест', latitude: 55.75, longitude: 37.61 };
      results.textContent = 'Тестовый город (данные не из сети): ';
      var demoButton = document.createElement('button'); demoButton.type = 'button'; demoButton.className = 'city-result'; demoButton.textContent = demoCity.name + ', тестовые координаты';
      demoButton.onclick = function () { setWeatherCity(demoCity); results.textContent = 'Тестовый город выбран; прогноз будет явно помечен.'; };
      results.appendChild(demoButton);
      return;
    }
    results.textContent = 'Поиск города…';
    var url = 'https://geocoding-api.open-meteo.com/v1/search?name=' + encodeURIComponent(query) + '&count=8&language=ru&format=json';
    fetchTimed(url, { credentials: 'omit' }, function (response) { if (!response.ok) { throw new Error('Не удалось найти город.'); } return response.json(); }).then(function (data) {
      while (results.firstChild) { results.removeChild(results.firstChild); }
      var found = data && data.results ? data.results : [];
      if (!found.length) { results.textContent = 'Город не найден.'; return; }
      found.forEach(function (place) {
        var button = document.createElement('button');
        var city = { name: place.name, admin1: place.admin1 || '', country: place.country || '', latitude: Number(place.latitude), longitude: Number(place.longitude) };
        button.type = 'button'; button.className = 'city-result';
        button.textContent = city.name + (city.admin1 ? ', ' + city.admin1 : '') + (city.country ? ', ' + city.country : '');
        button.onclick = function () { setWeatherCity(city); results.textContent = 'Город выбран.'; };
        results.appendChild(button);
      });
    }).catch(function (error) { results.textContent = (error && error.message) || 'Сервис поиска города недоступен.'; });
  }
  function applyFrameOptions() {
    var image = byId('frame-image');
    image.style.objectFit = config.frameMode === 'fit' ? 'contain' : 'cover';
    document.body.classList.toggle('simple-mode', config.simpleMode === true);
  }
  function switchPage(name) {
    thumbnailRenderToken += 1;
    clearThumbnailUrls();
    ['library', 'albums', 'frame', 'settings'].forEach(function (page) { byId(page + '-page').className = page === name ? 'page' : 'page hidden'; });
    document.querySelectorAll('.tab').forEach(function (tab) { tab.className = tab.getAttribute('data-page') === name ? 'tab active' : 'tab'; });
    byId('page-title').textContent = name === 'library' ? 'Библиотека' : (name === 'albums' ? 'Альбомы' : (name === 'frame' ? 'Фоторамка' : 'Настройки'));
    if (name === 'library') { renderLibrary(); }
    if (name === 'albums') { if (selectedAlbum) { renderAlbumMembers(); } if (!albumsLoaded && !albumLoading) { loadAlbums(); } }
    if (name === 'frame') { updateClock(); startSlideshow(); scheduleControlsHide(); if (!clockTimer && !document.hidden) { clockTimer = window.setInterval(updateClock, 1000); } }
    else { if (slideshowTimer) { window.clearInterval(slideshowTimer); slideshowTimer = null; } if (clockTimer) { window.clearInterval(clockTimer); clockTimer = null; } }
  }
  function showTransportWarning() {
    var warning = byId('http-warning');
    if (!warning) { return; }
    var host = String(window.location.hostname || '').toLowerCase();
    var loopback = host === 'localhost' || host === '::1' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host);
    if (window.location.protocol === 'http:' && !loopback) {
      warning.textContent = 'ВНИМАНИЕ: HTTP в локальной сети не шифрует трафик. Bearer-токен и фотографии могут быть перехвачены. Используйте только доверенную сеть; сопряжение не заменяет HTTPS.';
      warning.hidden = false;
    } else { warning.hidden = true; }
  }
  function loadSettings() {
    try {
      var stored = window.localStorage.getItem('photoframe-ipad-settings');
      if (stored) { config = JSON.parse(stored); }
    } catch (ignore) { config = { serverUrl: window.location.origin }; }
    if (!config.serverUrl) { config.serverUrl = window.location.origin; }
    if (!config.theme) { config.theme = 'auto'; }
    byId('server-url').value = config.serverUrl;
    if (byId('pairing-token')) { byId('pairing-token').value = typeof config.pairingToken === 'string' ? config.pairingToken : ''; }
    showTransportWarning();
    if (!config.frameMode) { config.frameMode = 'fill'; }
    if (!config.intervalSeconds) { config.intervalSeconds = 10; }
    byId('frame-mode').value = config.frameMode;
    byId('interval-seconds').value = String(config.intervalSeconds);
    byId('simple-mode').checked = config.simpleMode === true;
    byId('weather-mock').checked = weatherMockEnabled();
    byId('weather-mock').disabled = /(?:^|[?&])weatherMock=1(?:&|$)/.test(window.location.search || '');
    if (config.weatherCity) { byId('weather-city-selected').textContent = config.weatherCity.name + (config.weatherCity.admin1 ? ', ' + config.weatherCity.admin1 : '') + (config.weatherCity.country ? ', ' + config.weatherCity.country : ''); }
    applyTheme(config.theme);
    applyFrameOptions();
    showWeather(readWeatherCache(), '');
  }
  byId('sync-button').onclick = sync;
  byId('empty-recovery').onclick = sync;
  byId('weather-search').onclick = searchWeatherCities;
  byId('weather-city').addEventListener('keydown', function (event) { if (event.key === 'Enter') { searchWeatherCities(); } });
  byId('weather-refresh').onclick = refreshWeather;
  byId('weather-mock').onchange = function () { try { window.localStorage.setItem('photoframe-weather-mock', this.checked ? '1' : '0'); } catch (ignore) {} refreshWeather(); };
  byId('frame-mode').onchange = function () { config.frameMode = this.value; saveClientSettings(); applyFrameOptions(); };
  byId('interval-seconds').onchange = function () { config.intervalSeconds = Number(this.value) || 10; saveClientSettings(); startSlideshow(); };
  byId('simple-mode').onchange = function () { config.simpleMode = this.checked; saveClientSettings(); applyFrameOptions(); };
  byId('albums-refresh').onclick = function () { albumsLoaded = false; loadAlbums(); };
  byId('album-members-refresh').onclick = loadAlbumMembers;
  byId('album-back').onclick = closeAlbum;
  byId('refresh-button').onclick = function () { refreshLibrary().then(function () { showStatus('Библиотека обновлена на этом iPad.'); }).catch(function (error) { showStatus(error.message, true); }); };
  byId('save-settings').onclick = function () {
    var value = byId('server-url').value.replace(/\/$/, '');
    try {
      var parsed = new URL(value, window.location.href);
      if (parsed.origin !== window.location.origin) { throw new Error('Сервер должен иметь тот же источник браузера, что и клиент.'); }
      config.serverUrl = parsed.origin;
      if (byId('pairing-token')) { config.pairingToken = byId('pairing-token').value.replace(/^\s+|\s+$/g, ''); }
      window.localStorage.setItem('photoframe-ipad-settings', JSON.stringify(config));
      byId('server-url').value = config.serverUrl;
      showStatus('Адрес сервера сохранён.');
    } catch (error) { showStatus(error.message || 'Введите корректный адрес сервера.', true); }
  };
  document.querySelectorAll('.tab').forEach(function (tab) { tab.onclick = function () { switchPage(tab.getAttribute('data-page')); }; });
  byId('theme-mode').onchange = function () { config.theme = byId('theme-mode').value; applyTheme(config.theme); try { window.localStorage.setItem('photoframe-ipad-settings', JSON.stringify(config)); } catch (ignore) {} };
  byId('play-toggle').onclick = function () { playing = !playing; updatePlayingButton(); if (playing) { startSlideshow(); } else if (slideshowTimer) { window.clearInterval(slideshowTimer); slideshowTimer = null; } scheduleControlsHide(); };
  var frameWrap = document.querySelector('.frame-wrap');
  frameWrap.addEventListener('touchstart', scheduleControlsHide);
  frameWrap.addEventListener('mousemove', scheduleControlsHide);
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { if (slideshowTimer) { window.clearInterval(slideshowTimer); slideshowTimer = null; } if (clockTimer) { window.clearInterval(clockTimer); clockTimer = null; } if (weatherTimer) { window.clearInterval(weatherTimer); weatherTimer = null; } }
    else { sync(); refreshWeather(); startWeatherTimer(); if (byId('frame-page').className.indexOf('hidden') === -1) { updateClock(); renderFrame(); startSlideshow(); if (!clockTimer) { clockTimer = window.setInterval(updateClock, 1000); } scheduleControlsHide(); } }
  });
  byId('library-prev').onclick = function () { if (libraryPage > 0) { libraryPage -= 1; renderLibrary(); } };
  byId('library-next').onclick = function () { if ((libraryPage + 1) * PAGE_VIEW < photos.length) { libraryPage += 1; renderLibrary(); } };
  window.addEventListener('pagehide', function () { thumbnailRenderToken += 1; clearThumbnailUrls(); });
  window.addEventListener('beforeunload', function () { thumbnailRenderToken += 1; clearThumbnailUrls(); });
  window.addEventListener('pageshow', function () { if (byId('library-page').className.indexOf('hidden') === -1) { renderLibrary(); } else if (byId('album-members-view').className.indexOf('hidden') === -1 && byId('albums-page').className.indexOf('hidden') === -1) { renderAlbumMembers(); } });
  byId('previous-button').onclick = function () { if (photos.length) { selectedIndex = (selectedIndex + photos.length - 1) % photos.length; libraryPage = Math.floor(selectedIndex / PAGE_VIEW); renderFrame(); renderLibrary(); } };
  byId('next-button').onclick = function () { if (photos.length) { selectedIndex = (selectedIndex + 1) % photos.length; libraryPage = Math.floor(selectedIndex / PAGE_VIEW); renderFrame(); renderLibrary(); } };
  loadSettings();
  refreshWeather();
  startWeatherTimer();
  try { verifyShaImplementation(); } catch (shaError) { showStatus(shaError.message, true); return; }
  openDatabase().then(function (database) { db = database; return refreshLibrary(); }).then(function () { showStatus('Готово. Проверяем синхронизацию…'); sync(); periodicSyncTimer = window.setInterval(function () { if (!document.hidden) { sync(); } }, 900000); }).catch(function (error) { showStatus(error.message, true); });
}());
