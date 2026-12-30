/* ================= Аккаунты и таблица лидеров =================
   Два режима:

   1) ЗАЩИЩЁННЫЙ (secure) — включается, когда в config.js вставлен
      Web API key проекта Firebase и в консоли Firebase включён вход
      по e-mail/паролю. Пароль хранит сам Firebase (Google), в нашей
      базе его нет вообще; каждый игрок может писать только в свою
      запись, чужие прочитать нельзя. Правила базы — в FIREBASE-RULES.json.

   2) ЛОКАЛЬНЫЙ (local) — если ключа нет. Работает как раньше: хеш
      пароля (SHA-256 + соль) в базе и в localStorage этого браузера.
      Нужен, чтобы сайт не ломался до настройки Firebase.

   Интерфейс: init, user, onChange, register, login, logout,
   submitScore, syncBest, top, mode.
*/
(() => {
  'use strict';

  const FB_DEFAULT = 'https://tetris-duel-10100-default-rtdb.europe-west1.firebasedatabase.app';
  const NS = '/tduel25';
  const NS2 = '/tduel25/v2';
  const LS_USERS = 'tdUsers';
  const LS_SESSION = 'tdSession';

  const CFG = window.TD_CONFIG || {};
  const AUTH_KEY = String(CFG.authKey || '').trim();
  const AUTH_HOST = 'https://identitytoolkit.googleapis.com/v1/accounts:';
  const EMAIL_DOMAIN = '@tetrisduel.local';

  const secure = () => !!AUTH_KEY;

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

  function fbUrl(path, token) {
    return base() + path + '.json' + (token ? '?auth=' + encodeURIComponent(token) : '');
  }

  function fbGet(path, token, ms = 6000) {
    return withTimeout(fetch(fbUrl(path, token), { cache: 'no-store' }), ms)
      .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); });
  }

  function fbPut(path, value, token, ms = 8000) {
    return withTimeout(fetch(fbUrl(path, token) + (token ? '&' : '?') + 'print=silent', {
      method: 'PUT',
      body: JSON.stringify(value),
      cache: 'no-store',
    }), ms).then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return true; });
  }

  /* -------- Firebase Auth (REST) -------- */
  function authPost(method, payload) {
    return withTimeout(fetch(AUTH_HOST + method + '?key=' + encodeURIComponent(AUTH_KEY), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      cache: 'no-store',
    }), 12000).then(async (r) => {
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        const raw = (data && data.error && data.error.message) || ('HTTP ' + r.status);
        const err = new Error(raw);
        err.code = String(raw).split(' : ')[0];
        throw err;
      }
      return data;
    });
  }

  const emailFor = (login) => dbKey(login) + EMAIL_DOMAIN;

  /* -------- локальная копия (только для локального режима) -------- */
  function readLocal() {
    try { return JSON.parse(localStorage.getItem(LS_USERS)) || {}; } catch (e) { return {}; }
  }
  function writeLocal(users) {
    try { localStorage.setItem(LS_USERS, JSON.stringify(users)); } catch (e) {}
  }

  /* -------- пароли (локальный режим) -------- */
  function randomSalt() {
    const a = new Uint8Array(8);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(a);
    else for (let i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256);
    return Array.from(a).map((v) => v.toString(16).padStart(2, '0')).join('');
  }

  function hex(buf) {
    return Array.from(new Uint8Array(buf)).map((v) => v.toString(16).padStart(2, '0')).join('');
  }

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
  let session = null;   // { login, best, uid?, token?, key? }
  let memPass = null;   // пароль держим только в памяти — для тихого продления токена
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

  // Логин без учёта регистра: «Gribys» и «gribys» — один и тот же аккаунт.
  // Раньше смена регистра создавала второй аккаунт.
  function normLogin(login) { return String(login || '').trim().toLowerCase(); }

  function checkCreds(login, pass) {
    if (login.length < 2) return 'Логин короче 2 символов';
    if (login.length > 16) return 'Логин длиннее 16 символов';
    if (!/^[0-9a-zA-Zа-яА-ЯёЁ_.-]+$/.test(login)) return 'В логине только буквы, цифры, _ . -';
    const min = secure() ? 6 : 4;
    if (String(pass).length < min) return 'Пароль короче ' + min + ' символов';
    return '';
  }

  /* -------- защищённый режим -------- */
  function failText(e) {
    if (e && (e.code === 'OPERATION_NOT_ALLOWED' || e.code === 'CONFIGURATION_NOT_FOUND')) {
      return 'В Firebase не включён вход по e-mail/паролю — включите его в консоли';
    }
    if (e && e.code === 'WEAK_PASSWORD') return 'Пароль слишком простой (нужно от 6 символов)';
    if (e && (e.code === 'INVALID_PASSWORD' || e.code === 'INVALID_LOGIN_CREDENTIALS')) return 'Неверный пароль';
    if (e && e.code === 'TOO_MANY_ATTEMPTS_TRY_LATER') return 'Слишком много попыток, попробуйте позже';
    return '';
  }

  // Токен живёт час. Раньше после перезагрузки (пароль в памяти терялся) запись
  // в таблицу лидеров молча переставала работать. Теперь обновляем токен по
  // refresh-токену — он лежит в localStorage и пароля не требует.
  async function refreshToken() {
    if (!session || !session.refresh) return null;
    try {
      const r = await withTimeout(fetch('https://securetoken.googleapis.com/v1/token?key=' + encodeURIComponent(AUTH_KEY), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(session.refresh),
        cache: 'no-store',
      }), 12000);
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.id_token) return null;
      saveSession(Object.assign({}, session, {
        token: d.id_token,
        refresh: d.refresh_token || session.refresh,
        uid: d.user_id || session.uid,
      }));
      return d.id_token;
    } catch (e) { return null; }
  }

  async function secureWrite(path, value) {
    if (!session) return false;
    let tok = session.token;
    if (!tok) tok = await refreshToken();
    if (!tok) return false;
    try {
      await fbPut(path, value, tok);
      return true;
    } catch (e) {
      const fresh = await refreshToken();
      if (fresh) { try { await fbPut(path, value, fresh); return true; } catch (e1) {} }
      // последний шанс: войти заново тем же паролем (он только в памяти)
      if (!memPass || !session.uid) return false;
      try {
        const d = await authPost('signInWithPassword', {
          email: emailFor(session.login), password: memPass, returnSecureToken: true,
        });
        saveSession(Object.assign({}, session, { token: d.idToken, refresh: d.refreshToken || session.refresh, uid: d.localId }));
        await fbPut(path, value, d.idToken);
        return true;
      } catch (e2) { return false; }
    }
  }

  async function registerSecure(login, pass) {
    const key = dbKey(login);
    const taken = await fbGet(NS2 + '/logins/' + key).catch(() => null);
    if (taken) throw new Error('Такой логин уже занят');

    let d;
    try {
      d = await authPost('signUp', { email: emailFor(login), password: pass, returnSecureToken: true });
    } catch (e) {
      if (e.code === 'EMAIL_EXISTS') {
        // Аккаунт в Firebase уже есть (например, после очистки базы). Пробуем войти
        // с этим паролем и заново создать записи — логин остаётся тем же.
        try {
          const d2 = await authPost('signInWithPassword', {
            email: emailFor(login), password: pass, returnSecureToken: true,
          });
          const uid2 = d2.localId;
          await fbPut(NS2 + '/users/' + uid2, { login, best: 0, at: Date.now() }, d2.idToken).catch(() => {});
          await fbPut(NS2 + '/logins/' + key, uid2, d2.idToken).catch(() => {});
          await fbPut(NS2 + '/board/' + uid2, { name: login, best: 0, at: Date.now() }, d2.idToken).catch(() => {});
          memPass = pass;
          saveSession({ login, uid: uid2, key, best: 0, token: d2.idToken, refresh: d2.refreshToken });
          return session;
        } catch (e2) {
          throw new Error('Такой логин уже занят');
        }
      }
      const t = failText(e);
      throw new Error(t || 'Не удалось создать аккаунт');
    }
    const uid = d.localId;
    const at = Date.now();
    await fbPut(NS2 + '/users/' + uid, { login, best: 0, at }, d.idToken).catch(() => {});
    // логин закрепляем за uid: правило разрешает запись только если записи ещё нет
    try {
      await fbPut(NS2 + '/logins/' + key, uid, d.idToken);
    } catch (e) {
      throw new Error('Такой логин уже занят');
    }
    await fbPut(NS2 + '/board/' + uid, { name: login, best: 0, at }, d.idToken).catch(() => {});

    memPass = pass;
    saveSession({ login, uid, key, best: 0, token: d.idToken, refresh: d.refreshToken });
    return session;
  }

  // старый аккаунт (хеш в базе) при первом входе переезжает на защищённый
  async function migrateLegacy(login, pass) {
    const key = dbKey(login);
    let old = null;
    try { old = await fbGet(NS + '/users/' + key); } catch (e) { old = null; }
    if (!old) {
      const local = readLocal();
      old = local[key] || null;
    }
    if (!old) throw new Error('Аккаунт не найден');
    const hash = await hashPass(pass, old.salt);
    if (hash !== old.hash) throw new Error('Неверный пароль');

    let d;
    try {
      d = await authPost('signUp', { email: emailFor(login), password: pass, returnSecureToken: true });
    } catch (e) {
      if (e.code === 'EMAIL_EXISTS') throw new Error('Логин занят — войдите ещё раз');
      const t = failText(e);
      throw new Error(t || 'Не удалось перенести аккаунт');
    }
    const uid = d.localId;
    const best = Math.max(0, old.best | 0);
    const at = Date.now();
    await fbPut(NS2 + '/users/' + uid, { login: old.login || login, best, at }, d.idToken).catch(() => {});
    await fbPut(NS2 + '/logins/' + key, uid, d.idToken).catch(() => {});
    await fbPut(NS2 + '/board/' + uid, { name: old.login || login, best, at }, d.idToken).catch(() => {});

    memPass = pass;
    saveSession({ login: old.login || login, uid, key, best, token: d.idToken, refresh: d.refreshToken });
    return session;
  }

  // старый рекорд из прежней таблицы: после переезда на защищённые аккаунты
  // он лежит в /tduel25/board/<логин>, оттуда и подтягиваем
  async function legacyBest(login) {
    try {
      const row = await fbGet(NS + '/board/' + dbKey(login));
      return row && typeof row.best === 'number' ? Math.max(0, row.best | 0) : 0;
    } catch (e) { return 0; }
  }

  async function loginSecure(login, pass) {
    let d;
    try {
      d = await authPost('signInWithPassword', {
        email: emailFor(login), password: pass, returnSecureToken: true,
      });
    } catch (e) {
      if (e.code === 'EMAIL_NOT_FOUND') return migrateLegacy(login, pass);
      const t = failText(e);
      throw new Error(t || 'Не удалось войти');
    }
    const uid = d.localId;
    const rec = await fbGet(NS2 + '/users/' + uid, d.idToken).catch(() => null);
    const prevBest = (rec && rec.best) | 0;
    const old = await legacyBest(login);
    const best = Math.max(prevBest, old);
    memPass = pass;
    saveSession({
      login: (rec && rec.login) || login,
      uid,
      key: dbKey(login),
      best,
      token: d.idToken,
      refresh: d.refreshToken,
    });
    // рекорд был набран до переезда — записываем его в защищённую запись
    if (best > prevBest) {
      await secureWrite(NS2 + '/board/' + uid, { name: session.login, best, at: Date.now() });
      await secureWrite(NS2 + '/users/' + uid + '/best', best);
    }
    return session;
  }

  /* -------- локальный режим (как раньше) -------- */
  async function registerLocal(login, pass) {
    const key = dbKey(login);
    const salt = randomSalt();
    const hash = await hashPass(pass, salt);
    const record = { login, salt, hash, best: 0, at: Date.now() };

    let remote = null;
    try { remote = await fbGet(NS + '/users/' + key); } catch (e) { remote = undefined; }
    if (remote) throw new Error('Такой логин уже занят');
    if (remote === null) await fbPut(NS + '/users/' + key, record).catch(() => {});
    const local = readLocal();
    if (local[key]) throw new Error('Такой логин уже занят');
    local[key] = record;
    writeLocal(local);

    memPass = pass;
    saveSession({ login, key, best: 0 });
    return session;
  }

  async function loginLocal(login, pass) {
    const key = dbKey(login);
    let record = null;
    try { record = await fbGet(NS + '/users/' + key); } catch (e) { record = undefined; }
    if (!record) record = readLocal()[key] || null;
    if (!record) throw new Error('Аккаунт не найден');
    const hash = await hashPass(pass, record.salt);
    if (hash !== record.hash) throw new Error('Неверный пароль');

    const local = readLocal();
    local[key] = Object.assign({}, record);
    writeLocal(local);

    memPass = pass;
    saveSession({ login: record.login || login, key, best: record.best || 0 });
    return session;
  }

  /* -------- публичный интерфейс -------- */
  const Auth = {
    init() {
      loadSession();
      notify();
      // после переезда на защищённые аккаунты старый рекорд мог остаться
      // в прежней таблице — подтягиваем его при любом открытии страницы
      if (session && secure()) {
        (async () => {
          const viaOld = await legacyBest(session.login);
          if (viaOld > (session.best || 0)) {
            saveSession(Object.assign({}, session, { best: viaOld }));
            await secureWrite(NS2 + '/board/' + session.uid, { name: session.login, best: viaOld, at: Date.now() });
            await secureWrite(NS2 + '/users/' + session.uid + '/best', viaOld);
          }
        })().catch(() => {});
      }
      return session;
    },

    user() { return session; },

    // режим работы аккаунтов — виден только в панели диагностики
    mode() { return secure() ? 'secure' : 'local'; },

    onChange(cb) {
      listeners.push(cb);
      if (session) { try { cb(session); } catch (e) {} }
    },

    async register(loginRaw, pass) {
      const login = normLogin(loginRaw);
      const err = checkCreds(login, pass);
      if (err) throw new Error(err);
      return secure() ? registerSecure(login, pass) : registerLocal(login, pass);
    },

    async login(loginRaw, pass) {
      const login = normLogin(loginRaw);
      if (!login || !pass) throw new Error('Введи логин и пароль');
      return secure() ? loginSecure(login, pass) : loginLocal(login, pass);
    },

    logout() { memPass = null; saveSession(null); },

    // отправить результат: личный рекорд + общий список
    async submitScore(score) {
      if (!session) return null;
      const value = Math.max(0, score | 0);
      const prev = session.best || 0;
      const best = Math.max(prev, value);
      if (best === prev && prev > 0) return best;

      if (secure()) {
        saveSession(Object.assign({}, session, { best }));
        // строку в таблице обновляем при каждом матче, а не только при рекорде:
        // иначе новый игрок в таблицу вообще не попадал
        await secureWrite(NS2 + '/board/' + session.uid, { name: session.login, best, at: Date.now() });
        if (best > prev) await secureWrite(NS2 + '/users/' + session.uid + '/best', best);
        return best;
      }

      const key = session.key || dbKey(session.login);
      const local = readLocal();
      const rec = local[key] || { login: session.login, salt: '', hash: '', best: 0 };
      if (best > (rec.best || 0)) { rec.best = best; local[key] = rec; writeLocal(local); }
      saveSession({ login: session.login, key, best });

      if (best > prev) {
        await fbPut(NS + '/board/' + key, { name: session.login, best, at: Date.now() }).catch(() => {});
        await fbPut(NS + '/users/' + key + '/best', best).catch(() => {});
      }
      return best;
    },

    async syncBest() {
      if (!session) return;
      try {
        const path = secure() ? NS2 + '/users/' + session.uid : NS + '/users/' + session.key;
        const rec = await fbGet(path, secure() ? session.token : null);
        if (rec && typeof rec.best === 'number' && rec.best > (session.best || 0)) {
          saveSession(Object.assign({}, session, { best: rec.best }));
        }
      } catch (e) {}
    },

    // таблица лидеров: новые записи + старые (чтобы рекорды не пропали)
    async top(limit = 12) {
      const rows = [];
      const collect = (data, tag) => {
        if (!data || typeof data !== 'object') return;
        Object.keys(data).forEach((k) => {
          const r = data[k];
          if (!r || typeof r !== 'object') return;
          rows.push({ name: r.name || r.login || k, best: r.best | 0, tag });
        });
      };
      const [fresh, legacy] = await Promise.all([
        fbGet(NS2 + '/board').catch(() => null),
        fbGet(NS + '/board').catch(() => null),
      ]);
      collect(fresh, 'new');
      collect(legacy, 'old');
      let out = rows;
      if (!out.length) {
        const local = readLocal();
        out = Object.keys(local).map((k) => ({ name: local[k].login || k, best: local[k].best | 0 }));
      }
      // один и тот же игрок мог остаться и в старой таблице — берём лучший результат
      const byName = new Map();
      out.forEach((r) => {
        const prev = byName.get(r.name);
        if (!prev || r.best > prev.best) byName.set(r.name, r);
      });
      return Array.from(byName.values())
        .filter((r) => r.best > 0)
        .sort((a, b) => b.best - a.best)
        .slice(0, limit);
    },
  };

  window.TDAuth = Auth;
})();
