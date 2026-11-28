const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static(path.join(__dirname, 'public')));

const WORDS = 5;
const rooms = new Map();

const clean = (s, max) => String(s ?? '').trim().slice(0, max);
const validId = id => typeof id === 'string' && /^[a-z0-9]{6,40}$/i.test(id);

function makeCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let c;
  do {
    c = Array.from({ length: 4 }, () => abc[Math.floor(Math.random() * abc.length)]).join('');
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

function createRoom(game) {
  const room = {
    code: makeCode(), game, hostId: null, players: [],
    settings: { time: 90, rounds: 0 },
    phase: 'lobby', rounds: [], roundIndex: -1, deadline: null, timer: null,
    order: [], readerIndex: 0, cards: {}, results: [], lastActive: Date.now(),
  };
  rooms.set(room.code, room);
  return room;
}

function view(room, pid) {
  const r = room.rounds[room.roundIndex];
  let visible = [];
  if (room.phase === 'reading') visible = room.order.slice(0, room.readerIndex + 1);
  if (room.phase === 'review' || room.phase === 'results') visible = room.order;
  const cards = {};
  for (const id of visible) if (room.cards[id]) cards[id] = room.cards[id];
  return {
    code: room.code, me: pid, hostId: room.hostId, phase: room.phase, settings: room.settings,
    players: room.players.map(p => ({
      id: p.id, name: p.name, connected: p.connected, score: p.score,
      topicsDone: p.topics.length > 0, answered: !!room.cards[p.id]?.done,
    })),
    round: r ? { index: room.roundIndex, total: room.rounds.length, topic: r.topic, type: r.type } : null,
    deadline: room.phase === 'answering' ? room.deadline : null,
    serverNow: Date.now(),
    myCard: room.cards[pid] || null,
    cards, order: room.order,
    readerId: room.order[room.readerIndex] || null,
    results: room.results,
  };
}

function broadcast(room) {
  room.lastActive = Date.now();
  for (const p of room.players) if (p.socketId) io.to(p.socketId).emit('state', view(room, p.id));
}

function beginGame(room) {
  const all = shuffle(room.players.flatMap(p => p.topics));
  let n = room.settings.rounds > 0 ? Math.min(room.settings.rounds, all.length) : all.length;
  n -= n % 2;
  if (n < 2) return false;
  const half = n / 2;
  room.rounds = all.slice(0, n).map((topic, i) => ({ topic, type: i < half ? 'match' : 'unique' }));
  room.players.forEach(p => (p.score = 0));
  startRound(room, 0);
  return true;
}

function maybeBegin(room) {
  const live = room.players.filter(p => p.connected);
  if (live.length && live.every(p => p.topics.length > 0)) beginGame(room);
}

function startRound(room, i) {
  room.roundIndex = i;
  room.phase = 'answering';
  room.cards = {};
  room.results = [];
  room.order = [];
  for (const p of room.players) {
    room.cards[p.id] = {
      words: Array(WORDS).fill(''), crossed: Array(WORDS).fill(false),
      off: Array(WORDS).fill(false), done: false,
    };
  }
  room.deadline = Date.now() + room.settings.time * 1000;
  clearTimeout(room.timer);
  room.timer = setTimeout(() => { endAnswering(room); broadcast(room); }, room.settings.time * 1000 + 500);
}

function checkAllAnswered(room) {
  const live = room.players.filter(p => p.connected && room.cards[p.id]);
  if (live.length && live.every(p => room.cards[p.id].done)) endAnswering(room);
}

function endAnswering(room) {
  if (room.phase !== 'answering') return;
  clearTimeout(room.timer);
  room.phase = 'reading';
  room.order = room.players.filter(p => room.cards[p.id]?.words.some(w => w.trim())).map(p => p.id);
  room.readerIndex = 0;
  if (room.order.length === 0) room.phase = 'review';
}

function cardScore(c) {
  let good = 0, pts = 0;
  c.words.forEach((w, i) => {
    if (!w.trim()) return;
    if (c.off[i]) { pts--; return; }
    if (!c.crossed[i]) { good++; pts++; }
  });
  if (good === WORDS) pts++;
  return pts;
}

io.on('connection', socket => {
  let room = null, pid = null;
  const isHost = () => room && room.hostId === pid;
  const me = () => room && room.players.find(p => p.id === pid);

  socket.on('create', (data, cb) => {
    const r = createRoom('bread');
    if (typeof cb === 'function') cb({ code: r.code });
  });

  socket.on('join', (data = {}, cb) => {
    const ack = typeof cb === 'function' ? cb : () => {};
    const r = rooms.get(clean(data.code, 4).toUpperCase());
    if (!r) return ack({ ok: false, error: 'Комната не найдена' });
    if (!validId(data.playerId)) return ack({ ok: false, error: 'Ошибка игрока, обнови страницу' });
    let p = r.players.find(x => x.id === data.playerId);
    if (!p) {
      if (r.phase !== 'lobby') return ack({ ok: false, error: 'Игра уже идёт, дождись следующей' });
      if (r.players.length >= 50) return ack({ ok: false, error: 'Комната заполнена' });
      p = { id: data.playerId, name: clean(data.name, 20) || 'Игрок', topics: [], score: 0 };
      r.players.push(p);
    } else if (clean(data.name, 20)) {
      p.name = clean(data.name, 20);
    }
    p.connected = true;
    p.socketId = socket.id;
    room = r; pid = p.id;
    const host = r.players.find(x => x.id === r.hostId);
    if (!host || !host.connected) r.hostId = pid;
    ack({ ok: true });
    broadcast(r);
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
    if (room.phase === 'answering') checkAllAnswered(room);
    if (room.phase === 'topics') maybeBegin(room);
    broadcast(room);
  });

  socket.on('settings', (s = {}) => {
    if (!isHost() || room.phase !== 'lobby') return;
    const t = Math.round(Number(s.time)) || 90;
    let n = Math.max(0, Math.round(Number(s.rounds)) || 0);
    n -= n % 2;
    room.settings.time = Math.min(600, Math.max(15, t));
    room.settings.rounds = n;
    broadcast(room);
  });

  socket.on('start', () => {
    if (!isHost() || room.phase !== 'lobby') return;
    if (room.players.filter(p => p.connected).length < 2) return;
    room.phase = 'topics';
    room.players.forEach(p => (p.topics = []));
    broadcast(room);
  });

  socket.on('topics', (data = {}) => {
    const p = me();
    if (!p || room.phase !== 'topics') return;
    const t = (Array.isArray(data.topics) ? data.topics : []).map(x => clean(x, 40)).filter(Boolean).slice(0, 2);
    if (t.length < 2) return;
    p.topics = t;
    maybeBegin(room);
    broadcast(room);
  });

  socket.on('forceTopics', () => {
    if (!isHost() || room.phase !== 'topics') return;
    if (!beginGame(room)) socket.emit('toast', 'Нужно хотя бы 2 темы');
    broadcast(room);
  });

  socket.on('answers', (data = {}) => {
    const c = room?.cards[pid];
    if (!c || room.phase !== 'answering' || c.done) return;
    const w = Array.isArray(data.words) ? data.words : [];
    c.words = Array.from({ length: WORDS }, (_, i) => clean(w[i], 40));
  });

  socket.on('submit', () => {
    const c = room?.cards[pid];
    if (!c || room.phase !== 'answering') return;
    c.done = true;
    checkAllAnswered(room);
    broadcast(room);
  });

  socket.on('cross', (data = {}) => {
    if (!room) return;
    const c = room.cards[data.pid];
    const i = Number(data.i);
    if (!c || !(i >= 0 && i < WORDS)) return;
    const reading = room.phase === 'reading' && data.pid === pid && room.order[room.readerIndex] === pid;
    const review = room.phase === 'review' && (isHost() || data.pid === pid);
    if (!reading && !review) return;
    c.crossed[i] = !c.crossed[i];
    broadcast(room);
  });

  socket.on('offtopic', (data = {}) => {
    if (!room || room.phase !== 'review') return;
    const c = room.cards[data.pid];
    const i = Number(data.i);
    if (!c || !(i >= 0 && i < WORDS)) return;
    c.off[i] = !c.off[i];
    broadcast(room);
  });

  socket.on('readDone', () => {
    if (!room || room.phase !== 'reading') return;
    if (room.order[room.readerIndex] !== pid && !isHost()) return;
    room.readerIndex++;
    if (room.readerIndex >= room.order.length) room.phase = 'review';
    broadcast(room);
  });

  socket.on('score', () => {
    if (!isHost() || room.phase !== 'review') return;
    const pts = {};
    for (const id of room.order) pts[id] = cardScore(room.cards[id]);
    room.players.forEach(p => (p.score += pts[p.id] || 0));
    room.results = room.players
      .map(p => ({ id: p.id, name: p.name, pts: pts[p.id] || 0, total: p.score }))
      .sort((a, b) => b.total - a.total);
    room.phase = 'results';
    broadcast(room);
  });

  socket.on('next', () => {
    if (!isHost() || room.phase !== 'results') return;
    if (room.roundIndex + 1 < room.rounds.length) startRound(room, room.roundIndex + 1);
    else room.phase = 'final';
    broadcast(room);
  });

  socket.on('restart', () => {
    if (!isHost() || room.phase !== 'final') return;
    room.phase = 'lobby';
    room.rounds = []; room.roundIndex = -1; room.cards = {}; room.order = []; room.results = [];
    room.players = room.players.filter(p => p.connected);
    room.players.forEach(p => { p.score = 0; p.topics = []; });
    broadcast(room);
  });
});

// Удаляем пустые комнаты, неактивные больше 2 часов
setInterval(() => {
  const now = Date.now();
  for (const [code, r] of rooms) {
    if (!r.players.some(p => p.connected) && now - r.lastActive > 2 * 3600 * 1000) {
      clearTimeout(r.timer);
      rooms.delete(code);
    }
  }
}, 10 * 60 * 1000);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Сервер запущен на порту ' + PORT));
