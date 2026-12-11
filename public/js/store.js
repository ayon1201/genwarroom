/*
 * Connects the dashboard to this app's server: shared documents, live updates and the
 * signed-in user. The dashboard calls window.claude.use('db') and window.claude.use('user').
 */
(function () {
  'use strict';
  const H = { 'Content-Type': 'application/json', 'X-GS': '1' };
  const err = (code, message) => Object.assign(new Error(message), { code, message });
  async function api(url, opts) {
    let r;
    try { r = await fetch(url, Object.assign({ credentials: 'same-origin' }, opts)); }
    catch (e) { throw err('unavailable', 'Cannot reach the server.'); }
    if (r.status === 401) { location.href = '/login'; throw err('revoked', 'Please log in.'); }
    let body = null; try { body = await r.json(); } catch (e) { /* empty */ }
    if (!r.ok) throw err(r.status === 413 ? 'quota_exceeded' : r.status === 429 ? 'resource_exhausted' : r.status >= 500 ? 'unavailable' : 'invalid_argument', (body && body.error) || 'Request failed.');
    return body;
  }
  const meta = { fromCache: false, hasPendingWrites: false };
  const docSnap = (id, d) => ({ id, exists: !!d.exists, data: () => d.exists ? d.data : undefined, metadata: meta });

  /* live updates: one event stream, many listeners keyed by collection */
  const subs = new Map();
  let es = null;
  function stream() {
    if (es) return;
    es = new EventSource('/api/db/stream');
    es.addEventListener('change', e => { try { const m = JSON.parse(e.data); for (const fn of (subs.get(m.col) || [])) fn(); } catch (x) { /* ignore */ } });
    es.onerror = () => { /* the browser reconnects by itself */ };
  }
  function listen(col, fn) {
    stream();
    let t = null; const run = () => { clearTimeout(t); t = setTimeout(fn, 150); };
    if (!subs.has(col)) subs.set(col, new Set());
    subs.get(col).add(run);
    return () => subs.get(col).delete(run);
  }
  const poke = col => { for (const fn of (subs.get(col) || [])) fn(); };
  const colOf = p => p.split('/').slice(0, -1).join('/');

  function docRef(path) {
    const id = path.split('/').pop();
    const write = async (op, data) => { await api('/api/db/write', { method: 'POST', headers: H, body: JSON.stringify({ op, path, data }) }); poke(colOf(path)); };
    return {
      id, path,
      get: async () => docSnap(id, await api('/api/db/doc?path=' + encodeURIComponent(path))),
      set: data => write('set', data),
      update: data => write('update', data),
      delete: () => write('delete'),
      collection: sub => colRef(path + '/' + sub),
      onSnapshot(next, onErr) {
        let live = true;
        const load = async () => { try { const d = await api('/api/db/doc?path=' + encodeURIComponent(path)); if (live) next(docSnap(id, d)); } catch (e) { if (live && onErr && e.code !== 'unavailable') onErr(e); } };
        load(); const off = listen(colOf(path), load);
        return () => { live = false; off(); };
      },
    };
  }
  function colRef(path) {
    const getAll = async () => {
      const r = await api('/api/db/col?path=' + encodeURIComponent(path));
      const docs = r.docs.map(d => docSnap(d.id, { exists: true, data: d.data }));
      return { docs, size: docs.length, empty: !docs.length, docChanges: () => [], metadata: meta };
    };
    return {
      path,
      doc: id => docRef(path + '/' + (id || Math.random().toString(36).slice(2) + Date.now().toString(36))),
      add: async data => { const r = await api('/api/db/write', { method: 'POST', headers: H, body: JSON.stringify({ op: 'add', path, data }) }); poke(path); return docRef(path + '/' + r.id); },
      get: getAll,
      onSnapshot(next, onErr) {
        let live = true;
        const load = async () => { try { const s = await getAll(); if (live) next(s); } catch (e) { if (live && onErr && e.code !== 'unavailable') onErr(e); } };
        load(); const off = listen(path, load);
        return () => { live = false; off(); };
      },
    };
  }
  const dbApi = { doc: docRef, collection: colRef };

  /* the signed-in user */
  let mePromise = null;
  const me = () => mePromise || (mePromise = api('/api/me').then(r => r.user));
  let namesAt = 0, names = {};
  async function loadNames() {
    if (Date.now() - namesAt < 30000) return names;
    const r = await api('/api/users/names'); names = {}; for (const u of r.users) names[u.id] = u.name; namesAt = Date.now(); return names;
  }
  const userApi = {
    id: async () => (await me()).id,
    me: async () => { const u = await me(); return { id: u.id, name: u.name }; },
    isOwner: async () => (await me()).role === 'admin',
    canEdit: async () => (await me()).role === 'admin',
    can: async what => what === 'data.write' ? (await me()).role !== 'viewer' : null,
    profiles: async ids => { const n = await loadNames(); const out = {}; for (const id of ids) out[id] = { id, name: n[id] || '' }; return out; },
  };

  window.claude = { use: async name => name === 'db' ? dbApi : name === 'user' ? userApi : null };

  /* account controls in the dashboard's top bar */
  function mountBar() {
    const host = document.querySelector('.ctl');
    if (!host) return;
    me().then(u => {
      const wrap = document.createElement('span');
      wrap.className = 'inl';
      const who = document.createElement('a');
      who.href = '/account'; who.className = 'btn sm'; who.textContent = u.name + (u.role === 'admin' ? ' · Admin' : u.role === 'viewer' ? ' · View only' : '');
      const out = document.createElement('button');
      out.className = 'sm'; out.type = 'button'; out.textContent = 'Log out';
      out.addEventListener('click', async () => { try { await api('/api/logout', { method: 'POST', headers: H, body: '{}' }); } catch (e) { /* ignore */ } location.href = '/login'; });
      wrap.append(who, out); host.append(wrap);
    }).catch(() => {});
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountBar); else mountBar();
  window.GSApi = api;
})();
