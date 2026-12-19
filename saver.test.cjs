const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { JSDOM } = require('jsdom');
const { IDBFactory } = require('fake-indexeddb');
const source = readFileSync(__dirname + '/discord-saver.user.js', 'utf8');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await wait(10);
  }
  assert.fail('Timed out waiting for ' + check);
}

async function start(t, indexedDB = new IDBFactory()) {
  const { window: w } = new JSDOM('<nav class="guilds_test"></nav>', {
    url: 'https://discord.com/', runScripts: 'outside-only', pretendToBeVisual: true
  });
  t.after(() => w.close());
  const files = new Map();
  class Folder {
    name = 'Test';
    async requestPermission() { return 'granted'; }
    async queryPermission() { return 'granted'; }
    async getDirectoryHandle() { return this; }
    async getFileHandle(name) {
      return {
        getFile: async () => new Blob([files.get(name) || '']),
        createWritable: async ({ keepExistingData }) => {
          let data = keepExistingData ? files.get(name) || '' : '';
          return {
            seek(position) { assert.equal(position, Buffer.byteLength(data)); },
            async write(chunk) { data += typeof chunk === 'string' ? chunk : await chunk.text(); },
            async close() {
              if (files.fail) throw new Error('Disk full');
              files.set(name, data);
            },
            async abort() {}
          };
        }
      };
    }
  }
  const store = new Map();
  const dispatcher = {
    _actionHandlers: {}, _subscriptions: {}, _waitQueue: [], subscribe() {},
    dispatch(action) {
      if (action.type === 'MESSAGE_DELETE_BULK') store.clear();
      return 'forwarded';
    }
  };
  Object.assign(w, {
    indexedDB, structuredClone, TextDecoderStream,
    webpackChunkdiscord_app: { push: ([,,cb]) => cb({ c: { a: { exports: dispatcher } } }) },
    Vencord: { Webpack: { findByProps: () => ({ getMessage: (_, id) => store.get(id) }) } },
    showDirectoryPicker: async () => new Folder()
  });
  w.eval(source);
  const api = w.__nmSaver;
  await until(() => api.subscribed);
  const find = selector => w.document.querySelector(selector);
  async function choose() {
    find('#nds-btn').click();
    await until(() => find('#nds-actions button'));
    find('#nds-actions button').click();
    await until(() => find('#nds-actions').textContent.includes('Change folder'));
    find('#nds-btn').click();
  }
  const send = (type, fields) => dispatcher.dispatch({ type, channelId: 'c', ...fields });
  return { w, api, send, files, find, store, choose };
}
const message = (id, fields) => ({ id, channel_id: 'c', content: 'hello', ...fields });

test('partial edits, long text, duplicate events, ephemeral replies and searchable escaped UI', async t => {
  const { send, api, find, w } = await start(t);
  const content = '<img src=x>' + 'a'.repeat(3000);
  send('MESSAGE_CREATE', { message: message('1', { content, author: { username: 'Alice' } }) });
  send('MESSAGE_UPDATE', { message: { id: '1', channel_id: 'c', edited_timestamp: '2026-01-01' } });
  send('MESSAGE_CREATE', { message: message('2', { flags: 64 }) });
  send('MESSAGE_DELETE_BULK', { ids: ['1', '2', '1'] });
  send('MESSAGE_DELETE', { id: '1' });
  assert.equal(api.records.length, 1);
  assert.equal(api.records[0].content, content);
  assert.equal(api.records[0].author, 'Alice');
  assert.equal(api.records[0].edited, true);
  find('#nds-btn').click();
  await until(() => find('.nds-item'));
  assert.equal(find('.txt img'), null);
  const search = find('#nds-search');
  search.value = 'missing';
  search.dispatchEvent(new w.Event('input'));
  await until(() => !find('.nds-item'));
  search.value = 'alice';
  search.dispatchEvent(new w.Event('input'));
  await until(() => find('.nds-item'));
});

test('bulk snapshots before dispatch, repeated image names, non-image files', async t => {
  const { send, store, api, files, choose, w } = await start(t);
  await choose();
  const image = { filename: 'photo.png', url: 'https://cdn.discordapp.com/image' };
  const calls = [];
  w.fetch = async (url, options) => {
    calls.push(options.credentials);
    await wait(25);
    return new Response('image data');
  };
  store.set('1', message('1', { attachments: [image, image, { filename: 'notes.txt' }] }));
  store.set('2', message('2'));
  assert.equal(send('MESSAGE_DELETE_BULK', { ids: ['1', '2'] }), 'forwarded');
  assert.equal(api.records[0].content, 'hello');
  assert.equal(api.pendingCount, 2);
  await until(() => api.records[1].images.length === 2);
  assert.equal(api.records[1].imgFail, 0);
  assert.equal(new Set(api.records[1].images).size, 2);
  assert.deepEqual(calls, ['omit', 'omit']);
  assert.equal(files.size, 2);
});

test('failed write, manual retry, dedupe and UTF-8 append without final newline', async t => {
  const { send, files, api, choose } = await start(t);
  await choose();
  const path = 'deleted-messages.jsonl';
  const original = 'broken\n{"id":"1","content":"🌈"}';
  files.set(path, original);
  files.fail = true;
  send('MESSAGE_DELETE_BULK', { ids: ['1', '2'] });
  assert.match(await api.flushNow(), /Disk full/);
  assert.equal(api.pendingCount, 2);
  assert.equal(files.get(path), original);
  files.fail = false;
  await Promise.all([api.flushNow(), api.flushNow()]);
  assert.equal(api.pendingCount, 0);
  const data = files.get(path);
  assert.ok(data.startsWith(original + '\n'));
  assert.equal(data.split('\n').length, 4);
  assert.equal(JSON.parse(data.split('\n')[2]).id, '2');
});

test('unsaved history survives a reload beyond the display limit', async t => {
  const db = new IDBFactory();
  const first = await start(t, db);
  first.send('MESSAGE_DELETE_BULK', { ids: Array.from({ length: 1002 }, (_, i) => String(i)) });
  await wait(0);
  const second = await start(t, db);
  assert.equal(second.api.records.length, 1000);
  assert.equal(second.api.pendingCount, 1002);
});

test('untrusted URLs are skipped and a missing photo does not block text', async t => {
  const { w, send, api, choose, files } = await start(t);
  await choose();
  let requests = 0;
  w.fetch = async () => { requests++; return new Response('', { status: 404 }); };
  send('MESSAGE_CREATE', { message: message('3', { attachments: [
    { filename: 'invalid.png', url: 'https://example.org/a.png' },
    { filename: 'gone.png', url: 'https://cdn.discordapp.com/gone.png' }
  ] }) });
  send('MESSAGE_DELETE', { id: '3' });
  await until(() => requests === 1);
  assert.equal(await api.flushNow(), 'ok');
  const saved = JSON.parse(files.get('deleted-messages.jsonl'));
  assert.equal(saved.content, 'hello');
  assert.equal(saved.imgFail, 2);
});

test('visible badge increments even when a full history evicts its oldest record', async t => {
  const db = new IDBFactory();
  const first = await start(t, db);
  first.send('MESSAGE_DELETE_BULK', { ids: Array.from({ length: 1000 }, (_, i) => String(i)) });
  await wait(0);
  const request = db.open('nmSaver', 1);
  await new Promise((resolve, reject) => {
    request.onsuccess = () => {
      const tx = request.result.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(1000, 'ackCount');
      tx.oncomplete = resolve;
      tx.onabort = reject;
    };
    request.onerror = reject;
  });
  const { send, find } = await start(t, db);
  send('MESSAGE_DELETE', { id: 'new' });
  await until(() => find('#nds-badge').textContent === '1');
  assert.equal(find('#nds-badge').style.display, '');
});
