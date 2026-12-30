// Ловим ошибки страницы: без этого сбой на телефоне выглядит просто как
// «соперник ничего не присылает» и причину не видно.
window.__tdErrors = window.__tdErrors || [];
window.addEventListener('error', (e) => {
  try {
    const t = (e && e.message ? e.message : 'error') + (e && e.filename ? ' @' + String(e.filename).split('/').pop() + ':' + e.lineno : '');
    window.__tdErrors.push(String(t).slice(0, 90));
    if (window.__tdErrors.length > 5) window.__tdErrors.shift();
  } catch (err) {}
});
window.addEventListener('unhandledrejection', (e) => {
  try { window.__tdErrors.push('promise: ' + String((e.reason && e.reason.message) || e.reason).slice(0, 70)); } catch (err) {}
});

/* ================= Tetris Duel 1v1 — client ================= */
(() => {
  'use strict';

  window.__appBuild = 'v3.2.0';

  const COLS = 10, ROWS = 20;
  // Времени в матче нет: он идёт до первого переполненного стакана.
  const MATCH_DURATION_DEFAULT = 24 * 60 * 60 * 1000;

  // Классические (NES) очки: 40 / 100 / 300 / 1200, каждый раз × (уровень + 1)
  const NES_CLEAR_SCORE = { 1: 40, 2: 100, 3: 300, 4: 1200 };
  // Кадры на одну клетку падения по уровням (60 Гц) — как в NES: 0 -> 28 -> 19 уровень
  const NES_GRAVITY_FRAMES = [48,43,38,33,28,23,18,13,8,6,5,5,5,4,4,4,3,3,3,2,2,2,2,2,2,2,2,2,2,1];
  const MAX_LEVEL = NES_GRAVITY_FRAMES.length - 1;

  const COLORS = {
    0: 'rgba(255,255,255,0.035)',
    1: '#22d3ee', // I
    2: '#3b82f6', // J
    3: '#f59e0b', // L
    4: '#facc15', // O
    5: '#34d399', // S
    6: '#a78bfa', // T
    7: '#f87171', // Z
  };

  const SHAPES = {
    I: [[0,0,0,0],[1,1,1,1],[0,0,0,0],[0,0,0,0]],
    J: [[2,0,0],[2,2,2],[0,0,0]],
    L: [[0,0,3],[3,3,3],[0,0,0]],
    O: [[4,4],[4,4]],
    S: [[0,5,5],[5,5,0],[0,0,0]],
    T: [[0,6,0],[6,6,6],[0,0,0]],
    Z: [[7,7,0],[0,7,7],[0,0,0]],
  };
  const PIECE_KEYS = ['I','J','L','O','S','T','Z'];

  const LEVEL_LINES = 10;

  /* ---------------- Утилиты ---------------- */
  function rotateCW(m) {
    const n = m.length;
    const out = Array.from({length: n}, () => Array(n).fill(0));
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) out[x][n - 1 - y] = m[y][x];
    return out;
  }
  function rotateCCW(m) {
    const n = m.length;
    const out = Array.from({length: n}, () => Array(n).fill(0));
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) out[n - 1 - x][y] = m[y][x];
    return out;
  }
  function emptyBoard() {
    return Array.from({length: ROWS}, () => Array(COLS).fill(0));
  }
  function cloneBoard(b) { return b.map(r => r.slice()); }

  function encodeBoard(b) { return b.map(r => r.join('')).join('|'); }
  function decodeBoard(s) {
    if (!s) return emptyBoard();
    return s.split('|').map(row => row.split('').map(Number));
  }

  /* ---------------- Звук ---------------- */
  const Sound = {
    enabled: true,
    ctx: null,
    init() {
      if (!this.ctx) {
        try { this.ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { this.ctx = null; }
      }
      if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume();
    },
    beep(freq, dur = 0.06, type = 'square', vol = 0.05) {
      if (!this.enabled) return;
      this.init();
      if (!this.ctx) return;
      const t = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, t);
      g.gain.setValueAtTime(vol, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(g); g.connect(this.ctx.destination);
      osc.start(t); osc.stop(t + dur + 0.02);
    },
    move() { this.beep(220, 0.03, 'square', 0.03); },
    rotate() { this.beep(340, 0.04, 'triangle', 0.035); },
    lock() { this.beep(150, 0.06, 'square', 0.045); },
    clear(n) {
      const base = 440;
      for (let i = 0; i < n; i++) setTimeout(() => this.beep(base + i * 120, 0.09, 'triangle', 0.06), i * 60);
    },
    over() {
      [392, 330, 262, 196].forEach((f, i) => setTimeout(() => this.beep(f, 0.16, 'sawtooth', 0.05), i * 130));
    },
    win() {
      [523, 659, 784, 1047].forEach((f, i) => setTimeout(() => this.beep(f, 0.14, 'triangle', 0.06), i * 110));
    },
  };

  /* ---------------- Игровой движок ---------------- */
  class Game {
    constructor(opts = {}) {
      this.block = opts.block || 30;
      this.ctx2d = opts.ctx;
      this.isAI = !!opts.isAI;
      this.onScoreChange = opts.onScoreChange || (() => {});
      this.onTopOut = opts.onTopOut || (() => {});
      this.onLineClear = opts.onLineClear || (() => {});
      this.onSpawn = opts.onSpawn || (() => {});
      this.ghost = opts.ghost !== false;

      this.board = emptyBoard();
      this.score = 0;
      this.lines = 0;
      this.level = 0;
      this.burn = 0;        // «сожжено» линий с последнего тетриса (BRN)
      this.tetrisLines = 0; // линии, закрытые тетрисами — для процента TRT
      this.lastGain = 0;
      this.combo = -1;
      this.bag = [];
      this.queue = [];
      this.random = Math.random;   // переключается на seeded-генератор в setSeed()
      this.piece = null;
      this.pieceX = 0;
      this.pieceY = 0;
      this.pieceKey = null;
      this.pieceMatrix = null;
      this.dropAcc = 0;
      this.lockTimer = 0;
      this.lockResets = 0;
      this.running = false;
      this.dead = false;

      this.dasTimer = 0;
      this.dasDir = 0;
      this.dasCharged = false;
      this.softTimer = 0;
      this.softHeld = false;

      // AI
      this.botTarget = null;
      this.botStepTimer = 0;
      this.botDelay = opts.botDelay || 90;
      this.botThinkAcc = 0;
    }

    reset() {
      this.board = emptyBoard();
      this.score = 0;
      this.lines = 0;
      this.level = 0;
      this.burn = 0;        // «сожжено» линий с последнего тетриса (BRN)
      this.tetrisLines = 0; // линии, закрытые тетрисами — для процента TRT
      this.lastGain = 0;
      this.combo = -1;
      this.bag = [];
      this.queue = [];
      this.dropAcc = 0;
      this.lockTimer = 0;
      this.lockResets = 0;
      this.dead = false;
      this.running = true;
      this.botTarget = null;
      this.botThinkAcc = 0;
      this.fillQueue();
      this.spawn();
    }

    // Одинаковое зерно — одинаковая последовательность фигур у обоих игроков.
    setSeed(seed) {
      let a = (seed >>> 0) || 1;
      this.random = () => {
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      this.bag = [];
      this.queue = [];
      return this;
    }

    fillQueue() {
      while (this.queue.length < 5) {
        if (this.bag.length === 0) {
          this.bag = PIECE_KEYS.slice();
          for (let i = this.bag.length - 1; i > 0; i--) {
            const j = Math.floor(this.random() * (i + 1));
            [this.bag[i], this.bag[j]] = [this.bag[j], this.bag[i]];
          }
        }
        this.queue.push(this.bag.pop());
      }
    }

    spawn(key) {
      this.fillQueue();
      this.pieceKey = key || this.queue.shift();
      this.fillQueue();
      this.pieceMatrix = SHAPES[this.pieceKey].map(r => r.slice());
      this.pieceX = Math.floor((COLS - this.pieceMatrix.length) / 2);
      this.pieceY = 0;
      this.lockTimer = 0;
      this.lockResets = 0;
      this.dropAcc = 0;
      this.botTarget = null;

      if (this.collides(this.pieceMatrix, this.pieceX, this.pieceY)) {
        // Попытка поднять фигуру наверх
        this.pieceY = -1;
        if (this.collides(this.pieceMatrix, this.pieceX, this.pieceY)) {
          this.die();
          return;
        }
      }
      if (this.isAI) this.botTarget = computeBotTarget(this);
      if (this.onSpawn) this.onSpawn(this.pieceKey);
    }

    collides(matrix, px, py) {
      for (let y = 0; y < matrix.length; y++) {
        for (let x = 0; x < matrix.length; x++) {
          if (!matrix[y][x]) continue;
          const bx = px + x, by = py + y;
          if (bx < 0 || bx >= COLS || by >= ROWS) return true;
          if (by >= 0 && this.board[by][bx]) return true;
        }
      }
      return false;
    }

    move(dx) {
      if (!this.running || this.dead || !this.pieceMatrix) return false;
      if (!this.collides(this.pieceMatrix, this.pieceX + dx, this.pieceY)) {
        this.pieceX += dx;
        this.lockTimer = 0;
        return true;
      }
      return false;
    }

    rotate(dir = 1) {
      if (!this.running || this.dead || !this.pieceMatrix) return false;
      const rotated = dir > 0 ? rotateCW(this.pieceMatrix) : rotateCCW(this.pieceMatrix);
      const kicks = [0, -1, 1, -2, 2];
      for (const k of kicks) {
        if (!this.collides(rotated, this.pieceX + k, this.pieceY)) {
          this.pieceMatrix = rotated;
          this.pieceX += k;
          this.lockTimer = 0;
          return true;
        }
      }
      // попытка сдвига вверх (для I у стены)
      for (const k of kicks) {
        if (!this.collides(rotated, this.pieceX + k, this.pieceY - 1)) {
          this.pieceMatrix = rotated;
          this.pieceX += k;
          this.pieceY -= 1;
          this.lockTimer = 0;
          return true;
        }
      }
      return false;
    }

    softDrop() {
      if (!this.running || this.dead) return;
      if (!this.collides(this.pieceMatrix, this.pieceX, this.pieceY + 1)) {
        this.pieceY += 1;
        this.lockTimer = 0;
        this.dropAcc = 0;
      } else {
        // мягкое падение не фиксирует фигуру мгновенно — работает обычная задержка
        this.dropAcc = 0;
      }
    }

    hardDrop() {
      if (!this.running || this.dead || !this.pieceMatrix) return;
      let dist = 0;
      while (!this.collides(this.pieceMatrix, this.pieceX, this.pieceY + 1)) {
        this.pieceY += 1;
        dist++;
      }
      // очки начисляются только за сожжённые линии — за падение и блоки ничего
      this.lockPiece();
    }

    ghostY() {
      let y = this.pieceY;
      while (!this.collides(this.pieceMatrix, this.pieceX, y + 1)) y++;
      return y;
    }

    lockPiece() {
      const m = this.pieceMatrix;
      for (let y = 0; y < m.length; y++) {
        for (let x = 0; x < m.length; x++) {
          if (!m[y][x]) continue;
          const by = this.pieceY + y, bx = this.pieceX + x;
          if (by < 0) { this.die(); return; }
          if (by < ROWS && bx >= 0 && bx < COLS) this.board[by][bx] = m[y][x];
        }
      }
      this.pieceMatrix = null;
      Sound.lock();
      this.clearLines();
      if (!this.dead) this.spawn();
    }

    clearLines() {
      let cleared = 0;
      for (let y = ROWS - 1; y >= 0; y--) {
        if (this.board[y].every(v => v !== 0)) {
          this.board.splice(y, 1);
          this.board.unshift(Array(COLS).fill(0));
          cleared++;
          y++;
        }
      }
      if (cleared > 0) {
        this.combo++;
        const gain = (NES_CLEAR_SCORE[cleared] || 0) * (this.level + 1);
        this.lastGain = gain;
        this.score += gain;
        this.lines += cleared;
        // BRN: линии, сожжённые одиночками/двойками/тройками с последнего тетриса
        this.burn = cleared === 4 ? 0 : this.burn + cleared;
        if (cleared === 4) this.tetrisLines += 4;
        // каждые 10 линий — новый уровень и более быстрое падение
        this.level = Math.min(MAX_LEVEL, Math.floor(this.lines / LEVEL_LINES));
        this.onLineClear(cleared, this.combo);
        this.onScoreChange(this.score);
        Sound.clear(cleared);
      } else {
        this.combo = -1;
      }
    }

    die() {
      if (this.dead) return;
      this.dead = true;
      this.running = false;
      this.pieceMatrix = null;
      Sound.over();
      this.onTopOut();
    }

    // процент линий, закрытых тетрисами (Tetris Rate)
    trt() {
      if (!this.lines) return 0;
      return Math.round((this.tetrisLines / this.lines) * 100);
    }

    gravityInterval() {
      const lv = Math.max(0, Math.min(MAX_LEVEL, this.level | 0));
      return Math.max(16, Math.round(NES_GRAVITY_FRAMES[lv] * (1000 / 60)));
    }

    update(dt) {
      if (!this.running || this.dead) return;

      // DAS / авто-повтор
      if (this.dasDir !== 0) {
        this.dasTimer += dt;
        const delay = this.dasCharged ? 45 : 150;
        if (this.dasTimer >= delay) {
          this.dasTimer = 0;
          this.dasCharged = true;
          if (this.move(this.dasDir)) Sound.move();
        }
      }

      // мягкое падение
      if (this.softHeld) {
        this.softTimer += dt;
        while (this.softTimer >= 45) {
          this.softTimer -= 45;
          if (!this.collides(this.pieceMatrix, this.pieceX, this.pieceY + 1)) {
            this.pieceY += 1;
            this.lockTimer = 0;
          } else break;
        }
      }

      // AI
      if (this.isAI) {
        this.botStepTimer += dt;
        if (this.botStepTimer >= this.botDelay) {
          this.botStepTimer = 0;
          this.botStep();
        }
      }

      // гравитация
      if (this.pieceMatrix) {
        this.dropAcc += dt;
        const gi = this.gravityInterval();
        while (this.dropAcc >= gi) {
          this.dropAcc -= gi;
          if (!this.collides(this.pieceMatrix, this.pieceX, this.pieceY + 1)) {
            this.pieceY += 1;
            this.lockTimer = 0;
          } else break;
        }

        // блокировка
        if (this.collides(this.pieceMatrix, this.pieceX, this.pieceY + 1)) {
          this.lockTimer += dt;
          if (this.lockTimer >= 450) this.lockPiece();
        } else {
          this.lockTimer = 0;
        }
      }
    }

    botStep() {
      if (!this.botTarget || !this.pieceMatrix) return;
      const t = this.botTarget;
      // сколько поворотов сделать
      const targetRot = t.matrix;
      // сначала поворот
      if (!sameMatrix(this.pieceMatrix, targetRot)) {
        this.rotate(1);
        return;
      }
      if (this.pieceX < t.x) { this.move(1); return; }
      if (this.pieceX > t.x) { this.move(-1); return; }
      this.hardDrop();
    }

    /* ---------------- Отрисовка ---------------- */
    drawBlock(g, x, y, colorIdx, size, alpha = 1, ghost = false) {
      const px = x * size, py = y * size;
      const color = COLORS[colorIdx] || COLORS[1];
      if (ghost) {
        g.globalAlpha = 0.22;
        g.strokeStyle = color;
        g.lineWidth = 2;
        g.strokeRect(px + 1.5, py + 1.5, size - 3, size - 3);
        g.globalAlpha = 1;
        return;
      }
      g.globalAlpha = alpha;
      g.fillStyle = color;
      g.fillRect(px, py, size, size);
      // блик
      g.fillStyle = 'rgba(255,255,255,0.28)';
      g.fillRect(px, py, size, Math.max(2, size * 0.14));
      g.fillStyle = 'rgba(0,0,0,0.22)';
      g.fillRect(px, py + size - Math.max(2, size * 0.14), size, Math.max(2, size * 0.14));
      g.globalAlpha = 1;
      g.strokeStyle = 'rgba(0,0,0,0.35)';
      g.lineWidth = 1;
      g.strokeRect(px + 0.5, py + 0.5, size - 1, size - 1);
    }

    draw(showGhost = true) {
      const g = this.ctx2d;
      if (!g) return;
      const s = this.block;
      g.clearRect(0, 0, COLS * s, ROWS * s);

      // сетка
      g.fillStyle = 'rgba(255,255,255,0.03)';
      for (let y = 0; y < ROWS; y++) for (let x = 0; x < COLS; x++) g.fillRect(x*s, y*s, s-1, s-1);

      // стакан
      for (let y = 0; y < ROWS; y++) {
        for (let x = 0; x < COLS; x++) {
          const v = this.board[y][x];
          if (v) this.drawBlock(g, x, y, v, s);
        }
      }

      if (this.pieceMatrix && !this.dead) {
        // призрак
        if (showGhost && this.ghost) {
          const gy = this.ghostY();
          for (let y = 0; y < this.pieceMatrix.length; y++) {
            for (let x = 0; x < this.pieceMatrix.length; x++) {
              if (this.pieceMatrix[y][x] && gy + y >= 0) this.drawBlock(g, this.pieceX + x, gy + y, this.pieceMatrix[y][x], s, 1, true);
            }
          }
        }
        for (let y = 0; y < this.pieceMatrix.length; y++) {
          for (let x = 0; x < this.pieceMatrix.length; x++) {
            if (this.pieceMatrix[y][x]) this.drawBlock(g, this.pieceX + x, this.pieceY + y, this.pieceMatrix[y][x], s);
          }
        }
      }
    }
  }

  function sameMatrix(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let y = 0; y < a.length; y++) for (let x = 0; x < a.length; x++) if (a[y][x] !== b[y][x]) return false;
    return true;
  }

  /* ---------------- Мини-ИИ для бота ---------------- */
  function computeBotTarget(game) {
    const m0 = game.pieceMatrix;
    let best = null;
    let bestScore = -Infinity;
    let m = m0.map(r => r.slice());
    for (let rot = 0; rot < 4; rot++) {
      const w = m.length;
      for (let x = -2; x < COLS + 2; x++) {
        if (game.collides(m, x, 0)) continue;
        // падаем до упора
        let y = 0;
        while (!game.collides(m, x, y + 1)) y++;
        // симуляция
        const b = cloneBoard(game.board);
        let bad = false;
        for (let yy = 0; yy < w; yy++) for (let xx = 0; xx < w; xx++) {
          if (m[yy][xx]) {
            const by = y + yy, bx = x + xx;
            if (by < 0) { bad = true; continue; }
            b[by][bx] = m[yy][xx];
          }
        }
        if (bad) continue;
        // очистка линий
        let cleared = 0;
        for (let yy = ROWS - 1; yy >= 0; yy--) {
          if (b[yy].every(v => v !== 0)) { b.splice(yy, 1); b.unshift(Array(COLS).fill(0)); cleared++; yy++; }
        }
        const sc = evalBoard(b, cleared);
        if (sc > bestScore) {
          bestScore = sc;
          best = { matrix: m.map(r => r.slice()), x };
        }
      }
      m = rotateCW(m);
      if (w === 2) break; // O не крутится
    }
    return best;
  }

  function evalBoard(b, cleared) {
    const heights = Array(COLS).fill(0);
    let holes = 0;
    for (let x = 0; x < COLS; x++) {
      let seen = false;
      for (let y = 0; y < ROWS; y++) {
        if (b[y][x]) {
          if (!seen) { heights[x] = ROWS - y; seen = true; }
        } else if (seen) holes++;
      }
    }
    let agg = 0, bump = 0;
    for (let x = 0; x < COLS; x++) {
      agg += heights[x];
      if (x > 0) bump += Math.abs(heights[x] - heights[x - 1]);
    }
    return 0.760666 * cleared - 0.510066 * agg - 0.35663 * holes - 0.184483 * bump;
  }

  /* ================= UI / приложение ================= */
  const $ = (id) => document.getElementById(id);

  const els = {
    screens: {
      lobby: $('screen-lobby'),
      waiting: $('screen-waiting'),
      game: $('screen-game'),
      result: $('screen-result'),
      board: $('screen-board'),
    },
    nameInput: $('nameInput'),
    onlineBtn: $('onlineBtn'),
    botBtn: $('botBtn'),
    cancelQueueBtn: $('cancelQueueBtn'),
    waitingText: $('waitingText'),
    soundBtn: $('soundBtn'),
    // game
    youName: $('youName'), oppName: $('oppName'),
    youScore: $('youScore'), oppScore: $('oppScore'),
    youDelta: $('youDelta'), oppDelta: $('oppDelta'),
    myLines: $('myLines'), myLevel: $('myLevel'), myBurn: $('myBurn'),
    oppLines: $('oppLines'), oppLevel: $('oppLevel'), oppBurn: $('oppBurn'),
    myTrt: $('myTrt'), oppTrt: $('oppTrt'),
    youPanel: document.querySelector('.panel-you'), oppPanel: document.querySelector('.panel-opp'),
    leaveBtn: $('leaveBtn'), surrenderBtn: $('surrenderBtn'), soloBtn: $('soloBtn'), matchStatus: $('matchStatus'),
    // result
    resultTitle: $('resultTitle'), resultReason: $('resultReason'),
    resYouName: $('resYouName'), resOppName: $('resOppName'),
    resYouScore: $('resYouScore'), resOppScore: $('resOppScore'),
    resYouLines: $('resYouLines'), resOppLines: $('resOppLines'),
    rematchBtn: $('rematchBtn'), toLobbyBtn: $('toLobbyBtn'), rematchHint: $('rematchHint'),
    statWins: $('statWins'), statLosses: $('statLosses'), statBest: $('statBest'),
    codeInput: $('codeInput'), joinCodeBtn: $('joinCodeBtn'), createCodeBtn: $('createCodeBtn'),
    // аккаунт
    authLoggedOut: $('authLoggedOut'), authLoggedIn: $('authLoggedIn'),
    loginInput: $('loginInput'), passInput: $('passInput'),
    loginBtn: $('loginBtn'), registerBtn: $('registerBtn'), logoutBtn: $('logoutBtn'),
    authName: $('authName'), authBest: $('authBest'), authMsg: $('authMsg'),
    boardBtn: $('boardBtn'), boardList: $('boardList'), boardBackBtn: $('boardBackBtn'),
    resetKeysBtn: $('resetKeysBtn'), saveMsg: $('saveMsg'),
  };

  const state = {
    mode: null, // 'online' | 'bot'
    myGame: null,
    oppGame: null, // только в режиме бота
    oppBoard: null,
    oppPiece: null,
    oppScore: 0,
    oppLines: 0,
    oppLevel: 0,
    oppBurn: 0,
    oppTrt: 0,
    oppNext: null,
    oppName: 'Соперник',
    myName: 'Вы',
    myId: null,
    roomId: null,
    matchEnd: 0,
    rafId: null,
    lastTs: 0,
    running: false,
    lastSend: 0,
    rematchSent: false,
    resultShown: false,
    pendingRoom: null,
  };

  /* ------- Статистика в localStorage ------- */
  const Stats = {
    key: 'tetrisDuelStats',
    get() {
      try {
        return JSON.parse(localStorage.getItem(this.key)) || { wins: 0, losses: 0, best: 0 };
      } catch (e) { return { wins: 0, losses: 0, best: 0 }; }
    },
    save(s) { try { localStorage.setItem(this.key, JSON.stringify(s)); } catch (e) {} },
    addWin() { const s = this.get(); s.wins++; this.save(s); this.render(); },
    addLoss() { const s = this.get(); s.losses++; this.save(s); this.render(); },
    addDraw() { this.render(); },
    setBest(v) {
      const s = this.get();
      if (v > (s.best || 0)) { s.best = v; this.save(s); }
      this.render();
    },
    render() {
      const s = this.get();
      els.statWins.textContent = s.wins || 0;
      els.statLosses.textContent = s.losses || 0;
      els.statBest.textContent = s.best || 0;
    },
  };

  function setStatus(text) {
    const el = els.matchStatus;
    if (!el) return;
    if (el.textContent !== (text || '')) el.textContent = text || '';
    el.classList.toggle('on', !!text);
  }

  function syncSurrenderVisible() {
    if (!els.surrenderBtn) return;
    els.surrenderBtn.hidden = !(state.mode === 'online' && state.running);
  }

  function showScreen(name) {
    Object.values(els.screens).forEach(s => s.classList.remove('active'));
    els.screens[name].classList.add('active');
    try { syncSurrenderVisible(); } catch (e) {}
  }

  function safeName() {
    let n = (els.nameInput.value || '').trim().slice(0, 20);
    if (!n) {
      n = 'Игрок' + Math.floor(1000 + Math.random() * 9000);
      els.nameInput.value = n;
    }
    try { localStorage.setItem('tetrisDuelName', n); } catch (e) {}
    return n;
  }

  /* ---------------- Canvas setup ---------------- */
  const mainCanvas = $('mainCanvas');
  const oppCanvas = $('oppCanvas');
  const nextCanvas = $('nextCanvas');
  const oppNextCanvas = $('oppNextCanvas');

  function setupCanvas(canvas, w, h) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return ctx;
  }

  let mainCtx, oppCtx, nextCtx, oppNextCtx;
  const MAIN_BLOCK = 30;

  // Оба стакана одинаковые, как на турнирных трансляциях: слева мой, справа соперника.
  function computeSizes() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const narrow = w < 720;
    const statsW = narrow ? 62 : 192;      // колонка SCORE / NEXT / LINE
    const vsW = narrow ? 12 : 42;
    const availW = Math.min(w - 12, 1080);
    let cell = Math.floor((availW - 2 * statsW - vsW - 14) / (2 * COLS));
    cell = Math.max(8, Math.min(30, cell));
    // по высоте: 20 клеток + место под шапку, LV/BRN и кнопки
    const byH = Math.floor((h - (narrow ? 250 : 170)) / ROWS);
    if (byH < cell) cell = Math.max(8, byH);
    const main = cell * COLS;
    const mini = Math.max(34, Math.min(statsW - 12, Math.round(main * (narrow ? 0.36 : 0.44))));
    return { main, cell, mini };
  }

  function initCanvases() {
    const sizes = computeSizes();
    const mainW = sizes.main;
    const mainH = mainW * 2;
    mainCtx = setupCanvas(mainCanvas, mainW, mainH);
    oppCtx = setupCanvas(oppCanvas, mainW, mainH);
    const miniSize = sizes.mini;
    nextCtx = setupCanvas(nextCanvas, miniSize, miniSize);
    oppNextCtx = setupCanvas(oppNextCanvas, miniSize, miniSize);
    state.mainBlock = mainW / COLS;
    state.oppBlock = mainW / COLS;
    state.miniSize = miniSize;
    if (state.myGame) {
      state.myGame.block = state.mainBlock;
      state.myGame.draw();
    }
    if (state.oppGame) state.oppGame.block = state.oppBlock;
  }

  window.addEventListener('resize', () => {
    clearTimeout(window.__rz);
    window.__rz = setTimeout(initCanvases, 150);
  });

  /* ---------------- Прорисовка мини-панелей ---------------- */
  function drawMini(ctx, key, size) {
    ctx.clearRect(0, 0, size, size);
    if (!key) return;
    const m = SHAPES[key];
    const cells = [];
    let minX = 9, maxX = -1, minY = 9, maxY = -1;
    for (let y = 0; y < m.length; y++) for (let x = 0; x < m.length; x++) {
      if (m[y][x]) {
        cells.push([x, y, m[y][x]]);
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      }
    }
    const w = maxX - minX + 1, h = maxY - minY + 1;
    const cell = Math.floor(Math.min(size / (w + 1), size / (h + 1)));
    const offX = (size - w * cell) / 2, offY = (size - h * cell) / 2;
    for (const [x, y, c] of cells) {
      const px = offX + (x - minX) * cell, py = offY + (y - minY) * cell;
      ctx.fillStyle = COLORS[c];
      ctx.fillRect(px, py, cell - 1, cell - 1);
      ctx.fillStyle = 'rgba(255,255,255,0.25)';
      ctx.fillRect(px, py, cell - 1, Math.max(2, cell * 0.15));
    }
  }

  function drawBoard(ctx, board, block, active, opts = {}) {
    const w = COLS * block, h = ROWS * block;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = 'rgba(255,255,255,0.03)';
    for (let y = 0; y < ROWS; y++) for (let x = 0; x < COLS; x++) ctx.fillRect(x*block, y*block, block-1, block-1);
    if (!board) return;
    for (let y = 0; y < ROWS; y++) {
      for (let x = 0; x < COLS; x++) {
        const v = board[y] && board[y][x];
        if (v) drawSimpleBlock(ctx, x, y, v, block);
      }
    }
    if (active && active.matrix) {
      for (let y = 0; y < active.matrix.length; y++) for (let x = 0; x < active.matrix.length; x++) {
        if (active.matrix[y][x] && active.y + y >= 0) drawSimpleBlock(ctx, active.x + x, active.y + y, active.matrix[y][x], block);
      }
    }
  }

  function drawSimpleBlock(g, x, y, ci, size) {
    const color = COLORS[ci] || COLORS[1];
    g.fillStyle = color;
    g.fillRect(x*size, y*size, size, size);
    g.fillStyle = 'rgba(255,255,255,0.22)';
    g.fillRect(x*size, y*size, size, Math.max(1, size*0.16));
    g.strokeStyle = 'rgba(0,0,0,0.3)';
    g.lineWidth = 1;
    g.strokeRect(x*size+0.5, y*size+0.5, size-1, size-1);
  }

  // Плавная отрисовка фигуры соперника. Пакеты о сопернике приходят раз в 0,4–1,2 с,
  // и без этого фигура «телепортируется». Дорисовываем движение между пакетами.
  function sameMatrix(m1, m2) {
    if (!m1 || !m2 || m1.length !== m2.length) return false;
    for (let y = 0; y < m1.length; y++) {
      if (!m1[y] || !m2[y] || m1[y].length !== m2[y].length) return false;
      for (let x = 0; x < m1[y].length; x++) {
        if ((m1[y][x] ? 1 : 0) !== (m2[y][x] ? 1 : 0)) return false;
      }
    }
    return true;
  }

  function oppPiecePos(now) {
    const p = state.oppPiece;
    if (!p) return null;
    const a = state.oppAnim;
    if (!a) return p;
    const t = a.dur > 0 ? Math.min(1, (now - a.t0) / a.dur) : 1;
    if (t >= 1) { state.oppAnim = null; return p; }
    return { matrix: p.matrix, x: a.fx + (a.tx - a.fx) * t, y: a.fy + (a.ty - a.fy) * t };
  }

  /* ---------------- Игровой цикл ---------------- */
  function loop(ts) {
    if (!state.running) return;
    try {
      loopBody(ts);
    } catch (err) {
      if (!state.loopError) {
        state.loopError = true;
        console.error('[tetris-duel] ошибка отрисовки:', err);
      }
    }
    requestAnimationFrame(loop);
  }

  function loopBody(ts) {
    if (!state.lastTs) state.lastTs = ts;
    let dt = Math.min(80, ts - state.lastTs);
    state.lastTs = ts;

    const g = state.myGame;
    if (g && g.running) {
      g.update(dt);
      g.draw();
    }
    const og = state.oppGame;
    if (og) {
      og.update(dt);
      drawBoard(oppCtx, og.board, state.oppBlock, og.pieceMatrix ? { matrix: og.pieceMatrix, x: og.pieceX, y: og.pieceY } : null);
      state.oppScore = og.score;
      state.oppLines = og.lines;
      state.oppLevel = og.level;
      state.oppBurn = og.burn;
      state.oppTrt = og.trt();
      state.oppNext = og.queue[0] || null;
    } else if (state.oppBoard) {
      drawBoard(oppCtx, state.oppBoard, state.oppBlock, oppPiecePos(ts));
    }

    updateHUD();

    if (state.resultShown) return;
    const myDead = !!(state.myGame && state.myGame.dead);
    if (state.mode === 'bot') {
      const botDead = !!(state.oppGame && state.oppGame.dead);
      if (botDead) state.oppDead = true;
      if (myDead && botDead) { finishLocal('score'); return; }
      if (myDead) setStatus('ТВОЙ СТАКАН ПЕРЕПОЛНЕН · ЖДЁМ СОПЕРНИКА');
      else if (botDead) setStatus('СОПЕРНИК ЗАКОНЧИЛ · ДОИГРАЙ, ЧТОБЫ УЗНАТЬ ИТОГ');
      else setStatus('');
    } else if (state.mode === 'online') {
      if (myDead && state.oppDead) setStatus('ОБА СТАКАНА ЗАКРЫТЫ · СЧИТАЕМ ОЧКИ');
      else if (myDead) setStatus('ТВОЙ СТАКАН ПЕРЕПОЛНЕН · ЖДЁМ СОПЕРНИКА');
      else if (state.oppDead) setStatus('СОПЕРНИК ЗАКОНЧИЛ · ДОИГРАЙ, ЧТОБЫ УЗНАТЬ ИТОГ');
      else setStatus('');
    }
  }

  // цифры как на табло: с ведущими нулями (028800)
  function setNum(el, v, digits, suffix) {
    if (!el) return;
    let txt = String(Math.max(0, v | 0));
    if (digits) txt = txt.padStart(digits, '0');
    txt += suffix || '';
    if (el.textContent !== txt) el.textContent = txt;
  }

  // Кто впереди — тот зелёный, кто отстаёт — красный.
  function setScoreState(panel, diff) {
    if (!panel) return;
    panel.classList.toggle('lead', diff > 0);
    panel.classList.toggle('behind', diff < 0);
    panel.classList.toggle('tie', diff === 0);
  }

  // Под счётом — разница с соперником, как на трансляции: у лидера «+», у отстающего «-».
  function setDiff(el, diff) {
    if (!el) return;
    const txt = (diff < 0 ? '-' : '+') + String(Math.abs(diff | 0)).padStart(6, '0');
    if (el.textContent !== txt) el.textContent = txt;
    el.classList.add('on');
  }

  function updateHUD() {
    const g = state.myGame;
    if (!g) return;
    setNum(els.youScore, g.score, 6);
    setNum(els.myLines, g.lines, 3);
    setNum(els.myLevel, g.level, 2);
    setNum(els.myBurn, g.burn, 3);
    setNum(els.oppScore, state.oppScore || 0, 6);
    setNum(els.oppLines, state.oppLines || 0, 3);
    setNum(els.oppLevel, state.oppLevel || 0, 2);
    setNum(els.oppBurn, state.oppBurn || 0, 3);
    const myScore = g.score;
    const oppScoreNow = state.oppScore || 0;
    setDiff(els.youDelta, myScore - oppScoreNow);
    setDiff(els.oppDelta, oppScoreNow - myScore);
    setScoreState(els.youPanel, myScore - oppScoreNow);
    setScoreState(els.oppPanel, oppScoreNow - myScore);
    if (els.myTrt) setNum(els.myTrt, g.trt(), 0, '%');
    if (els.oppTrt) setNum(els.oppTrt, state.oppTrt || 0, 0, '%');
    drawMini(nextCtx, g.queue[0], state.miniSize);
    drawMini(oppNextCtx, state.oppNext, state.miniSize);
  }

  /* ---------------- Запуск матча ---------------- */
  function createMyGame(seed) {
    if (state.myGame) {
      state.myGame.running = false;
    }
    const g = new Game({
      block: state.mainBlock || MAIN_BLOCK,
      ctx: mainCtx,
      onScoreChange: (s) => { Stats.setBest(s); },
      onTopOut: () => {
        // Стакан закрылся — матч НЕ заканчивается: доигрываем, пока не закроется второй,
        // и только потом сравниваем очки.
        state.meDead = true;
        if (state.mode === 'online') socket.emit('topOut');
        if (state.mode === 'online' && state.oppLeft) {
          showResult({
            winnerId: 'me',
            reason: state.oppLeftReason || 'leave',
            myScore: state.myGame ? state.myGame.score : 0,
            oppScore: state.oppScore || 0,
            myLines: state.myGame ? state.myGame.lines : 0,
            oppLines: state.oppLines || 0,
          });
          return;
        }
        setStatus('ТВОЙ СТАКАН ПЕРЕПОЛНЕН · ЖДЁМ СОПЕРНИКА');
      },
    });
    if (seed) g.setSeed(seed);
    state.myGame = g;
    return g;
  }

  function startMatch({ mode, duration, oppName, myName, seed }) {
    // одна и та же последовательность фигур для обоих стаканов
    const matchSeed = (typeof seed === 'number' && seed) ? (seed >>> 0)
      : ((Math.random() * 2147483647) | 0);
    state.mode = mode;
    state.oppName = oppName || 'Соперник';
    state.myName = myName || 'Вы';
    state.oppScore = 0;
    state.oppLines = 0;
    state.oppLevel = 0;
    state.oppBurn = 0;
    state.oppTrt = 0;
    state.oppNext = null;
    state.oppBoard = emptyBoard();
    state.oppPiece = null;
    state.oppAnim = null;
    state.oppPieceAt = 0;
    state.oppGame = null;
    state.resultShown = false;
    state.rematchSent = false;
    state.meDead = false;
    state.oppDead = false;
    setStatus('');
    if (els.youDelta) els.youDelta.textContent = '+000000';
    if (els.oppDelta) els.oppDelta.textContent = '-000000';

    els.youName.textContent = state.myName;
    els.oppName.textContent = state.oppName;
    if (els.rematchHint) els.rematchHint.textContent = '';

    initCanvases();
    showScreen('game');

    const g = createMyGame(matchSeed);
    g.reset();

    if (mode === 'bot') {
      const bot = new Game({
        block: state.oppBlock,
        ctx: null,
        isAI: true,
        botDelay: 70,
        ghost: false,
        onTopOut: () => {
          // бот забил стакан — он просто ждёт, пока игрок доиграет
          state.oppDead = true;
        },
      });
      bot.setSeed(matchSeed);
      state.oppGame = bot;
      bot.reset();
    }

    stopLoop();
    state.matchEnd = 0; // без ограничения по времени
    state.lastTs = 0;
    state.running = true;
    state.oppLeft = false;
    state.oppLeftReason = '';
    state.rafId = requestAnimationFrame(loop);
    startNetPump();
    Sound.init();
    try { syncSurrenderVisible(); } catch (e) {}
  }

  function stopLoop() {
    if (state.rafId) cancelAnimationFrame(state.rafId);
    state.rafId = null;
    state.running = false;
    stopNetPump();
  }

  // Отправка состояния сопернику идёт по таймеру, а не из requestAnimationFrame:
  // иначе при сворачивании вкладки обмен прекращается и соперник «отключается».
  function startNetPump() {
    stopNetPump();
    state.netPump = setInterval(sendMyState, 250);
  }

  function stopNetPump() {
    if (state.netPump) clearInterval(state.netPump);
    state.netPump = null;
  }

  function sendMyState() {
    const g = state.myGame;
    if (!g || !state.running || state.mode !== 'online') return;
    const active = g.pieceMatrix ? { matrix: g.pieceMatrix, x: g.pieceX, y: g.pieceY } : null;
    socket.emit('gameState', {
      board: encodeBoard(g.board),
      piece: active,
      next: g.queue[0] || null,
      score: g.score,
      lines: g.lines,
      level: g.level,
      burn: g.burn,
      trt: g.trt(),
      dead: g.dead,
    });
  }

  /* ---------------- Завершение матча ---------------- */
  function finishLocal(reason, forcedWinner) {
    if (state.resultShown) return;
    state.resultShown = true;
    stopLoop();
    const my = state.myGame ? state.myGame.score : 0;
    const opp = state.oppGame ? state.oppGame.score : (state.oppScore || 0);
    const myLines = state.myGame ? state.myGame.lines : 0;
    const oppLines = state.oppGame ? state.oppGame.lines : (state.oppLines || 0);
    let winnerId;
    if (forcedWinner) winnerId = forcedWinner;
    else if (reason === 'topout') winnerId = 'opp';
    else if (my > opp) winnerId = 'me';
    else if (opp > my) winnerId = 'opp';
    else winnerId = 'draw';
    showResult({
      winnerId,
      reason,
      myScore: my, oppScore: opp,
      myLines, oppLines,
    });
  }

  function showResult({ winnerId, reason, myScore, oppScore, myLines, oppLines }) {
    state.netStatusText = '';   // «Матч идёт» не должно висеть в диагностике после игры
    state.resultShown = true;
    setStatus('');
    state.running = false;
    stopLoop();
    const my = state.myGame;
    if (my) { my.running = false; my.draw(); }

    els.resYouName.textContent = state.myName;
    els.resOppName.textContent = state.oppName;
    els.resYouScore.textContent = String(myScore).padStart(6, '0');
    els.resOppScore.textContent = String(oppScore).padStart(6, '0');
    els.resYouLines.textContent = myLines + ' ЛИНИЙ';
    els.resOppLines.textContent = oppLines + ' ЛИНИЙ';

    const reasons = {
      score: 'ОБА СТАКАНА ЗАКРЫТЫ · СРАВНИВАЕМ ОЧКИ',
      topout: 'Стакан переполнен.',
      leave: 'Соперник покинул матч.',
      surrender: 'ВЫ СДАЛИСЬ',
      disconnect: 'Соперник отключился.',
      bot: 'Матч завершён.',
    };

    let win;
    els.resultTitle.className = 'result-title';
    if (reason === 'surrender') reasons.surrender = 'СОПЕРНИК СДАЛСЯ';
    if (reason === 'leave') reasons.leave = 'СОПЕРНИК ПОКИНУЛ МАТЧ';
    if (winnerId === 'draw') {
      win = null;
      els.resultTitle.textContent = 'НИЧЬЯ';
      Stats.addDraw();
    } else if (winnerId === 'me') {
      win = true;
      els.resultTitle.textContent = 'ПОБЕДА';
      els.resultTitle.classList.add('win');
      Stats.addWin();
      Sound.win();
    } else {
      win = false;
      els.resultTitle.textContent = 'ПОРАЖЕНИЕ';
      els.resultTitle.classList.add('lose');
      Stats.addLoss();
      Sound.over();
    }

    let rtxt = reasons[reason] || '';
    if (reason === 'score' || reason === 'topout') {
      if (win === null) rtxt = 'СЧЁТ РАВНЫЙ';
      else if (win) rtxt = 'У СОПЕРНИКА МЕНЬШЕ ОЧКОВ';
      else rtxt = 'У СОПЕРНИКА БОЛЬШЕ ОЧКОВ';
    }
    if (!win && (reason === 'surrender' || reason === 'leave')) {
      rtxt = reason === 'surrender' ? 'ВЫ СДАЛИСЬ' : 'ВЫ ВЫШЛИ ИЗ МАТЧА';
    }
    els.resultReason.textContent = rtxt;

    els.rematchBtn.style.display = state.mode === 'online' ? '' : 'none';
    if (els.soloBtn) {
      const canSolo = state.oppLeft && state.myGame && !state.meDead;
      els.soloBtn.hidden = !canSolo;
    }
    els.rematchHint.textContent = '';
    if (els.saveMsg) els.saveMsg.textContent = '';
    publishScore(myScore);
    showScreen('result');
    Stats.setBest(myScore);
  }

  /* ---------------- Socket.IO ---------------- */
  const netBanner = $('netBanner');
  let bannerTimer = null;
  function setBanner(text, ok = false, autoHide = 0) {
    if (!netBanner) return;
    if (bannerTimer) clearTimeout(bannerTimer);
    if (!text) { netBanner.hidden = true; return; }
    netBanner.textContent = text;
    netBanner.classList.toggle('ok', ok);
    netBanner.hidden = false;
    if (autoHide) bannerTimer = setTimeout(() => { netBanner.hidden = true; }, autoHide);
  }

  // Глобальный перехват ошибок: вместо белого экрана пользователь увидит сообщение
  window.addEventListener('error', (e) => {
    console.error(e.error || e.message);
    setBanner('Что-то пошло не так на странице: ' + (e.message || 'ошибка скрипта') + '. Попробуйте обновить.');
  });

  // Транспорт: свой Node-сервер (socket.io) или P2P через публичный MQTT-брокер
  // (нужно для статического хостинга вроде GitHub Pages — сервер не требуется).
  const socket = (() => {
    const dead = {
      on() {}, emit() {}, id: null, connected: false, connect() {},
      transport: 'none',
    };
    if (typeof io === 'function') {
      try {
        const s = io({ transports: ['websocket', 'polling'], reconnectionDelayMax: 3000 });
        s.transport = 'socket';
        return s;
      } catch (err) {
        console.warn('Не удалось подключиться к серверу', err);
      }
    }
    if (typeof window.createMqttNet === 'function') {
      try {
        return window.createMqttNet();
      } catch (err) {
        console.warn('Не удалось запустить P2P-режим', err);
      }
    }
    console.warn('Онлайн-режим недоступен — доступна тренировка с ботом.');
    return dead;
  })();

  // Самопроверка сборки: на GitHub Pages легко получить «смесь» файлов разных версий
  // (обновили index.html, а net-mqtt.js остался старым или вообще не залился).
  // Без такой проверки это выглядит как «ошибка подключения» и пустые стаканы.
  function checkBuild() {
    const mine = String(window.__appBuild || '');
    const netVer = String(window.__netBuild || '');
    const known = mine && mine.indexOf('@@') !== 0;
    let problem = '';
    if (typeof window.createMqttNet !== 'function') {
      problem = 'Не загрузился файл net-mqtt.js — сайт обновлён не полностью. Нажмите Ctrl+F5.';
    } else if (!netVer || netVer.indexOf('@@') === 0) {
      problem = 'Файл net-mqtt.js старой версии (без метки сборки). Нажмите Ctrl+F5.';
    } else if (known && netVer !== mine) {
      problem = 'Файлы сайта разных версий: app.js ' + mine + ', net-mqtt.js ' + netVer +
        '. Нажмите Ctrl+F5, чтобы обновились все.';
    }
    if (!problem) return;
    console.error('[tetris-duel] ' + problem);
    try { setBanner(problem, false, 20000); } catch (e) {}
    state.buildProblem = problem;
  }
  checkBuild();

  socket.on('connect', () => {
    state.myId = socket.id;
    setBanner(state.buildProblem || '');
    if (state.pendingSearch) {
      state.pendingSearch = false;
      socket.emit('findMatch', { name: state.myName });
    }
    if (state.pendingRoom) {
      const pr = state.pendingRoom;
      state.pendingRoom = null;
      socket.emit(pr.type === 'host' ? 'hostCode' : 'joinCode', { code: pr.code, name: pr.name || state.myName });
    }
  });

  socket.on('warn', (data) => {
    if (data && data.text) setBanner(data.text);
  });

  socket.on('netStatus', (data) => {
    /* технические строки в интерфейсе не показываем — только в панели диагностики */
    if (data && data.text) state.netStatusText = data.text;
  });

  socket.on('brokerInfo', () => {
    /* служебную строку в шапке не показываем — все детали в диагностике */
  });

  socket.on('connect_error', () => {
    setBanner('Нет связи с игровым сервером — переподключаемся. Можно пока потренироваться с ботом.');
  });

  socket.on('disconnect', (reason) => {
    if (state.mode !== 'online') {
      setBanner('Соединение с сервером потеряно, переподключаемся…');
    }
  });

  socket.on('queueSize', (data) => {
    if (state.pendingRoom || !state.mode) return;
    // соперник уже найден — не перебиваем строку «СОПЕРНИК: …» очередью
    if (state.roomId) return;
    if (!els.screens.waiting.classList.contains('active')) return;
    const n = (data && data.count) || 0;
    if (n > 0) {
      els.waitingText.textContent = 'В ОЧЕРЕДИ ЕЩЁ ' + n;
    } else {
      els.waitingText.textContent = 'ЖДЁМ СОПЕРНИКА';
    }
  });

  socket.on('codeWaiting', (data) => {
    els.waitingText.innerHTML = 'КОМНАТА <b>' + String(data.code).toUpperCase() + '</b>';
  });

  socket.on('codeError', (data) => {
    state.pendingRoom = null;
    state.mode = null;
    setBanner((data && data.message) || 'Не удалось подключиться к комнате');
    showScreen('lobby');
  });

  socket.on('onlineCount', (n) => {
    const el = $('onlineCount');
    if (el) el.textContent = n;
  });

  socket.on('waiting', () => {
    if (state.roomId) return;          // уже нашли соперника — не сбрасываем текст
    showScreen('waiting');
    els.waitingText.textContent = 'ЖДЁМ СОПЕРНИКА';
  });

  socket.on('queueCancelled', () => {
    if (state.mode !== 'online' || !state.roomId) showScreen('lobby');
  });

  socket.on('matchFound', (data) => {
    state.roomId = data.roomId;
    state.oppName = data.opponentName;
    state.myName = data.yourName;
    socket.emit('joinRoom', { roomId: data.roomId });
    showScreen('waiting');
    els.waitingText.textContent = 'СОПЕРНИК: ' + data.opponentName;
  });

  socket.on('gameStart', (data) => {
    if (!state.roomId) return;
    startMatch({
      mode: 'online',
      duration: data.duration,
      seed: data && data.seed,
      oppName: state.oppName,
      myName: state.myName,
    });
  });

  socket.on('opponentState', (data) => {
    if (!state.running) {
      // обновим счёт даже после конца
      state.oppScore = data.score || 0;
      state.oppLines = data.lines || 0;
      return;
    }
    state.oppBoard = decodeBoard(data.board);
    const prevPiece = state.oppPiece;
    const nextPiece = data.piece || null;
    const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    if (prevPiece && nextPiece && sameMatrix(prevPiece.matrix, nextPiece.matrix)) {
      const cur = oppPiecePos(now) || prevPiece;
      const dx = nextPiece.x - cur.x;
      const dy = nextPiece.y - cur.y;
      // двигаем плавно только «обычные» шаги: влево/вправо/вниз на клетку-две
      if (Math.abs(dx) <= 3 && dy >= -0.5 && dy <= 4) {
        const gap = state.oppPieceAt ? Math.min(900, Math.max(220, now - state.oppPieceAt)) : 400;
        state.oppAnim = { fx: cur.x, fy: cur.y, tx: nextPiece.x, ty: nextPiece.y, t0: now, dur: gap };
      } else {
        state.oppAnim = null;
      }
    } else {
      state.oppAnim = null; // новая фигура или сброс — рисуем как есть
    }
    state.oppPieceAt = now;
    state.oppPiece = nextPiece;
    state.oppScore = data.score || 0;
    state.oppLines = data.lines || 0;
    state.oppLevel = data.level || 0;
    state.oppBurn = data.burn || 0;
    if (typeof data.trt === 'number') state.oppTrt = data.trt;
    if (data.next) state.oppNext = data.next;
    if (data.dead) state.oppDead = true;
  });

  socket.on('opponentDead', () => { state.oppDead = true; });

  socket.on('gameOver', (data) => {
    if (state.mode !== 'online') return;
    const myId = socket.id;
    const myScore = data.scores ? (data.scores[myId] || 0) : (state.myGame ? state.myGame.score : 0);
    let oppId = Object.keys(data.scores || {}).find(id => id !== myId);
    const oppScore = data.scores ? (data.scores[oppId] || 0) : (state.oppScore || 0);
    const winnerId = data.winnerId === 'draw' ? 'draw' : (data.winnerId === myId ? 'me' : 'opp');
    const myLines = state.myGame ? state.myGame.lines : 0;
    const oppLines = data.lines ? (data.lines[oppId] || 0) : (state.oppLines || 0);
    state.roomId = state.roomId; // комнату сохраняем для реванша
    showResult({ winnerId, reason: data.reason, myScore, oppScore, myLines, oppLines });
  });

  socket.on('opponentLeft', (data) => {
    if (state.mode !== 'online') return;
    state.oppLeft = true;
    state.oppLeftReason = (data && data.reason) || 'leave';
    // счёт соперника фиксируется на моменте выхода
    if (data && typeof data.score === 'number') state.oppScore = data.score;
    if (data && typeof data.lines === 'number') state.oppLines = data.lines;
    const what = state.oppLeftReason === 'surrender' ? 'сдался' : 'вышел';
    setBanner('Соперник ' + what + '. Счёт зафиксирован — победа твоя.');
    showResult({
      winnerId: 'me',
      reason: state.oppLeftReason,
      myScore: state.myGame ? state.myGame.score : 0,
      oppScore: state.oppScore || 0,
      myLines: state.myGame ? state.myGame.lines : 0,
      oppLines: state.oppLines || 0,
    });
  });

  // вернуться в свой стакан и доиграть одному (очки потом обновятся в таблице)
  if (els.soloBtn) els.soloBtn.addEventListener('click', () => {
    if (!state.oppLeft) return;
    state.resultShown = false;
    state.running = true;
    state.lastTs = 0;
    state.rafId = requestAnimationFrame(loop);
    showScreen('game');
    setStatus('ДОИГРЫВАЕШЬ ОДИН · ОЧКИ ИДУТ В ТАБЛИЦУ');
  });

  socket.on('rematchVote', () => {
    els.rematchHint.textContent = 'Соперник хочет реванш!';
  });

  socket.on('disconnect', () => {
    if (state.running && state.mode === 'online') {
      showResult({ winnerId: 'opp', reason: 'disconnect', myScore: state.myGame ? state.myGame.score : 0, oppScore: state.oppScore || 0, myLines: state.myGame ? state.myGame.lines : 0, oppLines: state.oppLines || 0 });
    }
  });

  /* ---------------- Кнопки ---------------- */
  els.onlineBtn.addEventListener('click', () => {
    Sound.init();
    const name = safeName();
    state.myName = name;
    state.mode = 'online';
    state.myName = name;
    showScreen('waiting');
    els.waitingText.textContent = 'ЖДЁМ СОПЕРНИКА';
    // Встаём в очередь сразу, даже если брокеры ещё не подключились:
    // знакомство дублируется резервным каналом (textdb.online), так что поиск
    // работает и при полностью недоступных MQTT-брокерах.
    state.pendingSearch = true;
    try {
      const n = socket.getStats && socket.getStats().tabsOther;
      if (n > 0) setBanner('Игра открыта ещё в ' + n + ' окне(ах) этого браузера — закройте лишние, иначе поиск может найти их вместо соперника.');
    } catch (e) {}
    if (socket.connect) socket.connect();
    state.pendingSearch = false;
    socket.emit('findMatch', { name });
  });

  els.cancelQueueBtn.addEventListener('click', () => {
    setBanner('');
    state.pendingSearch = false;
    state.pendingRoom = null;
    socket.emit('cancelQueue');
    socket.emit('leaveRoom');
    state.roomId = null;
    state.mode = null;
    showScreen('lobby');
  });

  function genCode() {
    const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let c = '';
    for (let i = 0; i < 5; i++) c += abc[Math.floor(Math.random() * abc.length)];
    return c;
  }

  els.createCodeBtn.addEventListener('click', () => {
    Sound.init();
    const name = safeName();
    const code = genCode();
    state.myName = name;
    state.mode = 'online';
    els.codeInput.value = code;
    showScreen('waiting');
    els.waitingText.innerHTML = 'КОМНАТА <b>' + code + '</b>';
    // Комнату создаём сразу, даже если брокеры ещё не подключились: знакомство
    // дублируется резервными каналами (Firebase / textdb), они работают и без MQTT.
    if (socket.connect) socket.connect();
    if (!socket.connected) setBanner('Ждём соперника по коду…');
    socket.emit('hostCode', { code: code, name: name });
  });

  els.joinCodeBtn.addEventListener('click', () => {
    Sound.init();
    const name = safeName();
    const code = (els.codeInput.value || '').trim().toUpperCase();
    if (code.length < 4) {
      setBanner('Введи код комнаты — 4–8 символов (например, 7KQ2M).');
      els.codeInput.focus();
      return;
    }
    state.myName = name;
    state.mode = 'online';
    showScreen('waiting');
    els.waitingText.innerHTML = 'КОМНАТА <b>' + code + '</b>';
    if (socket.connect) socket.connect();
    if (!socket.connected) setBanner('Подключаемся к комнате…');
    socket.emit('joinCode', { code: code, name: name });
  });

  els.botBtn.addEventListener('click', () => {
    Sound.init();
    const name = safeName();
    startMatch({ mode: 'bot', duration: MATCH_DURATION_DEFAULT, oppName: 'Бот-Тетрис', myName: name });
  });

  if (els.surrenderBtn) els.surrenderBtn.addEventListener('click', () => {
    if (state.mode !== 'online' || !state.running) return;
    // сдаёмся: матч проигран, соперник получает победу и не выкидывается из игры
    socket.emit('surrender');
  });

  els.leaveBtn.addEventListener('click', () => {
    // выход из идущего матча = автоматическое поражение
    if (state.mode === 'online' && state.running) Stats.addLoss();
    if (state.mode === 'online') {
      socket.emit('leaveRoom');
      state.roomId = null;
    }
    stopLoop();
    showScreen('lobby');
  });

  els.rematchBtn.addEventListener('click', () => {
    if (state.mode !== 'online' || !state.roomId) return;
    state.rematchSent = true;
    els.rematchBtn.disabled = true;
    socket.emit('rematch');
    els.rematchHint.textContent = 'Ждём согласия соперника…';
    setTimeout(() => { els.rematchBtn.disabled = false; }, 4000);
  });

  els.toLobbyBtn.addEventListener('click', () => {
    if (state.mode === 'online') {
      socket.emit('leaveRoom');
      state.roomId = null;
    }
    stopLoop();
    state.mode = null;
    showScreen('lobby');
  });

  els.soundBtn.addEventListener('click', () => {
    Sound.enabled = !Sound.enabled;
    if (els.soundBtn) els.soundBtn.textContent = Sound.enabled ? 'ЗВУК: ВКЛ' : 'ЗВУК: ВЫКЛ';
    if (Sound.enabled) Sound.init();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.running && state.mode === 'online') {
      sendMyState();
    }
  });

  /* ---------------- Клавиатура и настройка управления ---------------- */
  const DEFAULT_KEYS = {
    left: 'ArrowLeft', right: 'ArrowRight', down: 'ArrowDown',
    rotate: 'ArrowUp', rotateCCW: 'KeyZ', drop: 'Space',
  };
  const KEY_LABELS = {
    ArrowLeft: 'ЛЕВ', ArrowRight: 'ПРАВ', ArrowDown: 'ВНИЗ', ArrowUp: 'ВВЕРХ',
    Space: 'ПРОБЕЛ', ShiftLeft: 'SHIFT', ShiftRight: 'SHIFT',
    ControlLeft: 'CTRL', ControlRight: 'CTRL', AltLeft: 'ALT', AltRight: 'ALT',
    Enter: 'ENTER', Backspace: 'НАЗАД', Tab: 'TAB', Escape: 'ESC',
    Backquote: 'Ё', Minus: 'МИНУС', Equal: 'РАВНО', Comma: 'ЗАПЯТАЯ', Period: 'ТОЧКА',
  };
  function keyLabel(code) {
    if (!code) return '—';
    if (KEY_LABELS[code]) return KEY_LABELS[code];
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit\d$/.test(code)) return code.slice(5);
    if (/^Numpad/.test(code)) return 'NUMPAD ' + code.slice(6);
    return code.replace(/^Arrow/, '').toUpperCase();
  }

  const Keys = {
    map: Object.assign({}, DEFAULT_KEYS),
    load() {
      try {
        const saved = JSON.parse(localStorage.getItem('tdKeys') || '{}');
        for (const k of Object.keys(DEFAULT_KEYS)) {
          if (saved && typeof saved[k] === 'string') this.map[k] = saved[k];
        }
      } catch (e) {}
    },
    save() { try { localStorage.setItem('tdKeys', JSON.stringify(this.map)); } catch (e) {} },
    reset() { this.map = Object.assign({}, DEFAULT_KEYS); this.save(); renderKeys(); },
    actionOf(code) {
      for (const k of Object.keys(this.map)) if (this.map[k] && this.map[k] === code) return k;
      return null;
    },
  };
  Keys.load();

  let rebinding = null;
  function renderKeys() {
    document.querySelectorAll('.ctrl-row').forEach((row) => {
      const act = row.dataset.act;
      const val = row.querySelector('.ctrl-key');
      const on = rebinding === act;
      row.classList.toggle('listening', on);
      if (val) val.textContent = on ? 'НАЖМИ КЛАВИШУ' : keyLabel(Keys.map[act]);
    });
  }
  document.querySelectorAll('.ctrl-row').forEach((row) => {
    row.addEventListener('click', () => {
      rebinding = row.dataset.act;
      renderKeys();
    });
  });
  if (els.resetKeysBtn) els.resetKeysBtn.addEventListener('click', () => { rebinding = null; Keys.reset(); });
  renderKeys();

  document.addEventListener('keydown', (e) => {
    // переназначение клавиши: ловим первое нажатие
    if (rebinding) {
      e.preventDefault();
      if (e.code !== 'Escape') {
        for (const k of Object.keys(Keys.map)) if (Keys.map[k] === e.code) Keys.map[k] = null;
        Keys.map[rebinding] = e.code;
        Keys.save();
      }
      rebinding = null;
      renderKeys();
      return;
    }
    if (!state.running) return;
    const tag = (document.activeElement && document.activeElement.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    const act = Keys.actionOf(e.code);
    if (!act) return;
    e.preventDefault();
    const g = state.myGame;
    if (!g || !g.running) return;

    if (e.repeat) return;

    switch (act) {
      case 'left':
        if (g.move(-1)) Sound.move();
        g.dasDir = -1; g.dasTimer = 0; g.dasCharged = false;
        break;
      case 'right':
        if (g.move(1)) Sound.move();
        g.dasDir = 1; g.dasTimer = 0; g.dasCharged = false;
        break;
      case 'down':
        g.softHeld = true;
        g.softTimer = 45;
        g.softDrop();
        break;
      case 'rotate':
        if (g.rotate(1)) Sound.rotate();
        break;
      case 'rotateCCW':
        if (g.rotate(-1)) Sound.rotate();
        break;
      case 'drop':
        g.hardDrop();
        break;
    }
  });

  document.addEventListener('keyup', (e) => {
    const act = Keys.actionOf(e.code);
    if (!act) return;
    const g = state.myGame;
    if (!g) return;
    if (act === 'left' && g.dasDir === -1) g.dasDir = 0;
    if (act === 'right' && g.dasDir === 1) g.dasDir = 0;
    if (act === 'down') { g.softHeld = false; g.softTimer = 0; }
  });

  /* ---------------- Тач-управление ---------------- */
  document.querySelectorAll('#touchControls button').forEach(btn => {
    const act = btn.dataset.act;
    const start = (e) => {
      e.preventDefault();
      const g = state.myGame;
      if (!g || !g.running || !state.running) return;
      if (act === 'left') { if (g.move(-1)) Sound.move(); g.dasDir = -1; g.dasTimer = 0; g.dasCharged = false; }
      if (act === 'right') { if (g.move(1)) Sound.move(); g.dasDir = 1; g.dasTimer = 0; g.dasCharged = false; }
      if (act === 'down') { g.softHeld = true; g.softTimer = 45; g.softDrop(); }
      if (act === 'rotate') { if (g.rotate(1)) Sound.rotate(); }
      if (act === 'drop') g.hardDrop();
    };
    const end = (e) => {
      e.preventDefault();
      const g = state.myGame;
      if (!g) return;
      if (act === 'left' && g.dasDir === -1) g.dasDir = 0;
      if (act === 'right' && g.dasDir === 1) g.dasDir = 0;
      if (act === 'down') { g.softHeld = false; g.softTimer = 0; }
    };
    btn.addEventListener('touchstart', start, { passive: false });
    btn.addEventListener('touchend', end, { passive: false });
    btn.addEventListener('touchcancel', end, { passive: false });
    btn.addEventListener('mousedown', start);
    btn.addEventListener('mouseup', end);
    btn.addEventListener('mouseleave', end);
  });

  /* ---------------- Геймпад ---------------- */
  (() => {
    const BTN = { ROTATE: [0, 12], CCW: [2], DROP: [1, 3, 5], LEFT: [14], RIGHT: [15], DOWN: [13] };
    const prev = { left: false, right: false, down: false };
    const pressed = (pad, list) => list.some((i) => !!(pad.buttons[i] && pad.buttons[i].pressed));

    function activePad() {
      if (!navigator.getGamepads) return null;
      const pads = navigator.getGamepads();
      for (let i = 0; i < pads.length; i++) if (pads[i] && pads[i].connected) return pads[i];
      return null;
    }

    function tick() {
      requestAnimationFrame(tick);
      const pad = activePad();
      const g = state.myGame;
      const live = pad && state.running && g && g.running;
      if (!live) {
        if (g) {
          if (prev.left && g.dasDir === -1) g.dasDir = 0;
          if (prev.right && g.dasDir === 1) g.dasDir = 0;
          if (prev.down) { g.softHeld = false; g.softTimer = 0; }
        }
        prev.left = prev.right = prev.down = false;
        return;
      }
      const ax = pad.axes[0] || 0;
      const ay = pad.axes[1] || 0;
      const left = pressed(pad, BTN.LEFT) || ax < -0.55;
      const right = pressed(pad, BTN.RIGHT) || ax > 0.55;
      const down = pressed(pad, BTN.DOWN) || ay > 0.55;

      if (left && !prev.left) { if (g.move(-1)) Sound.move(); g.dasDir = -1; g.dasTimer = 0; g.dasCharged = false; }
      if (!left && prev.left && g.dasDir === -1) g.dasDir = 0;
      if (right && !prev.right) { if (g.move(1)) Sound.move(); g.dasDir = 1; g.dasTimer = 0; g.dasCharged = false; }
      if (!right && prev.right && g.dasDir === 1) g.dasDir = 0;
      if (down && !prev.down) { g.softHeld = true; g.softTimer = 45; g.softDrop(); }
      if (!down && prev.down) { g.softHeld = false; g.softTimer = 0; }

      const rot = pressed(pad, BTN.ROTATE);
      const ccw = pressed(pad, BTN.CCW);
      const drop = pressed(pad, BTN.DROP);
      if (rot && !prev.rot) { if (g.rotate(1)) Sound.rotate(); }
      if (ccw && !prev.ccw) { if (g.rotate(-1)) Sound.rotate(); }
      if (drop && !prev.drop) g.hardDrop();

      prev.left = left; prev.right = right; prev.down = down; prev.rot = rot; prev.ccw = ccw; prev.drop = drop;
    }
    requestAnimationFrame(tick);
    if (/[?&]dbg=1/.test(location.search)) window.__tdState = state;
  })();

  // Свайпы по доске
  (() => {
    let sx = 0, sy = 0, lastMove = 0, moved = false, startT = 0;
    mainCanvas.addEventListener('touchstart', (e) => {
      const t = e.touches[0];
      sx = t.clientX; sy = t.clientY; lastMove = 0; moved = false; startT = Date.now();
    }, { passive: true });
    mainCanvas.addEventListener('touchmove', (e) => {
      const g = state.myGame;
      if (!g || !g.running) return;
      const t = e.touches[0];
      const dx = t.clientX - sx, dy = t.clientY - sy;
      const cellW = Math.max(22, state.mainBlock || 30);
      if (Math.abs(dx) > cellW) {
        const dir = dx > 0 ? 1 : -1;
        if (g.move(dir)) Sound.move();
        sx = t.clientX; moved = true;
      }
      if (dy > 34) {
        g.pieceY += 1;
        if (g.collides(g.pieceMatrix, g.pieceX, g.pieceY)) { g.pieceY -= 1; }
        sy = t.clientY; moved = true;
      }
      e.preventDefault();
    }, { passive: false });
    mainCanvas.addEventListener('touchend', () => {
      const g = state.myGame;
      if (!g || !g.running) return;
      if (!moved && Date.now() - startT < 250) { if (g.rotate(1)) Sound.rotate(); }
    });
  })();

  /* ---------------- Панель диагностики ---------------- */
  (function initDiag() {
    const panel = $('diagPanel');
    const ver = $('appVersion');
    if (!panel || !ver) return;
    let timer = null;
    function render() {
      const st = socket.getStats ? socket.getStats() : null;
      const g = state.myGame;
      const lines = [
        'сборка: ' + (ver.dataset.ver || ver.textContent),
        'транспорт: ' + (socket.transport || 'none'),
        'я: ' + String(socket.id || '—').slice(0, 10),
        'комната: ' + (state.roomId || '—'),
        'режим: ' + (state.mode || '—') + (state.running ? ' (идёт матч)' : ''),
        'аккаунты: ' + (window.TDAuth && window.TDAuth.mode ? window.TDAuth.mode() : '—'),
        'сеть: ' + (state.netStatusText || '—'),
      ];
      if (state.buildProblem) lines.push('ВНИМАНИЕ: ' + state.buildProblem);
      if (st) {
        const dataVia = st.link === 'p2p' ? 'P2P напрямую'
          : st.link === 'mail' ? 'через резервный канал'
          : st.link === 'mqtt' ? 'через брокер'
          : 'НЕТ ДАННЫХ';
        lines.push('каналов до брокеров: ' + st.brokers + ' · данные: ' + dataVia);
        if (st.brokerList) lines.push('брокеры: ' + st.brokerList);
        if (st.signal) lines.push('знакомство: ' + st.signal);
        if (typeof st.recoveries === 'number') lines.push('переподключений: ' + st.recoveries);
        lines.push('сборка соперника: ' + (st.oppVer ? 'v' + String(st.oppVer).replace(/^v+/, '') : 'неизвестна'));
        if (typeof st.searchByClick === 'number') {
          lines.push('запусков поиска: кнопкой ' + st.searchByClick + ' · сторожем ' + st.searchByWatch);
        }
        if (typeof st.qHellos === 'number') {
          lines.push('поиск: объявлений видел ' + st.qHellos + ' · последнее от ' + (st.qLastPeer || '—') + ' · комнат входов ' + (st.qRooms || 0));
        }
        lines.push('окон игры в этом браузере: ' + (typeof st.tabsOther === 'number' ? st.tabsOther + ' (кроме этого)' : '—'));
        lines.push('состояний от меня: ' + (st.stateSends || 0) + ' · от соперника: ' + (st.oppSends >= 0 ? st.oppSends : 'молчит'));
        if (window.__tdErrors && window.__tdErrors.length) lines.push('ошибки страницы: ' + window.__tdErrors.length + ' · ' + window.__tdErrors[window.__tdErrors.length - 1]);
        lines.push('отправлено: ' + st.sent + ' · получено: ' + st.recv);
        if (typeof st.oppAge === 'number') {
          lines.push('от соперника: ' + (st.oppAge < 0 ? 'ничего не приходило' : st.oppAge + ' мс назад'));
        }
        if (typeof st.mailWrites === 'number') {
          lines.push('резерв: записано ' + st.mailWrites + ' · прочитано ' + st.mailReads +
            (st.mailFails ? ' · ошибок ' + st.mailFails : ''));
        }
        if (st.relay2) {
          lines.push('резерв-2 ' + st.relay2 + ': записано ' + st.relay2Writes + ' · прочитано ' + st.relay2Reads +
            (st.relay2Fails ? ' · ошибок ' + st.relay2Fails : '') +
            (st.relay2Stream ? ' · ' + st.relay2Stream : ''));
        } else {
          lines.push('резерв-2: не настроен (можно задать ссылкой вида ?db=https://…firebaseio.com)');
        }
        if (typeof st.queueWrites === 'number' && (st.queueWrites || st.queueReads)) {
          lines.push('поиск через резерв: писал ' + st.queueWrites + ' · читал ' + st.queueReads);
        }
        if (typeof st.p2pOpen === 'boolean') {
          lines.push('прямой канал: ' + (st.p2pOpen ? (st.p2pSuspect ? 'открыт, но данные не идут' : 'работает') : 'не установлен'));
        }
        lines.push('последнее сообщение: ' + (st.lastRecvAge < 0 ? '—' : st.lastRecvAge + ' мс назад'));
      }
      if (state.mode === 'online') {
        lines.push('мои очки: ' + (g ? g.score : 0) + ' · соперник: ' + (state.oppScore || 0));
      }
      if (state.selfTest) lines.push('самопроверка резерва: ' + state.selfTest);
      panel.textContent = lines.join('\n');
    }
    let selfTestAt = 0;
    function runSelfTest() {
      if (!socket.selfTest) { state.selfTest = 'недоступна (нет сетевого модуля)'; return; }
      if (Date.now() - selfTestAt < 5000) return;
      selfTestAt = Date.now();
      state.selfTest = 'проверяю…';
      const fmt = (r) => {
        if (!r) return 'не настроен';
        if (r.ok) return 'OK (' + r.totalMs + ' мс' + (r.stream ? ', поток' : '') + ')';
        return 'НЕ РАБОТАЕТ: ' + (r.error ? r.error : 'запись ' + (r.wrote ? 'ок' : 'нет') +
          ', чтение ' + (r.read ? 'ок' : 'нет') + (r.body ? ', ответ: ' + r.body : ''));
      };
      socket.selfTest().then((r) => {
        state.selfTest = 'резерв: ' + fmt(r.textdb) + ' · резерв-2: ' + fmt(r.relay2);
        render();
      }).catch((e) => { state.selfTest = 'ошибка: ' + e; render(); });
    }
    ver.addEventListener('click', () => {
      panel.hidden = !panel.hidden;
      if (panel.hidden) { clearInterval(timer); timer = null; }
      else { render(); runSelfTest(); timer = setInterval(render, 500); }
    });
  })();

  /* ---------------- Аккаунты и таблица лидеров ---------------- */
  function setAuthMsg(text, ok) {
    if (!els.authMsg) return;
    els.authMsg.textContent = text || '';
    els.authMsg.classList.toggle('ok', !!ok);
  }

  function renderAuth() {
    const auth = window.TDAuth;
    const user = auth ? auth.user() : null;
    const on = !!user;
    if (els.authLoggedOut) els.authLoggedOut.hidden = on;
    if (els.authLoggedIn) els.authLoggedIn.hidden = !on;
    if (on) {
      const nick = String(user.login || '').slice(0, 20);
      if (els.authName) els.authName.textContent = user.login;
      if (els.authBest) els.authBest.textContent = 'РЕКОРД ' + String(user.best || 0).padStart(6, '0');
      // ник = логин: меняется сразу при входе в другой аккаунт и не теряется
      // после перезагрузки
      if (nick) {
        state.myName = nick;
        if (els.nameInput) els.nameInput.value = nick;
        try { localStorage.setItem('tetrisDuelName', nick); } catch (e) {}
      }
    }
  }

  if (window.TDAuth) {
    window.TDAuth.init();
    window.TDAuth.onChange(renderAuth);
    renderAuth();
  } else {
    setAuthMsg('Модуль аккаунтов не загрузился — обнови страницу (Ctrl+F5).');
  }

  function busyAuth(flag) {
    [els.loginBtn, els.registerBtn, els.logoutBtn].forEach((b) => { if (b) b.disabled = !!flag; });
  }

  if (els.loginBtn) els.loginBtn.addEventListener('click', async () => {
    if (!window.TDAuth) return;
    Sound.init();
    setAuthMsg('Вхожу…', true);
    busyAuth(true);
    try {
      const user = await window.TDAuth.login(els.loginInput.value, els.passInput.value);
      if (els.passInput) els.passInput.value = '';
      els.nameInput.value = String(user.login).slice(0, 12);
      setAuthMsg('Вы вошли как ' + user.login, true);
      renderAuth();
    } catch (e) {
      setAuthMsg(e.message || 'Не удалось войти');
    } finally { busyAuth(false); }
  });

  if (els.registerBtn) els.registerBtn.addEventListener('click', async () => {
    if (!window.TDAuth) return;
    Sound.init();
    setAuthMsg('Создаю аккаунт…', true);
    busyAuth(true);
    try {
      const user = await window.TDAuth.register(els.loginInput.value, els.passInput.value);
      if (els.passInput) els.passInput.value = '';
      els.nameInput.value = String(user.login).slice(0, 12);
      setAuthMsg('Аккаунт создан: ' + user.login, true);
      renderAuth();
    } catch (e) {
      setAuthMsg(e.message || 'Не удалось создать аккаунт');
    } finally { busyAuth(false); }
  });

  if (els.logoutBtn) els.logoutBtn.addEventListener('click', () => {
    if (window.TDAuth) window.TDAuth.logout();
    setAuthMsg('');
    renderAuth();
  });

  async function openBoard() {
    showScreen('board');
    const list = els.boardList;
    if (!list) return;
    list.textContent = 'ЗАГРУЖАЕМ…';
    if (!window.TDAuth) { list.textContent = 'Модуль аккаунтов не загрузился.'; return; }
    let rows = [];
    try { rows = await window.TDAuth.top(12); } catch (e) { rows = []; }
    list.innerHTML = '';
    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'board-empty';
      empty.textContent = 'Пока пусто. Сыграй матч и сожги линии — рекорд попадёт в таблицу.';
      list.appendChild(empty);
      return;
    }
    const me = window.TDAuth.user();
    rows.forEach((row, i) => {
      const el = document.createElement('div');
      el.className = 'board-row' + (me && me.login === row.name ? ' me' : '');
      const rank = document.createElement('span');
      rank.className = 'rank';
      rank.textContent = String(i + 1).padStart(2, '0');
      const name = document.createElement('span');
      name.className = 'bname';
      name.textContent = row.name;
      const best = document.createElement('span');
      best.className = 'bs';
      best.textContent = String(row.best || 0).padStart(6, '0');
      el.appendChild(rank); el.appendChild(name); el.appendChild(best);
      list.appendChild(el);
    });
  }

  if (els.boardBtn) els.boardBtn.addEventListener('click', openBoard);
  if (els.boardBackBtn) els.boardBackBtn.addEventListener('click', () => showScreen('lobby'));

  // отправить свой результат в таблицу после матча
  function publishScore(score) {
    if (!window.TDAuth || !window.TDAuth.user()) return;
    window.TDAuth.submitScore(score).then((best) => {
      if (els.saveMsg) {
        els.saveMsg.textContent = best
          ? 'ЛИЧНЫЙ РЕКОРД: ' + String(best).padStart(6, '0') + ' · ЕСТЬ В ТАБЛИЦЕ ЛИДЕРОВ'
          : '';
      }
      renderAuth();
    }).catch(() => {});
  }

  /* ---------------- Инициализация ---------------- */
  function init() {
    try {
      const savedName = localStorage.getItem('tetrisDuelName');
      if (savedName) els.nameInput.value = savedName;
    } catch (e) {}
    Stats.render();
    initCanvases();
    drawMini(nextCtx, null, state.miniSize);
    drawMini(oppNextCtx, null, state.miniSize);
    if (els.soundBtn) els.soundBtn.textContent = Sound.enabled ? 'ЗВУК: ВКЛ' : 'ЗВУК: ВЫКЛ';
  }

  init();
})();

// GitHub Pages отдаёт index.html с кешем на 10 минут. Из-за этого на втором
// устройстве (особенно на телефоне) остаётся старая сборка — и два игрока говорят
// на разных протоколах: один шлёт данные только по прямому каналу, второй их не видит.
(function versionWatch() {
  try {
    const el = document.querySelector('[data-ver]');
    const mine = el ? (el.getAttribute('data-ver') || '') : '';
    const url = new URL(window.location.href);
    if (!mine || mine === 'dev') return;
    setTimeout(() => {
      fetch('ver.txt?r=' + Date.now(), { cache: 'no-store' })
        .then((r) => (r.ok ? r.text() : ''))
        .then((t) => {
          const v = String(t || '').trim();
          if (v && v !== mine) {
            // один раз на версию: иначе можно зациклиться
            let done = '';
            try { done = sessionStorage.getItem('tdAutoReload') || ''; } catch (e) {}
            if (done === v) return;
            try { sessionStorage.setItem('tdAutoReload', v); } catch (e) {}
            url.searchParams.set('v', v.replace(/[^0-9]/g, '') || '1');
            window.location.replace(url.toString());
          }
        })
        .catch(() => {});
    }, 1500);
  } catch (e) {}
})();
