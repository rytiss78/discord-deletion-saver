// ==UserScript==
// @name         Discord Deletion Saver
// @namespace    strata.workspace
// @version      1.8.0
// @description  Saves observed Discord deletions and available photos to a folder on your computer
// @match        https://discord.com/*
// @run-at       document-idle
// @noframes
// @grant        none
// ==/UserScript==
(() => {
  'use strict';

  // ---------- IndexedDB (folder handle + message records survive reloads) ----------
  const idb = (() => {
    let dbp;
    const open = () => dbp || (dbp = new Promise((res, rej) => {
      const rq = indexedDB.open('nmSaver', 1);
      rq.onupgradeneeded = () => rq.result.createObjectStore('kv');
      rq.onsuccess = () => res(rq.result);
      rq.onerror = () => rej(rq.error);
    }));
    return {
      async get(key) {
        const db = await open();
        return new Promise((resolve, reject) => {
          const req = db.transaction('kv').objectStore('kv').get(key);
          req.onsuccess = () => resolve(req.result ?? null);
          req.onerror = () => reject(req.error);
        });
      },
      async set(key, value) {
        const db = await open();
        return new Promise((resolve, reject) => {
          const tx = db.transaction('kv', 'readwrite');
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
          tx.objectStore('kv').put(value, key);
        });
      }
    };
  })();
  const DIR_KEY = 'folderHandle';
  const REC_KEY = 'records';
  const ACK_KEY = 'ackCount'; // how many records had been "seen" at the last panel open
  const MAX_REC = 1000;

  // ---------- state ----------
  let dirHandle = null;      // FileSystemDirectoryHandle (the chosen folder)
  let imagesDir = null;      // <folder>/images subdir handle
  let records = [];          // all saved deletion records (mirrored to IndexedDB)
  let ackCount = 0;          // records counted as "checked"; badge = records.length - ackCount
  let pending = [];          // records not yet written to the jsonl file
  let flushTimer = null;
  let panelOpen = false;
  let subscribed = false;
  let lastErr = null;
  let lastDelete = null;

  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const sanitize = (s) => String(s || '').replace(/[^\w.\- ]/g, '_').slice(0, 100);
  let storageError = '', diskError = '';
  let historyLoaded = false;
  function storageFailed(error) {
    storageError = 'Browser storage error. Changes may not survive reload. ' + String(error);
    render();
  }

  // ---------- folder (File System Access API) ----------
  async function ensureDirs() {
    if (!dirHandle) return false;
    try { imagesDir = await dirHandle.getDirectoryHandle('images', { create: true }); return true; }
    catch (e) { imagesDir = null; diskError = String(e); return false; }
  }
  async function folderReady() {
    if (!dirHandle) return false;
    try { return (await dirHandle.queryPermission({ mode: 'readwrite' })) === 'granted'; }
    catch (e) { return false; }
  }
  async function requestAccess() { // must be called directly from a click
    if (!dirHandle) return false;
    try { return (await dirHandle.requestPermission({ mode: 'readwrite' })) === 'granted'; }
    catch (e) { return false; }
  }
  async function chooseFolder() {
    try {
      const h = await window.showDirectoryPicker({ id: 'discord-deletions', mode: 'readwrite' });
      if (writing) await writing;
      if (processing.size) {
        diskError = 'Wait for photo downloads to finish before changing folders.';
        render();
        return;
      }
      releasePreviews();
      imagesDir = null;
      dirHandle = h;
      await idb.set(DIR_KEY, h).catch(storageFailed);
      if (!(await requestAccess())) { render(); return; } // user must click "Allow" next
      await ensureDirs();
      await flush();
      render();
    } catch (e) { if (e.name !== 'AbortError') { diskError = String(e); render(); } }
  }

  // ---------- writing to disk ----------
  async function writeFile(handle, data, appendAt = null) {
    const stream = await handle.createWritable({ keepExistingData: appendAt !== null });
    try {
      if (appendAt !== null) await stream.seek(appendAt);
      await stream.write(data);
      await stream.close();
    } catch (error) {
      await stream.abort().catch(() => {});
      throw error;
    }
  }

  async function writeJsonl(batch) {
    const fh = await dirHandle.getFileHandle('deleted-messages.jsonl', { create: true });
    const file = await fh.getFile();
    const have = new Set();
    // Scan incrementally so large archives don't need a second in-memory copy.
    function index(line) {
      try {
        const record = JSON.parse(line);
        if (record?.id) have.add(record.id);
      } catch { /* preserve malformed lines as-is */ }
    }
    const reader = file.stream().pipeThrough(new TextDecoderStream()).getReader();
    let tail = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const lines = (tail + value).split('\n');
        tail = lines.pop();
        lines.forEach(index);
      }
    } finally { reader.releaseLock(); }
    if (tail) index(tail);
    const lines = [];
    for (const record of batch) {
      if (!record.id || have.has(record.id)) continue;
      have.add(record.id);
      lines.push(JSON.stringify({ ...record, saved: true }));
    }
    if (lines.length) await writeFile(fh, (tail ? '\n' : '') + lines.join('\n') + '\n', file.size);
  }

  function isImage(att) {
    return /^image\/(png|jpeg|gif|webp|bmp|avif)$/i.test(att.content_type || '') ||
      /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(att.filename || '');
  }
  // Limit simultaneous network requests and image blobs during large deletions.
  const photoQueue = [];
  let activePhotos = 0;
  async function saveImage(rec, att, index) {
    if (activePhotos >= 4) await new Promise(resolve => photoQueue.push(resolve));
    else activePhotos++;
    try { return await downloadPhoto(rec, att, index); }
    finally {
      if (photoQueue.length) photoQueue.shift()();
      else activePhotos--;
    }
  }
  async function downloadPhoto(rec, att, index) {
    const filename = sanitize(att.filename || 'image');
    const suffix = /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(filename) ? '' : '.bin';
    const name = [sanitize(rec.id), index, filename + suffix].join('_');
    // Candidate URLs: signed proxy first, then the plain URL. Fetched WITHOUT credentials —
    // Discord's CDN only allows anonymous cross-origin reads (Access-Control-Allow-Origin:*),
    // so a credentialed fetch is CORS-blocked. Try each in turn; first HTTP 200 wins.
    const urls = [];
    const addUrl = (u) => { if (u && !urls.includes(u)) urls.push(u); };
    addUrl(att.proxy_url); addUrl(att.url);
    for (const url of urls) {
      try {
        const source = new URL(url);
        if (source.protocol !== 'https:' || !['media.discordapp.net', 'cdn.discordapp.com'].includes(source.hostname)) continue;
        const r = await fetch(source, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15000) });
        if (!r.ok) continue;
        const blob = await r.blob();
        if (dirHandle && imagesDir && await folderReady()) {
          const fh = await imagesDir.getFileHandle(name, { create: true });
          await writeFile(fh, blob);
          return 'images/' + name;
        }
        // fallback: no folder set yet -> normal browser download
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 30000);
        return '(downloaded) ' + name;
      } catch (e) { /* CORS/network error — try the next URL */ }
    }
    return null;
  }
  let writing = null;
  const processing = new Set();
  async function drain() {
    diskError = '';
    if (!pending.length || !await folderReady()) return;
    // A missing images directory should not prevent writing message text.
    if (!imagesDir) await ensureDirs();
    while (true) {
      const batch = pending.filter(r => !processing.has(r));
      if (!batch.length) return;
      const write = () => writeJsonl(batch);
      if (navigator.locks) await navigator.locks.request('nmSaver-jsonl', write);
      else await write();
      const done = new Set(batch);
      pending = pending.filter(r => !done.has(r));
      batch.forEach(r => { r.saved = true; });
      await persistRecords();
    }
  }
  function flush() {
    clearTimeout(flushTimer);
    flushTimer = null;
    if (!writing) writing = drain().catch(error => {
      diskError = String(error);
    }).finally(() => {
      writing = null;
      render();
    });
    return writing;
  }
  function queueFlush() {
    if (!flushTimer) flushTimer = setTimeout(flush, 1500);
  }
  function persistRecords() {
    if (!historyLoaded) return Promise.resolve();
    // Keep unsaved records even after they leave the visible history.
    const visible = new Set(records);
    return idb.set(REC_KEY, records.concat(pending.filter(r => !visible.has(r)))).catch(storageFailed);
  }

  // ---------- delete capture ----------
  // Discord's MESSAGE_DELETE events only carry { channelId, id } (bulk: { channelId, ids }).
  // The full message is resolved from the live MessageStore first, then from our own
  // create/update cache — the same technique Vencord's MessageLogger(Enhanced) uses.
  let msgStore = null;            // MessageStore module (getMessage)
  const msgCache = new Map();     // "channelId:id" -> slim plain-object copy of the message
  const CACHE_MAX = 3000;
  const seenDeletes = new Set();  // dedupe guard

  function slimMessage(m, previous) {
    if (!m || typeof m !== 'object') return null;
    if (typeof m.toJS === 'function') { try { m = m.toJS(); } catch (e) { return null; } } // Immutable Record -> plain
    if (!m.id || !m.channel_id) return null;
    const a = { ...previous?.author, ...m.author };
    const attachments = m.attachments ?? previous?.attachments ?? [];
    const content = m.content ?? previous?.content ?? '';
    const flags = m.flags ?? previous?.flags ?? 0;
    return {
      id: m.id, channel_id: m.channel_id, guild_id: m.guild_id ?? previous?.guild_id ?? null,
      content, flags, type: m.type,
      timestamp: m.timestamp ?? previous?.timestamp, edited_timestamp: m.edited_timestamp ?? previous?.edited_timestamp ?? null,
      author: { id: a.id, username: a.username, global_name: a.global_name || null, discriminator: a.discriminator, bot: !!a.bot },
      attachments: Array.from(attachments, x => ({
        id: x.id, filename: x.filename, url: x.url, proxy_url: x.proxy_url,
        content_type: x.content_type || null, size: x.size || 0
      }))
    };
  }

  function rememberMessage(m) {
    const s = slimMessage(m, msgCache.get(m?.channel_id + ':' + m?.id));
    if (!s) return;
    const key = s.channel_id + ':' + s.id;
    msgCache.delete(key); // keep Map order = oldest first
    msgCache.set(key, s);
    if (msgCache.size > CACHE_MAX) msgCache.delete(msgCache.keys().next().value);
  }

  function resolveMessage(channelId, id) {
    let m = null;
    try { if (msgStore) m = msgStore.getMessage(channelId, id); } catch (e) { }
    const cached = msgCache.get(channelId + ':' + id);
    return slimMessage(m, cached) || cached || null;
  }

  let refreshQueued = false;
  function refreshHistory() {
    if (refreshQueued) return;
    refreshQueued = true;
    queueMicrotask(() => {
      refreshQueued = false;
      persistRecords();
      if (historyLoaded) idb.set(ACK_KEY, ackCount).catch(storageFailed);
      render();
    });
  }

  async function saveDeletedMessage(m, fallback) {
    try {
      if (m && ((m.flags || 0) & 64) === 64) return; // ephemeral (slash-command reply) — ignore
      const src = m || fallback || {};
      const rec = {
        ts: Date.now(),
        id: src.id || fallback.id,
        guild: src.guild_id || fallback.guildId || null,
        channel: src.channel_id || fallback.channelId,
        author: src.author ? (src.author.global_name || src.author.username || src.author.id || "?") : '?',
        content: src.content || '',
        attachments: (src.attachments || []).map(a => a.filename),
        images: [],
        imgFail: 0,
        edited: !!src.edited_timestamp,
        unavailable: !m // deleted message we never saw the content of
      };
      const photos = (src.attachments || []).filter(isImage);
      rec.imgFail = photos.length;
      records.unshift(rec);
      if (records.length > MAX_REC) {
        records.pop();
        ackCount = Math.max(0, ackCount - 1);
      }
      pending.push(rec);
      refreshHistory();
      if (photos.length) {
        processing.add(rec);
        try {
          for (const [index, att] of photos.entries()) {
            const saved = await saveImage(rec, att, index);
            if (saved) {
              rec.images.push(saved);
              rec.imgFail--;
            }
          }
        } finally {
          processing.delete(rec);
          refreshHistory();
        }
      }
    } catch (error) { lastErr = String(error); }
    finally { queueFlush(); }
  }

  function onMessageDelete(payload) {
    const { channelId, id, guildId } = payload || {};
    if (!channelId || !id || seenDeletes.has(id)) return;
    lastDelete = { channelId, id, guildId: guildId || null, at: Date.now() };
    seenDeletes.add(id);
    if (seenDeletes.size > 5000) seenDeletes.delete(seenDeletes.values().next().value);
    const m = resolveMessage(channelId, id);
    msgCache.delete(channelId + ':' + id);
    void saveDeletedMessage(m, { id, channelId, guildId });
  }

  function onMessageDeleteBulk(payload) {
    // Resolve every message before Discord's original dispatch removes the batch.
    if (!Array.isArray(payload?.ids)) return;
    for (const id of payload.ids) onMessageDelete({ ...payload, id });
  }

  // ---------- flux capture ----------
  // In this build Discord's FluxDispatcher.subscribe() is intercepted (Vencord), so a plain
  // subscribe never fires. Instead we locate the real FluxDispatcher instance by its internal
  // shape and wrap its dispatch() method — the single object every gateway event flows through.
  function findDispatcher() {
    const cache = {};
    try { window.webpackChunkdiscord_app.push([[Math.random()], {}, (r) => Object.assign(cache, r.c)]); }
    catch (e) { return null; }
    const seen = new Set();
    const cands = [];
    const consider = (obj) => {
      if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return;
      if (typeof obj.dispatch !== 'function' || typeof obj.subscribe !== 'function') return;
      if (!obj._actionHandlers || !obj._subscriptions || !obj._waitQueue) return; // genuine flux shape
      if (seen.has(obj)) return;
      seen.add(obj);
      cands.push(obj);
    };
    for (const id in cache) {
      const ex = cache[id] && cache[id].exports;
      if (!ex) continue;
      consider(ex);
      try { consider(ex.default); for (const k in ex) consider(ex[k]); } catch (e) { }
    }
    if (!cands.length) return null;
    // Prefer the true instance: class 'I' in current builds, plus the richest internal fields.
    let best = null, bestScore = -1;
    for (const c of cands) {
      let s = 0;
      const ctor = (c.constructor && c.constructor.name) || '';
      if (ctor === 'I') s += 10;
      if (c._processingWaitQueue) s += 2;
      if (c._currentDispatchActionType !== undefined) s += 2;
      if (c._interceptors) s += 1;
      if (c.actionLogger) s += 1;
      if (c.functionCache) s += 1;
      if (s > bestScore) { bestScore = s; best = c; }
    }
    return best;
  }

  function subscribe() {
    if (subscribed) return true;
    let d = null;
    try { d = findDispatcher(); } catch (e) { lastErr = 'findDispatcher: ' + String((e && e.stack) || e); return false; }
    if (!d) { lastErr = lastErr || 'dispatcher not found'; return false; }

    // best-effort: MessageStore module, used as a first-chance resolver inside resolveMessage
    if (!msgStore) {
      try {
        const V = window.Vencord;
        if (V && V.Webpack && V.Webpack.findByProps) {
          const ms = V.Webpack.findByProps('getMessage', 'getMessages');
          if (ms && typeof ms.getMessage === 'function') msgStore = ms;
        }
      } catch (e) { }
    }

    if (d.__nmSaverPatched) { subscribed = true; return true; }
    const orig = d.dispatch;
    d.dispatch = function (...args) {
      try {
        const action = args[0];
        const type = action && action.type;
        if (type === 'MESSAGE_CREATE' || type === 'MESSAGE_UPDATE') rememberMessage(action.message);
        else if (type === 'MESSAGE_DELETE') onMessageDelete(action);
        else if (type === 'MESSAGE_DELETE_BULK') onMessageDeleteBulk(action);
      } catch (e) { lastErr = String((e && e.stack) || e); }
      return orig.apply(d, args); // always forward — never break Discord
    };
    d.__nmSaverPatched = true;
    subscribed = true;
    return true;
  }

  // ---------- UI ----------
  let btn, panel, listEl, statusEl, mountEl;
  function buildUI() {
    const css = document.createElement('style');
    css.textContent = `
#nds-mount{display:flex;justify-content:center;margin:8px 0}
#nds-mount.nds-fallback{position:fixed;right:18px;bottom:96px;z-index:9998;margin:0}
#nds-btn{position:relative;display:flex;align-items:center;justify-content:center;border:none;cursor:pointer;
  background:transparent;color:#80848e;padding:0;transition:filter .1s}
#nds-btn:hover{filter:brightness(1.4)}
#nds-badge{position:absolute;top:-3px;right:-3px;background:#ed4245;color:#fff;border-radius:10px;font:700 11px sans-serif;padding:1px 6px;min-width:18px;text-align:center}
#nds-panel{position:fixed;left:76px;top:0;bottom:0;z-index:9998;width:min(680px,calc(100vw - 84px));display:none;flex-direction:column;
  background:#2b2d31;color:#dbdee1;border-right:1px solid #1e1f22;box-shadow:8px 0 30px rgba(0,0,0,.45);font:13px/1.45 "Segoe UI",sans-serif}
#nds-panel.open{display:flex}
#nds-head{padding:12px 16px;background:#1e1f22;font-weight:700;display:flex;justify-content:space-between;align-items:center;flex:none}
#nds-body{padding:12px 16px;overflow-y:auto}
#nds-status{margin-bottom:10px;padding:8px 10px;border-radius:8px;background:#1e1f22;font-size:12px}
#nds-status.ok{border-left:3px solid #3ba55d}
#nds-status.no{border-left:3px solid #ed4245}
.nds-row{display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap}
.nds-button{background:#5865f2;color:#fff;border:none;border-radius:6px;padding:7px 12px;cursor:pointer;font-weight:600;font-size:12px}
.nds-button:hover{background:#4752c4}
.nds-button.green{background:#3ba55d}.nds-button.green:hover{background:#2d8a4a}
.nds-day{margin-bottom:10px}
.nds-day>summary{cursor:pointer;padding:8px 10px;background:#1e1f22;border-radius:8px;font-weight:700;list-style:none;display:flex;justify-content:space-between;align-items:center}
.nds-day>summary::-webkit-details-marker{display:none}
.nds-day>summary:hover{background:#232428}
.nds-day .cnt{color:#949ba4;font-weight:400;font-size:12px}
.nds-item{margin:6px 0;background:#1e1f22;border-radius:8px;overflow:hidden}
.nds-item>summary{cursor:pointer;padding:8px 10px;display:flex;gap:8px;align-items:baseline;list-style:none;flex-wrap:wrap}
.nds-item>summary::-webkit-details-marker{display:none}
.nds-item>summary:hover{background:#232428}
.nds-item .who{font-weight:700}
.nds-item .meta{color:#949ba4;font-size:11px}
.nds-item .inner{padding:2px 10px 10px}
.nds-item .txt{white-space:pre-wrap;word-break:break-word;margin-bottom:6px}
.nds-imgs{display:flex;flex-wrap:wrap;gap:8px;margin-top:6px}
.nds-imgs img{width:110px;height:110px;object-fit:cover;border-radius:8px;cursor:pointer;background:#111}
.nds-ph{width:110px;height:110px;border-radius:8px;background:#232428;color:#949ba4;display:flex;align-items:center;justify-content:center;font-size:11px;text-align:center;padding:6px}
.nds-empty{color:#949ba4;text-align:center;padding:14px}`;
    document.head.appendChild(css);

    btn = document.createElement('button');
    btn.id = 'nds-btn';
    btn.title = 'Deletion Saver — open to view saved messages & reset the new-deletions counter';
    btn.innerHTML = '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M4 20h16"/></svg><span id="nds-badge" style="display:none">0</span>';
    mountEl = document.createElement('div');
    mountEl.id = 'nds-mount';
    mountEl.appendChild(btn);

    panel = document.createElement('div');
    panel.id = 'nds-panel';
    panel.innerHTML = `
      <div id="nds-head"><span>Deletion Saver</span><span style="cursor:pointer" id="nds-x">✕</span></div>
      <div id="nds-body">
        <div id="nds-status"></div>
        <div class="nds-row" id="nds-actions"></div>
        <input id="nds-search" type="search" aria-label="Search history" placeholder="Search messages, authors, channels or files" style="box-sizing:border-box;width:100%;margin-bottom:10px;padding:9px;background:#1e1f22;color:inherit;border:1px solid #52555c;border-radius:6px">
        <div id="nds-list"></div>
      </div>`;
    document.body.appendChild(panel);
    listEl = panel.querySelector('#nds-list');
    statusEl = panel.querySelector('#nds-status');
    panel.querySelector('#nds-search').addEventListener('input', render);
    listEl.addEventListener('click', (e) => {
      const im = e.target.closest('img[data-path]');
      if (!im?.src) return;
      // Keep local files in an image context, even if a file was replaced on disk.
      const dialog = document.createElement('dialog');
      const photo = document.createElement('img');
      photo.src = im.src;
      photo.style.cssText = 'max-width:85vw;max-height:85vh;display:block';
      dialog.appendChild(photo);
      dialog.addEventListener('click', () => dialog.close());
      dialog.addEventListener('close', () => dialog.remove());
      document.body.appendChild(dialog);
      dialog.showModal();
    });

    btn.addEventListener('click', () => {
      panelOpen = !panelOpen;
      panel.classList.toggle('open', panelOpen);
      if (panelOpen) { ackCount = records.length; idb.set(ACK_KEY, ackCount).catch(storageFailed); } // opening = "I've checked" → badge resets
      render();
    });
    panel.querySelector('#nds-x').addEventListener('click', () => { panelOpen = false; panel.classList.remove('open'); render(); });
  }

  // ---------- server-list mounting ----------
  // The icon lives in the guild (server) list, in the unused space below the last server.
  // Several selector strategies (Discord changes its DOM), and a throttled MutationObserver
  // re-inserts it whenever Discord re-renders the list or removes it.
  function findGuildList() {
    // Current build: items are tagged data-list-item-id="guildsnav___…"; the scrollable list
    // is the innermost container that also holds the +/Discover buttons.
    const a = document.querySelector('[data-list-item-id^="guildsnav___"],[data-list-item-id^="guilds-"]');
    const b = document.querySelector('[data-list-item-id$="guild-discover-button"],[data-list-item-id$="create-join-button"]');
    if (a && b) {
      let e = a.parentElement;
      while (e && e !== document.body) { if (e.contains(b)) return e; e = e.parentElement; }
    }
    // Older builds: <ul>-based lists
    let ul = document.querySelector('ul[aria-label*="server" i]');
    if (!ul && a) ul = a.closest('ul');
    if (ul) return ul;
    // Last resort: the guild nav itself
    return document.querySelector('nav[class*="guilds_"]');
  }
  function mountUI() {
    const ul = findGuildList();
    if (ul) {
      if (mountEl.parentElement !== ul || !mountEl.isConnected) {
        mountEl.classList.remove('nds-fallback');
        ul.appendChild(mountEl);
        blend();
      }
      return true;
    }
    return false;
  }
  // Make the icon visually indistinguishable from the neighbouring +/Discover buttons:
  // copy size, corner radius, background and glyph colour from the live sibling element.
  function blend() {
    if (!btn) return;
    const sib = document.querySelector('[data-list-item-id$="create-join-button"],[data-list-item-id$="guild-discover-button"]');
    if (!sib) return;
    let pick = sib;
    for (const c of [sib, ...sib.querySelectorAll('div')]) {
      const bg = getComputedStyle(c).backgroundColor;
      if (bg && bg !== 'rgba(0, 0, 0, 0)') { pick = c; break; }
    }
    const cs = getComputedStyle(pick);
    const st = btn.style;
    st.width = cs.width; st.height = cs.height;
    st.borderRadius = cs.borderRadius;
    st.background = cs.backgroundColor;
    st.color = cs.color;
    st.boxShadow = 'none';
    const svg = sib.querySelector('svg');
    if (svg) {
      const scs = getComputedStyle(svg);
      const col = scs.fill && scs.fill !== 'none' ? scs.fill : scs.color;
      const mine = btn.querySelector('svg');
      if (mine) mine.style.color = col;
    }
  }
  let mountObserver = null;
  let moScheduled = false;
  let mountStart = 0;
  function ensureMount() {
    if (!mountStart) mountStart = Date.now();
    const ok = mountUI();
    // safety net: if no server list is found within 5 seconds, float the icon at the
    // old bottom-right position instead of silently losing the feature
    if (!ok && !mountEl.classList.contains('nds-fallback') && Date.now() - mountStart > 5000) {
      mountEl.classList.add('nds-fallback');
      document.body.appendChild(mountEl);
    }
    if (!mountObserver && document.body) {
      mountObserver = new MutationObserver(() => {
        if (moScheduled) return;
        moScheduled = true;
        requestAnimationFrame(() => { moScheduled = false; ensureMount(); });
      });
      mountObserver.observe(document.body, { childList: true, subtree: true });
    }
    return ok;
  }

  // ---------- list helpers (grouping, channel names, image previews) ----------
  const chNames = new Map();
  let chStore;
  function chName(id) {
    if (!id) return '?';
    if (chNames.has(id)) return chNames.get(id) || id;
    let name = null;
    try {
      if (!chStore && window.Vencord && Vencord.Webpack && Vencord.Webpack.findByProps) chStore = Vencord.Webpack.findByProps('getChannel');
      if (chStore && typeof chStore.getChannel === 'function') {
        const c = chStore.getChannel(id);
        const j = c && (typeof c.toJS === 'function' ? c.toJS() : c);
        if (j) name = j.name || null;
      }
    } catch (e) { }
    chNames.set(id, name);
    return name || id;
  }

  const objUrlCache = new Map(); // saved path -> object URL (for previews)
  let revision = 0;
  function releasePreviews() {
    for (const url of objUrlCache.values()) URL.revokeObjectURL(url);
    objUrlCache.clear();
  }
  async function previewUrl(path, version) {
    if (!path.startsWith('images/')) return null;
    if (objUrlCache.has(path)) return objUrlCache.get(path);
    if (!imagesDir || !(await folderReady())) return null;
    try {
      const fh = await imagesDir.getFileHandle(path.split('/').pop());
      const f = await fh.getFile();
      if (revision !== version) return null;
      if (objUrlCache.has(path)) return objUrlCache.get(path);
      const u = URL.createObjectURL(f);
      objUrlCache.set(path, u);
      return u;
    } catch (e) { return null; }
  }

  function itemEl(r) {
    const det = document.createElement('details');
    det.className = 'nds-item';
    const time = new Date(r.ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    det.innerHTML = `<summary>
        <span class="who">${esc(r.author)}</span>
        <span class="meta">#${esc(chName(r.channel))}</span>
        <span class="meta">${time}</span>
        ${r.edited ? '<span class="meta">edited</span>' : ''}
        ${r.unavailable ? '<span class="meta">no content</span>' : ''}
        ${r.images.length ? `<span class="meta">${r.images.length} photo(s)</span>` : ''}
      </summary>
      <div class="inner">
        ${r.content ? `<div class="txt">${esc(r.content)}</div>` : '<div class="txt"><i>(no text)</i></div>'}
        ${r.attachments.length ? `<div class="meta">attachments: ${r.attachments.map(esc).join(', ')}</div>` : ''}
        ${r.images.length ? `<div class="nds-imgs">${r.images.map(p => `<img data-path="${esc(p)}" title="${esc(p)}" alt="saved photo">`).join('')}</div>` : ''}
        ${r.imgFail ? `<div class="meta">⚠ ${r.imgFail} image(s) failed to download</div>` : ''}
      </div>`;
    det.dataset.id = r.id;
    det.ontoggle = () => { if (det.open) fillImages(det, revision); };
    return det;
  }

  async function fillImages(container, version) {
    for (const img of container.querySelectorAll('img[data-path]:not([src])')) {
      if (revision !== version) return;
      const u = await previewUrl(img.dataset.path, version);
      if (u) img.src = u;
      else {
        const ph = document.createElement('div');
        ph.className = 'nds-ph';
        ph.textContent = 'Preview unavailable';
        img.replaceWith(ph);
      }
    }
  }

  async function render() {
    if (!btn) return;
    // Badge = deletions that arrived since the panel was last opened ("new since you checked").
    // Opening the panel marks everything as checked → badge resets.
    const badge = btn.querySelector('#nds-badge');
    const fresh = Math.max(0, records.length - ackCount);
    if (fresh) { badge.style.display = ''; badge.textContent = fresh > 99 ? '99+' : fresh; }
    else badge.style.display = 'none';

    const version = ++revision;
    if (!panelOpen) {
      releasePreviews();
      listEl.replaceChildren();
      return;
    }
    const ready = await folderReady();
    if (version !== revision) return;
    const warnings = [
      !subscribed && (lastErr ? 'Capture unavailable. ' + lastErr : 'Waiting for Discord events.'),
      storageError, diskError,
      dirHandle && !ready && 'Folder locked. Allow access to resume saving.'
    ].filter(Boolean);
    statusEl.className = ready && !warnings.length ? 'ok' : 'no';
    statusEl.textContent = [
      dirHandle ? 'Folder: ' + dirHandle.name : 'No folder selected. Photos may download separately.',
      pending.length ? pending.length + ' waiting to be saved.' : ready ? 'No pending writes.' : '',
      ...warnings
    ].filter(Boolean).join(' ');

    const actions = panel.querySelector('#nds-actions');
    actions.innerHTML = '';
    if (!dirHandle || (ready && pending.length)) {
      const pick = document.createElement('button');
      pick.className = 'nds-button green';
      pick.textContent = dirHandle ? '💾 Write pending now' : '📁 Choose save folder';
      pick.addEventListener('click', async () => {
        if (!dirHandle) { await chooseFolder(); }
        else { if (!(await folderReady()) && !(await requestAccess())) { render(); return; } await ensureDirs(); await flush(); }
      });
      actions.appendChild(pick);
    }
    if (dirHandle && !ready) {
      const allow = document.createElement('button');
      allow.className = 'nds-button';
      allow.textContent = '🔓 Allow access';
      allow.addEventListener('click', async () => { if (await requestAccess()) { await ensureDirs(); await flush(); } render(); });
      actions.appendChild(allow);
    }
    if (dirHandle) {
      const change = document.createElement('button');
      change.className = 'nds-button';
      change.textContent = 'Change folder';
      change.disabled = !!writing || !!processing.size;
      change.onclick = chooseFolder;
      actions.appendChild(change);
    }
    const exp = document.createElement('button');
    exp.className = 'nds-button';
    exp.textContent = '⬇ Export history + pending (JSON)';
    exp.addEventListener('click', () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify([...new Set([...records, ...pending])], null, 2)], { type: 'application/json' }));
      a.download = 'deleted-messages-export.json';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    });
    actions.appendChild(exp);

    if (records.length) {
      const clr = document.createElement('button');
      clr.className = 'nds-button';
      clr.textContent = '🧹 Clear list';
      clr.disabled = !!writing || !!processing.size;
      clr.title = 'Remove saved entries from the browser only — files already on disk are kept';
      clr.addEventListener('click', async () => {
        if (writing || processing.size) return;
        if (!confirm('Clear browser history and discard any pending records? Files already written to disk are NOT deleted.')) return;
        releasePreviews();
        records.length = 0;
        pending.length = 0;
        ackCount = 0;
        await Promise.all([idb.set(REC_KEY, []), idb.set(ACK_KEY, 0)]).catch(storageFailed);
        render();
      });
      actions.appendChild(clr);
    }

    const expanded = new Set([...listEl.querySelectorAll('.nds-item[open]')].map(el => el.dataset.id));
    const days = new Map([...listEl.querySelectorAll('.nds-day')].map(el => [el.dataset.day, el.open]));
    listEl.innerHTML = '';
    if (!records.length) {
      listEl.innerHTML = '<div class="nds-empty">No deletions recorded yet.</div>';
      return;
    }
    // group by calendar day, newest first; each day is a collapsible section
    const groups = new Map();
    const query = panel.querySelector('#nds-search').value.trim().toLowerCase();
    for (const r of records) {
      if (query && ![r.content, r.author, r.channel, chName(r.channel), ...r.attachments]
        .some(value => String(value ?? '').toLowerCase().includes(query))) continue;
      const d = new Date(r.ts);
      const key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    if (!groups.size) listEl.textContent = 'No matching deletions.';
    let gi = 0;
    for (const [key, recs] of groups) {
      const det = document.createElement('details');
      det.className = 'nds-day';
      det.dataset.day = key;
      det.open = days.get(key) ?? (gi === 0);
      gi++;
      const label = new Date(key + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
      det.innerHTML = `<summary><span>${esc(label)}</span><span class="cnt">${recs.length} deleted</span></summary>`;
      for (const r of recs) {
        const item = itemEl(r);
        item.open = expanded.has(String(r.id));
        det.appendChild(item);
      }
      listEl.appendChild(det);
    }

  }

  // ---------- local diagnostics ----------
  window.__nmSaver = {
    get records() { return structuredClone(records); },
    get pendingCount() { return pending.length; },
    get cacheSize() { return msgCache.size; },
    get subscribed() { return subscribed; },
    get folder() { return dirHandle ? dirHandle.name : null; },
    get lastErr() { return lastErr; },
    get lastDelete() { return lastDelete; },
    cacheHas: (ch, id) => msgCache.has(ch + ':' + id),
    flushNow: async () => { if (!(await folderReady())) return 'not-ready'; await ensureDirs(); await flush(); return diskError || (pending.length ? 'pending' : 'ok'); }
  };

  // ---------- boot ----------
  async function init() {
    buildUI();
    try {
      const h = await idb.get(DIR_KEY);
      if (h && typeof h.getDirectoryHandle === 'function') {
        dirHandle = h;
        if (await folderReady()) await ensureDirs();
      }
      const loaded = (await idb.get(REC_KEY)) || [];
      records = loaded;
      pending = records.filter(r => !r.saved);
      for (const r of records.slice(0, 5000)) seenDeletes.add(r.id);
      records = records.slice(0, MAX_REC);
      historyLoaded = true;
      // Badge baseline: previously-acknowledged count, or "everything already checked"
      // on first run, so old history never badges.
      const ack = await idb.get(ACK_KEY);
      ackCount = Number.isFinite(ack) ? Math.min(ack, records.length) : records.length;
    } catch (e) { storageFailed(e); }
    if (pending.length) queueFlush();
    render();
    // mount the icon in the server list (retry until Discord renders it)
    let mtries = 0;
    const tryMount = () => { if (ensureMount() || ++mtries > 60) return; setTimeout(tryMount, 2000); };
    tryMount();
    // subscribe (retry until Vencord/webpack is ready)
    let tries = 0;
    const trySub = () => {
      try {
        if (subscribe()) { lastErr = null; render(); return; }
      } catch (error) { lastErr = String(error); }
      if (++tries <= 30) setTimeout(trySub, 2000);
      else {
        statusEl.title = lastErr || '';
        render();
      }
    };
    trySub();
  }
  if (document.readyState === 'complete' || document.readyState === 'interactive') init();
  else window.addEventListener('load', init);
})();