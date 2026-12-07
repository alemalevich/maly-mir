// Сервер «Маленького 3D-мира»: раздаёт игру и пересылает данные между игроками в комнатах.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_PER_ROOM = 8;
// Ищем index.html и в public/, и рядом с server.js (на случай, если папка при загрузке не сохранилась)
const CANDIDATES = [path.join(__dirname, 'public', 'index.html'), path.join(__dirname, 'index.html')];
const INDEX = CANDIDATES.find(p => fs.existsSync(p)) || CANDIDATES[0];
console.log('index.html:', INDEX, fs.existsSync(INDEX) ? '(найден)' : '(НЕ НАЙДЕН)');

const server = http.createServer((req, res) => {
  if (req.url === '/healthz') { res.writeHead(200); return res.end('ok'); }
  fs.readFile(INDEX, (err, data) => {
    if (err) { res.writeHead(500); return res.end('index.html not found. Искал: ' + CANDIDATES.join(' | ')); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 4096 });
const rooms = new Map(); // имя комнаты -> Map(id -> ws)
let nextId = 1;

function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function broadcast(room, obj, except) {
  const s = JSON.stringify(obj);
  for (const c of room.values()) if (c !== except && c.readyState === 1) c.send(s);
}

wss.on('connection', (ws) => {
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });

  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'join' && !ws.room) {
      const name = String(m.name || 'Игрок').slice(0, 16);
      const rname = String(m.room || 'main').slice(0, 24);
      const room = rooms.get(rname) || new Map();
      if (room.size >= MAX_PER_ROOM) return send(ws, { t: 'full' });
      rooms.set(rname, room);
      ws.id = nextId++; ws.name = name; ws.room = rname;
      const others = [...room.values()].map(c => ({ id: c.id, name: c.name }));
      room.set(ws.id, ws);
      send(ws, { t: 'welcome', id: ws.id, players: others });
      broadcast(room, { t: 'join', id: ws.id, name }, ws);
      return;
    }
    const room = rooms.get(ws.room);
    if (!room) return;
    // Состояние и события просто пересылаем остальным, добавляя id отправителя
    if (m.t === 's' || m.t === 'shot' || m.t === 'boom') {
      m.id = ws.id;
      broadcast(room, m, ws);
    }
  });

  ws.on('close', () => {
    const room = rooms.get(ws.room);
    if (!room) return;
    room.delete(ws.id);
    broadcast(room, { t: 'leave', id: ws.id });
    if (room.size === 0) rooms.delete(ws.room);
  });
});

// Пинг каждые 25 с: держит соединение живым и убирает «мёртвых» игроков
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false; ws.ping();
  }
}, 25000);

server.listen(PORT, () => console.log('Сервер запущен на порту ' + PORT));
