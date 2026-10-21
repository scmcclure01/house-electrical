// File System Access API: open and save the house JSON in place (Chrome/Edge only).
// Recently used file handles are kept in IndexedDB so "Open recent" works across sessions
// (per browser: a new computer or browser starts with an empty list).

import { migrate, validate } from './model.js';

const PICKER_OPTS = {
  types: [{ description: 'House electrical JSON', accept: { 'application/json': ['.json'] } }],
  excludeAcceptAllOption: false,
};

export const supported = 'showOpenFilePicker' in window;

let currentHandle = null;
export function currentFileName() { return currentHandle?.name ?? null; }
export function clearHandle() { currentHandle = null; }

// --- IndexedDB (tiny key/value store for the handle) ---
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('house-electrical', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function kvSet(key, value) {
  const db = await idb();
  await new Promise((res, rej) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(value, key);
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  });
}
async function kvGet(key) {
  const db = await idb();
  return new Promise((res, rej) => {
    const req = db.transaction('kv').objectStore('kv').get(key);
    req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error);
  });
}

async function ensurePermission(handle, mode) {
  const opts = { mode };
  if ((await handle.queryPermission(opts)) === 'granted') return true;
  return (await handle.requestPermission(opts)) === 'granted';
}

const RECENT_MAX = 6;

async function loadRecent() {
  try {
    const list = (await kvGet('recent')) ?? [];
    const legacy = await kvGet('lastHandle'); // single-file memory from earlier versions
    if (legacy && !list.length) list.push(legacy);
    return list;
  } catch { return []; }
}

async function rememberRecent(handle) {
  const rest = [];
  for (const h of await loadRecent()) {
    try { if (!(await h.isSameEntry(handle))) rest.push(h); } catch { rest.push(h); }
  }
  await kvSet('recent', [handle, ...rest].slice(0, RECENT_MAX));
}

// Names of recently used files, newest first.
export async function recentFiles() { return (await loadRecent()).map(h => h.name); }

export async function clearRecent() { await kvSet('recent', []); await kvSet('lastHandle', null); }

async function readHandle(handle) {
  const file = await handle.getFile();
  const raw = JSON.parse(await file.text());
  const { doc, readOnly, warning } = migrate(raw);
  const problems = validate(doc);
  currentHandle = handle;
  await rememberRecent(handle);
  return { doc, readOnly, warning, problems, name: handle.name };
}

export async function openFile() {
  const [handle] = await window.showOpenFilePicker(PICKER_OPTS);
  return readHandle(handle);
}

// Open the i-th recent file (needs a click for the browser's permission prompt).
export async function openRecent(i) {
  const handle = (await loadRecent())[i];
  if (!handle) throw new Error('That file is no longer in the recent list.');
  if (!(await ensurePermission(handle, 'readwrite'))) throw new Error('Permission to the file was not granted.');
  try {
    return await readHandle(handle);
  } catch (err) {
    if (err?.name === 'NotFoundError') {
      const rest = (await loadRecent()).filter((_, k) => k !== i);
      await kvSet('recent', rest);
      throw new Error(`${handle.name} has been moved or deleted, so it was removed from the recent list.`);
    }
    throw err;
  }
}

function serialize(doc) {
  doc.meta.modified = new Date().toISOString();
  return JSON.stringify(doc, null, 2) + '\n';
}

async function writeHandle(handle, doc) {
  if (!(await ensurePermission(handle, 'readwrite'))) throw new Error('Permission to write the file was not granted.');
  const w = await handle.createWritable();
  await w.write(serialize(doc));
  await w.close();
}

// Save in place; falls back to Save As when no file is open yet. Returns the file name.
export async function saveFile(doc) {
  if (!currentHandle) return saveFileAs(doc);
  await writeHandle(currentHandle, doc);
  return currentHandle.name;
}

export async function saveFileAs(doc) {
  const handle = await window.showSaveFilePicker({
    ...PICKER_OPTS,
    suggestedName: `${(doc.meta.name || 'house').replace(/[^\w\- ]+/g, '').trim() || 'house'}.json`,
  });
  await writeHandle(handle, doc);
  currentHandle = handle;
  await rememberRecent(handle);
  return handle.name;
}
