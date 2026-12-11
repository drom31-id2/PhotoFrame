'use strict';
(() => {
 const $=id=>document.getElementById(id), board=$('board'), viewport=$('viewport'), status=$('status');
 const cards=new Map(), selected=new Set(), seen=new Set(), history=[];
 let saved={positions:{},hidden:{},zoom:1}, storageKey=null, skipped=0;
 let writable=false, lastAction=null, albumRows=[], albumEpoch=0;
 const httpsMode=location.protocol==='https:'&&window.isSecureContext===true;
 const hideButton=document.createElement('button'), resetButton=document.createElement('button'), sortUndo=document.createElement('button'), createButton=document.createElement('button');
 sortUndo.textContent='Отменить сортировку'; createButton.textContent='Создать альбом';
 hideButton.textContent='Убрать со стола'; resetButton.textContent='Начать заново';
 $('clear').before(hideButton); $('undo').after(sortUndo,resetButton); $('albums').before(createButton);
 const mode=document.createElement('p'); $('albums').before(mode);
 function persist(){if(!storageKey)return;try{localStorage.setItem(storageKey,JSON.stringify(saved));}catch(e){message('Локальное сохранение недоступно.');}}
 function readSaved(key){try{const v=JSON.parse(localStorage.getItem(key)||'null');if(v&&v.positions&&v.hidden)return {positions:v.positions,hidden:v.hidden,zoom:Number.isFinite(v.zoom)?Math.min(1.5,Math.max(.8,v.zoom)):1};}catch(e){}return {positions:{},hidden:{},zoom:1};}
 function remember(c){saved.positions[c.uid]={x:c.x,y:c.y,hash:c.hash};}
 function validPosition(p,hash){return p&&p.hash===hash&&Number.isFinite(p.x)&&Number.isFinite(p.y)&&p.x>=0&&p.y>=0&&p.x<=20000&&p.y<=20000;}
 function freePosition(){const cols=Math.max(1,Math.floor(viewport.clientWidth/zoom/158));for(let i=0;i<10000;i++){const x=8+(i%cols)*158,y=8+Math.floor(i/cols)*140;if(![...cards.values()].some(c=>Math.abs(c.x-x)<150&&Math.abs(c.y-y)<132))return {x,y};}return {x:8,y:8};}
 let token='', identity=null, cursor=null, complete=false, busy=false, total=0, zoom=1, z=0, drag=null, lastTap=null;
 const message=text=>{status.textContent=text;};
 const controls=()=>{ $('refresh').disabled=busy||!!drag||!identity; $('more').disabled=busy||!!drag||!identity||complete||cards.size>=48; $('clear').disabled=busy||!!drag||!selected.size; $('view').disabled=busy||!!drag||!selected.size||selected.size>2; $('undo').disabled=!history.length||!!drag||busy; hideButton.disabled=busy||!!drag||!selected.size;resetButton.disabled=busy||!!drag||!identity; $('more').textContent=complete?'Все загружены':'Ещё · '+Math.max(0,total-seen.size); sortUndo.disabled=busy||!!drag||!writable||!lastAction; createButton.disabled=busy||!!drag||!writable||!identity; for(const button of $('albums').querySelectorAll('button'))button.disabled=busy||!writable||!identity||!selected.size; };
 async function request(path,body){const headers=token?{Authorization:'Bearer '+token}:{};const options={headers,cache:'no-store',credentials:'same-origin',redirect:'error'};if(body!==undefined){headers['Content-Type']='application/json';options.method='POST';options.body=JSON.stringify(body);}const response=await fetch(path,options);if(!response.ok){const error=Error('Сервер: HTTP '+response.status);error.status=response.status;throw error;}return response;}
 async function json(path,body){return (await request(path,body)).json();}
 function release(){for(const c of cards.values())URL.revokeObjectURL(c.url);cards.clear();selected.clear();seen.clear();history.length=0;board.replaceChildren();identity=null;cursor=null;complete=false;total=0;z=0;storageKey=null;saved={positions:{},hidden:{},zoom:1};skipped=0;lastTap=null;writable=false;lastAction=null;albumRows=[];albumEpoch++;$('albums').replaceChildren();mode.textContent='Только чтение';}
 function place(c){Object.assign(c.el.style,{left:c.x*zoom+'px',top:c.y*zoom+'px',width:142*zoom+'px',height:124*zoom+'px'});}
 function bounds(){let right=viewport.clientWidth/zoom,bottom=360;for(const c of cards.values()){right=Math.max(right,c.x+158);bottom=Math.max(bottom,c.y+140);}board.style.width=Math.ceil(right*zoom)+'px';board.style.height=Math.ceil(bottom*zoom)+'px';}
 function paint(){for(const c of cards.values())c.el.setAttribute('aria-pressed',String(selected.has(c.uid)));controls();}
 function toggle(uid){selected.has(uid)?selected.delete(uid):selected.add(uid);paint();}
 function openView(ids){const list=ids.map(id=>cards.get(id)).filter(Boolean).slice(0,2);if(!list.length)return;$('comparison').replaceChildren();for(const c of list){const img=document.createElement('img');img.src=c.url;img.alt=c.name;$('comparison').append(img);} $('viewer-title').textContent=list.length===2?'Сравнение':'Просмотр';$('viewer').showModal();}
 function install(item,url){const uid=item.photo_uid;const el=document.createElement('button');el.type='button';el.className='photo';el.setAttribute('aria-pressed','false');const img=document.createElement('img');img.src=url;img.alt='';img.draggable=false;const caption=document.createElement('span');caption.textContent=item.name||'Фотография';el.append(img,caption);
 const old=saved.positions[uid], pos=validPosition(old,item.sha256)?old:freePosition();const c={uid,url,name:caption.textContent,el,hash:item.sha256,item,x:pos.x,y:pos.y};cards.set(uid,c);board.append(el);place(c);el.style.zIndex=++z;
 el.addEventListener('click',e=>{if(e.detail===0&&!busy&&!drag)toggle(uid);});
 el.addEventListener('pointerdown',e=>{if(busy||drag||e.button!==0)return;el.setPointerCapture(e.pointerId);drag={id:e.pointerId,c,startX:e.clientX,startY:e.clientY,active:false,positions:[]};controls();});
 el.addEventListener('pointermove',e=>{if(!drag||drag.id!==e.pointerId||drag.c!==c)return;const dx=(e.clientX-drag.startX)/zoom,dy=(e.clientY-drag.startY)/zoom;if(!drag.active&&Math.hypot(dx,dy)<8)return;if(!drag.active){if(!selected.has(uid)){selected.clear();selected.add(uid);}drag.positions=[...selected].map(id=>{const p=cards.get(id);p.el.style.zIndex=++z;return {id,x:p.x,y:p.y};});drag.active=true;paint();}const minX=Math.min(...drag.positions.map(p=>p.x)),minY=Math.min(...drag.positions.map(p=>p.y));for(const p of drag.positions){const target=cards.get(p.id);target.x=Math.min(20000,p.x+Math.max(-minX,dx));target.y=Math.min(20000,p.y+Math.max(-minY,dy));place(target);}bounds();});
 const finish=(e,cancel)=>{if(!drag||drag.id!==e.pointerId||drag.c!==c)return;const d=drag;drag=null;if(d.active){const targetAlbum=!cancel&&writable?document.elementFromPoint(e.clientX,e.clientY)?.closest('[data-album-id]'):null;if(cancel||targetAlbum){for(const p of d.positions){const target=cards.get(p.id);Object.assign(target,{x:p.x,y:p.y});place(target);}bounds();if(targetAlbum){const album=albumRows.find(a=>a.album_id===targetAlbum.dataset.albumId);if(album)assign(album);}}else{history.push(d.positions);if(history.length>30)history.shift();for(const p of d.positions)remember(cards.get(p.id));persist();}}else if(!cancel){const now=Date.now();if(lastTap&&lastTap.uid===uid&&now-lastTap.time<350){lastTap=null;openView([uid]);}else{toggle(uid);lastTap={uid,time:now};}}controls();};
 el.addEventListener('pointerup',e=>finish(e,false));el.addEventListener('pointercancel',e=>finish(e,true));el.addEventListener('lostpointercapture',e=>finish(e,true));
 }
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

 let shaChecked=false;
 async function preview(item){if(item.media_kind!=='image')return null;if(item.preview_size==null&&item.preview_sha256==null&&item.preview_url==null)return null;if(!Number.isInteger(item.preview_size)||item.preview_size<4||item.preview_size>12*1024*1024||!(/^[a-f0-9]{64}$/i.test(item.preview_sha256||'')))throw Error('Некорректные метаданные JPEG');if(!shaChecked){verifyShaImplementation();shaChecked=true;}const path='/api/v1/previews/'+encodeURIComponent(item.photo_uid);const response=await request(path);if(!/^image\/jpeg(?:;|$)/i.test(response.headers.get('content-type')||''))throw Error('Некорректный тип preview');const length=response.headers.get('content-length');if(length!==null&&Number(length)!==item.preview_size)throw Error('Размер preview не совпадает');const reader=response.body&&response.body.getReader?response.body.getReader():null;let blob;if(reader){const chunks=[];let size=0;try{for(;;){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>item.preview_size)throw Error('Превышен размер preview');chunks.push(part.value);}}catch(e){await reader.cancel().catch(()=>{});throw e;}blob=new Blob(chunks,{type:'image/jpeg'});}else{blob=await response.blob();}if(blob.size!==item.preview_size)throw Error('Размер preview не совпадает');const buffer=await blob.arrayBuffer(),bytes=new Uint8Array(buffer);if(bytes[0]!==255||bytes[1]!==216)throw Error('Некорректный JPEG');const digest=globalThis.crypto&&crypto.subtle?Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',buffer)),x=>x.toString(16).padStart(2,'0')).join(''):sha256(buffer);if(digest!==item.preview_sha256.toLowerCase())throw Error('SHA-256 preview не совпадает');return URL.createObjectURL(blob);}
 async function load(){if(busy||drag||complete||cards.size>=48)return;busy=true;controls();message('Загрузка фотографий…');const staged=[];let pageSkipped=0;try{const params=new URLSearchParams({page_size:String(Math.min(24,48-cards.size))});if(identity){for(const [k,v] of Object.entries(identity))params.set(k,String(v));}if(cursor)params.set('cursor',cursor);const data=await json('/api/v1/snapshot?'+params);const nextIdentity={library_id:data.library_id,generation:data.generation,revision:data.revision};if(typeof data.library_id!=='string'||typeof data.generation!=='string'||!Number.isSafeInteger(data.revision)||!Number.isSafeInteger(data.total)||!Array.isArray(data.items)||typeof data.complete!=='boolean')throw Error('Некорректный снимок каталога');if(identity&&(Object.keys(identity).some(k=>identity[k]!==nextIdentity[k])||total!==data.total))throw Error('Каталог изменился. Обновите стол.');if(!data.complete&&(typeof data.next_cursor!=='string'||!data.next_cursor||data.next_cursor===cursor||!data.items.length))throw Error('Некорректный курсор');if(!identity){storageKey='pfs-desk-v1:'+JSON.stringify([data.library_id,data.generation]);saved=readSaved(storageKey);zoom=saved.zoom;$('zoom').value=zoom*100;}const pageSeen=new Set();for(const item of data.items){if(typeof item.photo_uid!=='string'||!(/^[a-f0-9]{64}$/i.test(item.sha256||''))||seen.has(item.photo_uid)||pageSeen.has(item.photo_uid))throw Error('Повтор записи каталога');pageSeen.add(item.photo_uid);if(item.deleted||saved.hidden[item.photo_uid]===item.sha256){pageSkipped++;continue;}const installed=cards.get(item.photo_uid);if(installed){if(installed.hash!==item.sha256)throw Error('Версия снимка изменилась. Обновите стол.');continue;}const url=await preview(item);if(url)staged.push({item,url});else pageSkipped++;}if(staged.length+cards.size>48)throw Error('Сервер превысил размер страницы');const finalParams=new URLSearchParams({...nextIdentity,page_size:'1'});const final=await json('/api/v1/snapshot?'+finalParams);if(Object.keys(nextIdentity).some(k=>final[k]!==nextIdentity[k])||final.total!==data.total)throw Error('Каталог изменился во время загрузки');for(const entry of staged){install(entry.item,entry.url);remember(cards.get(entry.item.photo_uid));}persist();for(const id of pageSeen)seen.add(id);skipped+=pageSkipped;identity=nextIdentity;cursor=data.next_cursor;complete=data.complete;total=data.total;bounds();message('На столе: '+cards.size+' · просмотрено записей: '+seen.size+' из '+total+' · пропущено: '+skipped+(writable?'. Тестовая сортировка.':'. Только чтение.'));}catch(e){for(const entry of staged)if(!cards.has(entry.item.photo_uid))URL.revokeObjectURL(entry.url);if(e.status===409||/Каталог изменился|Версия снимка изменилась/.test(e.message||'')){writable=false;lastAction=null;mode.textContent='Запись приостановлена · обновите стол';}message(String(e.message||e));}finally{busy=false;controls();}}
 async function refill(){for(let i=0;i<4&&cards.size<48&&!complete;i++){const previous=cursor;await load();if(!complete&&previous===cursor)break;}}
 async function albums(){
  const epoch=++albumEpoch;
  const capability=await json('/api/v1/desk/capabilities').catch(()=>null);
  if(epoch!==albumEpoch)return;
  writable=capability?.album_write===true&&((capability.transport==='loopback'&&location.origin==='http://127.0.0.1:'+location.port)||(capability.transport==='https-gateway'&&httpsMode));
  mode.textContent=writable?(httpsMode?'Защищённый тестовый режим · только альбомы':'Тестовая сортировка · только альбомы'):'Только чтение · сортировка недоступна';
  try{
   const data=await json('/api/v1/albums');
   if(epoch!==albumEpoch)return;
   if(!Array.isArray(data))throw Error('Некорректный список альбомов');
   albumRows=data.filter(a=>typeof a.album_id==='string'&&typeof a.name==='string');
   $('albums').replaceChildren();
   for(const a of albumRows){
    const el=document.createElement(writable&&a.kind==='manual'?'button':'div');
    el.className='album';el.textContent=a.name+' · '+a.photo_count;
    if(el.tagName==='BUTTON'){el.type='button';el.dataset.albumId=a.album_id;el.onclick=()=>assign(a);}
    $('albums').append(el);
   }
   if(!albumRows.length)$('albums').textContent='Альбомов пока нет.';
  }catch(e){if(epoch===albumEpoch){albumRows=[];$('albums').textContent='Альбомы недоступны: '+e.message;}}
  controls();
 }
 function sameIds(actual,expected){return Array.isArray(actual)&&actual.length===expected.length&&new Set(actual).size===actual.length&&expected.every(id=>actual.includes(id));}
 function updateRevision(revision){
  if(!Number.isSafeInteger(revision)||revision<identity.revision||revision>identity.revision+1)throw Error('Некорректная ревизия ответа');
  identity={...identity,revision};cursor=null;complete=false;seen.clear();skipped=0;lastTap=null;
 }
 function hideConfirmed(items){
  for(const item of items){const c=cards.get(item.uid);if(!c||c.hash!==item.sha256)continue;remember(c);saved.hidden[c.uid]=c.hash;URL.revokeObjectURL(c.url);c.el.remove();cards.delete(c.uid);}
  selected.clear();history.length=0;persist();bounds();paint();
 }
 async function recoverWrite(error){
  lastAction=null;
  message(error.status===409?'Каталог или альбом изменён. Обновите стол; повторной записи не было.':'Результат операции не подтверждён. Проверьте альбом и обновите стол; повторной записи не будет.');
  await albums();writable=false;mode.textContent='Запись приостановлена · обновите стол';controls();
 }
 async function assign(album){
  if(busy||drag||!writable||!identity||album.kind!=='manual'||!selected.size)return;
  const items=[...selected].map(id=>{const c=cards.get(id);return {uid:id,sha256:c.hash};});
  const restoredItems=items.map(i=>cards.get(i.uid).item), originalNeighbors=new Set([...cards.keys()].filter(id=>!selected.has(id)));
  if(!window.confirm('Добавить '+items.length+' снимк. в альбом «'+album.name+'»? Оригиналы не перемещаются.'))return;
  busy=true;controls();
  let ok=false;
  try{
   const before=identity.revision, ids=items.map(i=>i.uid);
   const result=await json('/api/v1/desk/album-batch',{...identity,album_id:album.album_id,items});
   if(result.album_id!==album.album_id||!sameIds(result.confirmed,ids)||!Array.isArray(result.added)||new Set(result.added).size!==result.added.length||!result.added.every(id=>ids.includes(id))||
      (result.added.length?typeof result.receipt!=='string'||result.revision!==before+1:result.receipt!==null||result.revision!==before))throw Error('Некорректное подтверждение сервера');
   updateRevision(result.revision);lastAction={album:album.album_id,receipt:result.receipt,items,restoredItems,originalNeighbors,added:result.added,revision:result.revision};
   hideConfirmed(items);await albums();ok=true;
   message('Добавлено: '+result.added.length+' · уже в альбоме: '+(items.length-result.added.length)+'. Снимки убраны со стола.');
  }catch(e){await recoverWrite(e);}finally{busy=false;controls();}
  if(ok&&cards.size<48&&!complete)await refill();
 }
 async function undoSort(){
  if(busy||drag||!writable||!lastAction||!identity)return;
  const action=lastAction;
  if(action.revision!==identity.revision){lastAction=null;controls();message('Отмена устарела. Обновите стол.');return;}
  busy=true;controls();let ok=false;
  try{
   if(action.receipt){
    const result=await json('/api/v1/desk/album-undo',{...identity,receipt:action.receipt});
    if(result.album_id!==action.album||!sameIds(result.removed,action.added)||result.revision!==identity.revision+1)throw Error('Некорректное подтверждение отмены');
    updateRevision(result.revision);
   }else{const current=await json('/api/v1/snapshot?'+new URLSearchParams({...identity,page_size:'1'}));if(Object.keys(identity).some(k=>current[k]!==identity[k]))throw Error('Каталог изменился');updateRevision(identity.revision);}
   for(const item of action.items)if(saved.hidden[item.uid]===item.sha256)delete saved.hidden[item.uid];
   lastAction=null;persist();
   // The server has already committed. Restore cards from the verified versions,
   // without moving the original neighboring cards, even if the queue filled up.
   const staged=[];
   try{
    for(const item of action.restoredItems)if(!cards.has(item.photo_uid)){
     const url=await preview(item);if(url)staged.push({item,url});
    }
    const current=await json('/api/v1/snapshot?'+new URLSearchParams({...identity,page_size:'1'}));
    if(Object.keys(identity).some(k=>current[k]!==identity[k]))throw Error('Каталог изменился');
    const overflow=Math.max(0,cards.size+staged.length-48);
    const expendable=[...cards.values()].filter(c=>!action.originalNeighbors.has(c.uid));
    if(expendable.length<overflow)throw Error('Нет места для возврата карточек');
    for(const c of expendable.slice(0,overflow)){remember(c);selected.delete(c.uid);URL.revokeObjectURL(c.url);c.el.remove();cards.delete(c.uid);}
    for(const entry of staged){install(entry.item,entry.url);remember(cards.get(entry.item.photo_uid));}
    history.length=0;persist();bounds();paint();
   }catch(e){
    for(const entry of staged)if(!cards.has(entry.item.photo_uid))URL.revokeObjectURL(entry.url);
    await albums();writable=false;mode.textContent='Запись приостановлена · обновите стол';
    message('Сервер подтвердил отмену, но карточки не удалось восстановить. Обновите стол.');return;
   }
   await albums();ok=true;message('Сортировка отменена. Ранее существовавшие связи не изменены.');
  }catch(e){await recoverWrite(e);}finally{busy=false;controls();}
  if(ok&&cards.size<48&&!complete)await refill();
 }
 sortUndo.onclick=undoSort;
 createButton.onclick=async()=>{
  if(busy||drag||!writable||!identity)return;
  const name=window.prompt('Название нового альбома');if(!name||!name.trim())return;
  busy=true;controls();let ok=false;
  try{const result=await json('/api/v1/desk/album-create',{...identity,name:name.trim()});
   if(typeof result.album_id!=='string'||result.revision!==identity.revision+1)throw Error('Некорректное подтверждение');
   updateRevision(result.revision);lastAction=null;await albums();ok=true;message('Альбом создан.');
  }catch(e){await recoverWrite(e);}finally{busy=false;controls();}
  if(ok&&cards.size<48&&!complete)await refill();
 };
 if(httpsMode){
  const frame=document.querySelector('header a[href="/ipad/"]');if(frame)frame.hidden=true;
  const label=document.querySelector('label[for="token"]');if(label)label.textContent='Токен доступа к фотостолу';
  const hint=$('connect').querySelector('p');if(hint)hint.textContent='Защищённое HTTPS-подключение. Используйте только проверенный сертификат. Токен остаётся в памяти вкладки.';
 }
 // Reconcile album revisions without repositioning neighboring cards.
 // Only a successful explicit connection can resume writes after a failure.
 async function pollAlbums(){
  if(!identity||!writable||busy||drag||document.visibilityState==='hidden')return;
  busy=true;controls();let changed=false;
  try{
   const current=await json('/api/v1/snapshot?page_size=1');
   if(current.library_id!==identity.library_id||current.generation!==identity.generation||
      !Number.isSafeInteger(current.revision)||current.revision<identity.revision||current.total!==total){
    throw Error('Медиатека изменилась. Обновите стол.');
   }
   if(current.revision!==identity.revision){
    lastAction=null;identity={...identity,revision:current.revision};cursor=null;complete=false;seen.clear();skipped=0;changed=true;
   }
   await albums();
   if(!writable)lastAction=null;
   if(changed)message('Альбомы обновлены. Раскладка сохранена.');
  }catch(e){
   writable=false;lastAction=null;mode.textContent='Запись приостановлена · обновите стол';
   message('Связь или каталог изменились. Обновите стол перед продолжением.');
  }finally{busy=false;controls();}
  if(changed&&writable&&cards.size<48&&!complete)await refill();
 }
 if(httpsMode)window.setInterval(pollAlbums,15000);
 $('connect').addEventListener('submit',async e=>{e.preventDefault();if(busy||drag)return;token=$('token').value.trim();$('token').value='';release();await load();if(identity)await albums();});
 $('refresh').onclick=async()=>{if(busy||drag)return;release();await load();if(identity)await albums();};$('more').onclick=load;$('clear').onclick=()=>{if(busy||drag)return;selected.clear();paint();};$('view').onclick=()=>openView([...selected]);$('close-view').onclick=()=>$('viewer').close();$('undo').onclick=()=>{if(drag||busy)return;for(const p of history.pop()||[]){const c=cards.get(p.id);if(c){Object.assign(c,{x:p.x,y:p.y});place(c);remember(c);}}persist();bounds();controls();};$('zoom').oninput=e=>{if(drag||busy){e.target.value=zoom*100;return;}zoom=Number(e.target.value)/100;saved.zoom=zoom;persist();for(const c of cards.values())place(c);bounds();};hideButton.onclick=()=>{if(busy||drag)return;for(const id of selected){const c=cards.get(id);if(!c)continue;saved.hidden[id]=c.hash;delete saved.positions[id];URL.revokeObjectURL(c.url);c.el.remove();cards.delete(id);}selected.clear();history.length=0;persist();bounds();controls();message('Снимки скрыты только на этом устройстве. Альбомы и файлы не изменены.');if(cards.size<48&&!complete)load();};resetButton.onclick=async()=>{if(busy||drag||!window.confirm('Вернуть все локально скрытые снимки и сбросить раскладку?'))return;try{if(storageKey)localStorage.removeItem(storageKey);}catch(e){message('Не удалось очистить локальные настройки.');return;}release();await load();if(identity)await albums();};window.addEventListener('resize',bounds);controls();
})();