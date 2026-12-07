// Сервер для игры с друзьями — запускается одной командой: node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const html = fs.readFileSync(path.join(__dirname, 'index.html'));

const server = http.createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200); res.end('ok'); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
});

const wss = new WebSocketServer({ server });
const rooms = new Map();
let nextId = 1;

const VALID_SHIRTS = new Set(['shirt0', 'shirt1', 'shirt2', 'shirt3', 'shirt4', 'shirt5', 'shirt6', 'shirt7']);
const VALID_PANTS  = new Set(['pants0', 'pants1', 'pants2', 'pants3', 'pants4', 'pants5', 'pants6', 'pants7']);
const VALID_ACC    = new Set(['chain', 'glasses', 'cap', 'bandana', 'backpack']);
const VALID_WEAPONS = new Set(['pistol', 'smg', 'shotgun', 'bazooka']);

function sanitizeOutfit(raw) {
  const out = { shirt: 'shirt0', pants: 'pants0', acc: [] };
  if (!raw || typeof raw !== 'object') return out;
  if (VALID_SHIRTS.has(raw.shirt)) out.shirt = raw.shirt;
  if (VALID_PANTS.has(raw.pants)) out.pants = raw.pants;
  if (Array.isArray(raw.acc)) {
    for (const a of raw.acc) {
      if (VALID_ACC.has(a) && !out.acc.includes(a)) out.acc.push(a);
    }
  }
  return out;
}

function sanitizeWeapon(raw) {
  return (typeof raw === 'string' && VALID_WEAPONS.has(raw)) ? raw : null;
}

const SPAWNS = [
  { x: 0, z: 8.5 },
  { x: -12, z: -72 },   // Даунтаун
  { x: -63.2, z: 0 },   // Набережная / пирс
  { x: 60, z: -14 },    // Пригород
  { x: 0, z: 72 },      // Промзона
  { x: -8, z: 12 },
  { x: 8, z: -8 },
  { x: 14, z: 4 }
];

function getRoom(name) {
  if (!rooms.has(name)) rooms.set(name, new Map());
  return rooms.get(name);
}

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function broadcast(room, obj, exceptId) {
  const msg = JSON.stringify(obj);
  for (const [id, p] of room) {
    if (id !== exceptId && p.ws.readyState === 1) p.ws.send(msg);
  }
}

wss.on('connection', (ws) => {
  const id = String(nextId++);
  let room = null;

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }

    if (m.t === 'join' && !room) {
      const rname = String(m.room || 'main').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24) || 'main';
      room = getRoom(rname);
      if (room.size >= 8) { send(ws, { t: 'full' }); ws.close(); return; }
      const name = String(m.name || 'Игрок').trim().slice(0, 16) || 'Игрок';
      const outfit = sanitizeOutfit(m.outfit);
      const weapon = sanitizeWeapon(m.weapon);
      const players = [...room.values()].map(p => ({
        id: p.id, name: p.name, hp: p.hp, dead: p.dead, outfit: p.outfit, weapon: p.weapon
      }));
      const me = { id, name, ws, hp: 100, dead: false, x: 0, z: 8.5, outfit, weapon };
      room.set(id, me);
      send(ws, { t: 'welcome', id, players, hp: me.hp, spawn: SPAWNS[0] });
      broadcast(room, { t: 'join', id, name, hp: me.hp, dead: false, outfit: me.outfit, weapon: me.weapon }, id);
      return;
    }

    if (!room) return;
    const me = room.get(id);
    if (!me) return;

    if (m.t === 'outfit') {
      me.outfit = sanitizeOutfit(m.outfit);
      broadcast(room, { t: 'outfit', id, outfit: me.outfit }, id);
      return;
    }

    if (m.t === 'weapon') {
      me.weapon = sanitizeWeapon(m.w);
      broadcast(room, { t: 'weapon', id, w: me.weapon }, id);
      return;
    }

    if (m.t === 's') {
      me.x = +m.x || 0;
      me.z = +m.z || 0;
      broadcast(room, { t: 's', id, x: me.x, z: me.z, y: +m.y || 0, p: m.p ? 1 : 0 }, id);
    } else if (m.t === 'shot' || m.t === 'boom') {
      if (me.dead) return;
      if (m.t === 'shot' && m.w) {
        const w = sanitizeWeapon(m.w);
        if (w && me.weapon !== w) {
          me.weapon = w;
          broadcast(room, { t: 'weapon', id, w: me.weapon }, id);
        }
      }
      broadcast(room, { ...m, id }, id);
    } else if (m.t === 'hit') {
      if (me.dead) return;
      const targetId = String(m.target || '');
      if (!targetId || targetId === id) return;
      const target = room.get(targetId);
      if (!target || target.dead) return;
      const dmg = Math.max(1, Math.min(100, Math.round(+m.dmg || 0)));
      target.hp = Math.max(0, target.hp - dmg);
      if (target.hp === 0) target.dead = true;
      broadcast(room, {
        t: 'hp', id: targetId, from: id, hp: target.hp, dead: target.dead,
        dx: +m.dx || 0, dz: +m.dz || 0
      });
    } else if (m.t === 'respawn') {
      if (!me.dead) return;
      const sp = SPAWNS[Math.floor(Math.random() * SPAWNS.length)];
      me.hp = 100;
      me.dead = false;
      me.x = sp.x;
      me.z = sp.z;
      broadcast(room, { t: 'respawn', id, x: sp.x, z: sp.z, hp: me.hp });
    }
  });

  ws.on('close', () => {
    if (!room) return;
    room.delete(id);
    if (room.size === 0) rooms.delete(room);
    else broadcast(room, { t: 'leave', id }, id);
  });
});

server.listen(PORT, () => {
  console.log('Сервер игры v19.0 запущен: http://localhost:' + PORT);
});
