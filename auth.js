/* ================= Аккаунты и таблица лидеров =================
   Хранилище — та же бесплатная Firebase Realtime Database, что и резервный
   канал связи (своего сервера нет). Если база недоступна, всё работает
   локально: аккаунты и рекорды лежат в localStorage этого браузера.

   ВАЖНО про безопасность: правила базы открыты (.read/.write true), поэтому
   это «домашняя» регистрация, а не банковская. Пароль не хранится в открытом
   виде — только SHA-256 от соли и пароля, но подменить чужие записи теоретически
   может любой, у кого есть ссылка на базу. */
(() => {
  'use strict';

  const FB_DEFAULT = 'https://tetris-duel-10100-default-rtdb.europe-west1.firebasedatabase.app';
  const NS = '/tduel25';
  const LS_USERS = 'tdUsers';
  const LS_SESSION = 'tdSession';

  function base() {
    try {
      const q = new URLSearchParams(location.search).get('db');
      if (q) return q.replace(/\/+$/, '');
      const ls = localStorage.getItem('tdDb');
      if (ls) return ls.replace(/\/+$/, '');
    } catch (e) {}
    return FB_DEFAULT;
  }

  // ключ записи в базе: Firebase не любит . # $ [ ] / и пробелы
  function dbKey(login) {
    return String(login).trim().toLowerCase()
      .replace(/[.#$\[\]\/\s]+/g, '_')
      .slice(0, 40) || 'user';
  }

  function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('таймаут')), ms);
      promise.then((v) => { clearTimeout(t); resolve(v); },
                   (e) => { clearTimeout(t); reject(e); });
    });
  }

  function fbGet(path, ms = 6000) {
    return withTimeout(fetch(base() + path + '.json', { cache: 'no-store' }), ms)
      .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); });
  }

  function fbPut(path, value, ms = 8000) {
    return withTimeout(fetch(base() + path + '.json?print=silent', {
      method: 'PUT',
      body: JSON.stringify(value),
      cache: 'no-store',
    }), ms).then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return true; });
  }

  /* -------- локальная копия -------- */
  function readLocal() {
    try { return JSON.parse(localStorage.getItem(LS_USERS)) || {}; } catch (e) { return {}; }
  }
  function writeLocal(users) {
    try { localStorage.setItem(LS_USERS, JSON.stringify(users)); } catch (e) {}
  }

  /* -------- пароли -------- */
  function randomSalt() {
    const a = new Uint8Array(8);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(a);
    else for (let i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256);
    return Array.from(a).map((v) => v.toString(16).padStart(2, '0')).join('');
  }

  function hex(buf) {
    return Array.from(new Uint8Array(buf)).map((v) => v.toString(16).padStart(2, '0')).join('');
  }

  // SHA-256 через WebCrypto; если его нет (страница открыта не по https) —
  // простой детерминированный хеш, чтобы вход всё равно работал.
  function hashPass(pass, salt) {
    const text = salt + '|' + pass;
    if (window.crypto && window.crypto.subtle) {
      const data = new TextEncoder().encode(text);
      return withTimeout(window.crypto.subtle.digest('SHA-256', data), 4000)
        .then(hex)
        .catch(() => fallbackHash(text));
    }
    return Promise.resolve(fallbackHash(text));
  }

  function fallbackHash(text) {
    let h1 = 0x811c9dc5, h2 = 0xc2b2ae35;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
      h2 = Math.imul(h2 ^ (c + i), 2246822519) >>> 0;
    }
    return ('00000000' + h1.toString(16)).slice(-8) + ('00000000' + h2.toString(16)).slice(-8);
  }

  /* -------- сессия -------- */
  let session = null;   // { login, best }
  const listeners = [];

  function notify() {
    listeners.forEach((cb) => { try { cb(session); } catch (e) {} });
  }

  function loadSession() {
    try {
      const s = JSON.parse(localStorage.getItem(LS_SESSION));
      if (s && s.login) session = s;
    } catch (e) {}
    return session;
  }

  function saveSession(value) {
    session = value;
    try {
      if (value) localStorage.setItem(LS_SESSION, JSON.stringify(value));
      else localStorage.removeItem(LS_SESSION);
    } catch (e) {}
    notify();
  }

  function normLogin(login) {
    return String(login || '').trim();
  }

  function checkCreds(login, pass) {
    if (login.length < 2) return 'Логин короче 2 символов';
    if (login.length > 16) return 'Логин длиннее 16 символов';
    if (!/^[0-9a-zA-Zа-яА-ЯёЁ_.-]+$/.test(login)) return 'В логине только буквы, цифры, _ . -';
    if (String(pass).length < 4) return 'Пароль короче 4 символов';
    return '';
  }

  /* -------- публичный интерфейс -------- */
  const Auth = {
    init() {
      loadSession();
      notify();
      return session;
    },

    user() { return session; },

    onChange(cb) {
      listeners.push(cb);
      if (session) { try { cb(session); } catch (e) {} }
    },

    async register(loginRaw, pass) {
      const login = normLogin(loginRaw);
      const err = checkCreds(login, pass);
      if (err) throw new Error(err);
      const key = dbKey(login);
      const salt = randomSalt();
      const hash = await hashPass(pass, salt);
      const record = { login, salt, hash, best: 0, at: Date.now() };

      let remote = null;
      try { remote = await fbGet(NS + '/users/' + key); } catch (e) { remote = undefined; }
      if (remote) throw new Error('Такой логин уже занят');
      if (remote === null) {
        // база ответила «пусто» — создаём запись и там
        await fbPut(NS + '/users/' + key, record).catch(() => {});
      }
      const local = readLocal();
      if (local[key]) throw new Error('Такой логин уже занят');
      local[key] = record;
      writeLocal(local);

      saveSession({ login, key, best: 0 });
      this.submitScore(0);
      return session;
    },

    async login(loginRaw, pass) {
      const login = normLogin(loginRaw);
      if (!login || !pass) throw new Error('Введи логин и пароль');
      const key = dbKey(login);
      let record = null;
      try { record = await fbGet(NS + '/users/' + key); } catch (e) { record = undefined; }

      if (!record) {
        const local = readLocal();
        record = local[key] || null;
      }
      if (!record) throw new Error('Аккаунт не найден');
      const hash = await hashPass(pass, record.salt);
      if (hash !== record.hash) throw new Error('Неверный пароль');

      const local = readLocal();
      local[key] = Object.assign({}, record);
      writeLocal(local);

      saveSession({ login: record.login || login, key, best: record.best || 0 });
      this.syncBest();
      return session;
    },

    logout() { saveSession(null); },

    // отправить результат: обновляем личный рекорд и общий список
    async submitScore(score) {
      if (!session) return null;
      const value = Math.max(0, score | 0);
      const key = session.key || dbKey(session.login);
      const prev = session.best || 0;
      const best = Math.max(prev, value);

      const local = readLocal();
      const rec = local[key] || { login: session.login, salt: '', hash: '', best: 0 };
      if (best > (rec.best || 0)) { rec.best = best; local[key] = rec; writeLocal(local); }
      saveSession({ login: session.login, key, best });

      if (best > prev) {
        // рекорд вырос — обновляем общий список (база может быть недоступна, не страшно)
        await fbPut(NS + '/board/' + key, { name: session.login, best, at: Date.now() }).catch(() => {});
        await fbPut(NS + '/users/' + key + '/best', best).catch(() => {});
      }
      return best;
    },

    async syncBest() {
      if (!session) return;
      try {
        const rec = await fbGet(NS + '/users/' + session.key);
        if (rec && typeof rec.best === 'number' && rec.best > (session.best || 0)) {
          saveSession(Object.assign({}, session, { best: rec.best }));
        }
      } catch (e) {}
    },

    // таблица лидеров: сначала пробуем базу, потом локальные записи
    async top(limit = 12) {
      let rows = null;
      try {
        const data = await fbGet(NS + '/board');
        if (data && typeof data === 'object') {
          rows = Object.keys(data).map((k) => ({
            name: (data[k] && data[k].name) || k,
            best: (data[k] && data[k].best) | 0,
          }));
        }
      } catch (e) { rows = null; }
      if (!rows) {
        const local = readLocal();
        rows = Object.keys(local).map((k) => ({
          name: local[k].login || k,
          best: local[k].best | 0,
          local: true,
        }));
      }
      rows = rows.filter((r) => r.best > 0).sort((a, b) => b.best - a.best).slice(0, limit);
      return rows;
    },
  };

  window.TDAuth = Auth;
})();
