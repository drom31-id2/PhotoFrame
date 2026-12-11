/* Native UI derived from 93e034f22abe3fdc96f6b7d070821f3c465e91de. No demo adapter. */
if ((window.__TAURI__ && /^http:\/\/127\.0\.0\.1:\d+$/.test(window.__PFS_API_BASE__||'')) || (!window.__TAURI__ && location.protocol==='http:' && location.hostname==='127.0.0.1')) {
(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const grid=$('#photo-grid'), empty=$('#empty-state'), notice=$('#notice'), search=$('#search-input');
  const configuredBase=typeof window.__PFS_API_BASE__==='string'?window.__PFS_API_BASE__:'';
  const apiBase=configuredBase.replace(/\/+$/,'');
  const state={photos:[],albums:[],albumMembership:new Map(),albumReady:false,albumId:null,view:'all',layout:'grid',query:'',sort:'newest',memoryCaptureDate:'',loading:false,activeIndex:0,exactGroups:[],perceptualGroups:[],memoryGroups:[],memoryPhotoUids:new Set(),virtualAlbums:[],virtualAlbumId:null,virtualPhotoUids:new Set(),organizationRoot:null,organizationPreview:null,organizationMoves:[],preferencesRestored:false,errors:{}};

  // Independent, durable desk progress. Never hide an original from the classic library.
  const pfDeskAllowed=new Set(['all','favorites','album','folders','memories','virtual']),pfDeskQueueKey='photoframe.desk.queue.v1';
  let pfDeskMode=false,pfDeskQueue=new Map();
  const pfPhysicalEnabled=window.__PFS_DESK_TEST__===true && !!window.__TAURI__;
  const pfPhysicalSorted=new Map(),pfPhysicalSortedKey='photoframe.physical-sorted.v1';
  if(pfPhysicalEnabled)try{const rows=JSON.parse(localStorage.getItem(pfPhysicalSortedKey)||'[]');if(Array.isArray(rows))for(const row of rows.slice(0,10000)){if(!Array.isArray(row)||row.length!==3||!row.every(v=>typeof v==='string')||row[0].length>2048||row[1].length>128||row[2].length>512)continue;const [scope,uid,to]=row;if(!pfPhysicalSorted.has(scope))pfPhysicalSorted.set(scope,new Map());pfPhysicalSorted.get(scope).set(uid,to);}}catch(_){}
  function pfSavePhysicalSorted(){if(!pfPhysicalEnabled)return true;try{const rows=[];for(const [scope,items] of pfPhysicalSorted)for(const [uid,to] of items)rows.push([scope,uid,to]);localStorage.setItem(pfPhysicalSortedKey,JSON.stringify(rows.slice(-10000)));return true;}catch(_){return false;}}
  const pfPhysicalPath=p=>p?[folderOf(p),name(p)].filter(Boolean).join('/'):'';
  window.pfDeskPhysicalEnabled=pfPhysicalEnabled;
  const pfDeskBatches=new Map(),pfDeskBatchStorage='photoframe.desk.batches.v1';
  try{const rows=JSON.parse(localStorage.getItem(pfDeskBatchStorage)||'[]');if(Array.isArray(rows))for(const row of rows){if(Array.isArray(row)&&typeof row[0]==='string'&&Array.isArray(row[1]))pfDeskBatches.set(row[0],[...new Set(row[1].filter(x=>typeof x==='string'))]);}}catch(_){}
  function pfDeskBatchKey(){return JSON.stringify([pfDeskScope(),state.query.trim().toLocaleLowerCase('ru'),state.mediaFilter,state.sort]);}
  function pfDeskSaveBatches(){try{localStorage.setItem(pfDeskBatchStorage,JSON.stringify([...pfDeskBatches].slice(-30)));}catch(_){}}
  function pfDeskSelectBatch(ids,eligible,add,loading,limit){
    const available=new Set(eligible),kept=[...new Set(ids)].filter(uid=>available.has(uid));
    if(!loading&&(add||!kept.length)){const seen=new Set(kept);for(const uid of eligible.filter(uid=>!seen.has(uid)).slice(0,limit))kept.push(uid);}
    return {ids:kept,remaining:eligible.length-kept.length};
  }
  function pfDeskBatch(photos,add=false){
    const key=pfDeskBatchKey(),byId=new Map(photos.map(p=>[String(p.photo_uid),p])),before=pfDeskBatches.get(key)||[];
    const batch=pfDeskSelectBatch(before,[...byId.keys()],add,state.loading,PAGE_SIZE);
    if(!state.loading&&JSON.stringify(before)!==JSON.stringify(batch.ids)){pfDeskBatches.set(key,batch.ids);pfDeskSaveBatches();}
    return {photos:batch.ids.map(uid=>byId.get(uid)),remaining:batch.remaining,key};
  }
  function pfDeskReconcile(markup,key){
    const template=document.createElement('template');template.innerHTML=markup;
    if(grid.dataset.pfDeskRenderedKey!==key){grid.replaceChildren();grid.dataset.pfDeskRenderedKey=key;}
    const current=new Map([...grid.children].filter(c=>c.classList.contains('photo-card')).map(c=>[c.dataset.photoUid,c]));
    const next=[...template.content.children],keep=new Set(next.map(c=>c.dataset.photoUid));
    for(const [uid,node] of current)if(!keep.has(uid))node.remove();
    for(const fresh of next){const old=current.get(fresh.dataset.photoUid),signature=fresh.innerHTML+'|'+fresh.dataset.ratio;
      if(old&&old.pfDeskMarkup===signature){old.dataset.index=fresh.dataset.index;continue;}
      fresh.pfDeskMarkup=signature;
      if(old){fresh.style.cssText=old.style.cssText;old.replaceWith(fresh);}else grid.append(fresh);
    }
  }
  window.pfDeskMore=()=>{if(!pfDeskMode||!pfDeskAllowed.has(state.view)||state.loading)return;pfDeskBatch(pfDeskFilter(visiblePhotos()),true);render();};
  try{const rows=JSON.parse(localStorage.getItem(pfDeskQueueKey)||'[]');if(Array.isArray(rows))for(const row of rows){if(Array.isArray(row)&&row.length===3&&row.every(x=>typeof x==='string')){const [scope,uid,id]=row;if(!pfDeskQueue.has(scope))pfDeskQueue.set(scope,new Map());pfDeskQueue.get(scope).set(uid,id);}}}catch(_){}
  function pfDeskScope(){return JSON.stringify([state.view,state.view==='album'?state.albumId:state.view==='folders'?[state.source,state.folder]:state.view==='virtual'?state.virtualAlbumId:state.view==='memories'?[state.memoryCaptureDate,$('#memory-date').value]:null]);}
  function pfDeskSorted(scope,uid){uid=String(uid);const physical=pfPhysicalSorted.get(scope)?.get(uid);if(physical&&pfPhysicalPath(pfPhotoIndex.get(uid))===physical)return true;const id=pfDeskQueue.get(scope)?.get(uid);return id!==undefined&&state.albumMembership.get(id)?.has(uid)===true;}
  function pfDeskSave(){try{const rows=[];for(const [scope,items] of pfDeskQueue)for(const [uid,id] of items)rows.push([scope,uid,id]);localStorage.setItem(pfDeskQueueKey,JSON.stringify(rows));return true;}catch(_){return false;}}
  function pfDeskFilter(photos){if(!pfDeskMode||!pfDeskAllowed.has(state.view))return photos;const scope=pfDeskScope();return photos.filter(p=>!pfDeskSorted(scope,p.photo_uid));}
  window.pfDeskSetMode=on=>{pfDeskMode=!!on;state.page=0;render();};
  window.pfDeskRefresh=()=>render();
  window.pfDeskSort=async(scope,id,uid)=>{
    uid=String(uid);id=String(id);const origin=JSON.parse(scope);
    if(origin[0]==='album'&&String(origin[1])===id)return null;
    if(!state.albums.some(a=>String(albumId(a))===id))throw Error('Альбом не найден');
    if(pfDeskSorted(scope,uid))return null;
    const added=await window.pfDeskAlbum(id,uid,true);
    if(!state.albumMembership.get(id)?.has(uid))throw Error('Связь с альбомом не подтверждена');
    if(!pfDeskQueue.has(scope))pfDeskQueue.set(scope,new Map());
    pfDeskQueue.get(scope).set(uid,id);return {uid,id,scope,added,saved:pfDeskSave()};
  };
  let pfPhysicalFolders=[];
  window.pfDeskPhysicalFolders=()=>pfPhysicalFolders.slice();
  async function pfRefreshPhysicalFolders(){
    if(!pfPhysicalEnabled)return;
    try{const folders=await invoke('catalog_desk_folders');if(!Array.isArray(folders))throw Error('Некорректный список папок');pfPhysicalFolders=folders.filter(x=>typeof x==='string');}
    catch(e){pfPhysicalFolders=[];setError('Папки недоступны: '+(e.message||e));}
    window.dispatchEvent(new Event('pf-physical-folders'));
  }
  window.pfDeskCreatePhysicalFolder=async()=>{
    const dialog=document.createElement('dialog');dialog.className='pf-physical-dialog';
    dialog.innerHTML='<form><h2>Новая папка</h2><label>Родительская папка<select data-parent></select></label><label>Название<input data-name required maxlength="120" autocomplete="off"></label><p data-feedback role="status"></p><div class="pf-physical-buttons"><button type="button" data-cancel>Отмена</button><button type="submit">Создать</button></div></form>';
    document.body.append(dialog);const form=dialog.querySelector('form'),parent=form.querySelector('[data-parent]'),label=form.querySelector('[data-name]'),feedback=form.querySelector('[data-feedback]'),submit=form.querySelector('[type=submit]'),cancel=form.querySelector('[data-cancel]');
    for(const folder of pfPhysicalFolders){const option=document.createElement('option');option.value=folder;option.textContent=folder||'Корень';parent.append(option);}
    let done=false,busy=false;
    cancel.onclick=()=>{if(!busy)dialog.close();};dialog.addEventListener('cancel',e=>{if(busy)e.preventDefault();});
    form.onsubmit=async e=>{e.preventDefault();if(busy)return;
      if(!label.value.trim()||/[\\/]/.test(label.value)){feedback.textContent='Укажите имя одной папки, без разделителей.';return;}
      busy=true;submit.disabled=cancel.disabled=parent.disabled=label.disabled=true;
      try{await invoke('catalog_desk_create_folder',{relative:[parent.value,label.value.trim()].filter(Boolean).join('/')});done=true;dialog.close();}
      catch(error){feedback.textContent=String(error.message||error);}
      finally{busy=false;submit.disabled=cancel.disabled=parent.disabled=label.disabled=false;}
    };
    const closed=new Promise(resolve=>dialog.addEventListener('close',resolve,{once:true}));dialog.showModal();label.focus();await closed;dialog.remove();if(done)await pfRefreshPhysicalFolders();return done;
  };
  window.pfDeskHistory=async()=>{
    const dialog=document.createElement('dialog');dialog.className='pf-physical-dialog pf-batch-dialog';
    dialog.innerHTML='<h2>История файловых операций</h2><p>Журнал подтверждённых действий и восстановления.</p><div data-session class="pf-history-session"></div><div class="pf-history-rows" data-history role="status">Загрузка…</div><p data-feedback role="status"></p><div class="pf-physical-buttons"><button type="button" data-undo disabled>Отменить последний файл</button><button type="button" data-backup>Копия каталога</button><button type="button" data-restore>Восстановить отдельно</button><button type="button" data-activate>Активировать копию</button><button type="button" data-close>Закрыть</button></div>';
    document.body.append(dialog);const history=dialog.querySelector('[data-history]'),feedback=dialog.querySelector('[data-feedback]'),backup=dialog.querySelector('[data-backup]'),close=dialog.querySelector('[data-close]'),undoButton=dialog.querySelector('[data-undo]'),restore=dialog.querySelector('[data-restore]'),activateButton=dialog.querySelector('[data-activate]');let busy=false,last=null,backupId='';
    close.onclick=()=>{if(!busy)dialog.close();};dialog.addEventListener('cancel',e=>{if(busy)e.preventDefault();});
    backup.onclick=async()=>{if(busy)return;busy=true;backup.disabled=close.disabled=true;feedback.textContent='Создание копии…';
      try{const path=await invoke('catalog_desk_backup');backupId=(path.match(/catalog-backup-([a-f0-9-]{36})$/i)||[])[1]||'';feedback.textContent='Копия SQLite проверена: '+path+' · оригиналы не входят в копию.';}
      catch(e){feedback.textContent='Ошибка: '+(e.message||e);}
      finally{busy=false;backup.disabled=close.disabled=false;}
    };
    const restoreCatalog=async activate=>{
      if(busy)return;
      const id=window.prompt('UUID резервной копии из папки catalog-backup-…',backupId);
      if(id===null)return;
      if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id.trim())){feedback.textContent='Укажите UUID копии.';return;}
      if(!window.confirm(activate?'Заменить только тестовый каталог проверенной копией? Текущие правки каталога будут отменены, но сохранится страховочная копия. Фотографии не изменятся.':'Создать отдельный восстановленный каталог? Рабочая база и фотографии не изменятся. Пути и содержимое снимков будут проверены.'))return;
      busy=true;activateButton.disabled=restore.disabled=backup.disabled=close.disabled=undoButton.disabled=true;
      feedback.textContent='Проверка и восстановление копии…';
      try{const result=await invoke('catalog_desk_restore_copy',{backupId:id.trim(),activate});const check=result.file_check;if(result.active_catalog_changed){feedback.textContent='Тестовый каталог активирован · ревизия '+result.revision+'. Страховочная копия: '+result.safety_backup;await loadPhotos();await refresh();}else feedback.textContent='Отдельный каталог восстановлен: '+result.path+' · ревизия '+result.revision+'. Рабочая база не изменена. '+(check?.all_matched?'Все снимки совпали ('+check.matched+').': 'Несовпадения: '+(check?.issues||[]).map(issue=>issue.path+' — '+issue.reason).join('; '));}
      catch(e){feedback.textContent='Ошибка: '+(e.message||e);}
      finally{busy=false;activateButton.disabled=restore.disabled=backup.disabled=close.disabled=false;undoButton.disabled=!last;}
    };
    restore.onclick=()=>restoreCatalog(false);
    activateButton.onclick=()=>restoreCatalog(true);
    const closed=new Promise(resolve=>dialog.addEventListener('close',resolve,{once:true}));dialog.showModal();
    const refresh=async()=>{
      try{const data=await invoke('catalog_desk_history');const rows=data.entries;last=data.last||null;undoButton.disabled=!last;
        const session=dialog.querySelector('[data-session]');session.replaceChildren();if(data.session){const title=document.createElement('small');title.textContent='Для повторного открытия этой тестовой сессии используйте:';const code=document.createElement('code');code.textContent='--catalog-desk-resume '+data.session;session.append(title,code);}
        history.replaceChildren();if(!rows.length)history.textContent='Файловых операций пока нет.';
        for(const entry of rows){const row=document.createElement('div');row.className='pf-history-row';const path=document.createElement('span');path.textContent=entry.from+' → '+entry.to;const detail=document.createElement('small');detail.textContent=(entry.sequence?'№ '+entry.sequence+' · ':'')+(entry.undo_of?'Отмена · ':'')+(({completed:'Завершено',recovered:'Восстановлено',pending:'Не завершено'})[entry.state]||entry.state);row.append(path,detail);history.append(row);}
      }catch(e){last=null;undoButton.disabled=true;history.textContent='Не удалось прочитать журнал: '+(e.message||e);}
    };
    undoButton.onclick=async()=>{
      if(busy||!last||!window.confirm('Вернуть последний файл: '+last.to+' → '+last.from+'?'))return;
      busy=true;backup.disabled=close.disabled=undoButton.disabled=true;
      try{const id=last.id,uid=last.uid,from=last.from;await invoke('catalog_desk_undo',{journalId:id});
        for(const sorted of pfPhysicalSorted.values())sorted.delete(uid);pfSavePhysicalSorted();
        window.dispatchEvent(new CustomEvent('pf-physical-undo',{detail:{id}}));
        const refreshed=await loadPhotos();feedback.textContent=refreshed&&pfPhysicalPath(pfPhotoIndex.get(uid))===from?'Файл возвращён.':'Отмена подтверждена, но требуется обновление каталога.';
      }catch(e){feedback.textContent='Ошибка: '+(e.message||e);}
      finally{await refresh();busy=false;backup.disabled=close.disabled=false;}
    };
    await refresh();await closed;dialog.remove();
  };
  window.pfDeskPhysicalMove=async(scope,uids,folder)=>{
    if(!pfPhysicalEnabled||state.loading||!state.albumReady)throw Error('Дождитесь загрузки тестового каталога.');
    const photos=uids.map(uid=>pfPhotoIndex.get(String(uid)));
    if(!photos.length||photos.some(p=>!p))throw Error('Фотография не найдена.');
    const dialog=document.createElement('dialog');dialog.className='pf-physical-dialog pf-batch-dialog';
    dialog.innerHTML='<form><h2>Переместить файлы</h2><p>Тестовый режим · только синтетические снимки</p><label>Шаблон имени <input data-pattern placeholder="{name}" value="{name}" autocomplete="off"></label><small>{name} — исходное имя без расширения, {n} — номер 001, {date} — дата только из EXIF или ручная</small><button type="button" data-template>Применить шаблон</button><div data-rows class="pf-batch-rows"></div><p data-feedback role="status"></p><div class="pf-physical-buttons"><button type="button" data-cancel>Отмена</button><button type="submit">Проверить</button></div></form>';
    document.body.append(dialog);
    const form=dialog.querySelector('form'),submit=form.querySelector('[type=submit]'),feedback=form.querySelector('[data-feedback]'),cancel=form.querySelector('[data-cancel]'),pattern=form.querySelector('[data-pattern]'),template=form.querySelector('[data-template]');
    let result=null,checked=null,working=false;
    const invalidate=()=>{checked=null;submit.textContent='Проверить';feedback.textContent='';};
    const inputs=photos.map(p=>{
      const row=document.createElement('div');row.className='pf-batch-row';
      const original=document.createElement('code');original.textContent=pfPhysicalPath(p);
      const input=document.createElement('input');input.required=true;input.maxLength=512;input.setAttribute('aria-label','Новый путь для '+name(p));input.autocomplete='off';input.value=[folder,name(p)].filter(Boolean).join('/');
      input.oninput=invalidate;row.append(original,input);form.querySelector('[data-rows]').append(row);return input;
    });
    pattern.oninput=invalidate;
    template.onclick=()=>{
      const proposed=[];
      try{for(let i=0;i<photos.length;i++){
        const p=photos[i],original=name(p),dot=original.lastIndexOf('.'),stem=dot>0?original.slice(0,dot):original,ext=dot>0?original.slice(dot):'';
        const date=['exif','manual'].includes(p.capture_date_source)?String(p.capture_date||'').slice(0,10):'';
        if(pattern.value.includes('{date}')&&!/^\d{4}-\d{2}-\d{2}$/.test(date))throw Error('У снимка '+original+' нет подтверждённой даты.');
        const replacement=pattern.value.replace(/\{(name|n|date)\}/g,(_,key)=>({name:stem,n:String(i+1).padStart(3,'0'),date})[key]);
        if(!replacement.trim()||/[{}\\/]/.test(replacement))throw Error('Некорректный шаблон имени.');
        proposed.push([folder,replacement+ext].filter(Boolean).join('/'));
      }}catch(e){feedback.textContent=e.message;return;}
      inputs.forEach((input,i)=>input.value=proposed[i]);invalidate();
    };
    cancel.onclick=()=>{if(!working)dialog.close();};dialog.addEventListener('cancel',e=>{if(working)e.preventDefault();});
    form.onsubmit=async e=>{
      e.preventDefault();if(working)return;
      working=true;for(const el of [...inputs,pattern,template,submit,cancel])el.disabled=true;
      const requests=photos.map((p,i)=>({sourceId:String(p.source_id||'default'),uid:String(p.photo_uid),from:pfPhysicalPath(p),to:inputs[i].value.trim().replace(/\\/g,'/')}));
      const signature=JSON.stringify(requests);
      try{
        if(!checked||checked.signature!==signature){
          const revision=await invoke('catalog_desk_preview',{requests});
          checked={signature,revision};feedback.textContent='Проверено: '+requests.length+' · файлы будут перемещены, не скопированы. При сбое группа остановится; завершённые операции сохранятся в журнале.';submit.textContent='Переместить';
        }else{
          const outcome=await invoke('catalog_desk_move',{requests,revision:checked.revision,confirmed:true});
          if(!outcome||!Array.isArray(outcome.completed))throw Error('Не удалось прочитать результат. Обновите каталог.');
          if(!pfPhysicalSorted.has(scope))pfPhysicalSorted.set(scope,new Map());
          const items=outcome.completed.map(item=>({...item,physical:true,scope}));
          for(const item of items)pfPhysicalSorted.get(scope).set(item.uid,item.to);pfSavePhysicalSorted();
          result={items,error:outcome.error};dialog.close();
        }
      }catch(e){feedback.textContent=String(e.message||e);checked=null;submit.textContent='Проверить';}
      finally{working=false;for(const el of [...inputs,pattern,template,submit,cancel])el.disabled=false;}
    };
    const closed=new Promise(resolve=>dialog.addEventListener('close',resolve,{once:true}));
    dialog.showModal();inputs[0].focus();await closed;dialog.remove();
    if(result){const refreshed=await loadPhotos();for(const item of result.items)item.refreshOk=refreshed&&pfPhysicalPath(pfPhotoIndex.get(item.uid))===item.to;
      if(result.error)setError(result.error);
      else if(result.items.some(item=>!item.refreshOk))setError('Перемещение подтверждено, но каталог требует проверки.');
    }
    return result;
  };
  window.pfDeskUndo=async(item,deferRefresh=false)=>{
    if(item.physical){
      if(!pfPhysicalEnabled)throw Error('Файловая отмена недоступна.');
      await invoke('catalog_desk_undo',{journalId:item.id});
      for(const sorted of pfPhysicalSorted.values())sorted.delete(item.uid);pfSavePhysicalSorted();
      if(!deferRefresh){item.refreshOk=await loadPhotos()&&pfPhysicalPath(pfPhotoIndex.get(item.uid))===item.from;if(!item.refreshOk)setError('Отмена подтверждена, но каталог требует обновления.');}
      if(item.scope===pfDeskScope()){const key=pfDeskBatchKey(),ids=pfDeskBatches.get(key)||[];if(!ids.includes(item.uid)){pfDeskBatches.set(key,[...ids,item.uid]);pfDeskSaveBatches();}}
      return true;
    }
    if(pfDeskQueue.get(item.scope)?.get(item.uid)!==item.id)return false;
    if(item.added)await window.pfDeskAlbum(item.id,item.uid,false);
    pfDeskQueue.get(item.scope).delete(item.uid);pfDeskSave();
    if(item.scope===pfDeskScope()){const key=pfDeskBatchKey(),ids=pfDeskBatches.get(key)||[];if(!ids.includes(item.uid)){pfDeskBatches.set(key,[...ids,item.uid]);pfDeskSaveBatches();}}
    return true;
  };
  window.pfDeskVerifyUndo=async(items)=>{const refreshed=await loadPhotos();for(const item of items)item.refreshOk=refreshed&&pfPhysicalPath(pfPhotoIndex.get(item.uid))===item.from;if(items.some(item=>!item.refreshOk))setError('Отмена подтверждена, но каталог требует обновления.');};
  window.pfDeskReset=()=>{const scope=pfDeskScope();pfPhysicalSorted.delete(scope);const physicalSaved=pfSavePhysicalSorted();pfDeskQueue.delete(scope);for(const key of pfDeskBatches.keys())if(JSON.parse(key)[0]===scope)pfDeskBatches.delete(key);pfDeskSaveBatches();const saved=pfDeskSave();state.page=0;render();return saved&&physicalSaved;};
  window.pfDeskHasSorted=()=>{const scope=pfDeskScope();return [...(pfDeskQueue.get(scope)?.keys()||[]),...(pfPhysicalSorted.get(scope)?.keys()||[])].some(uid=>pfDeskSorted(scope,uid));};
  let debounce,persistTimer;
  const PAGE_SIZE=48;
  const PREFERENCES_KEY='photoframe.preferences.v1';
  const allowedViews=new Set(['all','favorites','timeline','folders','exact','perceptual','memories','virtual','organization','album']);
  const safeDate=value=>{if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return '';const parsed=new Date(`${value}T00:00:00Z`);return !Number.isNaN(parsed.valueOf())&&parsed.toISOString().slice(0,10)===value?value:'';};
  function loadPreferences(){
    try{
      const value=JSON.parse(localStorage.getItem(PREFERENCES_KEY)||'null');
      if(!value||value.version!==1||typeof value!=='object')return null;
      return {
        view:allowedViews.has(value.view)?value.view:'all',
        albumId:typeof value.albumId==='string'&&value.albumId.length<=64?value.albumId:null,
        virtualAlbumId:typeof value.virtualAlbumId==='string'&&value.virtualAlbumId.length<=64?value.virtualAlbumId:null,
        layout:value.layout==='list'?'list':'grid',
        query:typeof value.query==='string'?value.query.slice(0,200):'',
        sort:['newest','oldest','name'].includes(value.sort)?value.sort:'newest',
        mediaFilter:['image','video'].includes(value.mediaFilter)?value.mediaFilter:'',
        dateFilter:['exif','manual','unknown'].includes(value.dateFilter)?value.dateFilter:'',
        source:typeof value.source==='string'&&value.source.length<=128?value.source:null,
        folder:typeof value.folder==='string'&&value.folder.length<=512&&!value.folder.split('/').some(part=>!part||part==='.'||part==='..'||/[\\\\\\x00-\\x1f]/.test(part))?value.folder:'',
        page:Number.isSafeInteger(value.page)&&value.page>=0&&value.page<100000?value.page:0,
        memoryDate:safeDate(value.memoryDate),
        memoryCaptureDate:safeDate(value.memoryCaptureDate)
      };
    }catch(_){return null;}
  }
  const savedPreferences=loadPreferences();
  function savePreferences(){
    if(!state.preferencesRestored)return;
    try{localStorage.setItem(PREFERENCES_KEY,JSON.stringify({version:1,view:state.view,albumId:state.albumId,virtualAlbumId:state.virtualAlbumId,layout:state.layout,query:state.query.slice(0,200),sort:state.sort,mediaFilter:state.mediaFilter,dateFilter:state.dateFilter,source:state.source,folder:state.folder,page:state.page,memoryDate:$('#memory-date').value||'',memoryCaptureDate:state.memoryCaptureDate||''}));}catch(_){}
  }
  function restorePreferences(){
    if(state.preferencesRestored)return;
    state.preferencesRestored=true;
    if(savedPreferences){
      state.view=savedPreferences.view;
      state.albumId=savedPreferences.albumId;
      state.virtualAlbumId=savedPreferences.virtualAlbumId;
      state.layout=savedPreferences.layout;state.query=savedPreferences.query;
      state.sort=savedPreferences.sort;state.mediaFilter=savedPreferences.mediaFilter;
      state.dateFilter=savedPreferences.dateFilter;state.source=savedPreferences.source;
      state.folder=savedPreferences.folder;state.page=savedPreferences.page;state.memoryCaptureDate=savedPreferences.memoryCaptureDate;
      if(savedPreferences.memoryDate)$('#memory-date').value=savedPreferences.memoryDate;
    }
    if(state.view==='album'&&!state.albums.some(album=>String(albumId(album))===String(state.albumId))){state.view='all';state.albumId=null;}
    if(state.view==='virtual'&&!state.virtualAlbumId)state.view='all';
    if(state.view==='folders'&&state.source!==null&&!state.folderRoots.has(state.source)){state.source=null;state.folder='';}
    search.value=state.query;$('#sort-select').value=state.sort;$('#media-filter').value=state.mediaFilter;$('#date-filter').value=state.dateFilter;
    document.querySelectorAll('.view-button').forEach(button=>button.classList.toggle('active',button.dataset.layout===state.layout));
    const restoredPage=savedPreferences?.page||0;setView(state.view);state.page=restoredPage;render();savePreferences();
  }
  Object.assign(state,{page:0,mediaFilter:'',dateFilter:'',source:null,folder:'',results:[],folderTargets:[],folderRoots:new Map()});
  const esc=(v)=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const api=(path)=>`${apiBase}${path}`;
  const pfDemoOrganization=false;
  const invoke=async(command,args)=>{
    if(['apply_organization','rollback_organization'].includes(command))throw new Error('Файловая запись отложена до проверки согласованности каталога.');
    const t=window.__TAURI__;
    if(t?.core?.invoke)return t.core.invoke(command,args);
    if(t?.tauri?.invoke)return t.tauri.invoke(command,args);
    throw new Error('Эта функция доступна только в настольном приложении.');
  };
  const name=(p)=>p.name||'Фотография';
  const previewSrc=(p)=>{if(!p.preview_url)return '';try{return new URL(p.preview_url,apiBase||window.location.href).href;}catch(_){return p.preview_url;}};
  let pfPhotoIndex=new Map();
  window.pfDeskPhoto=uid=>{const p=pfPhotoIndex.get(String(uid));return p?{...p,preview_url:previewSrc(p)}:null;};
  window.pfDeskAlbumPhotos=id=>[...(state.albumMembership.get(String(id))||[])].map(window.pfDeskPhoto).filter(p=>p&&p.preview_url);
  const dateValue=(p)=>String(p.capture_date||'');
  const confirmedDate=p=>['exif','manual'].includes(p.capture_date_source)?safeDate(dateValue(p).slice(0,10)):'';
  const dateSourceLabel=p=>({manual:'Указана вручную',exif:'EXIF',file_mtime:'По дате файла (не дата съёмки)'})[p.capture_date_source]||'Не подтверждена';
  const shortDate=(p)=>dateValue(p).slice(0,10);
  const dateLabel=(p)=>{const raw=shortDate(p);if(!raw)return '';const d=new Date(raw+'T00:00:00Z');return Number.isNaN(d.valueOf())?raw:d.toLocaleDateString('ru-RU',{day:'numeric',month:'long',year:'numeric',timeZone:'UTC'});};
  const folderOf=(p)=>typeof p.folder==='string'?p.folder:'';
  const sourceOf=(p)=>typeof p.source_id==='string'?p.source_id:'default';
  const sourceNames=new Map();
  const collator=new Intl.Collator('ru',{numeric:true,sensitivity:'base'});
  const mediaKind=(p)=>p.media_kind==='video'?'video':String(p.media_kind||'').indexOf('image')===0?'image':'';
  function buildFolders(){
    const roots=new Map();
    const node=()=>({count:0,children:new Map(),photos:[]});
    state.photos.forEach(p=>{
      const source=sourceOf(p);if(!roots.has(source))roots.set(source,node());
      let current=roots.get(source);current.count++;
      folderOf(p).split('/').filter(Boolean).forEach(part=>{
        if(!current.children.has(part))current.children.set(part,node());
        current=current.children.get(part);current.count++;
      });
      current.photos.push(p);
    });
    state.folderRoots=roots;
    if(state.source!==null&&!roots.has(state.source)){state.source=null;state.folder='';}
    while(state.folder&&!folderNode())state.folder=state.folder.split('/').slice(0,-1).join('/');
  }
  function folderNode(){
    let node=state.folderRoots.get(state.source);
    for(const part of state.folder.split('/').filter(Boolean)){if(!node)return null;node=node.children.get(part);}
    return node;
  }
  function visiblePhotos(){
    let list=state.photos;const view=state.view;
    if(view==='folders')list=folderNode()?.photos||[];
    else if(view==='favorites')list=list.filter(p=>p.favorite===true);
    else if(view==='album')list=list.filter(p=>state.albumMembership.get(state.albumId)?.has(p.photo_uid));
    else if(view==='memories'||view==='virtual')list=list.filter(p=>(view==='memories'?state.memoryPhotoUids:state.virtualPhotoUids).has(p.photo_uid));
    else if(view==='exact'||view==='perceptual'){
      const ids=new Set((view==='exact'?state.exactGroups:state.perceptualGroups).flatMap(g=>g.photo_uids));
      list=list.filter(p=>ids.has(p.photo_uid));
    }
    const q=state.query.trim().toLocaleLowerCase('ru');
    const sort=view==='timeline'&&state.sort==='name'?'newest':state.sort;
    return list.filter(p=>(!q||`${folderOf(p)}/${name(p)} ${(p.user_metadata?.tags||[]).join(' ')} ${p.user_metadata?.note||''}`.toLocaleLowerCase('ru').includes(q))&&(!state.mediaFilter||mediaKind(p)===state.mediaFilter)&&(view!=='timeline'||!state.dateFilter||(state.dateFilter==='unknown'?!confirmedDate(p):p.capture_date_source===state.dateFilter))).sort((a,b)=>{
      const da=view==='timeline'?confirmedDate(a):dateValue(a),db=view==='timeline'?confirmedDate(b):dateValue(b);
      const byDate=!da&&db?1:da&&!db?-1:sort==='oldest'?da.localeCompare(db):db.localeCompare(da);
      return (sort==='name'?0:byDate)||collator.compare(name(a),name(b))||String(a.photo_uid).localeCompare(String(b.photo_uid));
    });
  }
  function renderFolders(){
    const panel=$('#folder-panel');panel.hidden=state.view!=='folders'||state.loading;if(panel.hidden)return;
    const targets=[];const folderIcon='<svg xmlns="http://www.w3.org/2000/svg" class="pfs-icon" viewBox="0 0 300 300" width="18" height="18" fill="currentColor" aria-hidden="true" focusable="false"><path transform="translate(0 300) scale(1 -1)" d="M10 227 9 244Q9 259 20.0 270.0Q31 281 47 281H116Q131 281 142 270L158 255Q169 244 184 244H259Q275 244 286.5 231.5Q298 219 296 203L284 72Q283 57 272.5 47.5Q262 38 247 38H53Q38 38 27.5 47.5Q17 57 16 72L4 203Q2 216 10 227ZM41 225Q33 225 27.5 219.0Q22 213 22 205L34 73Q35 66 40.5 61.0Q46 56 53 56H247Q254 56 259.5 61.0Q265 66 266 73L278 205Q278 213 272.5 219.0Q267 225 259 225ZM129 257Q124 263 116 263H47Q39 263 33.5 257.5Q28 252 28 244V242Q34 244 41 244H142Z"/></svg>';
    const entry=(source,folder,label,count,selected=false)=>{
      if(selected)return `<span aria-current="location">${esc(label)}</span>`;
      const i=targets.push({source,folder})-1;
      return `<button type="button" data-folder-target="${i}" class="${count==null?'folder-crumb':'folder-entry'}">${count==null?'':(()=>{const p=state.photos.find(p=>String(p.source_id||'default')===source&&(!folder||String(p.relative_path||p.path||'').replace(/\\/g,'/').startsWith(folder+'/')));const src=p&&previewSrc(p);return `<span class="collection-cover">${src?`<img src="${esc(src)}" alt="">`:folderIcon}</span>`;})()}<span>${esc(label)}</span>${count==null?'':`<small>${count} фото</small>`}</button>`;
    };
    const labelOf=id=>sourceNames.get(id)||(id==='default'?'Фотоархив':`Источник ${id.slice(0,8)}`);
    const crumbs=[entry(null,'','Источники',null,state.source===null)];
    let childNodes;
    if(state.source===null)childNodes=Array.from(state.folderRoots,([source,node])=>({source,folder:'',label:labelOf(source),count:node.count}));
    else{
      const parts=state.folder.split('/').filter(Boolean);
      crumbs.push(entry(state.source,'',labelOf(state.source),null,!parts.length));
      parts.forEach((part,i)=>crumbs.push(entry(state.source,parts.slice(0,i+1).join('/'),part,null,i===parts.length-1)));
      childNodes=Array.from(folderNode()?.children||[],([label,node])=>({source:state.source,folder:state.folder?`${state.folder}/${label}`:label,label,count:node.count}));
    }
    $('#folder-crumbs').innerHTML=crumbs.join('<span aria-hidden="true">/</span>');
    $('#folder-list').innerHTML=childNodes.sort((a,b)=>collator.compare(a.label,b.label)).map(({source,folder,label,count})=>entry(source,folder,label,count)).join('');
    state.folderTargets=targets;
  }
  function setLoading(on){state.loading=on;$('#progress-wrap').hidden=!on;if(on){$('#progress-label').textContent='Чтение каталога';$('#progress-value').textContent='Идёт запрос';$('#progress-detail').textContent='Ожидание первой страницы локального API';$('#progress-bar').classList.add('indeterminate');$('#progress-bar').style.width='36%';}else $('#progress-bar').classList.remove('indeterminate');}
  function updateScanProgress(pageCount,itemCount){$('#progress-label').textContent='Чтение каталога';$('#progress-value').textContent=`Страница ${pageCount}`;$('#progress-detail').textContent=`Получено ${itemCount.toLocaleString('ru-RU')} записей · объём каталога заранее неизвестен`;$('#progress-bar').classList.add('indeterminate');}
  function setError(message){$('#notice-text').textContent=message;notice.hidden=false;}
  function render(){grid.dataset.deskScope=pfDeskScope();
    const orgMode=state.view==='organization',timeline=state.view==='timeline';
    const allVisible=orgMode?[]:visiblePhotos(),unsorted=pfDeskFilter(allVisible),deskActive=pfDeskMode&&pfDeskAllowed.has(state.view),batch=deskActive?pfDeskBatch(unsorted):null,photos=batch?batch.photos:unsorted;
    state.results=photos;const deskComplete=deskActive&&!unsorted.length&&allVisible.length>0;
    grid.dataset.deskRemaining=String(batch?.remaining||0);const more=document.getElementById('pf-desk-more');if(more){more.hidden=!deskActive;more.disabled=!batch?.remaining||state.loading;more.querySelector('span').textContent='Ещё · '+(batch?.remaining||0);more.setAttribute('aria-label','Добавить фотографии на стол, осталось '+(batch?.remaining||0));}
    const pages=deskActive?1:Math.max(1,Math.ceil(photos.length/PAGE_SIZE));state.page=deskActive?0:Math.min(state.page,pages-1);
    const start=state.page*PAGE_SIZE;
    const folderHub=state.view==='folders'&&state.source===null&&state.folderRoots.size>0;
    grid.classList.toggle('list-view',state.layout==='list');
    $('#result-count').textContent=state.loading?'Загрузка…':`${folderHub?state.photos.length:unsorted.length} ${plural(folderHub?state.photos.length:unsorted.length,'фотография','фотографии','фотографий')}`;
    $('#all-count').textContent=state.photos.length||'0';
    $('#photo-section-heading').hidden=orgMode||folderHub;
    $('#toolbar').hidden=orgMode||folderHub;
    $('#timeline-filter').hidden=!timeline;
    const sort=$('#sort-select');sort.querySelector('[value="name"]').disabled=timeline;sort.value=timeline&&state.sort==='name'?'newest':state.sort;
    $('#pagination').hidden=orgMode||pages===1;
    $('#page-range').textContent=`${start+1}–${Math.min(start+PAGE_SIZE,photos.length)} из ${photos.length}`;
    $('#page-prev').disabled=state.page===0;$('#page-next').disabled=state.page===pages-1;
    renderFolders();
    let previous=null;
    const cardMarkup=photos.slice(start,deskActive?photos.length:start+PAGE_SIZE).map((p,offset)=>{
      const src=previewSrc(p),fav=p.favorite===true,date=dateLabel(p),day=timeline?confirmedDate(p):shortDate(p);
      const heading=timeline&&day!==previous?`<h3 class="date-group">${esc(day?date:'Дата съёмки неизвестна')}${offset===0&&start&&confirmedDate(photos[start-1])===day?' · продолжение':''}</h3>`:'';previous=day;
      const media=mediaKind(p)==='video'?'Видео':'Фото';
      return `${heading}<article class="photo-card" data-index="${start+offset}" data-photo-uid="${esc(String(p.photo_uid))}" data-ratio="${Number(p.exif?.width)/Number(p.exif?.height)||0}"><button type="button" class="photo-open" data-open-photo aria-label="Открыть: ${esc(name(p))}">${src?`<span class="photo-thumb"><img src="${esc(src)}" alt="" loading="lazy" decoding="async"><span class="image-error" hidden>Миниатюра недоступна</span></span>`:`<span class="photo-placeholder">${media}: нет миниатюры</span>`}<span class="photo-meta"><span class="photo-name" title="${esc(name(p))}">${esc(name(p))}</span><span class="photo-date">${esc(timeline?dateSourceLabel(p):(!confirmedDate(p)&&date?'По дате файла · '+date:date))}</span></span></button><button type="button" class="favorite-button ${fav?'favorited':''}" data-favorite aria-pressed="${fav}" aria-label="${fav?'Убрать из избранного':'В избранное'}"><svg xmlns="http://www.w3.org/2000/svg" class="pfs-icon" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M20.8 8.6c0 4-8.8 9.4-8.8 9.4S3.2 12.6 3.2 8.6A4.5 4.5 0 0 1 12 7a4.5 4.5 0 0 1 8.8 1.6Z"/></svg></button></article>`;
    }).join('');
    if(deskActive)pfDeskReconcile(cardMarkup,batch.key);else{delete grid.dataset.pfDeskRenderedKey;grid.innerHTML=cardMarkup;}
    if(state.view==='exact'||state.view==='perceptual'){
      const groups=state.view==='exact'?state.exactGroups:state.perceptualGroups;
      const cards=Array.from(grid.querySelectorAll('.photo-card'));
      const fragment=document.createDocumentFragment();
      groups.forEach((group,i)=>{
        const matches=cards.filter(card=>group.photo_uids.includes(String(photos[Number(card.dataset.index)]?.photo_uid)));
        if(!matches.length)return;
        const section=document.createElement('section');section.className='comparison-group';
        const heading=document.createElement('h3');heading.textContent=`Группа ${i+1} · ${group.photo_uids.length} кадров`;section.append(heading);
        const body=document.createElement('div');body.className='comparison-grid';
        matches.forEach(card=>{const photo=photos[Number(card.dataset.index)];const copy=card.cloneNode(true);const details=document.createElement('span');details.className='comparison-details';details.textContent=[photo.folder,photo.size?`${(photo.size/1048576).toFixed(1)} МБ`:null].filter(Boolean).join(' · ');copy.querySelector('.photo-meta').append(details);body.append(copy);});
        section.append(body);
        if(!configuredBase&&!window.__TAURI__&&group.demo_description){
          const note=document.createElement('p');note.className='pf-duplicate-note';note.textContent=group.demo_description+' · Демонстрационные данные. Файлы не удаляются.';heading.after(note);
          const kind=state.view,ids=group.photo_uids.map(String);
          const shown=Array.from(body.querySelectorAll('.photo-card'));
          const complete=shown.length===ids.length;
          const all=ids.map(uid=>state.photos.find(p=>String(p.photo_uid)===uid)).filter(Boolean);
          const attributes=[['Разрешение',p=>p.exif?.width&&p.exif?.height?p.exif.width+' × '+p.exif.height:'—'],['Размер',p=>p.size?formatBytes(p.size):'—'],['Дата',p=>dateLabel(p)||'—'],['Папка',p=>p.folder||'—']];
          const choices=[];
          shown.forEach(card=>{
            const photo=photos[Number(card.dataset.index)],uid=String(photo.photo_uid);
            const details=card.querySelector('.comparison-details');details.replaceChildren();
            for(const [label,value] of attributes){
              const line=document.createElement('span');line.className='pf-duplicate-meta';
              if(new Set(all.map(value)).size>1)line.classList.add('different');
              const key=document.createElement('span');key.textContent=label;
              const val=document.createElement('strong');val.textContent=value(photo);line.append(key,val);details.append(line);
            }
            const control=document.createElement('button');control.type='button';control.className='pf-duplicate-choice';control.disabled=!complete;card.append(control);choices.push({card,uid,control});
            control.addEventListener('click',e=>{e.stopPropagation();if(pfDuplicateReview.change(kind,ids,uid))refreshReview();else status.textContent='Не удалось сохранить решение. Предыдущее решение не изменено.';});
          });
          const footer=document.createElement('div');footer.className='pf-duplicate-footer';
          const status=document.createElement('span');status.setAttribute('role','status');
          const undo=document.createElement('button');undo.type='button';undo.textContent='Отменить решение';
          undo.addEventListener('click',e=>{e.stopPropagation();if(pfDuplicateReview.change(kind,ids,null))refreshReview();else status.textContent='Не удалось отменить решение.';});
          footer.append(status,undo);section.append(footer);
          function refreshReview(){
            const keep=pfDuplicateReview.get(kind,ids);
            for(const {card,uid,control} of choices){
              const kept=keep===uid,marked=!!keep&&!kept;
              card.classList.toggle('pf-duplicate-kept',kept);card.classList.toggle('pf-duplicate-marked',marked);
              control.textContent=kept?'Выбран основной кадр':marked?'Кандидат в дубликаты · выбрать вместо него':'Выбрать основным';
              control.setAttribute('aria-pressed',String(kept));
            }
            undo.hidden=!keep;status.textContent=!complete?'Сбросьте фильтры, чтобы увидеть всю группу и принять решение.':keep?'Решение сохранено · '+(ids.length-1)+' отмечено для проверки. Ничего не удалено.':'Выберите основной кадр. Остальные будут отмечены для проверки.';
          }
          refreshReview();
          if(complete&&all.length===2&&all.every(p=>previewSrc(p))){
            const compare=document.createElement('details');compare.className='pf-duplicate-overlay';
            const summary=document.createElement('summary');summary.textContent='Сравнить наложением';compare.append(summary);
            const stage=document.createElement('div');stage.className='pf-duplicate-stage';
            const left=document.createElement('img'),right=document.createElement('img');left.src=previewSrc(all[0]);right.src=previewSrc(all[1]);left.alt=name(all[0]);right.alt=name(all[1]);right.className='pf-duplicate-overlay-top';stage.append(left,right);
            const label=document.createElement('label');label.textContent='Граница сравнения';const range=document.createElement('input');range.type='range';range.min='0';range.max='100';range.value='50';label.append(range);range.addEventListener('input',()=>stage.style.setProperty('--split',range.value+'%'));compare.append(stage,label);section.insertBefore(compare,footer);
          }
        }
        fragment.append(section);
      });grid.replaceChildren(fragment);
    }
    grid.querySelectorAll('.photo-thumb img').forEach(img=>{
      const fail=()=>{img.hidden=true;if(img.nextElementSibling)img.nextElementSibling.hidden=false;};
      if(!img.dataset.pfErrorBound){img.dataset.pfErrorBound='1';img.addEventListener('error',fail,{once:true});}if(img.complete&&!img.naturalWidth)fail();
    });
    const filtered=!!(state.query.trim()||state.mediaFilter||(timeline&&state.dateFilter));
    const showEmpty=!photos.length&&!state.loading&&!orgMode&&!folderHub;
    empty.hidden=!showEmpty;grid.hidden=!photos.length||orgMode;$('#progress-wrap').hidden=orgMode||!state.loading;
    if(showEmpty){
      const titles={favorites:'В избранном пока пусто',exact:'Точных дубликатов нет',perceptual:'Похожих кадров нет',timeline:'Хронология пуста',folders:state.source===null?'Нет проиндексированных папок':'В этой папке нет файлов',memories:'Фотографии этой даты не загружены',virtual:'В умном альбоме пока нет загруженных фотографий'};
      $('#empty-title').textContent=deskComplete?'Фотостол разобран':filtered?'Ничего не найдено':titles[state.view]||'Здесь появятся ваши фотографии';
      $('#empty-copy').textContent=deskComplete?'Все снимки этой подборки распределены. Они остаются в галерее и альбомах.':state.errors[state.view]||(filtered?'Измените запрос или сбросьте фильтры.':state.view==='folders'&&state.source!==null?'Откройте вложенную папку или вернитесь к источникам.':state.view==='favorites'?'Нажмите на сердце рядом со снимком, чтобы сохранить его здесь.':state.photos.length?'В этом разделе пока нет снимков.':'Фотографии появятся после выбора источника.');
      $('#empty-action').hidden=deskComplete||state.view!=='all'||filtered;
    }
    $('#clear-search').hidden=!state.query;
  }
  function plural(n,a,b,c){const x=n%100,y=n%10;return x>10&&x<20?c:y>1&&y<5?b:y===1?a:c;}
  async function json(path){const response=await fetch(api(path),{cache:'no-store'});if(!response.ok)throw new Error(`HTTP ${response.status}`);return response.json();}
  const sourceNativeIds=new Map();
  const hasNativeInvoke=()=>!!(window.__TAURI__?.core?.invoke||window.__TAURI__?.tauri?.invoke);
  async function loadSourceList(){const list=$('#source-list');try{const data=await json('/api/v1/sources');const roots=Array.isArray(data)?data:(data?.sources||[]);sourceNativeIds.clear();sourceNames.clear();list.innerHTML=roots.map(root=>{const id=root.root_id??root.id;if(id==null)return '';sourceNativeIds.set(String(id),id);const raw=String(root.status??(root.removed?'removed':root.active?'active':'unknown')).toLowerCase();const removed=root.removed===true||raw==='removed';const active=!removed&&(root.active===true||raw==='active'||root.removed===false);const availability=({readable:'Доступен',unavailable:'Недоступен',path_changed:'Путь изменился',inactive:'Неактивен'})[root.availability];const stateLabel=removed?'Удалён':active?(availability||'Доступность не проверена'):String(root.status||'Статус неизвестен');const safeLabel=String(root.label||'Фотоисточник').split(/[\\/]/).pop();const idText=String(id);sourceNames.set(idText,safeLabel);const shortId=idText.length>12?`${idText.slice(0,8)}…`:idText;return `<div class="source-row ${removed?'removed':''}"><span class="source-ident"><span class="source-label">${esc(safeLabel)}</span><span class="source-root-id">ID ${esc(shortId)}</span></span><span class="source-state">${esc(stateLabel)}</span>${active?`<button class="source-remove" type="button" data-remove-source="${esc(id)}" ${hasNativeInvoke()?'':'disabled'} aria-label="Удалить источник ${esc(safeLabel)} (${esc(shortId)})">Удалить</button>`:''}</div>`;}).join('')||'<p class="source-path">Источники не выбраны.</p>';if(state.view==='folders')renderFolders();}catch(error){list.textContent=`Не удалось загрузить источники: ${error.message||error}`;}}
  $('#source-list').addEventListener('click',async event=>{const button=event.target.closest('[data-remove-source]');if(!button||!hasNativeInvoke())return;const id=sourceNativeIds.get(button.dataset.removeSource);if(id==null||!window.confirm(`Удалить источник ${button.dataset.removeSource} из библиотеки?`))return;button.disabled=true;try{await invoke('remove_source',{sourceId:id});$('#source-path').textContent='Источник удалён.';await loadSourceList();await loadPhotos();}catch(error){$('#source-path').textContent=`Не удалось удалить источник: ${error.message||error}`;button.disabled=false;}});
  loadSourceList();
  async function albumRequest(path,options={}){if(options.method&&options.method!=='GET'&&(!state.albumReady||state.loading))throw Error('Сначала завершите загрузку альбомов');const response=await fetch(api(path),{cache:'no-store',...options});if(!response.ok)throw new Error(response.status===404?'Альбом не найден (404).':`Ошибка API: HTTP ${response.status}`);if(response.status===204)return null;const text=await response.text();return text?JSON.parse(text):null;}
  const albumId=(album)=>album.album_id??album.id;
  const albumName=(album)=>album.name||'Без названия';
  function albumPhotoUids(data){const list=Array.isArray(data)?data:(data?.photo_uids||data?.items||[]);return new Set(list.map(item=>typeof item==='string'?item:item?.photo_uid||item?.uid).filter(Boolean));}
  window.pfDeskAlbum = async (id,uid,add) => {const set=state.albumMembership.get(id)||new Set();if(!state.albumReady||state.loading)throw Error('Дождитесь подтверждённой загрузки альбомов');if(set.has(uid)===add)return false;await albumRequest(`/api/v1/albums/${encodeURIComponent(id)}/photos/${encodeURIComponent(uid)}`,{method:add?"PUT":"DELETE"});if(add)set.add(uid);else set.delete(uid);state.albumMembership.set(id,set);renderAlbums();return true;};
  function renderAlbums(){const list=$('#album-list');list.innerHTML=state.albums.length?state.albums.map(album=>{const id=String(albumId(album));const active=state.view==='album'&&state.albumId===id;const count=state.albumMembership.get(id)?.size??0;return `<div class="album-row"><button class="album-open ${active?'active':''}" type="button" data-open-album="${esc(id)}"><span class="album-symbol" aria-hidden="true"><svg xmlns="http://www.w3.org/2000/svg" class="pfs-icon" viewBox="0 0 300 300" width="18" height="18" fill="currentColor" aria-hidden="true" focusable="false"><path transform="translate(0 300) scale(1 -1)" d="M84 131Q96 131 104.5 139.5Q113 148 113.0 159.5Q113 171 104.5 179.5Q96 188 84.5 187.5Q73 187 64.5 179.0Q56 171 56.0 159.5Q56 148 64.5 139.5Q73 131 84 131ZM263 56Q263 41 252.0 30.0Q241 19 225 19H38Q22 19 11.0 30.0Q0 41 0 56V206Q0 222 11.0 233.0Q22 244 37 244Q37 259 48.0 270.0Q59 281 75 281H263Q278 281 289.0 270.0Q300 259 300 244V94Q300 78 289.0 67.0Q278 56 263 56ZM263 263H75Q67 263 61.5 257.5Q56 252 56 244H225Q241 244 252.0 233.0Q263 222 263 206V75Q270 75 275.5 80.5Q281 86 281 94V244Q281 252 275.5 257.5Q270 263 263 263ZM38 225Q30 225 24.5 219.5Q19 214 19 206V56L68 100Q71 103 74.0 103.0Q77 103 80 102L130 68L200 138Q202 140 205.0 140.5Q208 141 210 140L244 103V206Q244 214 238.5 219.5Q233 225 225 225Z"/></svg></span><span class="album-title">${esc(albumName(album))}</span><span class="album-count">${count}</span></button><button class="album-delete" type="button" data-delete-album="${esc(id)}" aria-label="Удалить альбом ${esc(albumName(album))}" title="Удалить альбом"><svg xmlns="http://www.w3.org/2000/svg" class="pfs-icon" viewBox="0 0 300 300" width="18" height="18" fill="currentColor" aria-hidden="true" focusable="false"><path transform="translate(0 300) scale(1 -1)" d="M103 197Q107 197 110.0 194.0Q113 191 113 188V75Q112 71 109.5 68.5Q107 66 103.0 66.0Q99 66 96.5 68.5Q94 71 94 75V188Q94 191 96.5 194.0Q99 197 103 197ZM150 197Q154 197 156.5 194.0Q159 191 159 188V75Q159 71 156.5 68.5Q154 66 150.0 66.0Q146 66 143.5 68.5Q141 71 141 75V188Q141 191 143.5 194.0Q146 197 150 197ZM206 188Q206 191 203.5 194.0Q201 197 197.0 197.0Q193 197 190.0 194.0Q187 191 187 188V75Q188 71 190.5 68.5Q193 66 197.0 66.0Q201 66 203.5 68.5Q206 71 206 75ZM272 244Q272 236 266.5 230.5Q261 225 253 225H244V56Q244 41 233.0 30.0Q222 19 206 19H94Q78 19 67.0 30.0Q56 41 56 56V225H47Q39 225 33.5 230.5Q28 236 28 244V263Q28 270 33.5 275.5Q39 281 47 281H113Q112 289 117.5 294.5Q123 300 131 300H169Q177 300 182.5 294.5Q188 289 188 281H253Q261 281 266.5 275.5Q272 270 272 263ZM77 225 75 224V56Q75 48 80.5 43.0Q86 38 94 38H206Q214 38 219.5 43.0Q225 48 225 56V224L223 225ZM47 244V263H253V244Z"/></svg></button></div>`;}).join(''):'<p class="album-empty">Альбомов пока нет</p>';const select=$('#viewer-album-select');const selected=select.value;select.innerHTML='<option value="">Выберите альбом…</option>'+state.albums.map(a=>`<option value="${esc(albumId(a))}">${esc(albumName(a))}</option>`).join('');if(state.albums.some(a=>String(albumId(a))===selected))select.value=selected;select.disabled=!state.albums.length;$('#viewer-album-action').disabled=!state.albums.length;}
  async function loadAlbums(){
    const feedback=$('#album-feedback');state.albumReady=false;feedback.textContent='Загружаем альбомы…';
    try{
      const result=await albumRequest('/api/v1/albums');
      if(!Array.isArray(result))throw Error('Некорректный список альбомов');
      const next=new Map();
      for(const album of result){
        const id=String(albumId(album)),uids=new Set();let complete=false;
        for(let offset=0;offset<=50000;offset+=100){
          const page=await albumRequest('/api/v1/albums/'+encodeURIComponent(id)+'/photos?offset='+offset+'&page_size=100');
          if(!Array.isArray(page)||page.length>100||page.some(uid=>typeof uid!=='string'||!uid||uids.has(uid)))throw Error('Некорректная страница альбома '+albumName(album));
          page.forEach(uid=>uids.add(uid));
          if(page.length<100){complete=true;break;}
        }
        if(!complete||Number(album.photo_count)!==uids.size)throw Error('Состав альбома изменился или превышает лимит: '+albumName(album));
        next.set(id,uids);
      }
      state.albums=result;state.albumMembership=next;state.albumReady=true;
      if(state.view==='album'&&!state.albums.some(a=>String(albumId(a))===state.albumId)){state.view='all';state.albumId=null;}
      feedback.textContent='';renderAlbums();if(state.view==='album')render();
    }catch(error){feedback.textContent='Не удалось обновить альбомы: '+error.message+'; показаны последние полученные данные. Обновите медиатеку.';}
  }
  function groupsFrom(data){return (Array.isArray(data)?data:(data?.groups||[])).filter(g=>Array.isArray(g.photo_uids)&&g.photo_uids.length>1).map(g=>({...g,photo_uids:g.photo_uids}));}
  async function loadAuxiliary(){
    const jobs=[['exact','/api/v1/duplicates/exact',async d=>{state.exactGroups=groupsFrom(d);$('#exact-count').textContent=state.exactGroups.length;}],['perceptual','/api/v1/duplicates/perceptual',async d=>{state.perceptualGroups=groupsFrom(d);$('#perceptual-count').textContent=state.perceptualGroups.length;}]];
    await Promise.all(jobs.map(async([key,path,apply])=>{try{await apply(await json(path));delete state.errors[key];}catch(e){state.errors[key]=`Не удалось загрузить данные: ${e.message||e}`;}}));
  }
  async function loadPhotos(){
    if(state.loading)return false;const id=(state.requestId||0)+1;state.requestId=id;state.albumReady=false;setLoading(true);notice.hidden=true;state.page=0;render();
    try{const items=[],cursors=new Set();let cursor=null,complete=false,identity=null;for(let n=0;n<1000;n++){
      updateScanProgress(n+1,items.length);const q=new URLSearchParams({page_size:'500',include_folder:'true'});if(cursor)q.set('cursor',cursor);if(identity)for(const [k,v] of Object.entries(identity))q.set(k,String(v));const page=await json(`/api/v1/snapshot?${q}`);
      if(!page||!Array.isArray(page.items)||typeof page.library_id!=='string'||typeof page.generation!=='string'||!Number.isSafeInteger(page.revision))throw new Error('Некорректный ответ каталога');const current={library_id:page.library_id,generation:page.generation,revision:page.revision};if(identity&&JSON.stringify(identity)!==JSON.stringify(current))throw Error('Каталог изменился при чтении. Обновите медиатеку.');identity=current;items.push(...page.items);if(items.length>50000)throw new Error('Каталог превышает безопасный лимит');
      if(page.complete===true||(page.complete!==false&&(page.next_cursor===null||page.next_cursor===undefined||page.next_cursor===''))){complete=true;break;}if(typeof page.next_cursor!=='string'||!page.next_cursor||cursors.has(page.next_cursor))throw new Error('Некорректный курсор каталога');cursors.add(page.next_cursor);cursor=page.next_cursor;
    }if(!complete)throw new Error('Чтение каталога не завершено');if(id!==state.requestId)return;state.photos=items.filter(p=>p.deleted!==true);pfPhotoIndex=new Map(state.photos.map(p=>[String(p.photo_uid),p]));buildFolders();render();await Promise.all([loadAuxiliary(),loadAlbums()]);if(id!==state.requestId)return;
      $('#device-status').textContent=state.photos.length?'Подключено':'Архив пуст';$('#connection-dot').classList.add('connected');restorePreferences();setLoading(false);$('#progress-bar').style.width='100%';render();if(state.errors[state.view])setError(state.errors[state.view]);await pfRefreshPhysicalFolders();return true;
    }catch(e){if(id!==state.requestId)return false;setLoading(false);render();setError(`Не удалось загрузить фотографии: ${e.message||e}`);$('#device-status').textContent='Ошибка подключения';$('#connection-dot').classList.remove('connected');return false;}
  }
  const titles={all:'Все фотографии',favorites:'Избранное',timeline:'Хронология',folders:'Папки',exact:'Точные дубликаты',perceptual:'Похожие кадры',memories:'В этот день',virtual:'Умные альбомы',organization:'Организация файлов'};
  function localDateISO(){const now=new Date(),pad=value=>String(value).padStart(2,'0');return `${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())}`;}
  async function loadMemories(){const feedback=$('#memory-feedback'),list=$('#memory-list'),date=$('#memory-date').value||localDateISO(),[year,month,day]=date.split('-');feedback.textContent='Загружаем воспоминания…';list.innerHTML='';state.memoryPhotoUids.clear();try{const qs=new URLSearchParams({month_day:`${month}-${day}`,before_year:year});const rows=await json(`/api/v1/memories?${qs}`);state.memoryGroups=Array.isArray(rows)?rows:[];if(!state.memoryGroups.length){feedback.textContent='В предыдущие годы воспоминаний на эту дату нет.';render();return;}list.innerHTML=state.memoryGroups.map((row,index)=>`<button type="button" class="memory-row" data-memory-index="${index}"><span class="collection-cover">${(()=>{const p=state.photos.find(p=>(row.photo_uids||[]).includes(p.photo_uid)||confirmedDate(p)===String(row.capture_date||`${row.capture_year}-${month}-${day}`).slice(0,10));const src=p&&previewSrc(p);return src?`<img src="${esc(src)}" alt="">`:folderIcon;})()}</span><strong>${esc(row.capture_year)}</strong><span>${esc(row.capture_date||`${row.capture_year}-${month}-${day}`)}</span><span>${Number(row.photo_count)||0} ${plural(Number(row.photo_count)||0,'фото','фото','фото')}</span></button>`).join('');feedback.textContent=`Выберите год, чтобы посмотреть фотографии.`;list.querySelectorAll('[data-memory-index]').forEach(button=>button.addEventListener('click',()=>{const row=state.memoryGroups[Number(button.dataset.memoryIndex)],targetDate=String(row.capture_date||`${row.capture_year}-${month}-${day}`).slice(0,10);const remote=Array.isArray(row.photo_uids)?row.photo_uids:[];state.memoryCaptureDate=targetDate;state.memoryPhotoUids=new Set(remote.length?remote:state.photos.filter(photo=>confirmedDate(photo)===targetDate).map(photo=>photo.photo_uid));feedback.textContent=`${state.memoryPhotoUids.size} снимков доступно в загруженном каталоге${Number(row.photo_count)>state.memoryPhotoUids.size?` из ${row.photo_count} найденных`:''}.`;render();savePreferences();}));const saved=state.memoryGroups.findIndex(row=>String(row.capture_date||`${row.capture_year}-${month}-${day}`).slice(0,10)===state.memoryCaptureDate);if(saved>=0)list.querySelector(`[data-memory-index="${saved}"]`)?.click();else render();}catch(error){feedback.textContent=`Не удалось загрузить воспоминания: ${error.message||error}`;}}
  async function loadVirtualAlbums(){const list=$('#virtual-list'),feedback=$('#virtual-feedback');try{const rows=await json('/api/v1/virtual-albums');state.virtualAlbums=Array.isArray(rows)?rows:[];$('#virtual-count').textContent=String(state.virtualAlbums.length);list.innerHTML=state.virtualAlbums.length?state.virtualAlbums.map((album,index)=>`<button type="button" class="virtual-row ${String(album.album_id)===String(state.virtualAlbumId)?'active':''}" data-virtual-index="${index}"><span class="collection-cover"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="3" y="5" width="18" height="15" rx="2"/><path d="M3 9h18M8 3v4m8-4v4M8 14h8"/></svg></span><span>${esc(album.name)}</span><span>${Number(album.photo_count)||0} фото</span></button>`).join(''):'<p class="feature-empty">Умных альбомов пока нет. Создайте первый альбом по своим условиям.</p>';if(!feedback.textContent.startsWith('Не удалось'))feedback.textContent='';list.querySelectorAll('[data-virtual-index]').forEach(button=>button.addEventListener('click',()=>openVirtualAlbum(state.virtualAlbums[Number(button.dataset.virtualIndex)])));const selected=state.virtualAlbums.find(album=>String(album.album_id)===String(state.virtualAlbumId));if(selected){await openVirtualAlbum(selected);}else if(state.view==='virtual'&&state.virtualAlbumId){state.virtualAlbumId=null;state.virtualPhotoUids.clear();state.view='all';setView('all');}}catch(error){list.innerHTML='';feedback.textContent=`Не удалось загрузить умные альбомы: ${error.message||error}`;}}
  async function openVirtualAlbum(album){state.virtualAlbumId=album.album_id;state.virtualPhotoUids.clear();$('#virtual-feedback').textContent=`Загружаем состав «${album.name}»…`;try{const uids=[],pageSize=500;for(let offset=0;offset<Math.max(1,Number(album.photo_count)||0);offset+=pageSize){const result=await json(`/api/v1/virtual-albums/${encodeURIComponent(album.album_id)}/photos?offset=${offset}&page_size=${pageSize}`);const values=Array.isArray(result)?result:(result?.items||[]);uids.push(...values.filter(value=>typeof value==='string'));if(values.length<pageSize)break;}state.virtualPhotoUids=new Set(uids);$('#virtual-feedback').textContent=`«${album.name}»: ${uids.length} фото. Альбом обновляется автоматически.`;render();savePreferences();}catch(error){$('#virtual-feedback').textContent=`Не удалось прочитать умный альбом: ${error.message||error}`;}}
  $('#memory-date').value=savedPreferences?.memoryDate||localDateISO();$('#memory-date').addEventListener('change',()=>{state.memoryCaptureDate='';savePreferences();});$('#memory-load').addEventListener('click',loadMemories);$('#virtual-form').addEventListener('submit',async event=>{event.preventDefault();const nameValue=$('#virtual-name').value.trim();if(!nameValue)return;const rule={};const year=$('#virtual-year').value,kind=$('#virtual-kind').value,favorite=$('#virtual-favorite').value,dateFrom=$('#virtual-from').value,dateTo=$('#virtual-to').value;if(year)rule.capture_year=Number(year);if(kind)rule.media_kind=kind;if(favorite!=='')rule.favorite=favorite==='true';if(dateFrom)rule.date_from=dateFrom;if(dateTo)rule.date_to=dateTo;const button=event.currentTarget.querySelector('[type="submit"]');button.disabled=true;$('#virtual-feedback').textContent='Создаём подборку…';try{await fetchJsonPost('/api/v1/virtual-albums',{name:nameValue,rule});$('#virtual-name').value='';$('#virtual-feedback').textContent='Умный альбом создан.';await loadVirtualAlbums();}catch(error){$('#virtual-feedback').textContent=`Не удалось создать умный альбом: ${error.message||error}`;}finally{button.disabled=false;}});
  async function fetchJsonPost(path,body){const response=await fetch(api(path),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});if(!response.ok)throw new Error(`HTTP ${response.status}`);return response.status===204?null:response.json();}
  function pfRefreshOrganizationPaths(){if(!pfDemoOrganization)return;const list=$('#pf-organization-paths');list.replaceChildren(...state.photos.map(p=>{const o=document.createElement('option');o.value=p.relative_path;return o;}));}
  function organizationMovesFromForm(){return [...$('#organization-rows').querySelectorAll('.organization-row')].map(row=>({from:row.querySelector('[data-from]').value.trim(),to:row.querySelector('[data-to]').value.trim()}));}
  function organizationSignature(root,moves){return JSON.stringify({root,moves});}
  function renderOrganizationRows(){const host=$('#organization-rows');host.innerHTML=state.organizationMoves.map((move,index)=>`<div class="organization-row"><label>Относительный путь источника <input data-from data-index="${index}" value="${esc(move.from)}" placeholder="События/IMG_0123.jpg" ${pfDemoOrganization?'list="pf-organization-paths"':''} autocomplete="off"></label><label>Относительный путь назначения <input data-to data-index="${index}" value="${esc(move.to)}" placeholder="2025/Июнь/IMG_0123.jpg" autocomplete="off"></label><button type="button" data-remove-move="${index}" aria-label="Удалить строку ${index+1}">Удалить</button></div>`).join('');$('#organization-add-row').disabled=state.organizationMoves.length>=500;}
  function invalidateOrganizationPreview(){state.organizationPreview=null;$('#organization-preview').textContent='Изменения плана требуют новой проверки.';$('#organization-ack').checked=false;$('#organization-ack').disabled=true;$('#organization-apply-button').disabled=true;const moves=organizationMovesFromForm();$('#organization-preview-button').disabled=!state.organizationRoot||!moves.length||moves.some(move=>!move.from||!move.to);}
  function updateOrganizationApplyState(){const moves=organizationMovesFromForm(),preview=state.organizationPreview;const current=preview&&preview.signature===organizationSignature(state.organizationRoot,moves)&&preview.valid===true;$('#organization-ack').disabled=true;$('#organization-apply-button').disabled=true;$('#organization-apply-button').title='Запись файлов будет включена после проверки индекса и отката';}
  async function refreshOrganizationJournals(){const host=$('#organization-journals');host.textContent='Загружаем журналы…';try{const ids=await invoke('list_organization_journals');host.innerHTML=Array.isArray(ids)&&ids.length?ids.map(id=>`<div class="journal-row"><code>${esc(id)}</code><button type="button" data-rollback="${esc(id)}" disabled title="Откат файлов временно отключён">Откатить</button></div>`).join(''):'<p class="feature-empty">Журналов перемещений пока нет.</p>';}catch(error){host.textContent=`Не удалось загрузить журналы: ${error.message||error}`;}}
  $('#organization-rows').innerHTML='';state.organizationMoves=[{from:'',to:''}];renderOrganizationRows();$('#organization-add-row').addEventListener('click',()=>{if(state.organizationMoves.length>=500)return;state.organizationMoves.push({from:'',to:''});renderOrganizationRows();invalidateOrganizationPreview();});$('#organization-rows').addEventListener('input',event=>{const input=event.target.closest('[data-from],[data-to]');if(!input)return;const row=input.closest('.organization-row'),index=Number(input.dataset.index),key=input.hasAttribute('data-from')?'from':'to';state.organizationMoves[index][key]=input.value;invalidateOrganizationPreview();});$('#organization-rows').addEventListener('click',event=>{const button=event.target.closest('[data-remove-move]');if(!button)return;state.organizationMoves.splice(Number(button.dataset.removeMove),1);renderOrganizationRows();invalidateOrganizationPreview();});
  $('#organization-root-button').addEventListener('click',async()=>{const button=$('#organization-root-button');button.disabled=true;try{const root=await invoke('choose_organization_root');if(typeof root!=='string'||!root)throw new Error('Не получен путь выбранной папки.');state.organizationRoot=root;if(pfDemoOrganization)pfRefreshOrganizationPaths();$('#organization-root-label').textContent=root;$('#organization-root-label').title=root;$('#organization-preview').textContent='Папка выбрана. Добавьте относительные пути и проверьте план.';invalidateOrganizationPreview();await refreshOrganizationJournals();}catch(error){if(!String(error.message||error).toLowerCase().includes('cancel'))$('#organization-preview').textContent=`Не удалось выбрать папку: ${error.message||error}`;}finally{button.disabled=false;}});
  $('#organization-preview-button').addEventListener('click',async()=>{const moves=organizationMovesFromForm();if(!state.organizationRoot){$('#organization-preview').textContent='Сначала выберите корневую папку.';return;}if(!moves.length||moves.some(move=>!move.from||!move.to)){$('#organization-preview').textContent='Заполните оба относительных пути во всех строках; пустые строки не будут пропущены.';return;}const button=$('#organization-preview-button'),rootButton=$('#organization-root-button'),previewRoot=state.organizationRoot;invalidateOrganizationPreview();button.disabled=true;rootButton.disabled=true;$('#organization-preview').textContent='Проверяем план без перемещения файлов…';try{const result=await invoke('preview_organization',{moves});state.organizationPreview={...result,signature:organizationSignature(previewRoot,moves)};const preview=$('#organization-preview');if(result?.valid===true){preview.innerHTML=`<p class="organization-valid">Предварительная проверка пройдена · ${Array.isArray(result.moves)?result.moves.length:moves.length} перемещений. Файлы ещё не изменены.</p><ul>${(Array.isArray(result.moves)?result.moves:moves).map(move=>`<li><code>${esc(move.from)}</code><span aria-hidden="true"> → </span><code>${esc(move.to)}</code></li>`).join('')}</ul><p>Проверьте каждый путь, затем отметьте подтверждение ниже.</p>`;}else{const conflicts=Array.isArray(result?.conflicts)?result.conflicts:[];preview.innerHTML=`<p class="organization-invalid">Есть конфликт или недопустимый путь. Исправьте план перед применением.</p><p>${esc(result?.error||'План не прошёл проверку.')}</p>${conflicts.length?`<ul class="organization-conflicts" aria-label="Конфликты плана">${conflicts.map(conflict=>`<li>${esc(conflict)}</li>`).join('')}</ul>`:''}`;state.organizationPreview.valid=false;}updateOrganizationApplyState();}catch(error){$('#organization-preview').textContent=`Проверка не выполнена: ${error.message||error}`;state.organizationPreview=null;updateOrganizationApplyState();}finally{button.disabled=false;rootButton.disabled=false;}});
  $('#organization-ack').addEventListener('change',updateOrganizationApplyState);$('#organization-apply-button').addEventListener('click',async()=>{const moves=organizationMovesFromForm();if(!state.organizationRoot||!state.organizationPreview?.valid||state.organizationPreview.signature!==organizationSignature(state.organizationRoot,moves)||!$('#organization-ack').checked)return;if(!window.confirm(`Применить ${moves.length} перемещений внутри выбранной папки? Существующие файлы не перезаписываются; при ошибке возможен частичный результат, сохранённый в журнале.`))return;const button=$('#organization-apply-button'),rootButton=$('#organization-root-button');button.disabled=true;rootButton.disabled=true;$('#organization-preview').textContent='Выполняем проверенные перемещения…';try{const result=await invoke('apply_organization',{moves,confirmed:true});$('#organization-preview').textContent=`Выполнено перемещений: ${Number(result?.moved_count)||0}. Журнал ${result?.journal_id||'создан'} доступен для отката.`;state.organizationPreview=null;$('#organization-ack').checked=false;if(pfDemoOrganization){await loadPhotos();pfRefreshOrganizationPaths();}await refreshOrganizationJournals();}catch(error){$('#organization-preview').textContent=`Применение завершилось ошибкой: ${error.message||error}. При ошибке ввода-вывода часть файлов могла быть перемещена; проверьте журналы и выполните откат после выбора исходной корневой папки.`;state.organizationPreview=null;$('#organization-ack').checked=false;await refreshOrganizationJournals();}finally{rootButton.disabled=false;updateOrganizationApplyState();}});
  $('#organization-refresh-journals').addEventListener('click',refreshOrganizationJournals);$('#organization-journals').addEventListener('click',async event=>{const button=event.target.closest('[data-rollback]');if(!button||!state.organizationRoot)return;const journalId=button.dataset.rollback;if(!window.confirm(`Откатить журнал ${journalId}? Выбранная корневая папка должна совпадать с папкой операции.`))return;button.disabled=true;try{await invoke('rollback_organization',{journalId});$('#organization-preview').textContent=`Журнал ${journalId} успешно откатан.`;if(pfDemoOrganization){state.organizationPreview=null;updateOrganizationApplyState();await loadPhotos();pfRefreshOrganizationPaths();}await refreshOrganizationJournals();}catch(error){$('#organization-preview').textContent=`Откат не выполнен: ${error.message||error}. Проверьте корневую папку и целостность исходных файлов.`;button.disabled=false;}});
  function setView(view){const activeTool=document.querySelector(`.tools-disclosure [data-view="${view}"]`);if(activeTool)activeTool.closest("details").open=true;state.view=view;state.page=0;document.querySelectorAll('.nav-item').forEach(b=>b.classList.toggle('active',b.dataset.view===view));$('#memories-panel').hidden=view!=='memories';$('#virtual-panel').hidden=view!=='virtual';$('#organization-panel').hidden=view!=='organization';if(view==='organization'){pfRefreshOrganizationPaths();refreshOrganizationJournals();}if(state.errors[view])setError(state.errors[view]);else notice.hidden=true;const album=state.albums.find(a=>String(albumId(a))===state.albumId);const title=view==='album'?(album?albumName(album):'Альбом'):titles[view]||titles.all;$('#page-title').innerHTML=`${esc(title)}<span class="title-period">.</span>`;$('#crumb-current').textContent=title;$('#section-title').textContent=view==='exact'?'Группы совпадений':view==='perceptual'?'Группы похожих фотографий':'';document.body.dataset.libraryView=view;$('#page-subtitle').textContent=view==='timeline'?'Ручные даты и EXIF; снимки без подтверждённой даты показаны отдельно.':view==='folders'?'Откройте источник и нужную папку. Здесь ничего не перемещается.':view==='exact'?'Файлы с полностью одинаковым содержимым.':view==='perceptual'?'Похожие кадры, найденные анализом изображений.':view==='memories'?'Снимки прошлых лет, снятые в этот день.':view==='virtual'?'Подборки, которые обновляются автоматически.':view==='organization'?'Предпросмотр, безопасные перемещения и восстановление по журналу.':'';if(view==='memories')loadMemories();if(view==='virtual')loadVirtualAlbums();render();savePreferences();}
  function exifMarkup(p){const info=p.exif&&typeof p.exif==='object'?p.exif:{};const values=[[confirmedDate(p)?'Дата съёмки':'Дата файла / каталога',p.capture_date],['Источник даты',dateSourceLabel(p)],['Рейтинг',p.user_metadata?.rating?String(p.user_metadata.rating)+' / 5':null],['Теги',p.user_metadata?.tags?.join(', ')],['Заметка',p.user_metadata?.note],['Тип файла',p.media_kind],['Размер',Number.isFinite(Number(p.size))?`${(Number(p.size)/1048576).toFixed(2)} МБ`:null],['Камера',info.make||info.camera_make],['Модель',info.model||info.camera_model],['Объектив',info.lens_model],['Диафрагма',info.aperture],['Выдержка',info.exposure_time],['ISO',info.iso],['Фокусное расстояние',info.focal_length],['Размер изображения',info.width&&info.height?`${info.width} × ${info.height}`:null]];return values.filter(x=>x[1]!=null&&x[1]!=='').map(([k,v])=>`<div class="detail-row"><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')||'<p class="detail-empty">Метаданные EXIF отсутствуют.</p>';}
  window.pfDeskEditMetadata=async uids=>{
    if(!pfPhysicalEnabled||state.loading)throw Error('Дождитесь загрузки тестового каталога.');
    const snapshot=await invoke('catalog_metadata_read',{uids});
    const entries=snapshot.entries;
    if(!Array.isArray(entries)||entries.length!==uids.length||!entries.length)throw Error('Не удалось получить метаданные.');
    const single=entries.length===1,entry=entries[0],value=entry.metadata;
    const dialog=document.createElement('dialog');dialog.className='pf-physical-dialog pf-metadata-dialog';
    dialog.innerHTML='<form><h2>Метаданные</h2><p data-summary></p><label>Дата съёмки<input type="date" data-date></label><small>Пустое поле возвращает автоматическую дату. Оригинал и EXIF не изменяются.</small><div data-single><label>Рейтинг<select data-rating><option value="0">Без рейтинга</option><option value="1">1 ★</option><option value="2">2 ★</option><option value="3">3 ★</option><option value="4">4 ★</option><option value="5">5 ★</option></select></label><label>Цветовая метка<select data-color><option value="">Без метки</option><option value="red">Красная</option><option value="orange">Оранжевая</option><option value="yellow">Жёлтая</option><option value="green">Зелёная</option><option value="blue">Синяя</option><option value="purple">Фиолетовая</option></select></label><label>Теги через запятую<input data-tags maxlength="820"></label><label>Заметка<textarea data-note maxlength="2000" rows="3"></textarea></label><div class="pf-metadata-coordinates"><label>Широта<input type="number" data-lat min="-90" max="90" step="any"></label><label>Долгота<input type="number" data-lon min="-180" max="180" step="any"></label></div></div><p data-feedback role="status"></p><div class="pf-physical-buttons"><button type="button" data-cancel>Отмена</button><button type="submit">Сохранить</button></div></form>';
    document.body.append(dialog);const form=dialog.querySelector('form'),field=k=>form.querySelector('[data-'+k+']'),feedback=field('feedback'),cancel=field('cancel'),submit=form.querySelector('[type=submit]');
    field('summary').textContent=single?(name(pfPhotoIndex.get(entry.uid)||{})+' · исходная дата: '+(entry.original_date||'неизвестна')+' ('+dateSourceLabel({capture_date_source:entry.original_date_source})+')'):'Выбрано '+entries.length+' снимков. Изменится только дата, остальные поля сохранятся.';
    field('single').hidden=!single;
    field('date').value=single?(value.capture_date||''):'';
    if(single){field('rating').value=String(value.rating);field('color').value=value.color||'';field('tags').value=value.tags.join(', ');field('note').value=value.note;field('lat').value=value.latitude??'';field('lon').value=value.longitude??'';}
    let busy=false,saved=false;
    cancel.onclick=()=>{if(!busy)dialog.close();};dialog.addEventListener('cancel',e=>{if(busy)e.preventDefault();});
    form.onsubmit=async e=>{e.preventDefault();if(busy)return;
      const date=field('date').value||null;
      if(date&&!safeDate(date)){feedback.textContent='Введите действительную календарную дату.';return;}
      if(!single&&!date&&!window.confirm('Сбросить ручные даты всех выбранных снимков?'))return;
      const edits=entries.map(row=>({uid:row.uid,sha256:row.sha256,metadata:{...row.metadata,capture_date:date}}));
      if(single){
        const tags=field('tags').value.split(',').map(x=>x.trim()).filter(Boolean),unique=new Map();
        for(const tag of tags)if(!unique.has(tag.toLocaleLowerCase('ru')))unique.set(tag.toLocaleLowerCase('ru'),tag);
        Object.assign(edits[0].metadata,{rating:Number(field('rating').value),color:field('color').value||null,tags:[...unique.values()],note:field('note').value,latitude:field('lat').value===''?null:Number(field('lat').value),longitude:field('lon').value===''?null:Number(field('lon').value)});
      }
      busy=true;const controls=[...form.querySelectorAll('input,select,textarea,button')];controls.forEach(el=>el.disabled=true);
      try{await invoke('catalog_metadata_save',{revision:snapshot.revision,edits});saved=true;dialog.close();}
      catch(error){feedback.textContent=String(error.message||error);}
      finally{busy=false;controls.forEach(el=>el.disabled=false);}
    };
    const closed=new Promise(resolve=>dialog.addEventListener('close',resolve,{once:true}));dialog.showModal();await closed;dialog.remove();
    if(!saved)return false;
    const refreshed=await loadPhotos();
    if(!refreshed){setError('Метаданные сохранены, но каталог не обновлён. Нажмите «Обновить».');return true;}
    if(state.view==='memories')await loadMemories();
    if(state.view==='virtual')await loadVirtualAlbums();
    if($('#viewer').open){viewerPhotos=viewerPhotos.map(p=>pfPhotoIndex.get(String(p.photo_uid))||p);const p=currentViewerPhoto();if(p)openViewer(state.activeIndex);}
    return true;
  };
  let viewerSequence=0,viewerPhotos=[],viewerTrigger=null,pfDirectFrame=false;
  function currentViewerPhoto(){return viewerPhotos[state.activeIndex]||null;}
  function updateViewerAlbumAction(){const p=currentViewerPhoto(),id=$('#viewer-album-select').value,set=state.albumMembership.get(id);const inAlbum=!!(p&&set?.has(p.photo_uid));$('#viewer-album-action').textContent=inAlbum?'Убрать из альбома':'Добавить в альбом';$('#viewer-album-action').disabled=!p||!id;}
  function resetViewerZoom(){const stage=$('#viewer-stage'),zoom=$('#viewer-zoom');stage.classList.remove('zoomed');stage.scrollTop=stage.scrollLeft=0;zoom.setAttribute('aria-pressed','false');zoom.textContent='Масштаб 1:1';}
  function openViewer(index,trigger,collection){
    const dialog=$('#viewer');
    const entering=!dialog.open;const origin=entering&&trigger?.querySelector('img')?.getBoundingClientRect();const direction=entering?0:Math.sign(index-state.activeIndex);if(entering){viewerPhotos=collection||state.results;viewerTrigger=trigger||document.activeElement;}
    if(!viewerPhotos.length)return;
    index=((index%viewerPhotos.length)+viewerPhotos.length)%viewerPhotos.length;
    const oldIndex=state.activeIndex,fromSide=!entering?Array.from($('#cover-flow').children).find(el=>el.dataset.flowUid===String(viewerPhotos[index].photo_uid))?.getBoundingClientRect():null;
    const oldImg=$('#viewer-stage img'),oldRect=oldImg?.getBoundingClientRect();
    const oldSrc=oldImg?.currentSrc||oldImg?.src,oldUid=oldImg?.dataset.photoUid;
    state.activeIndex=index;
    const p=viewerPhotos[index],seq=++viewerSequence,preview=previewSrc(p);
    const stage=$('#viewer-stage'),status=$('#viewer-status'),zoom=$('#viewer-zoom');
    const original=mediaKind(p)==='image'&&/\.(jpe?g|png|gif|webp|bmp|ico|avif)$/i.test(name(p))?api(`/api/v1/assets/${encodeURIComponent(p.photo_uid)}`):'';
    resetViewerZoom();dialog.style.setProperty('--pf-zoom-t','0');dialog.classList.remove('pf-deep-zoom');zoom.hidden=true;$('#vw-range').min=100;$('#vw-range').max=250;$('#vw-range').value=100;$('#vw-percent').textContent='Вписать';
    const pending=new Set([preview,original].filter(Boolean));let imageLoaded=false;
    function settle(src,loaded){pending.delete(src);if(loaded)imageLoaded=true;if(!pending.size&&!imageLoaded){stage.replaceChildren();pfClearBackdrop();status.textContent='Изображение недоступно.';}}
    const install=(src,full)=>{
      const img=new Image();img.alt=name(p);img.id='viewer-image';img.dataset.photoUid=String(p.photo_uid);img.decoding='async';
      img.onload=()=>{
        if(seq!==viewerSequence)return;
        settle(src,true);if(!full&&stage.dataset.mode==='original')return;
        const frame=dialog.classList.contains('pf-frame-mode'),first=stage.dataset.shownSeq!==String(seq);
        stage.replaceChildren(img);stage.dataset.shownSeq=String(seq);stage.dataset.mode=full?'original':'preview';applyWorkspaceZoom();
        pfUpdateBackdrop(img,p);
        if(first&&!reducedMotion()){
          const dest=img.getBoundingClientRect(),start=entering?origin:fromSide;
          if(frame){img.animate([{opacity:.15},{opacity:1}],{duration:480,easing:'ease-in-out'});}
          else if(start?.width&&dest.width&&dest.height){
            const dx=start.left+start.width/2-dest.left-dest.width/2,dy=start.top+start.height/2-dest.top-dest.height/2,sc=Math.min(start.width/dest.width,start.height/dest.height);
            img.animate([{transform:'translate('+dx+'px,'+dy+'px) scale('+sc+')',filter:entering?'none':'blur(8px)',opacity:.75},{transform:'none',filter:'none',opacity:1}],{duration:650,easing:'cubic-bezier(.22,.7,.25,1)'});
          }else if(direction){img.animate([{transform:'translateX('+(direction*32)+'px)',opacity:.65},{transform:'none',opacity:1}],{duration:650,easing:'cubic-bezier(.22,.7,.25,1)'});}
          if(!frame&&!entering&&oldIndex!==index&&oldSrc&&oldRect?.width){
            const side=Array.from($('#cover-flow').children).find(el=>el.dataset.flowUid===oldUid),target=side?.getBoundingClientRect();
            if(target?.width&&target.height){
              const ghost=document.createElement('img');ghost.src=oldSrc;ghost.alt='';ghost.className='pf-flow-ghost';
              Object.assign(ghost.style,{left:oldRect.left+'px',top:oldRect.top+'px',width:oldRect.width+'px',height:oldRect.height+'px'});dialog.append(ghost);
              const dx=target.left+target.width/2-oldRect.left-oldRect.width/2,dy=target.top+target.height/2-oldRect.top-oldRect.height/2,sc=Math.min(target.width/oldRect.width,target.height/oldRect.height);
              const motion=ghost.animate([{transform:'none',opacity:1,filter:'none'},{transform:'translate('+dx+'px,'+dy+'px) scale('+sc+')',opacity:0,filter:'blur(8px)'}],{duration:650,easing:'cubic-bezier(.22,.7,.25,1)'});
              motion.finished.then(()=>ghost.remove(),()=>ghost.remove());
            }
          }
        }
        if(full){status.textContent=`Оригинал · ${img.naturalWidth} × ${img.naturalHeight}`;zoom.hidden=false;}
        else if(!original||stage.dataset.failed==='true')status.textContent='Доступна только миниатюра.';
      };
      img.onerror=()=>{
        if(seq!==viewerSequence)return;
        if(full){stage.dataset.failed='true';status.textContent=stage.dataset.mode==='preview'?'Оригинал недоступен; показана миниатюра.':'Оригинал недоступен.';}
        settle(src,false);
      };
      img.src=src;
    };
    dialog.querySelectorAll('.pf-flow-ghost').forEach(el=>el.remove());if(entering||!preview&&!original){stage.replaceChildren();pfClearBackdrop();}stage.dataset.mode='';stage.dataset.failed='';
    status.textContent=original?'Загрузка оригинала…':preview?'Загрузка миниатюры…':mediaKind(p)==='video'?'Воспроизведение видео здесь недоступно.':'Для этого формата нет доступного изображения.';
    if(preview)install(preview,original===preview);
    if(original&&original!==preview)install(original,true);else if(original===preview&&original){stage.dataset.mode="";}
    $('#viewer-caption').textContent=`${name(p)}${dateLabel(p)?` · ${dateLabel(p)}`:''}`;
    $('#viewer-details').innerHTML=`<dl>${exifMarkup(p)}</dl>`;
    if(pfPhysicalEnabled){const edit=document.createElement('button');edit.type='button';edit.className='pf-metadata-edit';edit.textContent='Изменить метаданные';edit.onclick=async()=>{edit.disabled=true;try{await window.pfDeskEditMetadata([String(p.photo_uid)]);}catch(e){$('#viewer-status').textContent=String(e.message||e);}finally{edit.disabled=false;}};$('#viewer-details').append(edit);}
    $('#viewer-prev').disabled=viewerPhotos.length<2;$('#viewer-next').disabled=viewerPhotos.length<2;
    renderAlbums();updateViewerAlbumAction();refreshWorkspace();
    if(!dialog.open){dialog.setAttribute('open','');document.body.classList.add('vw-open');$('#viewer-close').focus();requestAnimationFrame(()=>{applyWorkspaceZoom();renderCoverFlow();});}
  }
  function pfFavoriteHeart(p, favorite){
  const uid=String(p.photo_uid);
  p.favorite=favorite;
  for(const item of state.photos)if(String(item.photo_uid)===uid)item.favorite=favorite;
  for(const item of viewerPhotos)if(String(item.photo_uid)===uid)item.favorite=favorite;
  for(const card of grid.querySelectorAll('.photo-card')){
    if(card.dataset.photoUid!==uid)continue;
    const button=card.querySelector('.favorite-button');if(!button)continue;
    button.classList.toggle('favorited',favorite);
    button.setAttribute('aria-pressed',String(favorite));
    button.setAttribute('aria-label',favorite?'Убрать из избранного':'В избранное');
  }
  const viewer=currentViewerPhoto();
  if(viewer&&String(viewer.photo_uid)===uid){const b=$('#vw-fav');b.setAttribute('aria-pressed',String(favorite));b.setAttribute('aria-label',favorite?'Убрать из избранного':'В избранное');}
  if(state.view==='favorites')render();
  else if(state.view==='virtual'&&state.virtualAlbumId)loadVirtualAlbums();
}
  grid.addEventListener('click',e=>{
    const card=e.target.closest('.photo-card');if(!card)return;
    const index=Number(card.dataset.index),p=state.results[index];if(!p)return;
    const button=e.target.closest('.favorite-button');
    if(!button){const trigger=e.target.closest('[data-open-photo]');if(trigger)openViewer(index,trigger);return;}
    const next=!p.favorite;button.disabled=true;
    fetch(api(`/api/v1/photos/${encodeURIComponent(p.photo_uid)}/favorite`),{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({favorite:next})})
      .then(r=>{if(!r.ok)throw new Error(`HTTP ${r.status}`);pfFavoriteHeart(p,next);})
      .catch(err=>{setError(`Не удалось изменить избранное: ${err.message||err}`);})
      .finally(()=>{button.disabled=false;});
  });
  $('#folder-panel').addEventListener('click',event=>{
    const button=event.target.closest('[data-folder-target]');if(!button)return;
    const target=state.folderTargets[Number(button.dataset.folderTarget)];if(!target)return;
    state.source=target.source;state.folder=target.folder;state.page=0;render();savePreferences();
    const current=$('#folder-crumbs [aria-current]');if(current){current.tabIndex=-1;current.focus();}
  });
  function goPage(delta){
    const next=state.page+delta;if(next<0||next*PAGE_SIZE>=state.results.length)return;
    state.page=next;render();savePreferences();const heading=$('#photo-section-heading');heading.focus();heading.scrollIntoView({block:'start'});
  }
  $('#page-prev').addEventListener('click',()=>goPage(-1));
  $('#page-next').addEventListener('click',()=>goPage(1));
  function pfFitSize(w,h,maxW,maxH){
  if(![w,h,maxW,maxH].every(n=>Number.isFinite(n)&&n>0))return null;
  const scale=Math.min(maxW/w,maxH/h);
  return {width:w*scale,height:h*scale,scale};
}
  function pfLoopSlots(n,index){
  if(n<2)return [];
  const used=new Set([index]),slots=[];
  for(const d of [-1,1,-2,2,-3,3]){
    const i=((index+d)%n+n)%n;
    if(used.has(i))continue;
    used.add(i);slots.push({d,i});
  }
  return slots;
}
  function pfCoverMetrics(d){
  const n=Math.abs(d),side=Math.sign(d),offset=[24,35,43][n-1];
  return {x:50+side*offset,width:[23,18,12][n-1],height:[69,57,45][n-1],angle:-side*[21,31,40][n-1],blur:n*8,sat:[.94,.83,.72][n-1],opacity:[.97,.91,.85][n-1],glass:[.44,.58,.72][n-1],light:side<0?'82%':'18%',delay:-n*1.1-(side>0?.5:0)};
}
  function pfViewerBase(img){
    const d=$('#viewer'),body=d.querySelector('.vw-body'),inspector=$('#vw-inspector'),frame=d.classList.contains('pf-frame-mode');
    const full=frame||!inspector.hidden;
    const w=frame?body.clientWidth:full?Math.max(1,body.clientWidth-inspector.offsetWidth):body.clientWidth*.36;
    const h=body.clientHeight*(frame?1:.94);
    if(frame&&pfFramePrefs.fill==='cover'){const scale=Math.max(w/img.naturalWidth,h/img.naturalHeight);return {width:img.naturalWidth*scale,height:img.naturalHeight*scale,scale};}
    return pfFitSize(img.naturalWidth,img.naturalHeight,w,h);
  }
  function applyWorkspaceZoom(){
    const d=$('#viewer'),stage=$('#viewer-stage'),img=stage.querySelector('img'),range=$('#vw-range'),frame=d.classList.contains('pf-frame-mode');
    if(!img)return;
    const z=frame?1:Math.max(1,Number(range.value)/100);
    const fit=pfViewerBase(img);if(!fit)return;
    stage.classList.toggle('zoomed',!frame&&z>1.001);
    const t=frame?0:Math.min(1,Math.max(0,(z-1)/.9));d.style.setProperty('--pf-zoom-t',String(t));d.classList.toggle('pf-deep-zoom',t>=.999);
    img.style.width=(fit.width*z)+'px';img.style.height=(fit.height*z)+'px';
    $('#vw-percent').textContent=z===1?'Вписать':Math.round(fit.scale*z*100)+'%';
  }
  const reducedMotion=()=>matchMedia('(prefers-reduced-motion: reduce)').matches;
  function pfSizeCover(b){
    const host=$('#cover-flow'),im=b.querySelector('img'),d=Number(b.dataset.flowDistance);
    if(!d)return;
    const m=pfCoverMetrics(d),p=viewerPhotos[Number(b.dataset.flowIndex)];
    const w=im.naturalWidth||Number(p?.exif?.width)||4,h=im.naturalHeight||Number(p?.exif?.height)||3;
    const fit=pfFitSize(w,h,host.clientWidth*m.width/100,host.clientHeight*m.height/100);
    if(!fit)return;
    const values={'--flow-sign':Math.sign(d),'--flow-x':m.x+'%','--flow-width':fit.width+'px','--flow-height':fit.height+'px','--flow-angle':m.angle+'deg','--flow-blur':m.blur+'px','--flow-sat':m.sat,'--flow-image-opacity':m.opacity,'--flow-glass':m.glass,'--flow-light-x':m.light,'--flow-delay':m.delay+'s'};
    for(const [key,value] of Object.entries(values))b.style.setProperty(key,String(value));
  }
  function renderCoverFlow(){
    const host=$('#cover-flow'),wanted=new Set();
    if($('#viewer').classList.contains('pf-frame-mode'))return;
    for(const {d,i} of pfLoopSlots(viewerPhotos.length,state.activeIndex)){
      const p=viewerPhotos[i],src=p&&previewSrc(p);if(!src)continue;
      const key=String(p.photo_uid);wanted.add(key);
      let b=Array.from(host.children).find(el=>el.dataset.flowUid===key);
      if(!b){b=document.createElement('button');const im=document.createElement('img');b.type='button';b.className='cover-side';b.dataset.flowUid=key;im.alt='';im.onload=()=>{b.hidden=false;pfSizeCover(b);};im.onerror=()=>{b.hidden=true;};b.append(im);b.onclick=()=>openViewer(Number(b.dataset.flowIndex));host.append(b);}
      b.dataset.flowIndex=String(i);b.dataset.flowDistance=String(d);b.style.zIndex=String(4-Math.abs(d));b.setAttribute('aria-label',name(p));
      const im=b.querySelector('img');if(im.getAttribute('src')!==src){b.hidden=false;im.src=src;}pfSizeCover(b);
    }
    for(const b of Array.from(host.children))if(!wanted.has(b.dataset.flowUid))b.remove();
  }
  function pfShotInfo(p){
  if(!p)return null;
  const ex=p.exif||{},source=String(p.capture_date_source||'').toLowerCase();
  function valid(raw){
    const m=String(raw??'').match(/^(\d{4})[:-](\d{2})[:-](\d{2})(?:[T\s]|$)/);
    if(!m)return null;
    const iso=m.slice(1).join('-'),d=new Date(iso+'T00:00:00Z');
    return Number.isNaN(d.valueOf())||d.toISOString().slice(0,10)!==iso?null:d.toLocaleDateString('ru-RU',{year:'numeric',month:'long',day:'numeric',timeZone:'UTC'});
  }
  if(source==='manual'&&valid(p.capture_date))return {label:'Дата съёмки · вручную',date:valid(p.capture_date)};
  const original=valid(ex.DateTimeOriginal||ex.date_time_original||ex.datetime_original||ex.dateTimeOriginal);
  if(original)return {label:'Дата съёмки · EXIF',date:original};
  const indexed=valid(p.capture_date);
  if(indexed&&source==='exif')return {label:'Дата съёмки · EXIF',date:indexed};
  const archive=valid(ex.CreateDate||ex.create_date||ex.DateTimeDigitized||ex.date_time_digitized||p.xmp?.DateCreated||p.xmp?.date_created);
  if(archive)return {label:'Дата в метаданных',date:archive};
  if(indexed)return {label:/xmp|iptc|archive|metadata/.test(source)?'Дата в архивных метаданных':/file|mtime|created|modified|fallback/.test(source)?'По дате файла':'Дата в каталоге · источник не подтверждён',date:indexed};
  return null;
}
  function pfWeatherKind(code){
  if(code===0)return ['clear','Ясно','☀'];
  if(code===1||code===2)return ['partly','Переменная облачность','⛅'];
  if(code===3)return ['cloud','Облачно','☁'];
  if([45,48].includes(code))return ['fog','Туман','≋'];
  if([51,53,55,56,57].includes(code))return ['drizzle','Морось','☂'];
  if([61,63,65,66,67,80,81,82].includes(code))return ['rain','Дождь','☂'];
  if([71,73,75,77,85,86].includes(code))return ['snow','Снег','❄'];
  if([95,96,99].includes(code))return ['storm','Гроза','ϟ'];
  return ['unknown','Нет данных',''];
}
  function pfWeatherSummary(data){
  const c=data?.current,h=data?.hourly;
  if(!c||!Number.isFinite(c.temperature_2m)||!Number.isFinite(c.weather_code)||typeof c.time!=='string')throw Error('Некорректный ответ погоды');
  const current=pfWeatherKind(c.weather_code),temp=Math.round(c.temperature_2m);
  let next='';
  const times=h?.time||[],codes=h?.weather_code||[],temps=h?.temperature_2m||[];
  let seen=0;
  for(let i=0;i<times.length;i++){
    if(typeof times[i]!=='string'||times[i]<=c.time)continue;
    if(++seen>12)break;
    const k=pfWeatherKind(codes[i]),v=temps[i];
    const change=k[0]!=='unknown'&&k[0]!==current[0]&&!(k[0]==='partly'&&current[0]==='cloud')&&!(k[0]==='cloud'&&current[0]==='partly');
    const heat=Number.isFinite(v)&&Math.abs(v-c.temperature_2m)>=3;
    if(change||heat){next=(change?k[1]:'Температура '+(v>0?'+':'')+Math.round(v)+'°')+' около '+times[i].slice(11,16)+(times[i].slice(0,10)!==c.time.slice(0,10)?' · '+times[i].slice(8,10)+'.'+times[i].slice(5,7):'');break;}
  }
  return {current:current[2]+' '+(temp>0?'+':'')+temp+'° · '+current[1],next};
}

  let pfFrameTimer=null,pfFrameHide=null,pfFrameClock=null,pfWeatherTimer=null,pfFramePlaying=false,pfFrameOrigin=null,pfWeatherSeq=0,pfPlaceSeq=0,pfWeatherAbort=null,pfLastShot=null;
  const pfFrameDialog=$('#viewer'),pfFrameKey='photoframe.frame.settings.v1',pfWeatherKey='photoframe.frame.weather.v1';
  function pfRead(key,fallback){try{const value=JSON.parse(localStorage.getItem(key)||'null');return value&&typeof value==='object'?value:fallback}catch(_){return fallback}}
  function pfWrite(key,value){try{localStorage.setItem(key,JSON.stringify(value))}catch(_){}}
  const savedFrame=pfRead(pfFrameKey,{});
  function pfValidPlace(p){return !!(p&&typeof p.name==='string'&&Number.isFinite(p.lat)&&Number.isFinite(p.lon)&&Math.abs(p.lat)<=90&&Math.abs(p.lon)<=180);}
  const pfFramePrefs={source:typeof savedFrame.source==='string'?savedFrame.source:'current',seconds:[5,10,15,20,30,60].includes(savedFrame.seconds)?savedFrame.seconds:10,order:savedFrame.order==='shuffle'?'shuffle':'sequence',fill:['adaptive','contain','cover'].includes(savedFrame.fill)?savedFrame.fill:'adaptive',clock:savedFrame.clock!==false,weather:savedFrame.weather!==false,shot:savedFrame.shot!==false,place:pfValidPlace(savedFrame.place)?savedFrame.place:null,locationMode:savedFrame.locationMode==='auto'?'auto':'manual'};
  const pfFrameTools=document.createElement('div');pfFrameTools.className='pf-frame-tools';pfFrameTools.hidden=true;
  pfFrameTools.innerHTML='<div class="pf-frame-clock"><div class="pf-frame-time"><strong></strong><span></span></div><div class="pf-frame-weather"><b></b><small></small><small class="pf-weather-source"></small></div></div><div class="pf-frame-shot"><small></small><b></b></div><div class="pf-frame-capsule" role="group" aria-label="Управление фоторамкой"><button type="button" data-frame="prev" aria-label="Предыдущий кадр" title="Предыдущий кадр"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m15.5 5-7 7 7 7"/></svg></button><button type="button" data-frame="play" aria-label="Пауза" title="Пауза"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 5v14M15 5v14"/></svg></button><button type="button" data-frame="next" aria-label="Следующий кадр" title="Следующий кадр"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m8.5 5 7 7-7 7"/></svg></button><button type="button" data-frame="settings" aria-label="Настройки фоторамки" title="Настройки фоторамки"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-7.1 7.1a2.1 2.1 0 0 1-3-3l7.1-7.1a6 6 0 0 1 7.9-7.9z"/></svg></button><button type="button" data-frame="exit" aria-label="Выйти из фоторамки" title="Выйти из фоторамки"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m6 6 12 12M18 6 6 18"/></svg></button></div><section class="pf-frame-settings" hidden role="dialog" aria-label="Настройки фоторамки"><header><h2>Фоторамка</h2><button type="button" data-frame="done" aria-label="Закрыть настройки">×</button></header><label>Источник<select data-pref="source"></select></label><small class="pf-frame-source-status" role="status"></small><label>Интервал<select data-pref="seconds"><option value="5">5 секунд</option><option value="10">10 секунд</option><option value="15">15 секунд</option><option value="20">20 секунд</option><option value="30">30 секунд</option><option value="60">1 минута</option></select></label><label>Порядок<select data-pref="order"><option value="sequence">По порядку</option><option value="shuffle">Случайный</option></select></label><label>Заполнение<select data-pref="fill"><option value="adaptive">Адаптивное</option><option value="contain">Вписать</option><option value="cover">Заполнить с обрезкой</option></select></label><label>Часы и дата<input type="checkbox" data-pref="clock"></label><label>Погода<input type="checkbox" data-pref="weather"></label><label>Дата съёмки<input type="checkbox" data-pref="shot"></label><div class="pf-frame-location"><strong>Город для погоды</strong><small>Выбранный город или округлённые координаты передаются Open-Meteo. Фотографии и EXIF не передаются.</small><button type="button" data-frame="auto">Определить автоматически</button><form class="pf-city-search"><input type="search" aria-label="Название города" placeholder="Название города" maxlength="100"><button type="submit">Найти</button></form><div class="pf-city-results"></div><small class="pf-location-status" role="status"></small><button type="button" data-frame="clear-location">Сбросить город</button></div></section>';
  pfFrameDialog.append(pfFrameTools);
  const pfFrameSettings=pfFrameTools.querySelector('.pf-frame-settings'),pfWeatherBox=pfFrameTools.querySelector('.pf-frame-weather');
  const pfBackdrop=document.createElement('div');pfBackdrop.className='pf-photo-backdrop';pfBackdrop.setAttribute('aria-hidden','true');
  const pfBackdropLayers=[new Image(),new Image()];let pfBackdropIndex=0,pfBackdropSeq=0;
  for(const im of pfBackdropLayers){im.alt='';im.decoding='async';pfBackdrop.append(im);}
  pfFrameDialog.querySelector('.vw-body').prepend(pfBackdrop);
  function pfClearBackdrop(){pfFrameTint(null);pfBackdropSeq++;pfBackdropLayers.forEach(im=>{im.onload=null;im.classList.remove('pf-backdrop-active');im.removeAttribute('src');});pfLastShot=null;pfFrameShot();}
  function pfFrameShot(){const el=pfFrameTools.querySelector('.pf-frame-shot');el.hidden=!pfFramePrefs.shot||!pfLastShot;el.querySelector('small').textContent=pfLastShot?.label||'';el.querySelector('b').textContent=pfLastShot?.date||'';}
  function pfCapsuleColor(data){
    let r=0,g=0,b=0,w=0;
    for(let i=0;i<data.length;i+=4){const a=data[i+3]/255;if(a<.1)continue;const lum=.2126*data[i]+.7152*data[i+1]+.0722*data[i+2];const weight=a*(.35+.65*Math.min(1,lum/75));r+=data[i]*weight;g+=data[i+1]*weight;b+=data[i+2]*weight;w+=weight;}
    if(!w)return '34,34,34';
    const avg=[r/w,g/w,b/w],gray=.2126*avg[0]+.7152*avg[1]+.0722*avg[2];
    const muted=avg.map(v=>gray+(v-gray)*.72),peak=Math.max(...muted),scale=peak?Math.min(.6,88/peak):0;
    return muted.map(v=>Math.round(20+v*scale*.72)).join(',');
  }
  function pfFrameTint(img){
    const capsule=pfFrameTools.querySelector('.pf-frame-capsule');
    let color='34,34,34';
    if(img?.naturalWidth&&img?.naturalHeight){
      try{const c=document.createElement('canvas');c.width=24;c.height=12;const ctx=c.getContext('2d',{willReadFrequently:true});if(ctx){
        const x=img.naturalWidth*.2,y=img.naturalHeight*.55;
        ctx.drawImage(img,x,y,img.naturalWidth*.6,img.naturalHeight*.45,0,0,24,12);
        color=pfCapsuleColor(ctx.getImageData(0,0,24,12).data);
      }}catch(_){}
    }
    capsule.style.setProperty('--pf-capsule-color',color);
  }
  function pfUpdateBackdrop(img,p){
    const src=img.currentSrc||img.src;if(!src)return;
    const seq=++pfBackdropSeq,active=pfBackdropLayers[pfBackdropIndex];
    if(active.getAttribute('src')!==src){const next=1-pfBackdropIndex,layer=pfBackdropLayers[next];layer.onload=()=>{if(seq!==pfBackdropSeq||layer.getAttribute('src')!==src)return;pfBackdropLayers[pfBackdropIndex].classList.remove('pf-backdrop-active');pfBackdropIndex=next;layer.classList.add('pf-backdrop-active');};layer.src=src;}else{pfBackdropLayers[1-pfBackdropIndex].onload=null;}
    pfLastShot=pfShotInfo(p);pfFrameShot();if(pfFrameDialog.classList.contains('pf-frame-mode'))pfFrameTint(img);
  }
  function pfFrameVisuals(){
    pfFrameDialog.dataset.pfFill=pfFramePrefs.fill;
    pfFrameTools.querySelector('.pf-frame-time').hidden=!pfFramePrefs.clock;
    pfWeatherBox.hidden=!pfFramePrefs.weather;pfFrameShot();applyWorkspaceZoom();
  }
  function pfFrameTick(){const now=new Date(),time=pfFrameTools.querySelector('.pf-frame-time');time.querySelector('strong').textContent=now.toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'});time.querySelector('span').textContent=now.toLocaleDateString('ru-RU',{weekday:'long',day:'numeric',month:'long'});}
  function pfFrameStep(step){const n=viewerPhotos.length;if(n>1)openViewer((state.activeIndex+step+n)%n);}
  function pfFrameSchedule(){clearInterval(pfFrameTimer);pfFrameTimer=null;if(pfFramePlaying&&pfFrameDialog.classList.contains('pf-frame-mode')&&pfFrameSettings.hidden&&viewerPhotos.length>1)pfFrameTimer=setInterval(()=>pfFrameStep(1),pfFramePrefs.seconds*1000);}
  function pfFramePlay(on){pfFramePlaying=on;const b=pfFrameTools.querySelector('[data-frame="play"]');b.innerHTML=on?'<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 5v14M15 5v14"/></svg>':'<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M8.5 5.5 19 12 8.5 18.5Z"/></svg>';b.setAttribute('aria-label',on?'Пауза':'Воспроизвести');b.title=on?'Пауза':'Воспроизвести';pfFrameSchedule();}
  function pfFrameReveal(){if(!pfFrameDialog.classList.contains('pf-frame-mode'))return;pfFrameDialog.classList.remove('pf-frame-idle');clearTimeout(pfFrameHide);pfFrameHide=setTimeout(()=>{if(pfFrameSettings.hidden&&!pfFrameTools.querySelector('.pf-frame-capsule').contains(document.activeElement))pfFrameDialog.classList.add('pf-frame-idle');},3000);}
  function pfFrameSourceList(){
    const select=pfFrameSettings.querySelector('[data-pref="source"]'),choices=[['current','Текущая подборка'],['all','Все фотографии'],['favorites','Избранное'],...state.albums.map(a=>['album:'+String(albumId(a)),albumName(a)])];
    select.replaceChildren(...choices.map(([value,label])=>{const o=document.createElement('option');o.value=value;o.textContent=label;return o;}));
    if(!choices.some(([key])=>key===pfFramePrefs.source))pfFramePrefs.source='current';
    for(const input of pfFrameSettings.querySelectorAll('[data-pref]')){const key=input.dataset.pref;if(input.type==='checkbox')input.checked=pfFramePrefs[key];else input.value=String(pfFramePrefs[key]);}
    pfFrameSettings.querySelector('.pf-location-status').textContent=pfFramePrefs.place?.name||'Город не выбран';
  }
  function pfFrameApplySource(){
    if(!pfFrameOrigin)return;
    const selected=currentViewerPhoto(),source=pfFramePrefs.source;
    let photos=source==='all'?state.photos:source==='favorites'?state.photos.filter(p=>p.favorite===true):source.startsWith('album:')?state.photos.filter(p=>state.albumMembership.get(source.slice(6))?.has(p.photo_uid)):pfFrameOrigin.photos;
    photos=photos.filter(p=>mediaKind(p)!=='video'&&previewSrc(p));
    if(!photos.length){pfFrameSettings.querySelector('.pf-frame-source-status').textContent='В выбранной подборке нет доступных снимков; оставлена предыдущая.';return false;}
    pfFrameSettings.querySelector('.pf-frame-source-status').textContent='';
    photos=Array.from(photos);
    if(pfFramePrefs.order==='shuffle'){for(let i=photos.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[photos[i],photos[j]]=[photos[j],photos[i]];}}
    const idx=photos.findIndex(p=>p.photo_uid===selected?.photo_uid);
    viewerPhotos=photos;openViewer(idx<0?0:idx);pfFrameSchedule();return true;
  }
  function pfFrameRestoreSource(){if(!pfFrameOrigin)return;const snap=pfFrameOrigin,uid=currentViewerPhoto()?.photo_uid;viewerPhotos=snap.photos;state.activeIndex=Math.max(0,viewerPhotos.findIndex(p=>p.photo_uid===uid));if(!viewerPhotos.some(p=>p.photo_uid===uid))state.activeIndex=snap.index;pfFrameOrigin=null;}
  function pfFrameStop(){clearInterval(pfFrameTimer);clearInterval(pfFrameClock);clearInterval(pfWeatherTimer);clearTimeout(pfFrameHide);pfFrameTimer=pfFrameClock=pfFrameHide=pfWeatherTimer=null;pfWeatherSeq++;pfPlaceSeq++;pfWeatherAbort?.abort();pfWeatherAbort=null;pfFramePlaying=false;pfFrameDialog.classList.remove('pf-frame-mode','pf-frame-idle','immersive');pfFrameTools.hidden=true;pfFrameSettings.hidden=true;pfFrameRestoreSource();$('#vw-full').setAttribute('aria-pressed','false');}
  async function pfFrameExit(){if(pfDirectFrame){closeViewer();return;}pfFrameStop();if(document.fullscreenElement===pfFrameDialog)try{await document.exitFullscreen()}catch(_){}if(pfFrameDialog.open){openViewer(state.activeIndex);requestAnimationFrame(()=>{$('#vw-full').focus({preventScroll:true});});}}
  function pfPlaceKey(p){return p?String(p.lat)+','+String(p.lon):'';}
  function pfWeatherPaint(cache,stale=false,message=''){
    const main=pfWeatherBox.querySelector('b'),next=pfWeatherBox.querySelector('small'),source=pfWeatherBox.querySelector('.pf-weather-source');
    const place=pfFramePrefs.place;
    main.textContent=cache?cache.summary.current:message||(place?'Загрузка погоды…':'Выберите город в настройках');
    next.textContent=cache&&!stale?cache.summary.next||'':'';
    next.hidden=!next.textContent;
    source.textContent=cache?(place?.name||'')+' · Open-Meteo'+(stale?' · данные от '+new Date(cache.at).toLocaleString('ru-RU',{day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}):' · местное время прогноза'):'';
  }
  async function pfWeatherUpdate(){
    if(!pfFramePrefs.weather||!pfFrameDialog.classList.contains('pf-frame-mode'))return;
    const place=pfFramePrefs.place,key=pfPlaceKey(place);
    const cached=pfRead(pfWeatherKey,null),cache=cached?.key===key&&cached.summary&&Number.isFinite(cached.at)?cached:null;
    if(!pfValidPlace(place)){pfWeatherPaint(null,false,'Выберите город в настройках');return;}
    if(cache&&Date.now()-cache.at<1800000){pfWeatherPaint(cache);return;}
    pfWeatherPaint(cache,true);
    const seq=++pfWeatherSeq;pfWeatherAbort?.abort();const controller=new AbortController();pfWeatherAbort=controller;const timer=setTimeout(()=>controller.abort(),12000);
    try{
      const url=new URL('https://api.open-meteo.com/v1/forecast');url.search=new URLSearchParams({latitude:String(place.lat),longitude:String(place.lon),current:'temperature_2m,weather_code',hourly:'temperature_2m,weather_code',timezone:'auto',forecast_days:'2'});
      const response=await fetch(url.href,{signal:controller.signal,cache:'no-store'});if(!response.ok)throw Error('HTTP '+response.status);
      const summary=pfWeatherSummary(await response.json());
      if(seq!==pfWeatherSeq||key!==pfPlaceKey(pfFramePrefs.place))return;
      const value={key,at:Date.now(),summary};pfWrite(pfWeatherKey,value);pfWeatherPaint(value);
    }catch(_){if(seq===pfWeatherSeq)pfWeatherPaint(cache,true,'Погода недоступна');}finally{clearTimeout(timer);if(pfWeatherAbort===controller)pfWeatherAbort=null;}
  }
  function pfSelectPlace(place,mode){
    if(!pfValidPlace(place))return;
    pfPlaceSeq++;pfWeatherSeq++;pfWeatherAbort?.abort();pfFramePrefs.place=place;pfFramePrefs.locationMode=mode;pfWrite(pfFrameKey,pfFramePrefs);pfFrameSettings.querySelector('.pf-location-status').textContent=place.name;pfFrameSettings.querySelector('.pf-city-results').replaceChildren();pfWeatherUpdate();
  }
  function pfAutoPlace(){
    const msg=pfFrameSettings.querySelector('.pf-location-status'),seq=++pfPlaceSeq;
    if(!navigator.geolocation){msg.textContent='Автоопределение недоступно. Выберите город вручную.';return;}
    msg.textContent='Ожидается разрешение на местоположение…';
    navigator.geolocation.getCurrentPosition(pos=>{if(seq!==pfPlaceSeq)return;pfSelectPlace({name:'Текущее местоположение',lat:Math.round(pos.coords.latitude*100)/100,lon:Math.round(pos.coords.longitude*100)/100},'auto');},()=>{if(seq===pfPlaceSeq)msg.textContent='Местоположение недоступно. Выберите город вручную.';},{enableHighAccuracy:false,timeout:10000,maximumAge:1800000});
  }
  pfFrameSettings.querySelector('.pf-city-search').addEventListener('submit',async e=>{
    e.preventDefault();const q=e.currentTarget.querySelector('input').value.trim(),list=pfFrameSettings.querySelector('.pf-city-results'),msg=pfFrameSettings.querySelector('.pf-location-status'),seq=++pfPlaceSeq;
    if(q.length<2){msg.textContent='Введите не менее двух букв';return;}
    list.replaceChildren();msg.textContent='Поиск…';
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),12000);
    try{const u=new URL('https://geocoding-api.open-meteo.com/v1/search');u.search=new URLSearchParams({name:q,count:'5',language:'ru',format:'json'});const response=await fetch(u.href,{signal:controller.signal});if(!response.ok)throw Error('HTTP '+response.status);const data=await response.json();if(seq!==pfPlaceSeq)return;
      const places=(data.results||[]).filter(p=>Number.isFinite(p.latitude)&&Number.isFinite(p.longitude));
      msg.textContent=places.length?'Выберите нужный город':'Город не найден';
      for(const p of places){const b=document.createElement('button');b.type='button';b.textContent=[p.name,p.admin1,p.country].filter(Boolean).join(', ');b.onclick=()=>pfSelectPlace({name:b.textContent,lat:Math.round(p.latitude*100)/100,lon:Math.round(p.longitude*100)/100},'manual');list.append(b);}
    }catch(_){if(seq===pfPlaceSeq)msg.textContent='Поиск города недоступен';}finally{clearTimeout(timer);}
  });
  async function pfFrameEnter(){
    if(!viewerPhotos.length)return;
    if(document.activeElement instanceof HTMLElement)document.activeElement.blur();
    pfFrameOrigin={photos:viewerPhotos,index:state.activeIndex};
    $('#vw-inspector').hidden=true;$('#viewer-details').hidden=true;$('#vw-info').setAttribute('aria-pressed','false');$('#vw-album-pop').hidden=true;$('#vw-album').setAttribute('aria-expanded','false');
    resetViewerZoom();$('#vw-range').value=100;pfFrameDialog.classList.add('pf-frame-mode','immersive');pfFrameTools.hidden=false;pfFrameTint($('#viewer-stage img'));$('#vw-full').setAttribute('aria-pressed','true');pfFrameSourceList();pfFrameVisuals();pfFrameTick();
    if(!pfFrameApplySource()){pfFramePrefs.source='current';pfFrameSourceList();pfWrite(pfFrameKey,pfFramePrefs);}clearInterval(pfFrameClock);pfFrameClock=setInterval(pfFrameTick,15000);pfFramePlay(true);pfFrameReveal();
    pfWeatherUpdate();clearInterval(pfWeatherTimer);pfWeatherTimer=setInterval(pfWeatherUpdate,1800000);
    if(pfFramePrefs.weather&&pfFramePrefs.locationMode==='auto'&&navigator.permissions?.query){const seq=pfPlaceSeq;navigator.permissions.query({name:'geolocation'}).then(p=>{if(seq===pfPlaceSeq&&p.state==='granted'&&pfFramePrefs.locationMode==='auto'&&pfFramePrefs.weather&&pfFrameDialog.classList.contains('pf-frame-mode'))pfAutoPlace();}).catch(()=>{});}
    requestAnimationFrame(applyWorkspaceZoom);
    if(!document.fullscreenElement&&pfFrameDialog.requestFullscreen)try{await pfFrameDialog.requestFullscreen()}catch(_){}
    requestAnimationFrame(applyWorkspaceZoom);
  }
  function pfFrameCloseSettings(){pfFrameSettings.hidden=true;pfFrameSchedule();pfFrameReveal();}
  pfFrameSettings.addEventListener('change',e=>{
    const input=e.target,key=input.dataset.pref;if(!key||!Object.prototype.hasOwnProperty.call(pfFramePrefs,key))return;
    const before=pfFramePrefs[key];pfFramePrefs[key]=input.type==='checkbox'?input.checked:key==='seconds'?Number(input.value):input.value;
    if((key==='source'||key==='order')&&!pfFrameApplySource()){pfFramePrefs[key]=before;input.value=String(before);}
    pfWrite(pfFrameKey,pfFramePrefs);pfFrameVisuals();pfFrameSchedule();if(key==='weather'){if(pfFramePrefs.weather)pfWeatherUpdate();else{pfPlaceSeq++;pfWeatherSeq++;pfWeatherAbort?.abort();}}
  });
  pfFrameTools.addEventListener('click',e=>{
    const action=e.target.closest('[data-frame]')?.dataset.frame;if(!action)return;
    if(action==='exit'){pfFrameExit();return;}
    if(action==='settings'){pfFrameSourceList();pfFrameSettings.hidden=false;pfFrameSchedule();}
    else if(action==='done')pfFrameCloseSettings();
    else if(action==='auto')pfAutoPlace();
    else if(action==='clear-location'){pfPlaceSeq++;pfWeatherSeq++;pfWeatherAbort?.abort();pfFramePrefs.place=null;pfFramePrefs.locationMode='manual';pfWrite(pfFrameKey,pfFramePrefs);try{localStorage.removeItem(pfWeatherKey)}catch(_){}pfFrameSourceList();pfWeatherPaint(null,false,'Выберите город в настройках');}
    else if(action==='play')pfFramePlay(!pfFramePlaying);
    else if(action==='prev'||action==='next'){pfFrameStep(action==='prev'?-1:1);pfFrameSchedule();}
    if(action!=='settings'&&action!=='auto'&&e.detail>0)e.target.closest('button')?.blur();pfFrameReveal();
  });
  pfFrameDialog.addEventListener('pointermove',pfFrameReveal,{passive:true});pfFrameTools.addEventListener('focusin',pfFrameReveal);
  new ResizeObserver(()=>{if(pfFrameDialog.open){applyWorkspaceZoom();for(const b of $('#cover-flow').children)pfSizeCover(b);}}).observe(pfFrameDialog.querySelector('.vw-body'));


function refreshWorkspace(){renderCoverFlow();const p=currentViewerPhoto();$('#vw-count').textContent=`${state.activeIndex+1} из ${viewerPhotos.length}`;$('#vw-fav').setAttribute('aria-pressed',String(!!p.favorite));const start=Math.max(0,state.activeIndex-6),end=Math.min(viewerPhotos.length,state.activeIndex+7);$('#vw-filmstrip').replaceChildren(...viewerPhotos.slice(start,end).map((p,i)=>{const b=document.createElement('button'),im=document.createElement('img');b.type='button';b.title=name(p);b.setAttribute('aria-label',name(p));b.setAttribute('aria-current',String(start+i===state.activeIndex));im.src=previewSrc(p);im.alt='';b.append(im);b.onclick=()=>openViewer(start+i);return b;}));}
  $('#vw-range').oninput=applyWorkspaceZoom;
  $('#viewer-zoom').onclick=()=>{const img=$('#viewer-stage img'),stage=$('#viewer-stage');if(!img)return;const fit=pfViewerBase(img);if(!fit)return;const value=Math.max(100,Math.round(100/fit.scale));$('#vw-range').max=Math.max(250,value);$('#vw-range').value=value;applyWorkspaceZoom();};
  $('#vw-info').onclick=()=>{const a=$('#vw-inspector');a.hidden=!a.hidden;$('#viewer-details').hidden=a.hidden;$('#vw-info').setAttribute('aria-pressed',String(!a.hidden));requestAnimationFrame(applyWorkspaceZoom);};
  $('#vw-album').onclick=()=>{const a=$('#vw-album-pop');a.hidden=!a.hidden;$('#vw-album').setAttribute('aria-expanded',String(!a.hidden));};
  $('#vw-film').onclick=()=>{const a=$('#vw-filmstrip');a.hidden=!a.hidden;$('#vw-film').setAttribute('aria-pressed',String(!a.hidden));requestAnimationFrame(applyWorkspaceZoom);};
  $('#vw-full').onclick=()=>pfFrameDialog.classList.contains('pf-frame-mode')?pfFrameExit():pfFrameEnter();
  document.addEventListener('fullscreenchange',()=>{if(!document.fullscreenElement&&pfFrameDialog.classList.contains('pf-frame-mode')){if(pfDirectFrame){closeViewer();return;}pfFrameStop();if(pfFrameDialog.open)openViewer(state.activeIndex);}else requestAnimationFrame(applyWorkspaceZoom);});
  $('#vw-fav').onclick=async()=>{const p=currentViewerPhoto(),b=$('#vw-fav');if(!p)return;b.disabled=true;try{const next=!p.favorite,r=await fetch(api(`/api/v1/photos/${encodeURIComponent(p.photo_uid)}/favorite`),{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({favorite:next})});if(!r.ok)throw Error('HTTP '+r.status);pfFavoriteHeart(p,next);}catch(e){$('#viewer-status').textContent='Не удалось сохранить избранное: '+e.message;}finally{b.disabled=false;}};
  const ws=$('#viewer-stage');let drag=null;ws.addEventListener('pointerdown',e=>{if(!ws.classList.contains('zoomed'))return;drag=[e.clientX,e.clientY,ws.scrollLeft,ws.scrollTop];ws.setPointerCapture(e.pointerId);});ws.addEventListener('pointermove',e=>{if(drag){ws.scrollLeft=drag[2]+drag[0]-e.clientX;ws.scrollTop=drag[3]+drag[1]-e.clientY;}});ws.addEventListener('pointerup',()=>drag=null);ws.addEventListener('pointercancel',()=>drag=null);$('#viewer .vw-body').addEventListener('wheel',e=>{if(!e.ctrlKey||pfFrameDialog.classList.contains('pf-frame-mode')||e.target.closest('#vw-inspector,#vw-album-pop'))return;e.preventDefault();const r=$('#vw-range');r.value=Number(r.value)+(e.deltaY<0?3:-3);applyWorkspaceZoom();},{passive:false});new ResizeObserver(()=>{if($('#viewer').open)applyWorkspaceZoom();}).observe(ws);
  document.querySelectorAll('.nav-item').forEach(b=>b.addEventListener('click',()=>setView(b.dataset.view)));
  $('#album-list').addEventListener('click',async e=>{const open=e.target.closest('[data-open-album]');if(open){state.albumId=open.dataset.openAlbum;setView('album');renderAlbums();return;}const del=e.target.closest('[data-delete-album]');if(!del)return;const album=state.albums.find(a=>String(albumId(a))===del.dataset.deleteAlbum);if(!album||!window.confirm(`Удалить альбом «${albumName(album)}»?`))return;del.disabled=true;try{await albumRequest(`/api/v1/albums/${encodeURIComponent(del.dataset.deleteAlbum)}`,{method:'DELETE'});if(state.albumId===del.dataset.deleteAlbum){state.albumId=null;state.view='all';setView('all');}await loadAlbums();render();}catch(error){$('#album-feedback').textContent=`Не удалось удалить альбом: ${error.message}`;del.disabled=false;}});
  $('#album-create-form').addEventListener('submit',async e=>{e.preventDefault();const input=$('#album-name'),albumNameValue=input.value.trim(),feedback=$('#album-create-feedback');if(!albumNameValue)return;const button=e.currentTarget.querySelector('button[type="submit"]'),before=new Set(state.albums.map(a=>String(albumId(a))));button.disabled=true;feedback.textContent='Создаём альбом…';let created=false;try{await albumRequest('/api/v1/albums',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:albumNameValue})});created=true;await loadAlbums();if(!state.albums.some(a=>!before.has(String(albumId(a)))&&albumName(a)===albumNameValue))throw Error('Альбом не появился в обновлённом списке. Обновите медиатеку перед повторной попыткой.');input.value='';feedback.textContent='';document.getElementById('sheet-new-album').close();$('#album-feedback').textContent='Альбом создан.';}catch(error){feedback.textContent=created?error.message:'Не удалось создать альбом: '+error.message;}finally{button.disabled=false;}});
  $('#viewer-album-select').addEventListener('change',updateViewerAlbumAction);
  $('#viewer-album-action').addEventListener('click',async()=>{const p=currentViewerPhoto(),id=$('#viewer-album-select').value;if(!p||!id)return;const membership=state.albumMembership.get(id)||new Set(),adding=!membership.has(p.photo_uid),button=$('#viewer-album-action');button.disabled=true;try{await albumRequest(`/api/v1/albums/${encodeURIComponent(id)}/photos/${encodeURIComponent(p.photo_uid)}`,{method:adding?'PUT':'DELETE'});if(adding)membership.add(p.photo_uid);else membership.delete(p.photo_uid);state.albumMembership.set(id,membership);$('#album-feedback').textContent=adding?'Фотография добавлена в альбом.':'Фотография удалена из альбома.';renderAlbums();render();updateViewerAlbumAction();}catch(error){$('#album-feedback').textContent=`Не удалось изменить альбом: ${error.message}`;setError(error.message);}finally{button.disabled=false;}});
  search.addEventListener('input',()=>{state.query=search.value.slice(0,200);state.page=0;clearTimeout(debounce);clearTimeout(persistTimer);debounce=setTimeout(render,100);persistTimer=setTimeout(savePreferences,350);});$('#clear-search').addEventListener('click',()=>{search.value='';state.query='';state.page=0;clearTimeout(debounce);clearTimeout(persistTimer);render();savePreferences();search.focus();});$('#sort-select').addEventListener('change',e=>{state.sort=e.target.value;state.page=0;render();savePreferences();});
  $('#media-filter').addEventListener('change',e=>{state.mediaFilter=e.target.value;state.page=0;render();savePreferences();});
  $('#date-filter').addEventListener('change',e=>{state.dateFilter=e.target.value;state.page=0;render();savePreferences();});
  document.querySelectorAll('.view-button').forEach(b=>b.addEventListener('click',()=>{state.layout=b.dataset.layout;document.querySelectorAll('.view-button').forEach(x=>x.classList.toggle('active',x===b));render();savePreferences();}));
  $('#refresh-button').addEventListener('click',loadPhotos);$('#retry-button').addEventListener('click',loadPhotos);$('#empty-action').addEventListener('click',loadPhotos);
  function formatBytes(value){const bytes=Number(value)||0;if(bytes<1024)return `${bytes} Б`;const units=['КБ','МБ','ГБ','ТБ'];let n=bytes/1024,index=0;while(n>=1024&&index<units.length-1){n/=1024;index++;}return `${n.toLocaleString('ru-RU',{maximumFractionDigits:1})} ${units[index]}`;}
  function showScanProgress(progress){const panel=$('#scan-progress-panel'),bar=$('#scan-progress-bar'),phase=String(progress.phase||''),processed=Number(progress.files_processed)||0,total=progress.total_files==null?null:Number(progress.total_files),labels={hashing:'Индексирование · хеширование файлов',previews:'Индексирование · создание предпросмотров',complete:'Индексирование завершено',incomplete:'Индексирование завершено не полностью',error:'Ошибка индексирования'};panel.hidden=false;$('#scan-progress-phase').textContent=labels[phase]||'Индексирование источника';const hasTotal=Number.isFinite(total)&&total>0;$('#scan-progress-summary').textContent=hasTotal?`${processed.toLocaleString('ru-RU')} из ${total.toLocaleString('ru-RU')} · ${Math.min(100,Math.round(processed/total*100))}%`:`Обработано файлов: ${processed.toLocaleString('ru-RU')}${phase==='hashing'?` · Хешировано ${formatBytes(progress.bytes_hashed)}`:''}`;bar.classList.toggle('indeterminate',!hasTotal&&progress.active===true);bar.style.width=hasTotal?`${Math.min(100,Math.max(0,processed/total*100))}%`:'38%';$('#scan-progress-track').hidden=!progress.active&&!hasTotal;$('#scan-progress-message').textContent=progress.message|| (phase==='hashing'?'Обход папки и вычисление контрольных сумм; общее число файлов пока неизвестно.':phase==='previews'?'Подготовка предпросмотров для найденных файлов.':phase==='complete'?'Каталог и предпросмотры обработаны.':phase==='incomplete'?'Некоторые источники недоступны; каталог сохранён без предположений об удалении.':phase==='error'?'Сканирование завершилось ошибкой.':'');}
  async function watchSourceScan(isDone){let sawActive=false,failures=0;while(!isDone()){try{const progress=await json('/api/v1/progress');failures=0;if(progress.active){sawActive=true;showScanProgress(progress);}else if(sawActive&&['complete','incomplete','error'].includes(progress.phase)){showScanProgress(progress);return;}}catch(error){failures++;if(failures>=3){const panel=$('#scan-progress-panel');panel.hidden=false;$('#scan-progress-phase').textContent='Состояние индексации недоступно';$('#scan-progress-summary').textContent='';$('#scan-progress-track').hidden=true;$('#scan-progress-message').textContent=`Не удалось опросить локальный API прогресса: ${error.message||error}`;}}await new Promise(resolve=>setTimeout(resolve,900));}if(sawActive){try{const progress=await json('/api/v1/progress');if(['complete','incomplete','error'].includes(progress.phase))showScanProgress(progress);}catch(_){}}}
  $('#source-button').addEventListener('click',async event=>{const button=event.currentTarget;button.disabled=true;let finished=false,scanSucceeded=false;const operation=invoke('choose_source'),tracker=watchSourceScan(()=>finished);try{const result=await operation;scanSucceeded=true;if(result){$('#source-path').textContent=typeof result==='string'?result:(result.status||'Источник обновлён.');await loadSourceList();await loadPhotos();}}catch(error){const message=String(error.message||error);if(!message.toLowerCase().includes('cancel'))setError(message);}finally{finished=true;await tracker;button.disabled=false;if(scanSucceeded){try{const finalProgress=await json('/api/v1/progress');if(['complete','incomplete','error'].includes(finalProgress.phase))showScanProgress(finalProgress);}catch(_){}}}});
  const networkPanel=$('#lan-panel'),lanCheckbox=$('#lan-enabled'),pairButton=$('#token-button'),rotatePairingButton=$('#token-rotate-button'),pairValue=$('#pairing-token'),lanStatus=$('#lan-status');
  let pairingToken=null,networkState=null;
  function concealPairingToken(){pairValue.textContent='';pairValue.hidden=true;pairButton.textContent='Показать токен сопряжения';pairButton.setAttribute('aria-expanded','false');}
  async function loadNetworkSettings(){
    if(!(window.__TAURI__?.core?.invoke||window.__TAURI__?.tauri?.invoke))return;
    networkPanel.hidden=false;
    try{networkState=await invoke('get_network_settings');if(!networkState||typeof networkState.lan_enabled!=='boolean')throw new Error('Некорректные настройки сети');
      pairingToken=typeof networkState.pairing_token==='string'&&networkState.pairing_token?networkState.pairing_token:null;
      lanCheckbox.checked=networkState.lan_enabled;lanCheckbox.disabled=false;pairButton.disabled=!networkState.lan_enabled||!pairingToken;rotatePairingButton.disabled=!networkState.lan_enabled;
      lanStatus.textContent=networkState.lan_enabled?`LAN включена · порт ${networkState.port}`:'LAN выключена';
    }catch(error){lanCheckbox.disabled=true;pairButton.disabled=true;rotatePairingButton.disabled=true;lanStatus.textContent=`Настройки LAN недоступны: ${error.message||error}`;}
  }
  lanCheckbox.addEventListener('change',async()=>{const enabled=lanCheckbox.checked;lanCheckbox.disabled=true;concealPairingToken();try{const result=await invoke('set_lan_enabled',{enabled});if(networkState)networkState.lan_enabled=enabled;pairButton.disabled=!enabled||!pairingToken;rotatePairingButton.disabled=!enabled;lanStatus.textContent=typeof result==='string'?result:(result?.restart_notice||result?.notice||'Настройка сохранена. Перезапустите приложение для применения.');}catch(error){lanCheckbox.checked=!enabled;lanStatus.textContent=`Не удалось сохранить настройку: ${error.message||error}`;}finally{lanCheckbox.disabled=false;}});
  pairButton.addEventListener('click',()=>{if(!pairingToken||!networkState?.lan_enabled)return;if(pairValue.hidden){pairValue.textContent=pairingToken;pairValue.hidden=false;pairButton.textContent='Скрыть токен сопряжения';pairButton.setAttribute('aria-expanded','true');}else concealPairingToken();});
  rotatePairingButton.addEventListener('click',async()=>{if(!networkState?.lan_enabled)return;rotatePairingButton.disabled=true;concealPairingToken();try{const newToken=await invoke('rotate_pairing_token');if(typeof newToken!=='string'||!newToken)throw new Error('Сервер не вернул новый код.');pairingToken=newToken;pairButton.disabled=false;lanStatus.textContent='Код сопряжения изменён. Для доступа iPad потребуется повторное сопряжение.';}catch(error){lanStatus.textContent=`Не удалось сменить код сопряжения: ${error.message||error}`;}finally{rotatePairingButton.disabled=!networkState?.lan_enabled;}});
  loadNetworkSettings();
  let autostart=null;const autostartButton=$('#autostart-button');autostartButton.disabled=true;if(hasNativeInvoke())invoke('get_autostart').then(enabled=>{if(typeof enabled!=='boolean')throw Error('Некорректный статус');autostart=enabled;autostartButton.setAttribute('aria-pressed',String(enabled));autostartButton.textContent=enabled?'Отключить автозапуск':'Включить автозапуск';autostartButton.disabled=false;}).catch(()=>{autostartButton.textContent='Автозапуск: статус неизвестен';});$('#autostart-button').addEventListener('click',async e=>{const button=e.currentTarget;if(autostart===null)return;button.disabled=true;try{await invoke('set_autostart',{enabled:!autostart});autostart=!autostart;button.setAttribute('aria-pressed',String(autostart));button.textContent=autostart?'Отключить автозапуск':'Включить автозапуск';}catch(err){setError(err.message||String(err));}finally{button.disabled=false;}});
  document.body.classList.add('dark');
  const closeViewer=()=>{
    const dialog=$('#viewer');if(!dialog.open)return;const direct=pfDirectFrame;pfDirectFrame=false;viewerSequence++;pfFrameStop();pfClearBackdrop();dialog.querySelectorAll('.pf-flow-ghost').forEach(el=>el.remove());
    const image=$('#viewer-stage #viewer-image');
    const target=direct?viewerTrigger:([...grid.querySelectorAll('.photo-card')].find(card=>card.dataset.photoUid===String(currentViewerPhoto()?.photo_uid))?.querySelector('[data-open-photo]')||viewerTrigger);
    const from=image?.getBoundingClientRect(),to=target?.querySelector('img')?.getBoundingClientRect();
    const animate=image?.dataset.photoUid===String(currentViewerPhoto()?.photo_uid)&&from?.width&&to?.width&&to.bottom>0&&to.top<innerHeight&&!reducedMotion()&&!document.fullscreenElement;
    let ghost;if(animate){ghost=image.cloneNode();ghost.removeAttribute('id');ghost.setAttribute('aria-hidden','true');Object.assign(ghost.style,{position:'fixed',left:from.left+'px',top:from.top+'px',width:from.width+'px',height:from.height+'px',objectFit:'contain',margin:'0',zIndex:'100000',pointerEvents:'none',transformOrigin:'0 0'});document.body.append(ghost);}
    dialog.removeAttribute('open');document.body.classList.remove('vw-open');dialog.classList.remove('immersive');if(document.fullscreenElement===dialog)document.exitFullscreen().catch(()=>{});
    $('#viewer-stage').replaceChildren();if(target?.isConnected)target.focus({preventScroll:true});
    if(ghost){const motion=ghost.animate([{transform:'none',opacity:1},{transform:`translate(${to.left-from.left}px,${to.top-from.top}px) scale(${to.width/from.width},${to.height/from.height})`,opacity:.25}],{duration:360,easing:'cubic-bezier(.22,.8,.25,1)',fill:'forwards'});motion.finished.then(()=>ghost.remove(),()=>ghost.remove());}
  };
  const pfBrand=$('.sidebar .brand');
  function pfOpenBrandFrame(e){e.preventDefault();if($('#viewer').open)return;const available=visiblePhotos().filter(p=>mediaKind(p)!=='video'&&previewSrc(p)),all=state.photos.filter(p=>mediaKind(p)!=='video'&&previewSrc(p)),photos=available.length?available:all;if(!photos.length){setError('Нет доступных фотографий для фоторамки.');return;}pfDirectFrame=true;openViewer(0,pfBrand,photos);pfFrameEnter();}
  pfBrand.addEventListener('click',pfOpenBrandFrame);pfBrand.addEventListener('keydown',e=>{if(e.code==='Space'){pfOpenBrandFrame(e);}});
  $('#viewer-close').addEventListener('click',closeViewer);
  $('#viewer').addEventListener('click',e=>{if(e.target.id==='viewer')closeViewer();});
  $('#viewer-prev').addEventListener('click',()=>openViewer(state.activeIndex-1));
  $('#viewer-next').addEventListener('click',()=>openViewer(state.activeIndex+1));
  document.addEventListener('keydown',e=>{
    if($('#viewer').open){
      if(e.key==='Escape'){e.preventDefault();if(!$('#vw-album-pop').hidden){$('#vw-album-pop').hidden=true;$('#vw-album').setAttribute('aria-expanded','false');return;}if($('#viewer').classList.contains('pf-frame-mode')){if(!pfFrameSettings.hidden){pfFrameCloseSettings();return;}pfFrameExit();return;}closeViewer();}
      else if(pfFrameDialog.classList.contains('pf-frame-mode')&&!pfFrameSettings.hidden){return;}
      else if(!e.target.closest('input,select,textarea,button')&&e.code==='Space'){e.preventDefault();if(pfFrameDialog.classList.contains('pf-frame-mode')){pfFramePlay(!pfFramePlaying);pfFrameReveal();}else closeViewer();}
      else if(!e.target.closest('input,select,textarea')&&(e.key==='ArrowLeft'||e.key==='ArrowRight')&&!$('#viewer-stage').classList.contains('zoomed')){
        e.preventDefault();const step=e.key==='ArrowLeft'?-1:1;if(pfFrameDialog.classList.contains('pf-frame-mode')){pfFrameStep(step);pfFrameSchedule();pfFrameReveal();}else openViewer(state.activeIndex+step);
      }
      return;
    }
    if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k'&&!$('#toolbar').hidden){e.preventDefault();search.focus();}
  });
  if(!hasNativeInvoke()){
    $('#source-button').hidden=true;
    $('#autostart-button').hidden=true;
    $('[data-view="organization"]').hidden=!pfDemoOrganization;
    $('#source-path').textContent='В браузерном режиме управление источниками доступно только в настольном приложении.';
  }
  if(hasNativeInvoke()){$('#organization-panel .organization-safety').textContent='Интеграционная сборка: доступен предпросмотр плана. Перемещение и откат файлов временно отключены до проверки согласованности SQLite.';}
  if(pfDemoOrganization){
    const panel=$('#organization-panel');const heading=panel.querySelector('.feature-heading');
    const note=document.createElement('p');note.className='feature-feedback';note.textContent='ДЕМОРЕЖИМ · Изменяются только имена и пути 80 демонстрационных записей в браузере. Доступа к файлам компьютера нет.';heading.append(note);
    $('#organization-root-button').textContent='Выбрать демомедиатеку';
    panel.querySelector('.organization-safety').textContent='Изменения сохраняются только после проверки плана и подтверждения. Новая тематическая папка появляется при переносе в неё снимка. Существующие записи не перезаписываются.';
    panel.querySelector('.organization-ack span').textContent='Я проверил план и подтверждаю изменение демонстрационных записей.';
    panel.querySelector('.organization-journals .feature-feedback').textContent='Доступен откат последней операции. После него можно отменить предыдущую.';
    const add=$('#organization-add-row');const example=document.createElement('button');example.type='button';example.textContent='Пример плана';add.before(example);
    example.onclick=()=>{const p=state.photos[0];if(!p)return;state.organizationMoves=[{from:p.relative_path,to:'Темы/Новая подборка/'+p.name}];renderOrganizationRows();invalidateOrganizationPreview();};
    $('#organization-preview-button').addEventListener('click',()=>{pfRefreshOrganizationPaths();});
  }
  loadPhotos();
})();

;
document.querySelectorAll('[data-sheet]').forEach(b=>b.addEventListener('click',()=>document.getElementById('sheet-'+b.dataset.sheet).showModal()));document.querySelectorAll('[data-close-sheet]').forEach(b=>b.addEventListener('click',()=>b.closest('dialog').close()));document.querySelector('.nav-toggle').onclick=()=>document.querySelector('.sidebar').classList.toggle('open');document.querySelectorAll('.nav-item[data-view]').forEach(b=>b.addEventListener('click',()=>document.querySelector('.sidebar').classList.remove('open')));document.querySelector('.thumb-size input').oninput=e=>document.documentElement.style.setProperty('--thumb',e.target.value+'px');
document.querySelectorAll('.sidebar .nav-item,.sidebar [data-sheet]').forEach(b=>b.addEventListener('click',()=>document.querySelector('.sidebar').classList.remove('open')));
;
document.addEventListener('click',function(e){var t=e.target.closest('.nav-toggle');if(t&&innerWidth>900){var shell=document.querySelector('.app-shell');var hidden=shell.classList.toggle('sidebar-hidden');t.setAttribute('aria-expanded',String(!hidden));t.setAttribute('aria-label',hidden?'Показать разделы':'Скрыть разделы');}});document.addEventListener('keydown',function(e){if((e.ctrlKey||e.metaKey)&&e.key===','){e.preventDefault();var b=document.querySelector('[data-sheet="settings-disclosure"]');if(b)b.click();}});
;
(()=>{const nav=document.querySelector('.primary-nav'),grid=document.querySelector('#photo-grid'),wrap=document.querySelector('.content-wrap');const albumPanel=document.querySelector('.album-panel');const albumButton=document.createElement('button');albumButton.className='nav-item';albumButton.innerHTML='<span>Альбомы</span>'; nav.insertBefore(albumButton,nav.children[2]);const switcher=document.createElement('div');switcher.className='v18-switch';switcher.innerHTML='<button type="button" aria-pressed="true">Классика</button><button type="button" aria-pressed="false">Фотостол</button>';document.querySelector('#toolbar').append(switcher);const archive=document.createElement('section');archive.className='v18-albums';archive.hidden=true;wrap.insertBefore(archive,grid);const tray=document.createElement('aside');tray.className='desk-tray';tray.hidden=true;grid.after(tray);let selected=new Set(),anchor=null,undo=[],busy=false,physicalMode=!!window.pfDeskPhysicalEnabled;const colorsDesk=['#79638f','#536c9e','#527c6d','#996780','#96794f'];function deskIconButton(label,paths){const button=document.createElement('button');button.type='button';button.className='pf-desk-icon';button.title=label;button.setAttribute('aria-label',label);button.innerHTML='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'+paths+'</svg>';return button}function trayRender(){tray.replaceChildren();const head=document.createElement('div');head.className='desk-head';const title=document.createElement('strong');title.textContent=physicalMode?'Папки':'Альбомы';const create=deskIconButton('Создать альбом','<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 11v6m-3-3h6"/>');create.title=physicalMode?'Создать физическую папку':'Создать альбом';create.setAttribute('aria-label',create.title);create.disabled=busy;create.onclick=async()=>{if(busy)return;if(!physicalMode){albumPanel.querySelector('[data-sheet="new-album"]').click();return;}busy=true;try{if(await window.pfDeskCreatePhysicalFolder())status.textContent='Папка создана.';}catch(e){status.textContent='Ошибка: '+(e.message||e);}finally{busy=false;trayRender();}};const arrange=deskIconButton('Разложить фотографии','<rect x="3" y="3" width="7" height="7" rx="1.3"/><rect x="14" y="3" width="7" height="7" rx="1.3"/><rect x="3" y="14" width="7" height="7" rx="1.3"/><rect x="14" y="14" width="7" height="7" rx="1.3"/>');arrange.onclick=()=>{for(const c of grid.querySelectorAll('.photo-card'))positions.delete(c.dataset.deskKey);deskHeights.delete(grid.dataset.pfDeskRenderedKey||grid.dataset.deskScope);persist();layout()};const back=deskIconButton('Отменить последнее действие','<path d="m9 4-6 6 6 6M3 10h11a6 6 0 0 1 6 6v3"/>');back.disabled=!undo.length||busy;back.onclick=async()=>{if(busy||!undo.length)return;busy=true;const group=undo.pop(),failed=[],physicalRestored=[];let restored=0;try{for(let i=0;i<group.length;i++){const item=group[i];try{if(await window.pfDeskUndo(item,item.physical===true)){restored++;if(item.physical)physicalRestored.push(item);}}catch(e){failed.push(...group.slice(i));break;}}if(failed.length)undo.push(failed);if(physicalRestored.length)await window.pfDeskVerifyUndo(physicalRestored);status.textContent=failed.length?'Возвращено: '+restored+' · не удалось отменить: '+failed.length:group.some(item=>item.physical&&!item.refreshOk)?'Файловая отмена выполнена, обновите каталог.':'Возвращено на стол: '+restored;}finally{busy=false;window.pfDeskRefresh();trayRender()}};const reset=deskIconButton('Показать разобранные (сохраняет альбомы)','<path d="M3 12a9 9 0 0 1 15.4-6.4L21 8m0-5v5h-5M21 12a9 9 0 0 1-15.4 6.4L3 16m0 5v-5h5"/>');reset.disabled=busy||!window.pfDeskHasSorted();reset.onclick=()=>{if(busy)return;const scope=grid.dataset.deskScope;if(!window.confirm('Показать разобранные фотографии на этом столе? Альбомы и физические пути не изменятся.'))return;const saved=window.pfDeskReset();undo=undo.map(group=>group.filter(item=>item.physical||item.scope!==scope)).filter(group=>group.length);status.textContent=saved?'Фотографии показаны. Альбомы и пути не изменены.':'Фотографии показаны, но настройки не сохранены.';trayRender()};const actions=document.createElement('div');actions.className='pf-desk-actions';actions.setAttribute('role','group');actions.setAttribute('aria-label','Действия фотостола');actions.append(create,arrange,back,reset);if(window.pfDeskPhysicalEnabled){const historyButton=deskIconButton('История файлов и копия каталога','<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>');historyButton.disabled=busy;historyButton.onclick=()=>window.pfDeskHistory();actions.append(historyButton);const metadataButton=deskIconButton('Изменить метаданные выделенных снимков','<path d="M12 20h9M4 16l-1 5 5-1L20 8l-4-4zM14 6l4 4"/>');metadataButton.disabled=busy;metadataButton.onclick=async()=>{if(busy)return;const uids=[...grid.querySelectorAll('.photo-card')].map(c=>c.dataset.photoUid).filter(uid=>selected.has(uid));if(!uids.length){status.textContent='Выделите один или несколько снимков.';return;}busy=true;try{if(await window.pfDeskEditMetadata(uids))status.textContent='Метаданные сохранены в каталоге.';}catch(e){status.textContent='Ошибка: '+(e.message||e);}finally{busy=false;trayRender();}};actions.append(metadataButton);}head.append(title,actions);tray.append(head);if(window.pfDeskPhysicalEnabled){const modes=document.createElement('div');modes.className='pf-desk-modes';for(const mode of [true,false]){const button=document.createElement('button');button.type='button';button.textContent=mode?'Папки на диске':'Альбомы';button.setAttribute('aria-pressed',String(physicalMode===mode));button.disabled=busy;button.onclick=()=>{physicalMode=mode;trayRender();};modes.append(button)}tray.append(modes)}if(!physicalMode)for(const [i,entry] of [...albumPanel.querySelectorAll('[data-open-album]')].entries()){const f=document.createElement('button');f.className='desk-folder';f.dataset.dropAlbum=entry.dataset.openAlbum;f.style.setProperty('--fc',colorsDesk[i%colorsDesk.length]);f.style.setProperty('--tilt',((i*5)%9-4)+'deg');const label=document.createElement('strong');label.textContent=entry.querySelector('.album-title')?.textContent||entry.textContent;const count=document.createElement('small');count.textContent=(entry.querySelector('.album-count')?.textContent||'0')+' фото';f.append(label,count);f.onclick=()=>entry.click();tray.append(f)}if(physicalMode){for(const folder of window.pfDeskPhysicalFolders()){const physical=document.createElement('button');physical.type='button';physical.className='desk-folder pf-physical-target';physical.dataset.dropPhysical='1';physical.dataset.folder=folder;physical.style.setProperty('--fc','#456e68');const label=document.createElement('strong');label.textContent=folder||'Корень';const sub=document.createElement('small');sub.textContent='Физическая папка · тест';physical.append(label,sub);physical.disabled=busy;physical.onclick=()=>{const visible=[...grid.querySelectorAll('.photo-card')].filter(c=>selected.has(c.dataset.photoUid));if(visible.length)drop(physical,visible[0],null);else status.textContent='Перетащите снимки или выделите их с Ctrl / Shift.';};tray.append(physical)}}tray.append(status)}const status=document.createElement('p');status.className='desk-status';status.setAttribute('role','status');status.textContent=window.pfDeskPhysicalEnabled?'Выберите папки или альбомы · Ctrl / Shift для группы':'Перетащите фото в альбом · Ctrl / Shift для выбора';window.addEventListener('pf-physical-folders',()=>{if(!tray.hidden)trayRender()});window.addEventListener('pf-physical-undo',event=>{undo=undo.map(group=>group.filter(item=>!item.physical||item.id!==event.detail.id)).filter(group=>group.length);if(!tray.hidden)trayRender()});new MutationObserver(()=>{if(albums)renderArchive();else if(!tray.hidden)trayRender()}).observe(document.querySelector('#album-list'),{childList:true,subtree:true});function mark(){for(const c of grid.querySelectorAll('.photo-card'))c.classList.toggle('desk-selected',selected.has(c.dataset.photoUid))}async function drop(f,c,ghost){
  if(busy){ghost?.remove();return}busy=true;
  const targetRect=f.getBoundingClientRect(),scope=grid.dataset.deskScope,id=f.dataset.dropAlbum;
  const visible=new Set([...grid.querySelectorAll('.photo-card')].map(el=>el.dataset.photoUid));
  const ids=(selected.has(c.dataset.photoUid)?[...selected]:[c.dataset.photoUid]).filter(uid=>visible.has(uid));
  const done=[],errors=[];
  try{
    if(f.dataset.dropPhysical){
      ghost?.remove();ghost=null;
      try{const result=await window.pfDeskPhysicalMove(scope,ids,f.dataset.folder||'');
        if(result){if(result.items.length)undo.push(result.items.slice().reverse());status.textContent=result.error?'Перенесено: '+result.items.length+' · '+result.error:'Перенесено: '+result.items.length+(result.items.every(item=>item.refreshOk)?' · можно отменить':' · обновите каталог');}
        else status.textContent='Перемещение отменено.';
      }catch(e){status.textContent='Ошибка: '+(e.message||e);}
      return;
    }
    for(const uid of ids){try{const item=await window.pfDeskSort(scope,id,uid);if(item)done.push(item);}catch(e){errors.push(e.message);}}
    if(done.length){undo.push(done);
      if(ghost&&!matchMedia('(prefers-reduced-motion: reduce)').matches){const a=ghost.getBoundingClientRect(),b=targetRect;const animation=ghost.animate([{translate:'0 0',opacity:1},{translate:(b.x+b.width/2-a.x-a.width/2)+'px '+(b.y+b.height/2-a.y-a.height/2)+'px',scale:.25,opacity:0}],{duration:260,easing:'cubic-bezier(.2,.8,.2,1)'});await animation.finished.catch(()=>{});}
      status.textContent='Распределено: '+done.length+' · оригиналы сохранены'+(errors.length?' · ошибок: '+errors.length:'')+(done.some(x=>!x.saved)?' · прогресс не сохранён на диск':'');
    }else status.textContent=errors.length?'Ошибка: '+errors[0]:'Выберите другой альбом';
  }finally{ghost?.remove();busy=false;selected.clear();anchor=null;window.pfDeskRefresh();mark();trayRender();}
}let desk=false,albums=false,dragged=false,lastDeskScope=null;let saved=[];try{saved=JSON.parse(localStorage.getItem('photoframe-desk-v32')||'[]')}catch(_){}const positions=new Map(Array.isArray(saved)?saved:[]),deskHeights=new Map();let z=1,zoom=1;const zoomBox=document.createElement('label');zoomBox.className='desk-zoom';zoomBox.hidden=true;zoomBox.innerHTML='<span>Масштаб</span><input type="range" min="65" max="150" value="100" aria-label="Масштаб фотостола"><output>100%</output>';switcher.after(zoomBox);const more=document.createElement('button');more.id='pf-desk-more';more.type='button';more.hidden=true;more.innerHTML='<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="6" width="13" height="14" rx="2"/><path d="M7 3h12a2 2 0 0 1 2 2v10M10.5 10v6M7.5 13h6"/></svg><span>Ещё · 0</span>';zoomBox.after(more);more.onclick=()=>{if(!busy)window.pfDeskMore()};zoomBox.oninput=()=>{zoom=Number(zoomBox.querySelector('input').value)/100;zoomBox.querySelector('output').value=Math.round(zoom*100)+'%';deskHeights.delete(grid.dataset.pfDeskRenderedKey||grid.dataset.deskScope);layout()};function persist(){try{localStorage.setItem('photoframe-desk-v32',JSON.stringify([...positions].slice(-10000)))}catch(_){}}function layout(){const scope=grid.dataset.deskScope;if(scope!==lastDeskScope){selected.clear();anchor=null;lastDeskScope=scope;}const allowed=['all','favorites','album','folders','memories','virtual'].includes(document.body.dataset.libraryView||'all');switcher.hidden=!allowed;grid.classList.toggle('v18-desk',desk&&allowed&&!albums);zoomBox.hidden=!grid.classList.contains('v18-desk');tray.hidden=zoomBox.hidden;more.hidden=zoomBox.hidden;wrap.classList.toggle('desk-sorting',!tray.hidden);if(!tray.hidden)trayRender();if(!grid.classList.contains('v18-desk')){grid.style.minHeight='';return;}const cards=[...grid.querySelectorAll('.photo-card')];const w=grid.clientWidth||1000;const cols=Math.max(2,Math.floor(w/210));const cw=Math.min(220,w/cols*.83)*zoom,stepX=w/cols,stepY=175*zoom,occupied=new Set();let changed=false;const keyFor=c=>(grid.dataset.deskScope||'all')+':'+c.dataset.photoUid;for(const c of cards){const pos=positions.get(keyFor(c));if(pos)occupied.add(Math.max(0,Math.round((pos[1]-25)/stepY))*cols+Math.max(0,Math.min(cols-1,Math.round((pos[0]-15)/stepX))));}let free=0;cards.forEach((c,i)=>{const key=(grid.dataset.deskScope||'all')+':'+(c.dataset.photoUid||i);c.dataset.deskKey=key;const p=window.pfDeskPhoto(c.dataset.photoUid);let date=c.querySelector('.desk-date');if(!date){date=document.createElement('span');date.className='desk-date';c.append(date)}const d=['exif','manual'].includes(p?.capture_date_source)?new Date(p.capture_date+'T00:00:00Z'):null;date.textContent=d&&!isNaN(d)?d.toLocaleDateString('ru-RU',{day:'numeric',month:'long',year:'numeric',timeZone:'UTC'}):'Дата неизвестна';let pos=positions.get(key);if(!pos){while(occupied.has(free))free++;const slot=free++;occupied.add(slot);pos=[Math.round((slot%cols)*stepX+15+(slot%3)*7),Math.floor(slot/cols)*stepY+25+(slot%3)*19];positions.set(key,pos);changed=true;}let hash=0;for(const ch of c.dataset.photoUid)hash=(Math.imul(hash,31)+ch.charCodeAt(0))|0;c.style.setProperty('--dx',Math.max(0,Math.min(w-cw,pos[0]))+'px');c.style.setProperty('--dy',pos[1]+'px');c.style.setProperty('--dw',cw+'px');c.style.setProperty('--dr',(Math.abs(hash)%21-10)+'deg');});if(changed)persist();const heightKey=grid.dataset.pfDeskRenderedKey||scope,minimum=Math.max(640,Math.ceil(cards.length/cols)*stepY+70,...cards.map(c=>(parseFloat(c.style.getPropertyValue('--dy'))||0)+cw+40));const height=Math.max(minimum,deskHeights.get(heightKey)||0);deskHeights.set(heightKey,height);grid.style.minHeight=height+'px';mark();}switcher.onclick=e=>{if(e.target.tagName!=='BUTTON')return;desk=e.target===switcher.lastElementChild;selected.clear();anchor=null;window.pfDeskSetMode(desk);[...switcher.children].forEach((b,i)=>b.setAttribute('aria-pressed',String(i===Number(desk))));layout();if(!desk)grid.style.minHeight='';};function leave(){if(!albums)return;albums=false;archive.hidden=true;wrap.classList.remove('pf-albums-active');albumButton.classList.remove('active');layout();}nav.addEventListener('click',e=>{if(e.target.closest('[data-view]'))leave()},true);albumButton.onclick=()=>{albums=true;archive.hidden=false;grid.classList.remove('v18-desk');tray.hidden=true;wrap.classList.remove('desk-sorting');wrap.classList.add('pf-albums-active');document.querySelector('#page-title').textContent='Альбомы';document.querySelector('#page-subtitle').textContent='';document.querySelectorAll('.nav-item.active').forEach(x=>x.classList.remove('active'));albumButton.classList.add('active');renderArchive();};function renderArchive(){const expanded=archive.querySelector('.v18-folder.open')?.dataset.albumId;archive.replaceChildren();const colors=['#79638f','#536c9e','#527c6d','#996780','#96794f'];const entries=[...albumPanel.querySelectorAll('[data-open-album]')];const newBtn=document.createElement('button');newBtn.textContent='+ Новый альбом';newBtn.onclick=()=>albumPanel.querySelector('[data-sheet="new-album"]').click();archive.append(newBtn);entries.forEach((entry,i)=>{const f=document.createElement('div');f.className='v18-folder';f.dataset.albumId=entry.dataset.openAlbum;f.style.setProperty('--fc',colors[i%colors.length]);const b=document.createElement('button');b.textContent=entry.querySelector('.album-title')?.textContent||entry.textContent;b.setAttribute('aria-expanded',String(expanded===entry.dataset.openAlbum));f.classList.toggle('open',expanded===entry.dataset.openAlbum);const body=document.createElement('div');body.className='v18-foldbody';const inner=document.createElement('div');const open=document.createElement('button');open.className='v18-open';open.textContent='Открыть альбом · '+(entry.querySelector('.album-count')?.textContent||'0')+' фото';open.onclick=()=>{leave();entry.click()};const covers=document.createElement('div');covers.className='v18-covers';for(const p of window.pfDeskAlbumPhotos(entry.dataset.openAlbum).slice(0,6)){if(p){const img=document.createElement('img');img.src=p.preview_url;img.alt=p.name;covers.append(img)}}inner.append(covers,open);body.append(inner);f.append(b,body);b.onclick=()=>{const was=f.classList.contains('open');archive.querySelectorAll('.v18-folder').forEach(x=>{x.classList.remove('open');x.firstElementChild.setAttribute('aria-expanded','false')});f.classList.toggle('open',!was);b.setAttribute('aria-expanded',String(!was))};archive.append(f)});if(!entries.length){const p=document.createElement('p');p.textContent='Создайте первый альбом';archive.append(p)}}function pfStartDeskDrag(e){
  const c=e.target.closest('.photo-card');
  if(!c||!grid.classList.contains('v18-desk')||e.target.closest('.favorite-button')||e.button!==0||e.isPrimary===false||busy)return;
  if(e.ctrlKey||e.shiftKey){e.preventDefault();return}
  const x=e.clientX,y=e.clientY,l=c.offsetLeft,t=c.offsetTop;
  let ghost=null,lastX=x,lastY=y,lastT=performance.now(),vx=0,vy=0,finished=false;
  dragged=false;
  const clamp=(a,b)=>[Math.max(0,Math.min(grid.clientWidth-c.offsetWidth,a)),Math.max(0,Math.min(grid.clientHeight-c.offsetHeight,b))];
  const place=p=>{c.style.setProperty('--dx',p[0]+'px');c.style.setProperty('--dy',p[1]+'px')};
  function targetAt(m){const f=document.elementFromPoint(m.clientX,m.clientY)?.closest('.desk-folder');return f&&!tray.hidden&&tray.contains(f)?f:null}
  function lift(){
    const rect=c.getBoundingClientRect(),width=c.offsetWidth,height=c.offsetHeight;
    ghost=document.createElement('div');ghost.className='pf-desk-drag-ghost';ghost.setAttribute('aria-hidden','true');
    ghost.style.width=width+'px';ghost.style.height=height+'px';
    ghost.style.left=(rect.left+(rect.width-width)/2)+'px';ghost.style.top=(rect.top+(rect.height-height)/2)+'px';
    const src=c.querySelector('.photo-thumb img'),photo=document.createElement('div');photo.className='pf-desk-ghost-photo';
    if(src){const img=document.createElement('img');img.src=src.currentSrc||src.src;img.alt='';img.draggable=false;photo.append(img)}
    const date=document.createElement('span');date.textContent=c.querySelector('.desk-date')?.textContent||'';
    ghost.append(photo,date);document.body.append(ghost);
    c.classList.add('pf-desk-source-lifted');c.style.zIndex=++z;
    try{c.setPointerCapture(e.pointerId)}catch(_){}
  }
  function move(m){
    if(finished||m.pointerId!==e.pointerId)return;
    const dx=m.clientX-x,dy=m.clientY-y;
    if(!ghost&&Math.hypot(dx,dy)<5)return;
    if(!ghost){dragged=true;lift()}
    if(m.cancelable)m.preventDefault();
    const now=performance.now(),dt=Math.max(8,now-lastT);vx=(m.clientX-lastX)/dt;vy=(m.clientY-lastY)/dt;lastX=m.clientX;lastY=m.clientY;lastT=now;
    ghost.style.transform=`translate3d(${dx}px,${dy}px,0)`;
    const target=targetAt(m);tray.querySelectorAll('.desk-folder').forEach(f=>f.classList.toggle('drop-active',f===target));
  }
  function finish(m){
    if(finished||(m.pointerId!==undefined&&m.pointerId!==e.pointerId))return;finished=true;
    window.removeEventListener('pointermove',move);window.removeEventListener('pointerup',finish);window.removeEventListener('pointercancel',finish);window.removeEventListener('blur',finish);window.removeEventListener('keydown',escape);
    c.classList.remove('pf-desk-source-lifted');
    try{if(c.hasPointerCapture(e.pointerId))c.releasePointerCapture(e.pointerId)}catch(_){}
    tray.querySelectorAll('.desk-folder').forEach(f=>f.classList.remove('drop-active'));
    if(ghost){
      const released=m.type==='pointerup',target=released?targetAt(m):null;
      if(target){drop(target,c,ghost);ghost=null}
      else if(released&&grid.classList.contains('v18-desk')){
        const rect=grid.getBoundingClientRect();
        if(m.clientX>=rect.left&&m.clientX<=rect.right&&m.clientY>=rect.top&&m.clientY<=rect.bottom){
          let pos=clamp(l+m.clientX-x,t+m.clientY-y),end=pos;
          if(performance.now()-lastT<90&&!matchMedia('(prefers-reduced-motion: reduce)').matches){
            end=clamp(pos[0]+Math.max(-120,Math.min(120,vx*95)),pos[1]+Math.max(-120,Math.min(120,vy*95)));
            c.animate([{translate:`${pos[0]-end[0]}px ${pos[1]-end[1]}px`},{translate:'0px 0px'}],{duration:280,easing:'cubic-bezier(.15,.7,.25,1)'});
          }
          place(end);positions.set(c.dataset.deskKey,end);persist();
        }
      }
      ghost?.remove();
    }
    setTimeout(()=>dragged=false,0);
  }
  function escape(m){if(m.key==='Escape'){m.preventDefault();finish({type:'cancel'})}}
  window.addEventListener('pointermove',move,{passive:false});window.addEventListener('pointerup',finish);window.addEventListener('pointercancel',finish);window.addEventListener('blur',finish);window.addEventListener('keydown',escape);
}
grid.addEventListener('pointerdown',pfStartDeskDrag);grid.addEventListener('click',e=>{if(grid.classList.contains('v18-desk')&&(e.ctrlKey||e.shiftKey)){const c=e.target.closest('.photo-card');if(c){const uid=c.dataset.photoUid;if(e.shiftKey&&anchor){const ids=[...grid.querySelectorAll('.photo-card')].map(x=>x.dataset.photoUid);const a=ids.indexOf(anchor),b=ids.indexOf(uid);if(a>=0)ids.slice(Math.min(a,b),Math.max(a,b)+1).forEach(x=>selected.add(x));else selected.add(uid)}else{selected.has(uid)?selected.delete(uid):selected.add(uid);anchor=uid}mark();e.preventDefault();e.stopImmediatePropagation();return}}if(dragged){e.preventDefault();e.stopImmediatePropagation()}},true);new MutationObserver(layout).observe(grid,{childList:true});new MutationObserver(layout).observe(document.body,{attributes:true,attributeFilter:['data-library-view']});window.addEventListener('resize',layout);layout()})();
;
document.addEventListener('DOMContentLoaded',()=>{const nav=document.querySelector('.primary-nav');if(!nav)return;const more=document.createElement('details');more.className='v23-more';more.innerHTML='<summary>Ещё ···</summary><div class="v23-menu"></div>';const menu=more.lastElementChild;for(const v of ['timeline','virtual']){const b=nav.querySelector('[data-view="'+v+'"]');if(b)menu.append(b)}const tools=nav.querySelector('.tools-disclosure')||document.querySelector('.sidebar .tools-disclosure');if(tools)menu.append(tools);nav.append(more);for(const [v,t] of [['all','Медиатека'],['folders','Папки'],['memories','Воспоминания']]){const b=nav.querySelector('[data-view="'+v+'"]');if(b&&b.children[1])b.children[1].textContent=t}menu.addEventListener('click',e=>{if(e.target.closest('button[data-view]'))more.open=false});document.addEventListener('pointerdown',e=>{if(!more.contains(e.target))more.open=false});document.addEventListener('keydown',e=>{if(e.key==='Escape')more.open=false});});
;
document.addEventListener('DOMContentLoaded',()=>{const r=document.getElementById('refresh-button'),t=document.getElementById('toolbar'),w=document.querySelector('.welcome-row');if(!r||!t||!w)return;function sync(){const compact=['all','favorites'].includes(document.body.dataset.libraryView);if(compact&&r.parentElement!==t)t.append(r);else if(!compact&&r.parentElement!==w)w.append(r)}new MutationObserver(sync).observe(document.body,{attributes:true,attributeFilter:['data-library-view']});sync()});
;
document.addEventListener('DOMContentLoaded',()=>{const nav=document.querySelector('.primary-nav'),more=nav.querySelector('.v23-more'),menu=more.querySelector('.v23-menu'),title=document.querySelector('.welcome-row>div'),count=document.querySelector('#result-count'),toolbar=document.querySelector('#toolbar'),refresh=document.querySelector('#refresh-button');title.append(count);more.querySelector('summary').textContent='⋯';more.querySelector('summary').setAttribute('aria-label','Дополнительные разделы');const all=nav.querySelector('[data-view="all"]');all.children[1].textContent='Все фотографии';const timeline=menu.querySelector('[data-view="timeline"]');if(timeline)nav.insertBefore(timeline,more);for(const v of ['folders','memories']){const b=nav.querySelector('[data-view="'+v+'"]');if(b)menu.prepend(b)}const settings=document.querySelector('.sidebar-bottom [data-sheet="settings-disclosure"]');if(settings)menu.append(settings);const album=[...nav.children].find(b=>b.classList.contains('nav-item')&&!b.dataset.view);const fav=nav.querySelector('[data-view="favorites"]');if(album&&fav)nav.insertBefore(album,fav);function align(){if(refresh.parentElement!==toolbar)toolbar.append(refresh)}new MutationObserver(()=>queueMicrotask(align)).observe(document.body,{attributes:true,attributeFilter:['data-library-view']});align();});
;

(()=>{let menu,owner;const check='<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m3 8 3 3 7-7"/></svg>';function close(focus=false){if(menu)menu.remove();if(owner){owner.setAttribute('aria-expanded','false');if(focus)owner.focus()}menu=owner=null}function init(s){if(s.classList.contains('pf-native'))return;let b=document.createElement('button');b.type='button';b.className='pf-select';b.setAttribute('aria-haspopup','listbox');b.setAttribute('aria-expanded','false');b.setAttribute('aria-label',s.getAttribute('aria-label')||s.parentElement.textContent.trim()||'Выбор');let t=document.createElement('span');b.append(t);const fieldName=b.getAttribute('aria-label');function sync(){t.textContent=s.selectedOptions[0]?.textContent||'Выберите';b.disabled=s.disabled;b.setAttribute('aria-label',fieldName+': '+t.textContent);b.title='Выбрать: '+fieldName} s.classList.add('pf-native');s.tabIndex=-1;s.setAttribute('aria-hidden','true');s.after(b);s.addEventListener('change',sync);new MutationObserver(sync).observe(s,{childList:true,subtree:true,attributes:true});sync();b.onclick=()=>{if(owner===b){close(true);return}close();owner=b;b.setAttribute('aria-expanded','true');menu=document.createElement('div');menu.className='pf-menu';menu.setAttribute('role','listbox');(s.closest('dialog[open]')||document.body).append(menu);for(const o of s.options){let q=document.createElement('button');q.type='button';q.className='pf-option';q.setAttribute('role','option');q.setAttribute('aria-selected',String(o.selected));q.disabled=o.disabled;let label=document.createElement('span');label.textContent=o.textContent;q.append(label);if(o.selected)q.insertAdjacentHTML('beforeend',check);q.onclick=()=>{s.value=o.value;s.dispatchEvent(new Event('change',{bubbles:true}));sync();close(true)};menu.append(q)}let r=b.getBoundingClientRect();menu.style.minWidth=r.width+'px';menu.style.left=Math.max(8,Math.min(r.left,innerWidth-menu.offsetWidth-8))+'px';menu.style.top=(r.bottom+6+menu.offsetHeight>innerHeight?Math.max(8,r.top-menu.offsetHeight-6):r.bottom+6)+'px';(menu.querySelector('[aria-selected=true]')||menu.firstElementChild)?.focus()};b.addEventListener('keydown',e=>{if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();b.click()}});b.addEventListener("focus",sync)}document.querySelectorAll('select').forEach(init);document.addEventListener('pointerdown',e=>{if(menu&&!menu.contains(e.target)&&!owner.contains(e.target))close()},true);document.addEventListener('keydown',e=>{if(!menu)return;if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();close(true)}else if(['ArrowDown','ArrowUp','Home','End'].includes(e.key)){e.preventDefault();let a=[...menu.querySelectorAll('button:not(:disabled)')],i=a.indexOf(document.activeElement);a[e.key==='Home'?0:e.key==='End'?a.length-1:(i+(e.key==='ArrowDown'?1:-1)+a.length)%a.length]?.focus()}},true);window.addEventListener('resize',()=>close());})();

;
document.addEventListener('DOMContentLoaded',()=>{const t=document.querySelector('.v23-menu .tools-disclosure>summary');if(!t)return;t.innerHTML='<svg class="pfs-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="4" y="7" width="16" height="13" rx="2" fill="none"/><path d="M3 4h18v3H3zM9 12h6" fill="none"/></svg><span>Управление архивом</span><svg class="v29-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>';});
;
(()=>{const g=document.querySelector('#photo-grid'),more=document.querySelector('.v23-more');let pending=0;function layout(){pending=0;const view=document.body.dataset.libraryView||'all';document.querySelector('.v23-more')?.classList.toggle('current',!!document.querySelector('.v23-more .nav-item.active'));const enabled=!['exact','perceptual','organization'].includes(view)&&!g.classList.contains('list-view')&&!g.classList.contains('v18-desk');g.classList.toggle('justified',enabled);if(!enabled||!g.clientWidth)return;const W=g.clientWidth,gap=8;const slider=document.querySelector('.thumb-size input');const target=Math.max(110,Math.min(380,Number(slider?.value)||200));let row=[],sum=0;function flush(last){if(!row.length)return;const h=Math.min(last?target*1.15:Infinity,(W-gap*(row.length-1))/sum);row.forEach(([c,r])=>{c.style.setProperty('--jw',Math.floor(h*r)+'px');c.style.setProperty('--jh',Math.floor(h)+'px')});row=[];sum=0}for(const c of g.children){if(!c.classList.contains('photo-card')){flush(true);continue}const im=c.querySelector('img');let r=im?.naturalWidth&&im.naturalHeight?im.naturalWidth/im.naturalHeight:Number(c.dataset.ratio)||1.33;r=Math.max(.2,Math.min(5,r));row.push([c,r]);sum+=r;if(sum*target+gap*(row.length-1)>=W)flush(false)}flush(true)}function schedule(){if(!pending)pending=requestAnimationFrame(layout)}new MutationObserver(schedule).observe(g,{childList:true,attributes:true,attributeFilter:['class']});new ResizeObserver(schedule).observe(g);g.addEventListener('load',schedule,true);document.addEventListener('input',schedule);new MutationObserver(schedule).observe(document.body,{attributes:true,attributeFilter:['data-library-view']});schedule()})();
;
document.addEventListener('DOMContentLoaded',()=>{const more=document.querySelector('.v23-more');if(more){more.querySelector('summary').innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>';const sync=()=>more.classList.toggle('current',!!more.querySelector('.nav-item.active'));new MutationObserver(sync).observe(more,{subtree:true,attributes:true,attributeFilter:['class']});sync();}const g=document.querySelector('#photo-grid'),sw=document.querySelector('.v18-switch');if(sw&&g&&!matchMedia('(prefers-reduced-motion: reduce)').matches){let before;sw.addEventListener('click',()=>{before=new Map([...g.querySelectorAll('.photo-card')].map(c=>[c,c.getBoundingClientRect()]));},true);sw.addEventListener('click',()=>requestAnimationFrame(()=>requestAnimationFrame(()=>{for(const [c,a] of before||[]){const b=c.getBoundingClientRect();if(!b.width||!a.width)continue;const t=getComputedStyle(c).transform;c.animate([{transform:`translate(${a.x-b.x}px,${a.y-b.y}px) scale(${a.width/b.width},${a.height/b.height})`},{transform:t==='none'?'none':t}],{duration:420,easing:'cubic-bezier(.22,.8,.25,1)'});}})));}});
;

(()=>{let chosen={};try{chosen=JSON.parse(localStorage.getItem('pf-cover-v1')||'{}')}catch{}
let menu;const albumIds=()=>[...document.querySelectorAll('#album-list [data-open-album]')].map(e=>e.dataset.openAlbum);
function list(id){return window.pfDeskAlbumPhotos(id)}
function close(){menu?.remove();menu=null}
function choose(e,id){e.preventDefault();close();const images=list(id);if(!images.length)return;menu=document.createElement('div');menu.className='pf-album-cover-menu';menu.setAttribute('role','menu');const auto=document.createElement('button');auto.textContent='Автоматическая обложка';auto.onclick=()=>{delete chosen[id];save();close();decorate()};menu.append(auto);for(const p of images){const b=document.createElement('button'),im=document.createElement('img');im.src=p.preview_url;im.alt='';b.append(im,document.createTextNode('Сделать обложкой · '+p.name));b.onclick=()=>{chosen[id]=p.photo_uid;save();close();decorate()};menu.append(b)}document.body.append(menu);menu.style.left=Math.max(8,Math.min(e.clientX,innerWidth-menu.offsetWidth-8))+'px';menu.style.top=Math.max(8,Math.min(e.clientY,innerHeight-menu.offsetHeight-8))+'px'}
function save(){try{localStorage.setItem('pf-cover-v1',JSON.stringify(chosen))}catch{}}
function decorate(){const ids=albumIds();for(const [i,b] of [...document.querySelectorAll('.v18-albums .v18-folder>button,.desk-folder')].entries()){const id=b.dataset.dropAlbum||b.closest('.v18-folder')?.dataset.albumId;if(!id)continue;const available=list(id),cover=available.find(p=>p.photo_uid===chosen[id])||available.find(p=>p.exif?.width>=p.exif?.height)||available[0],other=available.find(p=>p!==cover);const key=[id,cover?.photo_uid,other?.photo_uid].join(':');if(b.dataset.pfCover!==key){b.dataset.pfCover=key;b.querySelector('.pf-cover-stack')?.remove();if(cover){const stack=document.createElement('span');stack.className='pf-cover-stack';stack.setAttribute('aria-hidden','true');for(const p of [other,cover].filter(Boolean)){const im=document.createElement('img');im.src=p.preview_url;im.alt='';stack.append(im)}b.prepend(stack)}}if(!b.dataset.pfContext){b.dataset.pfContext='1';b.addEventListener('contextmenu',e=>choose(e,id))}}}
let pending=false;const schedule=()=>{if(!pending){pending=true;requestAnimationFrame(()=>{pending=false;decorate()})}};new MutationObserver(schedule).observe(document.querySelector('.content-wrap'),{childList:true,subtree:true});document.addEventListener('click',e=>{if(menu&&!menu.contains(e.target))close()});document.addEventListener('keydown',e=>{if(e.key==='Escape')close()});schedule();
})();

;
(()=>{const key='photoframe.palette.v1';let value='retro';try{const saved=localStorage.getItem(key);if(saved==='lavender'||saved==='retro')value=saved}catch(_){}const buttons=[...document.querySelectorAll('[data-pf-palette-choice]')];function apply(next){document.body.dataset.pfPalette=next;buttons.forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.pfPaletteChoice===next)))}apply(value);buttons.forEach(b=>b.addEventListener('click',()=>{value=b.dataset.pfPaletteChoice;apply(value);try{localStorage.setItem(key,value)}catch(_){}}))})();
} else { document.body.textContent='PhotoFrame: этот интерфейс работает только внутри локального приложения.'; }
