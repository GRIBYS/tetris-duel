/* ============================================================
   MQTT-транспорт для Tetris Duel 1v1
   Позволяет играть онлайн БЕЗ собственного сервера: сайт можно
   держать на любом статическом хостинге (GitHub Pages и т.п.),
   а игроки находят друг друга через публичный MQTT-брокер.
   Протокол полностью совместим с интерфейсом socket.io-версии:
   on('waiting'|'matchFound'|'gameStart'|'opponentState'|'gameOver'
      |'rematchVote'|'connect'|'connect_error'|'onlineCount'),
   emit('findMatch'|'cancelQueue'|'gameState'|'topOut'|'rematch'|'leaveRoom')
   ============================================================ */
(() => {
  'use strict';
  if (typeof mqtt === 'undefined') {
    console.warn('mqtt.js не загружен — P2P-режим недоступен');
    return;
  }

  // Порядок важен: первым идёт брокер на стандартном порту 443 —
  // такие соединения почти никогда не блокируются провайдерами и фаерволами.
  const BROKERS = [
    { label: 'shiftr :443', url: 'wss://public.cloud.shiftr.io', opts: { username: 'public', password: 'public' } },
    { label: 'eclipse :443', url: 'wss://mqtt.eclipseprojects.io:443/mqtt', opts: {} },
    { label: 'HiveMQ :8884', url: 'wss://broker.hivemq.com:8884/mqtt', opts: {} },
    { label: 'EMQX :8084', url: 'wss://broker.emqx.io:8084/mqtt', opts: {} },
  ];
  const BROKER_KEY = 'tetrisDuelBroker';
  const NS = 'tetrisduel/v1';
  const QUEUE = NS + '/queue';
  const roomTopic = (id) => NS + '/room/' + id;

  const HELLO_MS = 1000;
  const STATE_MS = 350;
  const HB_MS = 4000;
  const SILENCE_MS = 45000;   // окончательно считаем соперника ушедшим
  const AWAY_SILENCE_MS = 180000; // если соперник честно свернул вкладку — ждём дольше
  const SILENCE_WARN_MS = 15000; // сначала просто предупреждаем
  const PAIR_DELAY = 700;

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
      connect() { openBroker(); },
      close() { try { client && client.end(true); } catch (e) {} },
    };

    function fire(ev, data) { (listeners[ev] || []).forEach((cb) => { try { cb(data); } catch (e) { console.error(e); } }); }

    let client = null;
    let brokerIdx = savedBrokerIdx();
    let everConnected = false;

    // состояние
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
    let oppAway = false;
    const seenMid = new Set();
    const rematchVotes = new Set();
    const recentHellos = new Map();

    let helloTimer = null, hbTimer = null, silenceTimer = null, lastStateSent = 0;
    let pendingStart = null;

    /* ---------------- подключение с перебором брокеров ---------------- */
    let statusText = '';
    let attempt = 0;
    let dropCount = 0;
    let connectTimer = null;
    let downTimer = null;
    let pinnedBrokerIdx = 0; // брокер, на котором создана/найдена комната

    function setStatus(text) {
      if (statusText === text) return;
      statusText = text;
      fire('netStatus', { text });
    }

    function savedBrokerIdx() {
      try {
        const v = parseInt(localStorage.getItem(BROKER_KEY) || '0', 10);
        return Number.isFinite(v) ? v : 0;
      } catch (e) { return 0; }
    }

    function rememberBroker(idx) {
      try { localStorage.setItem(BROKER_KEY, String(idx)); } catch (e) {}
    }

    function openBroker() {
      if (client) { try { client.end(true); } catch (e) {} client = null; }
      const idx = brokerIdx % BROKERS.length;
      const b = BROKERS[idx];
      setStatus('Подключаемся к брокеру ' + b.label + '…');

      let c;
      try {
        c = mqtt.connect(b.url, Object.assign({
          clientId: 'td_' + myId,
          keepalive: 45,
          clean: true,
          reconnectPeriod: 0,      // переподключением управляем сами
          connectTimeout: 8000,
          protocolVersion: 4,
        }, b.opts));
      } catch (e) {
        console.warn('MQTT: не удалось создать клиент', e);
        scheduleFailover();
        return;
      }
      client = c;

      clearTimeout(connectTimer);
      connectTimer = setTimeout(() => {
        if (!c.connected) {
          console.warn('MQTT: таймаут подключения к ' + b.label);
          try { c.end(true); } catch (e) {}
          scheduleFailover();
        }
      }, 9000);

      c.on('connect', () => {
        clearTimeout(connectTimer);
        clearTimeout(downTimer);
        net.connected = true;
        everConnected = true;
        dropCount = 0;
        rememberBroker(idx);
        setStatus('Брокер ' + b.label + ' — подключено');
        fire('brokerInfo', { label: b.label });
        fire('connect', {});
        if (roomId) c.subscribe(roomTopic(roomId), { qos: 1 });
        if (searching) c.subscribe(QUEUE, { qos: 0 });
        if (inMatch && !ended) {
          publishCtrl({ t: 'hb' });
          lastSeen = Date.now();
        }
      });

      c.on('message', (topic, payload) => {
        let m;
        try { m = JSON.parse(payload.toString()); } catch (e) { return; }
        if (m && m.mid) {
          if (seenMid.has(m.mid)) return;
          seenMid.add(m.mid);
          if (seenMid.size > 400) seenMid.clear();
        }
        if (topic === QUEUE) onQueueMessage(m);
        else if (roomId && topic === roomTopic(roomId)) onRoomMessage(m);
      });

      c.on('error', (err) => {
        console.warn('MQTT error (' + b.label + '):', err && err.message);
        if (!c.connected) {
          clearTimeout(connectTimer);
          try { c.end(true); } catch (e) {}
          scheduleFailover();
        }
      });

      c.on('close', () => {
        if (!net.connected) return;
        net.connected = false;
        dropCount++;
        setStatus('Связь с брокером ' + b.label + ' потеряна, переподключаемся…');
        clearTimeout(downTimer);
        downTimer = setTimeout(() => { if (!net.connected) fire('connect_error', {}); }, 2500);

        if (roomId) {
          // ВАЖНО: пока идёт матч, брокер не меняем — иначе соперник останется
          // на прежнем брокере и связь пропадёт навсегда. Просто переподключаемся.
          brokerIdx = pinnedBrokerIdx;
          const delay = Math.min(600 * dropCount, 4000);
          setTimeout(openBroker, delay);
        } else if (dropCount <= 1) {
          brokerIdx = idx;                 // при поиске — сначала тот же
          setTimeout(openBroker, 700);
        } else {
          brokerIdx = idx + 1;             // затем пробуем другой
          scheduleFailover();
        }
      });
    }

    function scheduleFailover() {
      attempt++;
      if (roomId) {
        // внутри комнаты брокер фиксирован
        brokerIdx = pinnedBrokerIdx;
        setStatus('Переподключаемся к брокеру…');
        setTimeout(openBroker, Math.min(700 * attempt, 5000));
        return;
      }
      brokerIdx = brokerIdx + 1;
      const delay = Math.min(600 + attempt * 400, 5000);
      setStatus('Брокер недоступен, пробуем другой (' + BROKERS[brokerIdx % BROKERS.length].label + ')…');
      setTimeout(openBroker, delay);
    }

    function publish(obj, topic) {
      if (!client || !client.connected) return;
      const payload = JSON.stringify(Object.assign({ id: myId, mid: rid(8), ts: Date.now() }, obj));
      client.publish(topic || roomTopic(roomId), payload, { qos: 0 });
    }
    function publishCtrl(obj) {
      if (!client || !client.connected) return;
      const payload = JSON.stringify(Object.assign({ id: myId, mid: rid(8), ts: Date.now() }, obj));
      client.publish(roomTopic(roomId), payload, { qos: 1 });
    }

    /* ---------------- очередь / поиск ---------------- */
    function startSearch(name) {
      myName = name || myName;
      if (!net.connected) { openBroker(); }
      searching = true;
      invited = false;
      searchStart = Date.now();
      if (client && client.connected) client.subscribe(QUEUE, { qos: 0 });
      fire('waiting', {});
      clearInterval(helloTimer);
      const hello = () => publish({ t: 'hello', name: myName }, QUEUE);
      hello();
      helloTimer = setInterval(hello, HELLO_MS);
      updateOnlineCount();
    }

    function stopSearch() {
      searching = false;
      clearInterval(helloTimer);
      helloTimer = null;
    }

    function updateOnlineCount() {
      const now = Date.now();
      for (const [id, ts] of recentHellos) if (now - ts > 5000) recentHellos.delete(id);
      fire('onlineCount', recentHellos.size + 1);
    }
    setInterval(() => { if (searching) updateOnlineCount(); }, 2500);

    // сколько живых игроков ждут в очереди (по hello-сообщениям за последние 3 с)
    setInterval(() => {
      if (!searching) return;
      const now = Date.now();
      let count = 0;
      for (const [id, ts] of recentHellos) {
        if (now - ts < 3000 && id !== myId) count++;
      }
      fire('queueSize', { count, roomId });
    }, 1000);

    function hostCodeRoom(code, name) {
      myName = name || myName;
      stopSearch();
      resetRoom();
      roomId = 'code-' + String(code).toLowerCase();
      pinnedBrokerIdx = brokerIdx;
      isHost = true;
      oppId = null;
      oppName = 'Друг';
      setStatus('Комната ' + String(code).toUpperCase() + ' — ждём второго игрока');
      if (!client || !client.connected) return;
      client.subscribe(roomTopic(roomId), { qos: 1 }, () => {
        publishCtrl({ t: 'host-open', name: myName });
      });
    }

    function joinCodeRoom(code, name) {
      myName = name || myName;
      stopSearch();
      resetRoom();
      roomId = 'code-' + String(code).toLowerCase();
      pinnedBrokerIdx = brokerIdx;
      isHost = false;
      oppId = null;
      oppName = 'Друг';
      setStatus('Комната ' + String(code).toUpperCase() + ' — подключаемся…');
      if (!client || !client.connected) return;
      client.subscribe(roomTopic(roomId), { qos: 1 }, () => {
        publishCtrl({ t: 'join', name: myName });
      });
    }

    function onQueueMessage(m) {
      if (!m || !m.id || m.id === myId) return;
      if (m.t === 'hello') {
        recentHellos.set(m.id, Date.now());
        if (searching && !invited && Date.now() - searchStart > PAIR_DELAY && myId < m.id) {
          hostRoom({ id: m.id, name: m.name || 'Игрок' });
        }
      } else if (m.t === 'invite' && m.to === myId && searching && !roomId) {
        joinRoom(m.room, m.id, m.name || 'Игрок');
      }
    }

    function hostRoom(other) {
      invited = true;
      roomId = 'rm' + rid(12);
      pinnedBrokerIdx = brokerIdx;
      isHost = true;
      oppId = other.id;
      oppName = other.name;
      client.subscribe(roomTopic(roomId), { qos: 1 }, () => {
        publish({ t: 'invite', to: other.id, name: myName, room: roomId }, QUEUE);
        publishCtrl({ t: 'join', name: myName });
      });
    }

    function joinRoom(room, hostId, hostName) {
      stopSearch();
      roomId = room;
      pinnedBrokerIdx = brokerIdx;
      isHost = false;
      oppId = hostId;
      oppName = hostName;
      client.subscribe(roomTopic(roomId), { qos: 1 }, () => {
        publishCtrl({ t: 'join', name: myName });
      });
    }

    /* ---------------- сообщения комнаты ---------------- */
    function onRoomMessage(m) {
      if (!m || m.id === myId) return;
      lastSeen = Date.now();

      if (m.t === 'join') {
        if (oppId !== m.id) { oppId = m.id; oppName = m.name || oppName; }
        if (isHost && !inMatch && !ended) scheduleStart(300);
        if (!inMatch && !ended) {
          fire('matchFound', {
            roomId,
            opponentName: oppName,
            opponentId: oppId,
            yourName: myName,
            duration: 180000,
          });
        }
      } else if (m.t === 'start') {
        if (m.name) oppName = m.name;
        applyStart(m.at, m.duration || 180000);
      } else if (m.t === 'state') {
        if (!inMatch || ended) return;
        scores.opp = typeof m.score === 'number' ? m.score : scores.opp;
        lines.opp = typeof m.lines === 'number' ? m.lines : lines.opp;
        fire('opponentState', {
          from: m.id,
          board: m.board,
          piece: m.piece,
          score: m.score,
          lines: m.lines,
          level: m.level,
        });
      } else if (m.t === 'away') {
        oppAway = true;
        fire('warn', { text: 'Соперник свернул вкладку — он не может играть, но матч продолжается.' });
      } else if (m.t === 'back') {
        oppAway = false;
        silenceWarned = false;
        fire('connect', {});
      } else if (m.t === 'hb') {
        if (inMatch && !ended && !m.board) { /* просто живость */ }
      } else if (m.t === 'topout') {
        if (!ended) endMatch(myId, 'topout');
      } else if (m.t === 'final') {
        finalOpp = { score: m.score || 0, lines: m.lines || 0 };
      } else if (m.t === 'rematch') {
        rematchVotes.add(m.id);
        fire('rematchVote', {});
        if (rematchVotes.has(myId) && rematchVotes.size >= 2) maybeStartRematch();
      } else if (m.t === 'bye') {
        if (inMatch && !ended) endMatch(myId, 'leave');
        else if (!inMatch) resetRoom();
      }
    }

    function scheduleStart(delay) {
      if (pendingStart) clearTimeout(pendingStart);
      pendingStart = setTimeout(() => {
        pendingStart = null;
        const at = Date.now() + 1600;
        publishCtrl({ t: 'start', at, duration: 180000, name: myName });
        applyStart(at, 180000);
      }, delay);
    }

    function applyStart(at, duration) {
      if (inMatch && !ended) return;
      stopSearch();
      ended = false;
      inMatch = true;
      finalOpp = null;
      oppAway = false;
      silenceWarned = false;
      rematchVotes.clear();
      scores = { mine: 0, opp: 0 };
      lines = { mine: 0, opp: 0 };
      matchEnd = at + duration;
      lastSeen = Date.now();

      clearInterval(hbTimer);
      hbTimer = setInterval(() => { if (inMatch && !ended) publishCtrl({ t: 'hb' }); }, HB_MS);
      clearInterval(silenceTimer);
      silenceTimer = setInterval(checkSilence, 2000);

      fire('matchFound', { roomId, opponentName: oppName, opponentId: oppId, yourName: myName, duration });

      const wait = Math.max(0, at - Date.now());
      setTimeout(() => {
        fire('gameStart', { startTime: at, endTime: matchEnd, duration });
        clearInterval(timeEndTimer);
        timeEndTimer = setInterval(() => {
          if (inMatch && !ended && Date.now() >= matchEnd) { clearInterval(timeEndTimer); finishByTime(); }
        }, 250);
      }, wait);
    }
    let timeEndTimer = null;

    let silenceWarned = false;
    function checkSilence() {
      if (!inMatch || ended) return;
      const silent = Date.now() - lastSeen;
      if (oppAway && silent < AWAY_SILENCE_MS) return; // соперник свернул вкладку — не штрафуем
      if (silent > SILENCE_MS) {
        endMatch(myId, 'disconnect');
      } else if (silent > SILENCE_WARN_MS && !silenceWarned) {
        silenceWarned = true;
        fire('warn', { text: 'Соперник не отвечает — возможно, у него свернута вкладка. Ждём ещё немного…' });
      } else if (silent < SILENCE_WARN_MS && silenceWarned) {
        silenceWarned = false;
        fire('connect', {});
      }
    }

    function finishByTime() {
      if (ended) return;
      const sendFinal = () => publishCtrl({ t: 'final', score: scores.mine, lines: lines.mine });
      sendFinal();
      setTimeout(sendFinal, 250);
      setTimeout(sendFinal, 600);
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

    function endMatch(winnerId, reason) {
      if (ended) return;
      ended = true;
      inMatch = false;
      clearInterval(hbTimer);
      clearInterval(silenceTimer);
      clearInterval(timeEndTimer);
      fire('gameOver', {
        winnerId,
        reason,
        scores: { [myId]: scores.mine, [oppId || 'opponent']: scores.opp },
        lines: { [myId]: lines.mine, [oppId || 'opponent']: lines.opp },
        names: { [myId]: myName, [oppId || 'opponent']: oppName },
      });
    }

    function maybeStartRematch() {
      if (!isHost) return; // стартует тот, кто создал комнату
      scores = { mine: 0, opp: 0 };
      lines = { mine: 0, opp: 0 };
      inMatch = false;
      ended = false;
      scheduleStart(200);
    }

    function resetRoom() {
      clearInterval(hbTimer); clearInterval(silenceTimer); clearInterval(timeEndTimer);
      if (roomId && client && client.connected) client.unsubscribe(roomTopic(roomId));
      roomId = null;
      oppId = null;
      inMatch = false;
      ended = false;
      rematchVotes.clear();
      finalOpp = null;
    }

    /* ---------------- события из приложения ---------------- */
    function handleEmit(ev, data) {
      switch (ev) {
        case 'findMatch':
          startSearch(data.name);
          break;
        case 'cancelQueue':
          stopSearch();
          if (!inMatch) resetRoom();
          break;
        case 'joinRoom':
          /* в MQTT-режиме комнатой управляет транспорт */
          break;
        case 'hostCode':
          hostCodeRoom(data.code, data.name);
          break;
        case 'joinCode':
          joinCodeRoom(data.code, data.name);
          break;
        case 'gameState': {
          if (!inMatch || ended) return;
          scores.mine = typeof data.score === 'number' ? data.score : scores.mine;
          lines.mine = typeof data.lines === 'number' ? data.lines : lines.mine;
          const now = Date.now();
          if (now - lastStateSent < STATE_MS) return;
          lastStateSent = now;
          publish({
            t: 'state',
            board: data.board,
            piece: data.piece,
            score: data.score,
            lines: data.lines,
            level: data.level,
          });
          break;
        }
        case 'topOut':
          publishCtrl({ t: 'topout' });
          endMatch(oppId, 'topout');
          break;
        case 'rematch':
          rematchVotes.add(myId);
          publishCtrl({ t: 'rematch' });
          if (rematchVotes.size >= 2) maybeStartRematch();
          else if (!isHost) setTimeout(() => { if (rematchVotes.size >= 2) maybeStartRematch(); }, 1500);
          break;
        case 'leaveRoom':
          if (roomId) publishCtrl({ t: 'bye' });
          resetRoom();
          break;
      }
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (!inMatch || ended) return;
        publishCtrl({ t: document.visibilityState === 'hidden' ? 'away' : 'back' });
      });
      window.addEventListener('pagehide', () => {
        if (roomId) publishCtrl({ t: 'bye' });
      });
    }

    setInterval(() => { if (searching) updateOnlineCount(); }, 2500);

    openBroker();
    return net;
  };
})();
