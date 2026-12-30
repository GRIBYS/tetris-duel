/* ============================================================
   MQTT-транспорт для Tetris Duel 1v1 (v2, мульти-брокер)
   Работает без собственного сервера: сайт можно держать на любом
   статическом хостинге, а игроки находят друг друга через публичные
   MQTT-брокеры.

   Ключевая идея: клиент одновременно подключён КО ВСЕМ брокерам,
   подписан на нужные топики везде и публикует сообщения во все сразу.
   Дубли отсекаются по полю mid. Если один брокер упал/заблокирован —
   связь продолжается через остальные, и соперники не разъезжаются
   по разным серверам.

   Интерфейс совместим с socket.io-версией:
   on('waiting'|'matchFound'|'gameStart'|'opponentState'|'gameOver'
      |'rematchVote'|'connect'|'connect_error'|'onlineCount'
      |'netStatus'|'brokerInfo'|'warn'|'queueSize'|'codeWaiting'|'codeError')
   emit('findMatch'|'cancelQueue'|'gameState'|'topOut'|'rematch'|'leaveRoom'
        |'hostCode'|'joinCode')
   ============================================================ */
(() => {
  'use strict';
  // метка версии: по ней app.js проверяет, что все файлы сайта одной сборки
  window.__netBuild = 'v3.2.0';
  if (typeof mqtt === 'undefined') {
    console.warn('mqtt.js не загружен — P2P-режим недоступен');
    return;
  }

  const BROKERS = [
    // порядок = приоритет: сначала те, что чаще проходят в «строгих» сетях
    { label: 'shiftr :443', url: 'wss://public.cloud.shiftr.io', opts: { username: 'public', password: 'public' } },
    { label: 'eclipse :443', url: 'wss://mqtt.eclipseprojects.io:443/mqtt', opts: {} },
    { label: 'HiveMQ :8884', url: 'wss://broker.hivemq.com:8884/mqtt', opts: {} },
    { label: 'EMQX :8084', url: 'wss://broker.emqx.io:8084/mqtt', opts: {} },
    { label: 'dashboard :8884', url: 'wss://mqtt-dashboard.com:8884/mqtt', opts: {} },
    { label: 'mosquitto :8081', url: 'wss://test.mosquitto.org:8081/mqtt', opts: {} },
  ];

  const NS = 'tetrisduel/v1';
  const QUEUE = NS + '/queue';
  const roomTopic = (id) => NS + '/room/' + id;

  const HELLO_MS = 1200;
  const STATE_MS = 250;
  const HB_MS = 5000;
  const SILENCE_WARN_MS = 8000;
  const SILENCE_MS = 90000;
  const AWAY_SILENCE_MS = 180000;
  const PAIR_DELAY = 900;

  const rid = (n = 10) => {
    const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let s = '';
    for (let i = 0; i < n; i++) s += abc[Math.floor(Math.random() * abc.length)];
    return s;
  };

  window.createMqttNet = function createMqttNet() {
    const listeners = {};
    const myId = rid(12);

    const net = {
      transport: 'mqtt',
      id: myId,
      connected: false,
      on(ev, cb) { (listeners[ev] || (listeners[ev] = [])).push(cb); return net; },
      emit(ev, data) { handleEmit(ev, data || {}); },
      connect() { /* подключение идёт автоматически и бесконечно */ },
      close() { conns.forEach((c) => { try { c.client.end(true); } catch (e) {} }); },
    };

    function fire(ev, data) { (listeners[ev] || []).forEach((cb) => { try { cb(data); } catch (e) { console.error(e); } }); }

    /* ---------------- состояние ---------------- */
    let myName = 'Игрок';
    let searching = false;
    let searchStart = 0;
    let invited = false;
    let roomId = null;
    let isHost = false;
    let oppId = null;
    let oppName = 'Соперник';
    let inMatch = false;
    let ended = false;
    let matchEnd = 0;
    let lastSeen = 0;
    let scores = { mine: 0, opp: 0 };
    let lines = { mine: 0, opp: 0 };
    let finalOpp = null;
    // Матч не заканчивается по первому топ-ауту: доигрываем, пока не закроются оба стакана.
    let meDead = false;
    let oppDead = false;
    let finishing = false;
    let oppAway = false;
    let silenceWarned = false;
    let lastStateSent = 0;
    let pendingStart = null;
    let startRetry = null;   // повтор сообщения «начали» (сеть теряет пакеты)
    let startWatch = null;   // сторож у гостя: не пришёл старт — просим ещё раз
    let timeEndTimer = null;
    let matchSeed = 0;
    // Матч идёт без ограничения по времени: до первого переполненного стакана.
    const NO_TIME_LIMIT = 24 * 60 * 60 * 1000;
    let hbTimer = null, silenceTimer = null, helloTimer = null;

    const seenMid = new Set();
    const rematchVotes = new Set();
    const recentHellos = new Map();

    /* ---------------- подключение ко всем брокерам ---------------- */
    const conns = BROKERS.map((b, i) => ({ idx: i, broker: b, client: null, connected: false }));
    const desiredTopics = new Map(); // topic -> qos

    function connectAll() {
      conns.forEach((c) => connectOne(c));
    }

    function connectOne(conn) {
      const b = conn.broker;
      let client;
      try {
        client = mqtt.connect(b.url, Object.assign({
          clientId: 'td_' + myId + '_' + conn.idx,
          keepalive: 45,
          clean: true,
          reconnectPeriod: 4000,
          connectTimeout: 8000,
          protocolVersion: 4,
        }, b.opts));
      } catch (e) {
        console.warn('MQTT: не удалось создать клиент для ' + b.label, e);
        return;
      }
      conn.client = client;

      client.on('connect', () => {
        conn.connected = true;
        conn.downSince = 0;
        updateStatus();
        // после (пере)подключения заново подписываемся на всё нужное
        desiredTopics.forEach((qos, topic) => client.subscribe(topic, { qos }));
        if (inMatch && !ended) publishOne(conn, envelope({ t: 'hb' }));
      });

      client.on('message', (topic, payload) => {
        let m;
        try { m = JSON.parse(payload.toString()); } catch (e) { return; }
        if (m && m.mid) {
          if (seenMid.has(m.mid)) return;          // дубль с другого брокера
          seenMid.add(m.mid);
          if (seenMid.size > 600) seenMid.clear();
        }
        net.stats.recv++;
        net.stats.lastRecvAt = Date.now();
        if (topic === QUEUE) onQueueMessage(m);
        else if (roomId && topic === roomTopic(roomId)) onRoomMessage(m);
      });

      client.on('close', () => {
        if (conn.connected || !conn.downSince) conn.downSince = Date.now();
        if (conn.connected) {
          conn.connected = false;
          updateStatus();
        }
      });

      client.on('error', (err) => {
        if (!conn.downSince) conn.downSince = Date.now();
        console.warn('MQTT ' + b.label + ':', err && err.message);
      });
    }

    function updateStatus() {
      const alive = conns.filter((c) => c.connected);
      net.connected = alive.length > 0;
      const label = alive.length
        ? alive.map((c) => c.broker.label).join(', ')
        : BROKERS[0].label;
      fire('netStatus', {
        text: alive.length
          ? 'Связь установлена (' + alive.length + ' канал' + (alive.length === 1 ? '' : alive.length < 5 ? 'а' : 'ов') + ')'
          : 'Подключаемся к брокерам…',
      });
      fire('brokerInfo', { label: alive.length ? alive.length + ' кан.' : 'нет связи' });
      if (alive.length && !wasConnected) {
        wasConnected = true;
        fire('connect', {});
      } else if (!alive.length && wasConnected) {
        wasConnected = false;
        if (!p2pReady && !mbSlot) fire('connect_error', {});
      }
    }
    let wasConnected = false;

    // Публичные брокеры то отваливаются, то блокируются на минуту. Без этого
    // игрок мог остаться с нулём каналов навсегда — и матч «висит» без данных.
    setInterval(() => {
      const now = Date.now();
      conns.forEach((c) => {
        if (c.connected) return;
        if (!c.downSince) c.downSince = now;
        const down = now - c.downSince;
        if (down > 15000 && c.client) {
          // давно не поднимается — пересоздаём клиента с нуля
          try { c.client.end(true); } catch (e) {}
          c.client = null;
          c.downSince = now;
          connectOne(c);
          return;
        }
        if (c.client) { try { c.client.reconnect(); } catch (e) {} }
      });
    }, 6000);

    function subscribeTopic(topic, qos) {
      desiredTopics.set(topic, qos);
      conns.forEach((c) => { if (c.connected) c.client.subscribe(topic, { qos }); });
    }
    function unsubscribeTopic(topic) {
      desiredTopics.delete(topic);
      conns.forEach((c) => { if (c.connected) c.client.unsubscribe(topic); });
    }

    /* ---------------- textdb.online: резервный канал знакомства ---------------- */
    // Публичные MQTT-брокеры в части сетей недоступны или рвут сессии — тогда
    // игроки вообще не находят друг друга. Рукопожатие (join / host-open /
    // rtc-offer / rtc-answer / start / final / rematch / bye) дублируем через
    // простое текстовое хранилище textdb.online: у каждой стороны своя ячейка,
    // запись — POST /update (форма), чтение — GET /<key>. Канал нужен только для
    // знакомства: игровые данные дальше идут напрямую по P2P (или через брокеры).
    // Второе хранилище для резервного канала: любой REST-сервис вида Firebase
    // Realtime Database (путь + .json, PUT/GET, CORS *). Адрес задаётся один раз
    // ссылкой вида ?db=https://xxx-default-rtdb.firebaseio.com и запоминается.
    const FB_DEFAULT = 'https://tetris-duel-10100-default-rtdb.europe-west1.firebasedatabase.app';
    let FB_URL = FB_DEFAULT;
    try {
      const qp = new URLSearchParams((typeof location !== 'undefined' ? location.search : '') || '');
      const q = qp.get('db');
      if (q) {
        FB_URL = String(q).replace(/\/+$/, '');
        try { localStorage.setItem('tdDb', FB_URL); } catch (e) {}
      } else {
        try { FB_URL = localStorage.getItem('tdDb') || FB_DEFAULT; } catch (e) { FB_URL = FB_DEFAULT; }
      }
    } catch (e) { FB_URL = FB_DEFAULT; }

    const TDB_HTTP = 'https://textdb.online';
    const TDB_NS = 'tduel1v1v23';
    const TDB_KEEP = 14;           // сколько последних сообщений держим в ячейке
    const TDB_POLL_MS = 900;       // опрос, пока P2P не поднялся
    const TDB_POLL_IDLE_MS = 3000; // опрос после установления P2P
    const TDB_POLL_LIVE_MS = 1200; // опрос, когда P2P не поднялся и ходы идут через резерв
    const TDB_STATE_MS = 320;      // как часто дублируем своё состояние в резервный канал
    const TDB_FRESH_MS = 300000;   // сообщения старше 5 минут игнорируем
    let mbRoom = null;
    let mbSlot = null;      // моя ячейка (h — хост, g — гость)
    let mbPeerSlot = null;  // ячейка соперника
    let mbOut = [];         // последние отправленные сообщения
    let mbOutSeq = Date.now();
    let mbPeerSeq = 0;
    let mbTimer = null;
    let mbWriting = false;
    let mbDirty = false;
    let mbClosed = true;
    let mbSince = 0; // сообщения, опубликованные раньше этого момента, — из прошлой игры
    let mbLastStateSentAt = 0;
    let mbLastPeerStateAt = 0;
    let lastOppStateAt = 0;   // когда последний раз пришло состояние соперника (любой канал)
    let lastStateVia = '';    // каким каналом пришло последнее состояние: p2p / mail / mqtt
    let stallTimer = null;
    let p2pSuspect = false;   // прямой канал открыт, но данные через него не идут
    let matchStartedAt = 0;   // когда начался матч (для «каникул» сторожевого таймера)
    let mbWrites = 0;         // сколько раз успешно записали свою ячейку
    let mbFails = 0;          // сколько раз запись не удалась (сеть/блокировка)
    let tdbBusy = false;
    let tdbFailStreak = 0;    // подряд неудачных запросов к textdb
    let tdbQuietUntil = 0;    // до этого времени канал считаем заблокированным и не трогаем
    let fbLastEventAt = 0;
    let fbWrites = 0;         // записи во второе хранилище
    let fbFails = 0;
    let fbReads = 0;
    let mbqWrites = 0;        // записи в очередь поиска
    let mbqReads = 0;         // чтения из очереди поиска
    let mbReads = 0;          // сколько раз прочитали что-то новое из ячейки соперника

    // Запрос с жёстким таймаутом. В части сетей запросы к текстовому хранилищу не
    // отвечают вовсе (не ошибка, а тишина) — без таймаута канал «залипал» навсегда.
    function fetchT(url, opts, ms) {
      if (typeof AbortController === 'undefined') return fetch(url, opts);
      const ctl = new AbortController();
      const t = setTimeout(() => { try { ctl.abort(); } catch (e) {} }, ms || 6000);
      const o = Object.assign({}, opts, { signal: ctl.signal });
      return fetch(url, o).finally(() => clearTimeout(t));
    }

    // 5 неудач подряд — канал считаем недоступным на 2 минуты (иначе каждый пакет
    // ждёт таймаута и тормозит остальные каналы)
    function tdbQuiet() {
      if (Date.now() < tdbQuietUntil) return true;
      if (tdbFailStreak >= 5) {
        tdbQuietUntil = Date.now() + 120000;
        tdbFailStreak = 0;
        return true;
      }
      return false;
    }

    const fbPath = (slot) => FB_URL + '/tduel25/' + slot + '.json';

    // Firebase умеет отдавать изменения потоком (server-sent events) — тогда резерв
    // работает почти мгновенно, без опроса раз в полсекунды.
    let fbStream = null;
    let fbStreamSlot = null;
    let fbStreamOk = false;

    function fbCloseStream() {
      if (fbStream) {
        try { fbStream.onerror = null; fbStream.close(); } catch (e) {}
      }
      fbStream = null;
      fbStreamSlot = null;
      fbStreamOk = false;
    }

    function fbOpenStream(slot) {
      if (!FB_URL || typeof EventSource === 'undefined' || fbStreamSlot === slot) return;
      fbCloseStream();
      let es;
      try {
        es = new EventSource(fbPath(slot) + '?print=silent');  // print=silent — без буферизации, события приходят раньше
      } catch (e) { return; }
      fbStream = es;
      fbStreamSlot = slot;

      const handle = (raw) => {
        let data;
        try { data = JSON.parse(raw); } catch (e) { return; }
        if (!data) return;
        fbStreamOk = true;
        fbLastEventAt = Date.now();
        // put с path "/" приходит на каждое изменение ячейки целиком
        if (data.path !== '/' || data.data == null) return;
        let val = data.data;
        if (typeof val === 'string') { mbConsume(val); return; }
        if (Array.isArray(val)) { mbConsume(JSON.stringify(val)); return; }
        if (typeof val === 'object') {
          const arr = Object.keys(val).sort((a, b) => Number(a) - Number(b)).map((k) => val[k]);
          mbConsume(JSON.stringify(arr));
        }
      };
      es.addEventListener('put', (ev) => handle(ev.data));
      es.addEventListener('patch', (ev) => handle(ev.data));
      es.onopen = () => { fbStreamOk = true; };
      es.onerror = () => { fbStreamOk = false; };  // EventSource переподключится сам
    }

    function fbWrite(slot, value) {
      if (!FB_URL) return;
      fetchT(fbPath(slot) + '?print=silent', { method: 'PUT', body: value, cache: 'no-store' }, 6000)
        .then((r) => { if (r.ok) { fbWrites++; net.stats.sent++; } else fbFails++; })
        .catch(() => { fbFails++; });
    }

    function fbRead(slot, onText) {
      if (!FB_URL) return;
      fetchT(fbPath(slot) + '?r=' + Date.now().toString(36), { cache: 'no-store' }, 5000)
        .then((r) => (r.ok ? r.text() : ''))
        .then((txt) => {
          if (!txt || txt === 'null') return;
          fbReads++;
          onText(txt);
        })
        .catch(() => {});
    }

    function mbKey(room, slot) {
      const clean = String(room || '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
      return (TDB_NS + slot + clean).slice(0, 60);
    }

    function mbStart(room) {
      mbStop();
      if (!room) return;
      mbRoom = room;
      mbSlot = mbKey(room, isHost ? 'h' : 'g');
      mbPeerSlot = mbKey(room, isHost ? 'g' : 'h');
      mbOut = [];
      mbOutSeq = Date.now();
      mbPeerSeq = 0;
      mbSince = Date.now() - 20000;
      mbLastStateSentAt = 0;
      mbLastPeerStateAt = 0;
      lastOppStateAt = 0;
      mbWrites = 0;
      mbReads = 0;
      mbClosed = false;
      fbOpenStream(mbPeerSlot);
      mbPoll();
      mbSchedule();
    }

    function mbStop() {
      mbClosed = true;
      clearTimeout(mbTimer);
      mbTimer = null;
      mbRoom = null;
      mbSlot = null;
      mbPeerSlot = null;
      mbOut = [];
      mbPeerSeq = 0;
    }

    // Данные считаем «идущими», только если состояние соперника реально приходило
    // недавно. Флагу p2pReady доверять нельзя: канал может быть «открыт», но не
    // пропускать данные (жёсткий NAT, разные брокеры и т.п.).
    function dataStalled() {
      if (!inMatch || ended) return false;
      // первые секунды после старта не паникуем: канал только устанавливается
      if (!lastOppStateAt) return Date.now() - matchStartedAt > 6000;
      return Date.now() - lastOppStateAt > 2500;
    }

    // Если соперник молчит, а P2P «открыт» — считаем прямой канал нерабочим до конца
    // матча и гоним данные и через брокеры, и через резерв. Иначе получается качание:
    // одно сообщение доходит, и канал снова замолкает.
    let lastStateEnv = null;

    function checkStall() {
      if (!inMatch || ended) return;
      // канал «открыт», но по нему давно ничего не приходило — он мёртвый
      if (p2pReady) {
        const base = lastP2PAt || matchStartedAt;
        if (Date.now() - base > 5000) { p2pReady = false; p2pSuspect = true; }
      }
      if (dataStalled()) p2pSuspect = true;
      // страховка: даже если цепочка отправки состояния почему-то не сработала,
      // соперник всё равно получит свежие данные через резервный канал
      if (p2pSuspect && lastStateEnv && mbSlot && !p2pReady) {
        const now = Date.now();
        const fresh = lastStateEnv.ts && now - lastStateEnv.ts < 1500;
        if (fresh) mbRelayState(lastStateEnv, true);
      }
    }

    function mbPollDelay() {
      // поток событий живой — опрос нужен только как страховка
      if (fbStreamOk && Date.now() - fbLastEventAt < 15000) return 2000;
      // опрос чаще записи и со сдвигом: часть опросов попадает в момент перезаписи
      // ячейки и возвращает пустоту, поэтому «лишние» попытки не пропадают зря
      if (dataStalled() || p2pSuspect) return 400 + Math.floor(Math.random() * 200);
      if (p2pReady) return TDB_POLL_IDLE_MS;
      if (inMatch && !ended) return TDB_POLL_LIVE_MS;
      return TDB_POLL_MS;
    }

    function mbSchedule() {
      clearTimeout(mbTimer);
      if (mbClosed) return;
      mbTimer = setTimeout(() => { mbPoll(); mbSchedule(); }, mbPollDelay());
    }

    // добавляем сообщение в свою ячейку и перезаписываем её целиком
    const MB_MAX_BYTES = 16000;   // с запасом ниже лимита правил (20000)

    // Держим ячейку компактной: одно состояние, один offer/answer, один hb.
    function mbCompact(list) {
      const keepTypes = ['rtc-offer', 'rtc-answer', 'state', 'hb', 'away', 'back'];
      let arr = list.slice();
      keepTypes.forEach((t) => {
        let seen = 0;
        for (let i = arr.length - 1; i >= 0; i--) {
          if (arr[i] && arr[i].t === t) { seen++; if (seen > 1) arr.splice(i, 1); }
        }
      });
      while (arr.length > 1 && JSON.stringify(arr).length > MB_MAX_BYTES) arr.splice(0, 1);
      return arr;
    }

    function mbPublish(obj) {
      if (mbClosed || !mbSlot) return;
      if (p2pReady) mbOut = mbOut.filter((m) => m.t !== 'rtc-offer' && m.t !== 'rtc-answer');
      if (obj && obj.t === 'state') mbOut = mbOut.filter((m) => m.t !== 'state');
      mbOutSeq += 1;
      const env = obj && obj.mid ? Object.assign({}, obj) : Object.assign({ id: myId, mid: rid(8), ts: Date.now() }, obj);
      env.seq = mbOutSeq;
      mbOut.push(env);
      if (mbOut.length > TDB_KEEP) mbOut = mbOut.slice(-TDB_KEEP);
      mbOut = mbCompact(mbOut);
      mbFlush();
    }

    // Каналы пишутся НЕЗАВИСИМО. Раньше общий флаг «идёт запись» держал очередь,
    // пока висел заблокированный textdb: его запрос висел 6 секунд, и Firebase
    // получал данные раз в 5 секунд — отсюда была задержка в игре.
    function mbFlush() {
      if (mbClosed || !mbSlot) return;
      const key = mbSlot;
      mbOut = mbCompact(mbOut);
      const value = JSON.stringify(mbOut);
      fbWrite(key, value);
      if (tdbQuiet()) return;

      tdbBusy = true;
      let req;
      try {
        req = fetchT(TDB_HTTP + '/update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
          body: 'key=' + encodeURIComponent(key) + '&value=' + encodeURIComponent(value),
          cache: 'no-store',
        }, 4000);
      } catch (e) {
        tdbBusy = false;
        return;
      }
      req.then((r) => {
        if (r.ok) { net.stats.sent++; mbWrites++; tdbFailStreak = 0; }
        else { mbFails++; tdbFailStreak++; }
      })
        .catch(() => { mbFails++; tdbFailStreak++; })
        .then(() => { tdbBusy = false; });
    }

    // Когда прямой канал не поднялся (а брокеры у игроков могут быть разные),
    // дублируем состояние своей игры в резервный канал — реже, чем по P2P.
    function mbRelayState(env, force) {
      if (mbClosed || !mbSlot || ended) return;
      const now = Date.now();
      if (now - mbLastStateSentAt < TDB_STATE_MS) return;
      mbLastStateSentAt = now;
      mbPublish(env);
    }

    function mbPoll() {
      if (mbClosed || !mbPeerSlot) return;
      const key = mbPeerSlot;
      let req;
      try {
        req = fetchT(TDB_HTTP + '/' + encodeURIComponent(key) + '?r=' + Date.now().toString(36), { cache: 'no-store' }, 5000);
      } catch (e) { return; }
      fbRead(key, (txt) => { if (!mbClosed && mbPeerSlot === key) mbConsume(txt); });
      req.then((r) => (r.ok ? r.text() : ''))
        .then((txt) => {
          if (!txt || mbClosed || mbPeerSlot !== key) return;
          mbConsume(txt);
        })
        .catch(() => {});
    }

    function mbConsume(txt) {
      let arr;
      try { arr = JSON.parse(txt); } catch (e) { return; }
      if (!Array.isArray(arr)) return;
      arr.forEach((m) => {
            if (!m || typeof m !== 'object') return;
            const seq = typeof m.seq === 'number' ? m.seq : 0;
            if (seq) {
              if (seq <= mbPeerSeq) return;
              mbPeerSeq = seq;
            }
            if (m.ts && Date.now() - m.ts > TDB_FRESH_MS) return;
            if (m.mid) {
              if (seenMid.has(m.mid)) return;
              seenMid.add(m.mid);
            }
            if (m.t === 'state') { mbLastPeerStateAt = Date.now(); lastStateVia = 'mail'; }
            mbReads++;
            net.stats.recv++;
            net.stats.lastRecvAt = Date.now();
        onRoomMessage(m);
      });
    }

    /* ---------------- textdb.online: очередь поиска случайного соперника ---------------- */
    // Если брокеры легли у обоих игроков, «приветы» очереди тоже не доходят.
    // Тогда знакомимся через тот же textdb.online: игроки пишут свои объявления
    // в «окно» (ключ, меняющийся каждые 8 секунд) и читают текущее и прошлое окно.
    // Правило пары то же, что и в MQTT: комнату создаёт тот, у кого id меньше.
    const TDBQ_MS = 8000;
    const TDBQ_POLL_MS = 900;
    let mbqOut = [];
    let mbqSeq = Date.now();
    let mbqTimer = null;
    let mbqClosed = true;
    let mbqSeen = new Set();
    let mbqStartAt = 0;

    const mbqBucket = () => Math.floor(Date.now() / TDBQ_MS);
    const mbqKey = (bucket) => TDB_NS + 'q' + bucket;

    function mbqStart() {
      mbqStop();
      mbqClosed = false;
      mbqOut = [];
      mbqSeq = Date.now();
      mbqSeen = new Set();
      mbqStartAt = Date.now();
      mbqCycle();
    }

    function mbqStop() {
      mbqClosed = true;
      clearTimeout(mbqTimer);
      mbqTimer = null;
      mbqOut = [];
    }

    function mbqAdd(msg) {
      mbqSeq += 1;
      mbqOut.push(Object.assign({ id: myId, mid: rid(8), ts: Date.now(), seq: mbqSeq }, msg));
      if (mbqOut.length > 6) mbqOut = mbqOut.slice(-6);
    }

    function mbqPost(windows) {
      if (mbqClosed || !mbqOut.length) return;
      mbqWrites++;
      const body = JSON.stringify(mbqOut);
      // Главный канал подбора: у каждого своя ячейка в общем узле q.
      fbWrite('q/' + myId, body);
      const now = mbqBucket();
      // Пишем и в соседние корзины: у второго игрока часы могут отличаться на
      // десяток секунд, и он ищет нас «не в той» корзине. Так его старые сборки
      // тоже нас видят.
      const list = windows === 2 ? [now - 1, now, now + 1] : [now - 1, now, now + 1];
      list.forEach((bk) => {
        try {
          fetchT(TDB_HTTP + '/update', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
            body: 'key=' + encodeURIComponent(mbqKey(bk)) + '&value=' + encodeURIComponent(body),
            cache: 'no-store',
          }, 5000).catch(() => {});
          fbWrite(mbqKey(bk), body);
        } catch (e) {}
      });
    }

    function mbqCycle() {
      if (mbqClosed) return;
      // узел q: ключ — id игрока, значение — его последние сообщения
      fbRead('q', (txt) => {
        let node;
        try { node = JSON.parse(txt); } catch (e) { return; }
        if (!node) return;
        if (Array.isArray(node)) { node.forEach(mbqHandle); return; }
        Object.keys(node).forEach((k) => {
          if (k === myId) return;
          let v = node[k];
          if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { return; } }
          if (Array.isArray(v)) v.forEach(mbqHandle);
          else if (v && typeof v === 'object') mbqHandle(v);
        });
      });
      // Старый канал (textdb) читаем отдельно и не ждём: он частенько висит по
      // несколько секунд, и раньше из-за этого цикл поиска растягивался — подбор
      // «находился» только через полминуты.
      const b0 = mbqBucket();
      [b0 - 2, b0 - 1, b0, b0 + 1].forEach((bk) => {
        // через резерв (Firebase) — быстро, ~1 запрос на корзину
        fbRead(mbqKey(bk), (txt) => {
          if (!txt || mbqClosed) return;
          let arr;
          try { arr = JSON.parse(txt); } catch (e) { return; }
          if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch (e) { return; } }
          if (Array.isArray(arr)) arr.forEach(mbqHandle);
        });
      });
      // старый textdb — по одной корзине за цикл, чтобы не тормозить поиск
      [b0].forEach((bk) => {
        try {
          fetchT(TDB_HTTP + '/' + encodeURIComponent(mbqKey(bk)) + '?r=' + Date.now().toString(36), { cache: 'no-store' }, 1500)
            .then((r) => (r.ok ? r.text() : ''))
            .then((txt) => {
              if (!txt || mbqClosed) return;
              let arr;
              try { arr = JSON.parse(txt); } catch (e) { return; }
              if (Array.isArray(arr)) arr.forEach(mbqHandle);
            })
            .catch(() => {});
        } catch (e) {}
      });
      if (mbqClosed) return;
      mbqReads++;
      if (!roomId) mbqAdd({ t: 'hello', name: myName });
      mbqPost();
      const delay = Date.now() - mbqStartAt > 180000 ? 5000 : TDBQ_POLL_MS;
      mbqTimer = setTimeout(mbqCycle, delay);
    }

    function mbqHandle(m) {
      if (mbqClosed || !m || typeof m !== 'object' || m.id === myId) return;
      if (m.mid) {
        if (mbqSeen.has(m.mid)) return;
        mbqSeen.add(m.mid);
      }
      if (m.ts && Date.now() - m.ts > 15000) return;   // запас на расхождение часов
      if (m.t === 'hello') {
        qHellos++; qLastPeer = String(m.id).slice(0, 12);
        if (Date.now() - searchStart > 300) enterPairedRoom({ id: m.id, name: m.name, room: m.room });
      } else if (m.t === 'invite' && m.to === myId && searching && !roomId) {
        // старые сборки всё ещё зовут приглашением — не отказываем
        joinRoom(m.room, m.id, m.name || 'Игрок');
      }
    }

    // приглашение в созданную комнату: «приветы» из окна убираем, чтобы соперник
    // не создал параллельную комнату, и кладём приглашение в текущее и прошлое окно
    function mbqAnnounce(room, toId) {
      if (mbqClosed) return;
      mbqOut = mbqOut.filter((m) => m.t !== 'hello');
      mbqAdd({ t: 'invite', to: toId, name: myName, room });
      mbqPost(2);
    }

    /* ---------------- прямое P2P-соединение (WebRTC) ---------------- */
    let pc = null, dc = null, p2pReady = false;
    let lastP2PAt = 0;
    let lastStateReq = 0;
    let roomWatch = null;
    let autoSearch = false;   // поиск запущен игроком, а не сторожем
    let cancelAt = 0;         // когда нажали «отмена»
    let searchByClick = 0;
    let searchByWatch = 0;

    // Соседние окна этой же игры в этом браузере. Забытая вкладка продолжает искать
    // и «подхватывает» игрока вместо настоящего соперника: имя то же, матч не идёт.
    const tabs = new Map();
    const tabCh = (typeof BroadcastChannel !== 'undefined') ? new BroadcastChannel('tetris-duel-tabs') : null;
    if (tabCh) {
      tabCh.onmessage = (e) => { if (e && e.data && e.data.id && e.data.id !== myId) tabs.set(e.data.id, Date.now()); };
      setInterval(() => {
        try { tabCh.postMessage({ id: myId, ts: Date.now() }); } catch (e) {}
        const now = Date.now();
        tabs.forEach((t, k) => { if (now - t > 6000) tabs.delete(k); });
      }, 2000);
    }
    let announceTimer = null;

    // Пока матч не начался, напоминаем о себе в комнате каждые 1.5 с: первый пакет
    // легко теряется (разные брокеры, мобильная сеть), и тогда соперник «мелькал»
    // и снова уходил в поиск.
    function startAnnounce() {
      if (announceTimer) clearInterval(announceTimer);
      const t0 = Date.now();
      announceTimer = setInterval(() => {
        if (inMatch || ended || !roomId || Date.now() - t0 > 25000) {
          clearInterval(announceTimer); announceTimer = null;
          if (!inMatch) unsubscribeTopic(QUEUE);
          return;
        }
        publishCtrl({ t: isHost ? 'host-open' : 'join', name: myName });
        // и в общую очередь: тот, кто ещё ищет, должен нас увидеть и прийти в ту же
        // комнату (имя комнаты считается из двух id, поэтому совпадёт)
        publish({ t: 'hello', name: myName, room: roomId }, QUEUE, 0);
        subscribeTopic(QUEUE, 0);
        // и в узел резерва: у части сетей MQTT ходит только в одну сторону, а этот
        // канал читают все
        try {
          fbWrite('q/' + myId, JSON.stringify([{
            id: myId, mid: rid(8), ts: Date.now(), seq: Date.now() % 100000,
            t: 'hello', name: myName, room: roomId, wait: 1, ver: MY_VER,
          }]));
        } catch (e) {}
      }, 1500);
    }

    // Комната из поиска должна «ожить» за считанные секунды. Если соперник так и не
    // появился (например, нас занесло старым приглашением в мёртвую комнату) —
    // забываем её и продолжаем искать, а не висим до перезагрузки страницы.
    function watchAutoRoom(seconds) {
      if (roomWatch) clearTimeout(roomWatch);
      roomWatch = setTimeout(() => {
        roomWatch = null;
        if (inMatch || ended || !roomId) return;
        const again = autoSearch;
        resetRoom();
        if (again) startSearch(myName, 'watch');   // после «отмены» сами не начинаем
      }, seconds * 1000);
    }
    let stateSends = 0;
    let oppSends = -1;
    let qHellos = 0;        // сколько объявлений о поиске увидели
    let qLastPeer = '';      // от кого последнее объявление
    let qRooms = 0;          // сколько раз входили в комнату из поиска
    let inMatchOnce = false;
    let oppGone = false;   // соперник сдался/вышел — свой матч доигрываем без сети
    let p2pRetry = null;
    let p2pAttempts = 0;

    function closeP2P() {
      p2pReady = false;
      try { if (dc) dc.close(); } catch (e) {}
      try { if (pc) pc.close(); } catch (e) {}
      dc = null; pc = null;
    }

    function waitIce(connection) {
      return new Promise((resolve) => {
        if (connection.iceGatheringState === 'complete') return resolve();
        const done = () => {
          if (connection.iceGatheringState === 'complete') {
            connection.removeEventListener('icegatheringstatechange', done);
            resolve();
          }
        };
        connection.addEventListener('icegatheringstatechange', done);
        setTimeout(resolve, 3000); // не ждём вечно
      });
    }

    function wireChannel(channel) {
      dc = channel;
      channel.onopen = () => {
        p2pReady = true;
        lastSeen = Date.now();
        clearInterval(p2pRetry);
        p2pRetry = null;
        fire('connect', {});                       // снимаем красный баннер
        fire('netStatus', { text: 'Прямой канал с соперником установлен (P2P)' });
        fire('brokerInfo', { label: 'P2P' });
      };
      channel.onclose = () => { p2pReady = false; };
      channel.onerror = () => { p2pReady = false; };
      channel.onmessage = (ev) => {
        let m;
        try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (m && m.mid) {
          if (seenMid.has(m.mid)) return;
          seenMid.add(m.mid);
          if (seenMid.size > 600) seenMid.clear();
        }
        if (m && m.t === 'state') { lastStateVia = 'p2p'; lastP2PAt = Date.now(); }
        net.stats.recv++;
        net.stats.lastRecvAt = Date.now();
        onRoomMessage(m);
      };
    }

    function startP2PRetry() {
      clearInterval(p2pRetry);
      p2pAttempts = 0;
      p2pRetry = setInterval(() => {
        if (!inMatch || ended || p2pReady || !isHost) { clearInterval(p2pRetry); p2pRetry = null; return; }
        if (++p2pAttempts > 5) { clearInterval(p2pRetry); p2pRetry = null; return; }
        setupP2P(true);
      }, 6000);
    }

    function setupP2P(isOfferer) {
      if (typeof RTCPeerConnection === 'undefined' || !roomId) return;
      closeP2P();
      try {
        pc = new RTCPeerConnection({
          iceServers: [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:stun1.l.google.com:19302' },
            { urls: 'stun:stun.cloudflare.com:3478' },
            { urls: 'stun:global.stun.twilio.com:3478' },
          ],
        });
      } catch (e) { return; }

      pc.onconnectionstatechange = () => {
        if (!pc) return;
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') p2pReady = false;
      };

      if (isOfferer) {
        pc.onicecandidate = () => { /* non-trickle: кандидаты уходят внутри SDP */ };
        wireChannel(pc.createDataChannel('game', { ordered: true }));
        pc.createOffer()
          .then((offer) => pc.setLocalDescription(offer))
          .then(() => waitIce(pc))
          .then(() => publishCtrl({ t: 'rtc-offer', sdp: pc.localDescription.sdp }))
          .catch((e) => console.warn('P2P offer error', e));
      } else {
        pc.ondatachannel = (ev) => wireChannel(ev.channel);
      }
    }

    function onRtcOffer(m) {
      if (!m.sdp || !roomId) return;
      if (p2pReady) return;
      setupP2P(false);
      if (!pc) return;
      pc.setRemoteDescription({ type: 'offer', sdp: m.sdp })
        .then(() => pc.createAnswer())
        .then((answer) => pc.setLocalDescription(answer))
        .then(() => waitIce(pc))
        .then(() => publishCtrl({ t: 'rtc-answer', sdp: pc.localDescription.sdp }))
        .catch((e) => console.warn('P2P answer error', e));
    }

    function onRtcAnswer(m) {
      if (!pc || !m.sdp) return;
      pc.setRemoteDescription({ type: 'answer', sdp: m.sdp })
        .catch((e) => console.warn('P2P setRemote(answer) error', e));
    }

    net.stats = { sent: 0, recv: 0, lastRecvAt: 0 };
    // Самопроверка резервного канала: записываем пробное значение и сразу читаем его
    // обратно. По ней сразу видно, доступен ли textdb.online из сети игрока.
    net.setRelay2 = function setRelay2(url) {
      const clean = String(url || '').trim().replace(/\/+$/, '');
      FB_URL = clean;
      try { if (clean) localStorage.setItem('tdDb', clean); else localStorage.removeItem('tdDb'); } catch (e) {}
      return FB_URL;
    };

    net.selfTest = function selfTest() {
      const tdb = (() => {
        if (tdbQuiet()) return Promise.resolve({ ok: false, error: 'канал заблокирован (пауза 2 мин)' });
        const key = (TDB_NS + 'probe' + rid(10)).slice(0, 60);
        const value = JSON.stringify({ ts: Date.now() });
        const t0 = Date.now();
        return fetchT(TDB_HTTP + '/update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
          body: 'key=' + encodeURIComponent(key) + '&value=' + encodeURIComponent(value),
          cache: 'no-store',
        }, 7000).then((r) => r.text()).then((txt) => {
          let ok = false;
          try { ok = JSON.parse(txt).status === 1; } catch (e) { ok = false; }
          const wMs = Date.now() - t0;
          return fetchT(TDB_HTTP + '/' + encodeURIComponent(key) + '?r=' + Date.now(), { cache: 'no-store' }, 7000)
            .then((r) => (r.ok ? r.text() : 'HTTP ' + r.status))
            .then((txt2) => {
              let back = false;
              try { back = JSON.parse(txt2).ts === JSON.parse(value).ts; } catch (e2) { back = false; }
              return { ok: ok && back, writeMs: wMs, totalMs: Date.now() - t0, wrote: ok, read: back, body: String(txt2).slice(0, 50) };
            });
        }).catch((e) => ({ ok: false, error: friendlyNetError(e) }));
      })();

      const fb = !FB_URL ? Promise.resolve(null) : (() => {
        const key = 'probe' + rid(10);
        const value = JSON.stringify({ ts: Date.now() });
        const t0 = Date.now();
        return fetchT(fbPath(key) + '?print=silent', { method: 'PUT', body: value, cache: 'no-store' }, 7000)
          .then((r) => r.ok)
          .then((ok) => fetchT(fbPath(key) + '?r=' + Date.now(), { cache: 'no-store' }, 7000)
            .then((r) => r.text())
            .then((txt) => {
              let back = false;
              try { back = JSON.parse(txt).ts === JSON.parse(value).ts; } catch (e2) { back = false; }
              return { ok: ok && back, totalMs: Date.now() - t0, wrote: ok, read: back };
            }))
          .catch((e) => ({ ok: false, error: friendlyNetError(e) }));
      })();

      return Promise.all([tdb, fb]).then(([a, b2]) => ({
        ok: a.ok || !!(b2 && b2.ok),
        textdb: a,
        relay2: b2 && Object.assign({}, b2, { stream: fbStreamOk }),
      }));
    };

    function friendlyNetError(e) {
      const msg = String(e && e.message ? e.message : e);
      return /abort/i.test(msg) ? 'нет ответа за 7 секунд (сервис недоступен или заблокирован)' : msg;
    }

    function stats() {
      return {
        sent: net.stats.sent,
        recv: net.stats.recv,
        lastRecvAge: net.stats.lastRecvAt ? Date.now() - net.stats.lastRecvAt : -1,
        brokers: conns.filter((c) => c.connected).length,
        brokerList: conns.map((c) => c.broker.label + (c.connected ? ' ✓' : ' ✗')).join(', '),
        mailFails: mbFails,
        relay2: FB_URL ? (FB_URL.split('//')[1] || FB_URL).split('/')[0] : '',
        relay2Writes: fbWrites,
        relay2Fails: fbFails,
        mailFails2: mbFails,
        relay2Reads: fbReads,
        relay2Stream: fbStreamOk ? 'поток' : (fbStreamSlot ? 'поток недоступен' : 'нет'),
        queueWrites: mbqWrites,
        queueReads: mbqReads,
        room: roomId,
        link: (lastOppStateAt && Date.now() - lastOppStateAt < 4000) ? (lastStateVia || 'mqtt') : 'none',
        p2pOpen: p2pReady,
        p2pSuspect: p2pSuspect,
        oppAge: lastOppStateAt ? Date.now() - lastOppStateAt : -1,
        mailWrites: mbWrites,
        mailReads: mbReads,
        mailAge: mbLastPeerStateAt ? Date.now() - mbLastPeerStateAt : -1,
        signal: mbSlot ? 'textdb+mqtt' : 'mqtt',
        recoveries,
        oppVer,
        stateSends,
        oppSends,
        qHellos,
        qLastPeer,
        qRooms,
        searchByClick,
        searchByWatch,
        tabsOther: tabs.size,
      };
    }
    net.getStats = stats;

    // Один и тот же конверт (id + mid + ts) уходит во все каналы: во все брокеры,
    // в P2P и в резервный канал. Иначе на каждый канал получался свой mid, дубли
    // не отсекались, и на один оффер гость отвечал несколько раз — P2P ломался.
    const MY_VER = (function () {
      try { return (document.querySelector('[data-ver]') || {}).getAttribute ? (document.querySelector('[data-ver]').getAttribute('data-ver') || '?') : '?'; }
      catch (e) { return '?'; }
    })();
    let oppVer = '';

    function envelope(obj) {
      return Object.assign({}, obj, { id: myId, mid: rid(8), ts: Date.now(), ver: MY_VER });
    }
    function payloadFor(obj) {
      return JSON.stringify(envelope(obj));
    }
    function publishOne(conn, env) {
      if (!conn.connected) return;
      net.stats.sent++;
      conn.client.publish(roomTopic(roomId), JSON.stringify(env), { qos: 1 });
    }
    // публикуем во все брокеры сразу; возвращаем конверт, чтобы им же воспользовались
    // остальные каналы
    function publish(obj, topic, qos) {
      const env = obj && obj.mid ? obj : envelope(obj);
      conns.forEach((c) => {
        if (!c.connected) return;
        net.stats.sent++;
        c.client.publish(topic || roomTopic(roomId), JSON.stringify(env), { qos: qos || 0 });
      });
      return env;
    }
    // Служебные сообщения (старт, конец матча, реванш, выход) отправляем и по P2P,
    // и через брокеры, и через резервный канал — что дойдёт первым, дубли отсекаются по mid.
    function publishCtrl(obj) {
      const env = obj && obj.mid ? obj : envelope(obj);
      if (p2pReady && dc && dc.readyState === 'open') {
        try { dc.send(JSON.stringify(env)); } catch (e) {}
      }
      publish(env, roomTopic(roomId), 1);
      mbPublish(env);
    }

    /* ---------------- очередь / поиск ---------------- */
    function startSearch(name, cause) {
      myName = name || myName;
      if (cause === 'watch') {
        if (!autoSearch || Date.now() - cancelAt < 1500) return;   // после «отмены» не начинаем
        searchByWatch++;
      } else {
        searchByClick++;
      }
      // После матча в модуле остаются старая комната и флаг приглашения. Из-за них
      // условие «!invited && !roomId» не давало ни создать комнату, ни войти —
      // поиск молча висел, помогала только перезагрузка страницы.
      if (roomId || inMatch || ended) resetRoom();
      searching = true;
      autoSearch = true;
      invited = false;
      searchStart = Date.now();
      subscribeTopic(QUEUE, 0);
      fire('waiting', {});
      clearInterval(helloTimer);
      const hello = () => publish({ t: 'hello', name: myName }, QUEUE, 0);
      hello();
      helloTimer = setInterval(hello, HELLO_MS);
      mbqStart();
    }

    function stopSearch() {
      searching = false;
      clearInterval(helloTimer);
      helloTimer = null;
      if (!roomId) unsubscribeTopic(QUEUE);
    }

    setInterval(() => {
      if (!searching) return;
      const now = Date.now();
      let count = 0;
      for (const [id, ts] of recentHellos) if (now - ts < 3000 && id !== myId) count++;
      fire('queueSize', { count });
    }, 1000);

    function onQueueMessage(m) {
      if (!m || !m.id || m.id === myId) return;
      if (m.t === 'hello') {
        qHellos++; qLastPeer = String(m.id).slice(0, 12);
        recentHellos.set(m.id, Date.now());
        if (Date.now() - searchStart > 300) enterPairedRoom({ id: m.id, name: m.name, room: m.room });
      } else if (m.t === 'invite' && m.to === myId && searching && !roomId) {
        joinRoom(m.room, m.id, m.name || 'Игрок');
      }
    }

    /* ---------------- комнаты ---------------- */
    // Подбор без переписки: оба игрока видят hello друг друга и независимо
    // приходят в ОДНУ И ТУ ЖЕ комнату — её имя считается из двух id. Раньше один
    // слал приглашение, второй его ждал; если приглашение не доходило (брокеры у
    // игроков разные), поиск висел. Теперь ждать нечего.
    function pairedRoom(idA, idB) {
      const a = String(idA), b = String(idB);
      return 'rm' + (a < b ? a + b : b + a).slice(0, 24);
    }

    function enterPairedRoom(peer) {
      if (!peer || !peer.id || peer.id === myId) return;
      if (!searching || roomId || inMatch || ended) return;
      const room = (peer.room && String(peer.room).length > 3) ? String(peer.room) : pairedRoom(myId, peer.id);
      const host = myId < String(peer.id);
      qRooms++;
      stopSearch();
      invited = true;
      roomId = room;
      isHost = host;
      oppId = peer.id;
      oppName = peer.name || 'Игрок';
      subscribeTopic(roomTopic(roomId), 1);
      mbqStop();
      mbStart(roomId);
      publishCtrl({ t: host ? 'host-open' : 'join', name: myName });
      startAnnounce();
      watchAutoRoom(20);
    }
    function hostRoom(other) {
      invited = true;
      roomId = 'rm' + rid(12);
      isHost = true;
      oppId = other.id;
      oppName = other.name;
      subscribeTopic(roomTopic(roomId), 1);
      mbStart(roomId);
      publish({ t: 'invite', to: other.id, name: myName, room: roomId }, QUEUE, 0);
      mbqAnnounce(roomId, other.id);
      startAnnounce();
      watchAutoRoom(20);
      publishCtrl({ t: 'join', name: myName });
      stopSearch();
    }

    function joinRoom(room, hostId, hostName) {
      stopSearch();
      roomId = room;
      isHost = false;
      oppId = hostId;
      oppName = hostName;
      subscribeTopic(roomTopic(roomId), 1);
      mbqStop();
      mbStart(roomId);
      publishCtrl({ t: 'join', name: myName });
      startAnnounce();
      watchAutoRoom(20);
    }

    function hostCodeRoom(code, name) {
      myName = name || myName;
      stopSearch();
      resetRoom();
      roomId = 'code-' + String(code).toLowerCase();
      isHost = true;
      oppId = null;
      oppName = 'Друг';
      subscribeTopic(roomTopic(roomId), 1);
      mbStart(roomId);
      publishCtrl({ t: 'host-open', name: myName });
      fire('netStatus', { text: 'Комната ' + String(code).toUpperCase() + ' — ждём второго игрока' });
      const ping = setInterval(() => {
        if (!roomId || inMatch) return clearInterval(ping);
        publishCtrl({ t: 'host-open', name: myName });
      }, 4000);
    }

    function joinCodeRoom(code, name) {
      myName = name || myName;
      stopSearch();
      resetRoom();
      roomId = 'code-' + String(code).toLowerCase();
      isHost = false;
      oppId = null;
      oppName = 'Друг';
      subscribeTopic(roomTopic(roomId), 1);
      mbStart(roomId);
      publishCtrl({ t: 'join', name: myName });
      fire('netStatus', { text: 'Комната ' + String(code).toUpperCase() + ' — подключаемся…' });
      const ping = setInterval(() => {
        if (!roomId || inMatch) return clearInterval(ping);
        if (!oppId) publishCtrl({ t: 'join', name: myName });
      }, 4000);
    }

    /* ---------------- сообщения комнаты ---------------- */
    function onRoomMessage(m) {
      if (!m || m.id === myId) return;
      lastSeen = Date.now();
      if (m.ver && m.ver !== oppVer) oppVer = m.ver;

      if (m.t === 'rtc-offer') {
        onRtcOffer(m);
        return;
      }
      if (m.t === 'rtc-answer') {
        onRtcAnswer(m);
        return;
      }

      if (m.t === 'join' || m.t === 'host-open') {
        if (roomWatch) { clearTimeout(roomWatch); roomWatch = null; }
        if (oppId !== m.id) { oppId = m.id; oppName = m.name || oppName; }
        if (!inMatch && !ended) {
          fire('matchFound', { roomId, opponentName: oppName, opponentId: oppId, yourName: myName, duration: NO_TIME_LIMIT, seed: matchSeed });
          if (isHost) scheduleStart(400); else watchStart();
        }
      } else if (m.t === 'start') {
        if (m.name) oppName = m.name;
        const at = typeof m.d === 'number' ? Date.now() + m.d : (m.at || Date.now() + 1600);
        applyStart(at, m.duration || NO_TIME_LIMIT, m.seed);
      } else if (m.t === 'startReq') {
        // гость не получил «начали» — повторяем (или начинаем, если хост ещё не начал)
        if (!isHost) return;
        if (inMatch && !ended) publishCtrl({ t: 'start', d: 300, duration: NO_TIME_LIMIT, seed: matchSeed, name: myName, re: 1 });
        else if (!pendingStart) scheduleStart(300);
      } else if (m.t === 'state') {
        if (!inMatch || ended) return;
        lastOppStateAt = Date.now();
        scores.opp = typeof m.score === 'number' ? m.score : scores.opp;
        lines.opp = typeof m.lines === 'number' ? m.lines : lines.opp;
        if (m.dead) { oppDead = true; maybeFinishBothDead(); }
        fire('opponentState', { from: m.id, board: m.board, piece: m.piece, next: m.next, score: m.score, lines: m.lines, level: m.level, burn: m.burn, trt: m.trt, dead: m.dead });
      } else if (m.t === 'away') {
        oppAway = true;
        fire('warn', { text: 'Соперник отошёл (вкладка неактивна). Матч продолжается.' });
      } else if (m.t === 'back') {
        oppAway = false;
        silenceWarned = false;
        fire('connect', {});
      } else if (m.t === 'hb') {
        if (typeof m.st === 'number') oppSends = m.st;
      } else if (m.t === 'stateReq') {
        // соперник нас не видит — отдаём свежее состояние немедленно
        if (lastStateEnv) { publish(lastStateEnv, roomTopic(roomId), 0); mbRelayState(lastStateEnv, true); }
      } else if (m.t === 'topout' || m.t === 'dead') {
        oppDead = true;
        fire('opponentDead', {});
        maybeFinishBothDead();
      } else if (m.t === 'final') {
        finalOpp = { score: m.score || 0, lines: m.lines || 0 };
      } else if (m.t === 'rematch') {
        rematchVotes.add(m.id);
        fire('rematchVote', {});
        if (rematchVotes.has(myId) && rematchVotes.size >= 2) maybeStartRematch();
      } else if (m.t === 'surrender') {
        if (inMatch && !ended) opponentGone('surrender');   // соперник сдался — доигрываем сами
      } else if (m.t === 'bye') {
        if (inMatch && !ended) opponentGone('leave');
        else if (!inMatch) resetRoom();
      }
    }

    // Одна и та же последовательность фигур у обоих игроков: хост придумывает
    // зерно и присылает его в сообщении «start». Если поля нет (старый клиент),
    // оба считают зерно из номера комнаты и времени старта — получится одно и то же.
    function seedFor(at, seed) {
      if (typeof seed === 'number' && seed) return seed >>> 0;
      let h = 2166136261;
      const src = String(roomId || '') + '|' + at;
      for (let i = 0; i < src.length; i++) h = Math.imul(h ^ src.charCodeAt(i), 16777619) >>> 0;
      return h >>> 0;
    }

    // Шлём не «начать в 12:00:01.6», а «начать через 1.6 с»: часы на телефоне
    // и компьютере могут расходиться на минуты, из-за этого матч «зависал».
    function sendStart(seed, d) {
      publishCtrl({ t: 'start', d, duration: NO_TIME_LIMIT, seed, name: myName });
      clearInterval(startRetry);
      let tries = 0;
      startRetry = setInterval(() => {
        tries++;
        if (tries > 5 || !inMatch || ended) { clearInterval(startRetry); startRetry = null; return; }
        publishCtrl({ t: 'start', d: 0, duration: NO_TIME_LIMIT, seed, name: myName, re: 1 });
      }, 1300);
    }

    function scheduleStart(delay) {
      if (pendingStart) clearTimeout(pendingStart);
      pendingStart = setTimeout(() => {
        pendingStart = null;
        if (inMatch && !ended) return;
        const d = 1600;
        const seed = (Math.random() * 2147483647) | 0;
        sendStart(seed, d);
        applyStart(Date.now() + d, NO_TIME_LIMIT, seed);
      }, delay);
    }

    // гость: если за 5 секунд старт так и не пришёл — просим хост повторить
    function watchStart() {
      if (isHost) return;
      clearInterval(startWatch);
      const t0 = Date.now();
      startWatch = setInterval(() => {
        if (inMatch || !roomId) { clearInterval(startWatch); startWatch = null; return; }
        const age = Date.now() - t0;
        if (age > 20000) { clearInterval(startWatch); startWatch = null; return; }
        if (age > 5000) publishCtrl({ t: 'startReq', name: myName });
      }, 2000);
    }

    function applyStart(at, duration, seed) {
      if (inMatch && !ended) return;
      if (startWatch) { clearInterval(startWatch); startWatch = null; }
      if (announceTimer) { clearInterval(announceTimer); announceTimer = null; }
      stopSearch();
      mbqStop();
      ended = false;
      inMatch = true;
      finalOpp = null;
      oppAway = false;
      silenceWarned = false;
      rematchVotes.clear();
      scores = { mine: 0, opp: 0 };
      lines = { mine: 0, opp: 0 };
      meDead = false;
      oppDead = false;
      finishing = false;
      unsubscribeTopic(QUEUE);
      inMatchOnce = false;
      oppGone = false;
      matchSeed = seedFor(at, seed);
      matchEnd = at + duration;
      lastSeen = Date.now();
      lastOppStateAt = 0;
      lastP2PAt = 0;
      lastStateVia = '';
      p2pSuspect = false;
      lastRecover = 0;
      recoveries = 0;
      lastStateEnv = null;
      matchStartedAt = Date.now() + 1600; // матч начинается после обратного отсчёта

      clearInterval(hbTimer);
      hbTimer = setInterval(() => { if (inMatch && !ended) publishCtrl({ t: 'hb', st: stateSends }); }, HB_MS);
      clearInterval(silenceTimer);
      silenceTimer = setInterval(checkSilence, 2000);
      clearInterval(stallTimer);
      stallTimer = setInterval(checkStall, 1500);

      fire('matchFound', { roomId, opponentName: oppName, opponentId: oppId, yourName: myName, duration });
      // поднимаем прямой канал: хост делает offer (второй игрок ждёт)
      if (isHost) { setupP2P(true); startP2PRetry(); }
      fire('netStatus', { text: 'Матч идёт · ' + conns.filter((c) => c.connected).length + '/' + BROKERS.length + ' брокеров' });

      const wait = Math.max(0, at - Date.now());
      setTimeout(() => {
        fire('gameStart', { startTime: at, endTime: matchEnd, duration, seed: matchSeed });
        clearInterval(timeEndTimer);
        timeEndTimer = setInterval(() => {
          if (inMatch && !ended && Date.now() >= matchEnd) { clearInterval(timeEndTimer); finishByTime(); }
        }, 250);
      }, wait);
    }

    // Связь может «поехать» на одной стороне: брокеры отвалились, поток резерва
    // закрылся, прямой канал умер. Раньше игрок просто видел «соперник не отвечает»
    // до конца матча — теперь пробуем поднять каналы заново.
    let recoveries = 0;
    let lastRecover = 0;

    function recoverLink() {
      const now = Date.now();
      if (now - lastRecover < 8000) return;
      lastRecover = now;
      recoveries++;
      // брокеры: поднять упавшие сессии и обновить подписку на комнату
      conns.forEach((c) => { try { if (!c.connected && c.client) c.client.reconnect(); } catch (e) {} });
      if (roomId) subscribeTopic(roomTopic(roomId), 1);
      // резерв: переоткрыть поток событий и опрос
      if (roomId && mbSlot) { try { fbCloseStream(); fbOpenStream(mbPeerSlot); } catch (e) {} }
      // прямой канал
      if (inMatch && isHost && !p2pReady) { try { setupP2P(true); } catch (e) {} }
    }

    function checkSilence() {
      if (!inMatch || ended) return;
      const silent = Date.now() - lastSeen;
      if (oppAway && silent < AWAY_SILENCE_MS) return;
      if (inMatch && Date.now() - (lastOppStateAt || matchStartedAt) > 5000 &&
          Date.now() - lastStateReq > 3000) {
        lastStateReq = Date.now();
        publishCtrl({ t: 'stateReq' });
      }
      if (silent > SILENCE_WARN_MS) {
        if (!silenceWarned) {
          silenceWarned = true;
          const vnum = (v) => String(v || '').replace(/[^0-9.]/g, '').split('.').reduce((a, x) => a * 1000 + (parseInt(x, 10) || 0), 0);
          const stale = !oppVer || vnum(oppVer) < vnum(MY_VER);
          fire('warn', {
            text: stale
              ? 'Соперник играет на другой версии — обновите страницу на его устройстве.'
              : 'Нет данных от соперника — восстанавливаем связь. Матч продолжается.',
          });
        }
        recoverLink();
      }
      if (silent > SILENCE_MS) endMatch(myId, 'disconnect');
    }

    function finishByTime() {
      if (ended) return;
      const sendFinal = () => publishCtrl({ t: 'final', score: scores.mine, lines: lines.mine });
      sendFinal();
      setTimeout(sendFinal, 250);
      setTimeout(sendFinal, 700);
      setTimeout(() => {
        const oppScore = finalOpp ? finalOpp.score : scores.opp;
        const oppLines = finalOpp ? finalOpp.lines : lines.opp;
        scores.opp = oppScore;
        lines.opp = oppLines;
        let winner;
        if (scores.mine > oppScore) winner = myId;
        else if (oppScore > scores.mine) winner = oppId;
        else winner = 'draw';
        endMatch(winner, 'time');
      }, 1500);
    }

    // Оба стакана закрыты — обмениваемся итоговыми очками и сравниваем.
    function maybeFinishBothDead() {
      if (!inMatch || ended || finishing) return;
      if (!meDead || !oppDead) return;
      finishing = true;
      const sendFinal = () => publishCtrl({ t: 'final', score: scores.mine, lines: lines.mine });
      sendFinal();
      setTimeout(sendFinal, 250);
      setTimeout(sendFinal, 700);
      setTimeout(() => {
        const oppScore = finalOpp ? finalOpp.score : scores.opp;
        const oppLines = finalOpp ? finalOpp.lines : lines.opp;
        scores.opp = oppScore;
        lines.opp = oppLines;
        let winner;
        if (scores.mine > oppScore) winner = myId;
        else if (oppScore > scores.mine) winner = oppId;
        else winner = 'draw';
        endMatch(winner, 'score');
      }, 1600);
    }

    // Соперник сдался или вышел: свой матч НЕ обрываем — игрок доигрывает сам,
    // а очки всё равно попадут в таблицу. Победа засчитывается ему.
    function opponentGone(reason) {
      if (ended || !inMatch) return;
      oppGone = true;
      ended = true;
      inMatch = false;
      clearInterval(hbTimer);
      clearInterval(silenceTimer);
      clearInterval(timeEndTimer);
      clearInterval(p2pRetry);
      p2pRetry = null;
      fire('opponentLeft', { reason, name: oppName, score: scores.opp, lines: lines.opp });
    }

    function endMatch(winnerId, reason) {
      if (ended) return;
      ended = true;
      inMatch = false;
      clearInterval(hbTimer);
      clearInterval(silenceTimer);
      clearInterval(timeEndTimer);
      clearInterval(p2pRetry);
      p2pRetry = null;
      fire('gameOver', {
        winnerId,
        reason,
        scores: { [myId]: scores.mine, [oppId || 'opponent']: scores.opp },
        lines: { [myId]: lines.mine, [oppId || 'opponent']: lines.opp },
        names: { [myId]: myName, [oppId || 'opponent']: oppName },
      });
    }

    function maybeStartRematch() {
      if (!isHost) return;
      scores = { mine: 0, opp: 0 };
      lines = { mine: 0, opp: 0 };
      meDead = false;
      oppDead = false;
      finishing = false;
      inMatch = false;
      ended = false;
      scheduleStart(250);
    }

    function resetRoom() {
      clearInterval(hbTimer); clearInterval(silenceTimer); clearInterval(timeEndTimer); clearInterval(stallTimer);
      closeP2P();
      mbStop();
      mbqStop();
      if (roomId) unsubscribeTopic(roomTopic(roomId));
      roomId = null;
      oppId = null;
      inMatch = false;
      ended = false;
      oppGone = false;
      rematchVotes.clear();
      finalOpp = null;
      meDead = false;
      oppDead = false;
      finishing = false;
      hopState = 0;
      if (roomWatch) { clearTimeout(roomWatch); roomWatch = null; }
      if (announceTimer) { clearInterval(announceTimer); announceTimer = null; }
      if (startRetry) { clearInterval(startRetry); startRetry = null; }
      if (startWatch) { clearInterval(startWatch); startWatch = null; }
      pendingStart = null;
      silenceWarned = false;
      lastStateReq = 0;
    }
    let hopState = 0;

    /* ---------------- события из приложения ---------------- */
    function handleEmit(ev, data) {
      switch (ev) {
        case 'findMatch':
          startSearch(data.name);
          break;
        case 'cancelQueue':
          autoSearch = false;
          cancelAt = Date.now();
          stopSearch();
          if (!inMatch) resetRoom();
          break;
        case 'joinRoom':
          break;
        case 'hostCode':
          hostCodeRoom(data.code, data.name);
          break;
        case 'joinCode':
          joinCodeRoom(data.code, data.name);
          break;
        case 'gameState': {
          // Игра идёт, а модуль считает матч завершённым — значит «начали» до нас
          // не дошло. Без этого мы молчали бы весь матч: соперник не видел ничего.
          if (ended && roomId && !oppGone) {
            ended = false; inMatch = true; lastSeen = Date.now();
            silenceWarned = false; lastStateReq = 0;
            if (!matchStartedAt || matchStartedAt > Date.now()) matchStartedAt = Date.now();
          }
          if (ended || !roomId) return;
          scores.mine = typeof data.score === 'number' ? data.score : scores.mine;
          lines.mine = typeof data.lines === 'number' ? data.lines : lines.mine;
          const now = Date.now();
          if (now - lastStateSent < STATE_MS) return;
          lastStateSent = now;
          stateSends++;
          const env = envelope({ t: 'state', board: data.board, piece: data.piece, next: data.next, score: data.score, lines: data.lines, level: data.level, burn: data.burn, trt: data.trt, dead: data.dead });
          lastStateEnv = env;
          checkStall();
          // Прямой канал — только добавка, а не единственный путь. Бывает, что у одного
          // игрока P2P «открыт», а у другого канала нет: тогда тот, у кого открыт, слал
          // всё только в P2P и соперник не получал НИЧЕГО. Поэтому дублируем всегда.
          if (p2pReady && dc && dc.readyState === 'open') {
            try { dc.send(JSON.stringify(env)); } catch (e) {}
          }
          publish(env, roomTopic(roomId), 0);
          mbRelayState(env);
          break;
        }
        case 'topOut':
          meDead = true;
          publishCtrl({ t: 'dead' });
          publishCtrl({ t: 'topout' });
          maybeFinishBothDead();
          break;
        case 'rematch':
          rematchVotes.add(myId);
          publishCtrl({ t: 'rematch' });
          if (rematchVotes.size >= 2) maybeStartRematch();
          else if (!isHost) setTimeout(() => { if (rematchVotes.size >= 2) maybeStartRematch(); }, 1500);
          break;
        case 'surrender':
          // сдался: соперник получает победу, у нас — поражение
          if (inMatch && !ended) {
            publishCtrl({ t: 'surrender' });
            endMatch(oppId, 'surrender');
          }
          break;
        case 'leaveRoom':
          autoSearch = false;
          if (roomId) publishCtrl({ t: 'bye' });
          resetRoom();
          break;
      }
    }

    /* ---------------- видимость вкладки ---------------- */
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (!inMatch || ended) return;
        publishCtrl({ t: document.visibilityState === 'hidden' ? 'away' : 'back' });
      });
      window.addEventListener('pagehide', () => {
        if (roomId) publishCtrl({ t: 'bye' });
      });
    }

    connectAll();
    return net;
  };
})();
