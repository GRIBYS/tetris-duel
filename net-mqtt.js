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
  if (typeof mqtt === 'undefined') {
    console.warn('mqtt.js не загружен — P2P-режим недоступен');
    return;
  }

  const BROKERS = [
    { label: 'shiftr :443', url: 'wss://public.cloud.shiftr.io', opts: { username: 'public', password: 'public' } },
    { label: 'eclipse :443', url: 'wss://mqtt.eclipseprojects.io:443/mqtt', opts: {} },
    { label: 'HiveMQ :8884', url: 'wss://broker.hivemq.com:8884/mqtt', opts: {} },
    { label: 'EMQX :8084', url: 'wss://broker.emqx.io:8084/mqtt', opts: {} },
  ];

  const NS = 'tetrisduel/v1';
  const QUEUE = NS + '/queue';
  const roomTopic = (id) => NS + '/room/' + id;

  const HELLO_MS = 1200;
  const STATE_MS = 400;
  const HB_MS = 5000;
  const SILENCE_WARN_MS = 15000;
  const SILENCE_MS = 45000;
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
    let oppAway = false;
    let silenceWarned = false;
    let lastStateSent = 0;
    let pendingStart = null;
    let timeEndTimer = null;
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
        updateStatus();
        // после (пере)подключения заново подписываемся на всё нужное
        desiredTopics.forEach((qos, topic) => client.subscribe(topic, { qos }));
        if (inMatch && !ended) publishOne(conn, { t: 'hb' });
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
        if (conn.connected) {
          conn.connected = false;
          updateStatus();
        }
      });

      client.on('error', (err) => {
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
        if (!p2pReady) fire('connect_error', {});
      }
    }
    let wasConnected = false;

    function subscribeTopic(topic, qos) {
      desiredTopics.set(topic, qos);
      conns.forEach((c) => { if (c.connected) c.client.subscribe(topic, { qos }); });
    }
    function unsubscribeTopic(topic) {
      desiredTopics.delete(topic);
      conns.forEach((c) => { if (c.connected) c.client.unsubscribe(topic); });
    }

    /* ---------------- прямое P2P-соединение (WebRTC) ---------------- */
    let pc = null, dc = null, p2pReady = false;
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
    function stats() {
      return {
        sent: net.stats.sent,
        recv: net.stats.recv,
        lastRecvAge: net.stats.lastRecvAt ? Date.now() - net.stats.lastRecvAt : -1,
        brokers: conns.filter((c) => c.connected).length,
        room: roomId,
        link: p2pReady ? 'p2p' : 'mqtt',
      };
    }
    net.getStats = stats;

    function payloadFor(obj) {
      return JSON.stringify(Object.assign({ id: myId, mid: rid(8), ts: Date.now() }, obj));
    }
    function publishOne(conn, obj, topic, qos) {
      if (!conn.connected) return;
      net.stats.sent++;
      conn.client.publish(topic || roomTopic(roomId), payloadFor(obj), { qos: qos || 0 });
    }
    // публикуем во все брокеры сразу
    function publish(obj, topic, qos) {
      conns.forEach((c) => publishOne(c, obj, topic, qos));
    }
    // Служебные сообщения (старт, конец матча, реванш, выход) отправляем и по P2P,
    // и через брокеры — что дойдёт первым, дубли отсекаются по mid.
    function publishCtrl(obj) {
      if (p2pReady && dc && dc.readyState === 'open') {
        try { dc.send(payloadFor(obj)); } catch (e) {}
      }
      publish(obj, roomTopic(roomId), 1);
    }

    /* ---------------- очередь / поиск ---------------- */
    function startSearch(name) {
      myName = name || myName;
      searching = true;
      invited = false;
      searchStart = Date.now();
      subscribeTopic(QUEUE, 0);
      fire('waiting', {});
      clearInterval(helloTimer);
      const hello = () => publish({ t: 'hello', name: myName }, QUEUE, 0);
      hello();
      helloTimer = setInterval(hello, HELLO_MS);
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
        recentHellos.set(m.id, Date.now());
        if (searching && !invited && !roomId && Date.now() - searchStart > PAIR_DELAY && myId < m.id) {
          hostRoom({ id: m.id, name: m.name || 'Игрок' });
        }
      } else if (m.t === 'invite' && m.to === myId && searching && !roomId) {
        joinRoom(m.room, m.id, m.name || 'Игрок');
      }
    }

    /* ---------------- комнаты ---------------- */
    function hostRoom(other) {
      invited = true;
      roomId = 'rm' + rid(12);
      isHost = true;
      oppId = other.id;
      oppName = other.name;
      subscribeTopic(roomTopic(roomId), 1);
      unsubscribeTopic(QUEUE);
      publish({ t: 'invite', to: other.id, name: myName, room: roomId }, QUEUE, 0);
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
      unsubscribeTopic(QUEUE);
      publishCtrl({ t: 'join', name: myName });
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

      if (m.t === 'rtc-offer') {
        onRtcOffer(m);
        return;
      }
      if (m.t === 'rtc-answer') {
        onRtcAnswer(m);
        return;
      }

      if (m.t === 'join' || m.t === 'host-open') {
        if (oppId !== m.id) { oppId = m.id; oppName = m.name || oppName; }
        if (!inMatch && !ended) {
          fire('matchFound', { roomId, opponentName: oppName, opponentId: oppId, yourName: myName, duration: 180000 });
          if (isHost) scheduleStart(400);
        }
      } else if (m.t === 'start') {
        if (m.name) oppName = m.name;
        applyStart(m.at, m.duration || 180000);
      } else if (m.t === 'state') {
        if (!inMatch || ended) return;
        scores.opp = typeof m.score === 'number' ? m.score : scores.opp;
        lines.opp = typeof m.lines === 'number' ? m.lines : lines.opp;
        fire('opponentState', { from: m.id, board: m.board, piece: m.piece, score: m.score, lines: m.lines, level: m.level });
      } else if (m.t === 'away') {
        oppAway = true;
        fire('warn', { text: 'Соперник отошёл (вкладка неактивна). Матч продолжается.' });
      } else if (m.t === 'back') {
        oppAway = false;
        silenceWarned = false;
        fire('connect', {});
      } else if (m.t === 'hb') {
        /* просто признак жизни */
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
        if (inMatch && !ended) return;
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
      hbTimer = setInterval(() => { if (inMatch && !ended && !p2pReady) publishCtrl({ t: 'hb' }); }, HB_MS);
      clearInterval(silenceTimer);
      silenceTimer = setInterval(checkSilence, 2000);

      fire('matchFound', { roomId, opponentName: oppName, opponentId: oppId, yourName: myName, duration });
      // поднимаем прямой канал: хост делает offer (второй игрок ждёт)
      if (isHost) { setupP2P(true); startP2PRetry(); }
      fire('netStatus', { text: 'Матч идёт · ' + conns.filter((c) => c.connected).length + '/' + BROKERS.length + ' брокеров' });

      const wait = Math.max(0, at - Date.now());
      setTimeout(() => {
        fire('gameStart', { startTime: at, endTime: matchEnd, duration });
        clearInterval(timeEndTimer);
        timeEndTimer = setInterval(() => {
          if (inMatch && !ended && Date.now() >= matchEnd) { clearInterval(timeEndTimer); finishByTime(); }
        }, 250);
      }, wait);
    }

    function checkSilence() {
      if (!inMatch || ended) return;
      const silent = Date.now() - lastSeen;
      if (oppAway && silent < AWAY_SILENCE_MS) return;
      if (silent > SILENCE_MS) {
        endMatch(myId, 'disconnect');
      } else if (silent > SILENCE_WARN_MS && !silenceWarned) {
        silenceWarned = true;
        fire('warn', { text: 'Соперник не отвечает — проверь его соединение. Матч пока продолжается.' });
      }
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
      inMatch = false;
      ended = false;
      scheduleStart(250);
    }

    function resetRoom() {
      clearInterval(hbTimer); clearInterval(silenceTimer); clearInterval(timeEndTimer);
      closeP2P();
      if (roomId) unsubscribeTopic(roomTopic(roomId));
      roomId = null;
      oppId = null;
      inMatch = false;
      ended = false;
      rematchVotes.clear();
      finalOpp = null;
      hopState = 0;
    }
    let hopState = 0;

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
          const msg = { t: 'state', board: data.board, piece: data.piece, score: data.score, lines: data.lines, level: data.level };
          if (p2pReady && dc && dc.readyState === 'open') {
            try { dc.send(payloadFor(msg)); } catch (e) { publish(msg, roomTopic(roomId), 0); }
          } else {
            publish(msg, roomTopic(roomId), 0);
          }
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
