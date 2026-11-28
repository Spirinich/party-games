const clean = (s, max) => String(s ?? '').trim().slice(0, max);
const validId = id => typeof id === 'string' && /^[a-z0-9]{6,40}$/i.test(id);
const COLOR = /^#[0-9a-f]{6}$/i;

module.exports = function (io) {
  const nsp = io.of('/hat');
  const rooms = new Map();

  function makeCode() {
    const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    let c;
    do {
      c = Array.from({ length: 5 }, () => abc[Math.floor(Math.random() * abc.length)]).join('');
    } while (rooms.has(c));
    return c;
  }

  function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function createRoom() {
    const room = {
      code: makeCode(), hostId: null, players: [],
      settings: { time: 60, words: 5 },
      phase: 'lobby', order: [], allWords: [], hat: [], kon: 1, turnNo: 0, current: null,
      deadline: null, timer: null, ops: [], drawVersion: 0, strokeUsed: false, strokeOpen: false,
      turnGuessed: 0, lastActive: Date.now(),
    };
    rooms.set(room.code, room);
    return room;
  }

  // Кто объясняет и кто угадывает в текущем ходе
  function pair(room) {
    const n = room.order.length;
    if (n < 2) return { e: room.order[0] || null, g: null };
    const t = room.turnNo, i = t % n, circle = Math.floor(t / n);
    const off = (circle % (n - 1)) + 1;
    return { e: room.order[i], g: room.order[(i + off) % n] };
  }

  function view(room, pid) {
    const { e, g } = pair(room);
    return {
      code: room.code, me: pid, hostId: room.hostId, phase: room.phase, settings: room.settings,
      players: room.players.map(p => ({
        id: p.id, name: p.name, connected: p.connected, score: p.score, wordsDone: p.words.length > 0,
      })),
      kon: room.kon, hatCount: room.hat.length + (room.current ? 1 : 0),
      explainerId: e, guesserId: g, turnNo: room.turnNo,
      deadline: room.phase === 'turn' ? room.deadline : null, serverNow: Date.now(),
      word: room.phase === 'turn' && pid === e ? room.current : null,
      turnGuessed: room.turnGuessed, drawVersion: room.drawVersion, strokeUsed: room.strokeUsed,
    };
  }

  function broadcast(room) {
    room.lastActive = Date.now();
    for (const p of room.players) if (p.socketId) nsp.to(p.socketId).emit('state', view(room, p.id));
  }

  function resetDrawing(room) {
    room.ops = [];
    room.drawVersion++;
    room.strokeUsed = false;
    room.strokeOpen = false;
  }

  function pickWord(room) {
    if (!room.hat.length) { room.current = null; return false; }
    const i = Math.floor(Math.random() * room.hat.length);
    room.current = room.hat.splice(i, 1)[0];
    resetDrawing(room);
    return true;
  }

  function startTurn(room) {
    room.phase = 'turn';
    room.turnGuessed = 0;
    pickWord(room);
    room.deadline = Date.now() + room.settings.time * 1000;
    clearTimeout(room.timer);
    room.timer = setTimeout(() => { endTurn(room); broadcast(room); }, room.settings.time * 1000 + 300);
  }

  function endTurn(room) {
    clearTimeout(room.timer);
    if (room.current) { room.hat.push(room.current); room.current = null; }
    room.turnNo++;
    room.phase = 'ready';
    resetDrawing(room);
  }

  function konOver(room) {
    clearTimeout(room.timer);
    room.current = null;
    room.turnNo++;
    resetDrawing(room);
    room.kon++;
    room.phase = room.kon > 3 ? 'final' : 'konEnd';
  }

  function beginGame(room) {
    const words = room.players.flatMap(p => p.words);
    const order = room.players.filter(p => p.connected).map(p => p.id);
    if (!words.length || order.length < 2) return false;
    room.allWords = words;
    room.order = order;
    room.players.forEach(p => (p.score = 0));
    room.kon = 1;
    room.turnNo = 0;
    room.hat = shuffle([...words]);
    room.phase = 'ready';
    resetDrawing(room);
    return true;
  }

  function maybeBegin(room) {
    const live = room.players.filter(p => p.connected);
    if (live.length && live.every(p => p.words.length > 0)) beginGame(room);
  }

  nsp.on('connection', socket => {
    let room = null, pid = null;
    const isHost = () => room && room.hostId === pid;
    const me = () => room && room.players.find(p => p.id === pid);
    const isExplainer = () => room && pair(room).e === pid;

    socket.on('create', (data, cb) => {
      const r = createRoom();
      if (typeof cb === 'function') cb({ code: r.code });
    });

    socket.on('join', (data = {}, cb) => {
      const ack = typeof cb === 'function' ? cb : () => {};
      const r = rooms.get(clean(data.code, 5).toUpperCase());
      if (!r) return ack({ ok: false, error: 'Комната не найдена' });
      if (!validId(data.playerId)) return ack({ ok: false, error: 'Ошибка игрока, обнови страницу' });
      let p = r.players.find(x => x.id === data.playerId);
      if (!p) {
        if (r.phase !== 'lobby') return ack({ ok: false, error: 'Игра уже идёт, дождись следующей' });
        if (r.players.length >= 50) return ack({ ok: false, error: 'Комната заполнена' });
        p = { id: data.playerId, name: clean(data.name, 20) || 'Игрок', words: [], score: 0 };
        r.players.push(p);
      } else if (clean(data.name, 20)) {
        p.name = clean(data.name, 20);
      }
      p.connected = true;
      p.socketId = socket.id;
      room = r; pid = p.id;
      socket.join(r.code);
      const host = r.players.find(x => x.id === r.hostId);
      if (!host || !host.connected) r.hostId = pid;
      ack({ ok: true });
      broadcast(r);
      socket.emit('drawsync', { v: r.drawVersion, ops: r.ops });
    });

    socket.on('disconnect', () => {
      const p = me();
      if (!p || p.socketId !== socket.id) return;
      p.connected = false;
      p.socketId = null;
      if (room.phase === 'lobby') room.players = room.players.filter(x => x !== p);
      if (room.hostId === pid) {
        const next = room.players.find(x => x.connected);
        if (next) room.hostId = next.id;
      }
      if (room.phase === 'words') maybeBegin(room);
      broadcast(room);
    });

    socket.on('settings', (s = {}) => {
      if (!isHost() || room.phase !== 'lobby') return;
      room.settings.time = Math.min(300, Math.max(10, Math.round(Number(s.time)) || 60));
      room.settings.words = Math.min(20, Math.max(1, Math.round(Number(s.words)) || 5));
      broadcast(room);
    });

    socket.on('start', () => {
      if (!isHost() || room.phase !== 'lobby') return;
      if (room.players.filter(p => p.connected).length < 2) return;
      room.phase = 'words';
      room.players.forEach(p => (p.words = []));
      broadcast(room);
    });

    socket.on('words', (data = {}) => {
      const p = me();
      if (!p || room.phase !== 'words') return;
      const w = (Array.isArray(data.words) ? data.words : []).map(x => clean(x, 40)).filter(Boolean).slice(0, room.settings.words);
      if (w.length < room.settings.words) return;
      p.words = w;
      maybeBegin(room);
      broadcast(room);
    });

    socket.on('forceWords', () => {
      if (!isHost() || room.phase !== 'words') return;
      if (!beginGame(room)) socket.emit('toast', 'Нужны слова и хотя бы 2 игрока');
      broadcast(room);
    });

    socket.on('go', () => {
      if (!room || room.phase !== 'ready' || !isExplainer()) return;
      if (!room.hat.length) konOver(room);
      else startTurn(room);
      broadcast(room);
    });

    socket.on('yes', () => {
      if (!room || room.phase !== 'turn' || !isExplainer() || !room.current) return;
      const { e, g } = pair(room);
      room.players.forEach(p => { if (p.id === e || p.id === g) p.score++; });
      room.turnGuessed++;
      room.current = null;
      if (!pickWord(room)) konOver(room);
      broadcast(room);
    });

    socket.on('skip', () => {
      if (!room || room.phase !== 'turn' || !isExplainer() || !room.current) return;
      if (!room.hat.length) return socket.emit('toast', 'Это последнее слово в шляпе');
      const old = room.current;
      pickWord(room);
      room.hat.push(old);
      broadcast(room);
    });

    socket.on('skipTurn', () => {
      if (!isHost() || (room.phase !== 'ready' && room.phase !== 'turn')) return;
      endTurn(room);
      broadcast(room);
    });

    socket.on('draw', (op = {}) => {
      if (!room || room.phase !== 'turn' || room.kon === 2 || !isExplainer()) return;
      if (room.ops.length > 20000) return;
      const num = v => Math.min(1, Math.max(0, Number(v) || 0));
      let out;
      if (op.t === 'start') {
        if (room.kon === 3 && room.strokeUsed) return;
        const c = op.c === 'eraser' || COLOR.test(op.c) ? op.c : '#000000';
        out = { t: 'start', x: num(op.x), y: num(op.y), c, s: Math.min(60, Math.max(1, Number(op.s) || 6)) };
        room.strokeOpen = true;
      } else if (op.t === 'pts') {
        if (!room.strokeOpen || !Array.isArray(op.p)) return;
        out = { t: 'pts', p: op.p.slice(0, 300).map(q => [num(q && q[0]), num(q && q[1])]) };
      } else if (op.t === 'end') {
        room.strokeOpen = false;
        if (room.kon === 3) { room.strokeUsed = true; broadcast(room); }
        return;
      } else if (op.t === 'clear' || op.t === 'bg') {
        if (room.kon === 3) return;
        out = op.t === 'clear' ? { t: 'clear' } : { t: 'bg', c: COLOR.test(op.c) ? op.c : '#ffffff' };
      } else return;
      room.ops.push(out);
      socket.to(room.code).emit('draw', out);
    });

    socket.on('next', () => {
      if (!isHost() || room.phase !== 'konEnd') return;
      room.hat = shuffle([...room.allWords]);
      room.phase = 'ready';
      broadcast(room);
    });

    socket.on('restart', () => {
      if (!isHost() || room.phase !== 'final') return;
      room.phase = 'lobby';
      room.order = []; room.allWords = []; room.hat = []; room.kon = 1; room.turnNo = 0;
      room.players = room.players.filter(p => p.connected);
      room.players.forEach(p => { p.score = 0; p.words = []; });
      resetDrawing(room);
      broadcast(room);
    });
  });

  setInterval(() => {
    const now = Date.now();
    for (const [code, r] of rooms) {
      if (!r.players.some(p => p.connected) && now - r.lastActive > 2 * 3600 * 1000) {
        clearTimeout(r.timer);
        rooms.delete(code);
      }
    }
  }, 10 * 60 * 1000);
};
