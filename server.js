const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 8;
const MAX_HP = 100;
const SPAWN_POINTS = [
  { x: 0, z: 8.5 },
  { x: -3.2, z: 8.5 },
  { x: 3.2, z: 8.5 },
  { x: 0, z: 11.2 },
  { x: -8.5, z: 0 },
  { x: 8.5, z: 0 }
];

const VALID_WEAPONS = new Set(['pistol', 'smg', 'shotgun', 'bazooka']);
const VALID_SHIRTS = new Set(['shirt0', 'shirt1', 'shirt2', 'shirt3', 'shirt4', 'shirt5', 'shirt6']);
const VALID_PANTS = new Set(['pants0', 'pants1', 'pants2', 'pants3', 'pants4']);
const VALID_ACC = new Set(['chain', 'glasses', 'cap', 'bandana', 'backpack']);

function sanitizeOutfit(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const shirt = VALID_SHIRTS.has(o.shirt) ? o.shirt : 'shirt0';
  const pants = VALID_PANTS.has(o.pants) ? o.pants : 'pants0';
  const acc = Array.isArray(o.acc)
    ? [...new Set(o.acc.filter(s => VALID_ACC.has(s)))].slice(0, 5)
    : [];
  return { shirt, pants, acc };
}

function sanitizeWeapon(raw) {
  return VALID_WEAPONS.has(raw) ? raw : null;
}

function sanitizeName(raw) {
  const clean = String(raw || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 16);
  return clean || 'Игрок';
}

// ---- автомобиль: один экземпляр на комнату у клуба PULSE LOUNGE ----
const CAR_SPAWN = { x: -25, z: 14, yaw: 0 };
const roomCars = new Map();
function getCar(name) {
  if (!roomCars.has(name)) roomCars.set(name, { driver: null, x: CAR_SPAWN.x, z: CAR_SPAWN.z, yaw: CAR_SPAWN.yaw });
  return roomCars.get(name);
}
function clampNum(v, lo, hi, fb = 0) {
  v = Number(v);
  if (!Number.isFinite(v)) return fb;
  return Math.max(lo, Math.min(hi, v));
}

const server = http.createServer((req, res) => {
  const urlPath = req.url.split('?')[0];
  if (urlPath === '/' || urlPath === '/index.html') {
    fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Ошибка чтения index.html');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});

const wss = new WebSocketServer({ server });
const rooms = new Map();
let nextId = 1;

function releaseCar(room, name, id, pose) {
  const car = getCar(name);
  if (car.driver !== id) return;
  if (pose) {
    car.x = clampNum(pose.x, -108, 108, car.x);
    car.z = clampNum(pose.z, -108, 108, car.z);
    car.yaw = clampNum(pose.yaw, -1000, 1000, car.yaw);
  }
  car.driver = null;
  broadcast(room, { t: 'car', a: 'exit', id, x: car.x, z: car.z, yaw: car.yaw });
}

function getRoom(name) {
  if (!rooms.has(name)) rooms.set(name, new Map());
  return rooms.get(name);
}

function broadcast(room, obj, exceptId = null) {
  const raw = JSON.stringify(obj);
  for (const [id, client] of room.entries()) {
    if (id !== exceptId && client.ws.readyState === 1) {
      client.ws.send(raw);
    }
  }
}

wss.on('connection', (ws) => {
  const id = String(nextId++);
  let currentRoom = null;
  let roomName = 'main';

  ws.on('message', (buf) => {
    let m;
    try {
      m = JSON.parse(buf.toString());
    } catch {
      return;
    }

    if (m.t === 'join') {
      roomName = String(m.room || 'main').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24) || 'main';
      const room = getRoom(roomName);
      if (room.size >= MAX_PLAYERS) {
        ws.send(JSON.stringify({ t: 'full' }));
        ws.close();
        return;
      }

      const name = sanitizeName(m.name);
      const sp = SPAWN_POINTS[(Number(id) - 1) % SPAWN_POINTS.length];
      const playerState = {
        id,
        name,
        ws,
        x: sp.x,
        z: sp.z,
        y: 0,
        hp: MAX_HP,
        dead: false,
        outfit: sanitizeOutfit(m.outfit),
        weapon: sanitizeWeapon(m.weapon)
      };

      const playersList = [];
      for (const p of room.values()) {
        playersList.push({
          id: p.id,
          name: p.name,
          x: p.x,
          z: p.z,
          y: p.y,
          hp: p.hp,
          dead: p.dead,
          outfit: p.outfit,
          weapon: p.weapon
        });
      }

      room.set(id, playerState);
      currentRoom = room;

      ws.send(JSON.stringify({
        t: 'welcome',
        id,
        name,
        hp: playerState.hp,
        spawn: sp,
        car: getCar(roomName),
        players: playersList
      }));

      broadcast(room, {
        t: 'join',
        id,
        name,
        x: playerState.x,
        z: playerState.z,
        hp: playerState.hp,
        dead: false,
        outfit: playerState.outfit,
        weapon: playerState.weapon
      }, id);
      return;
    }

    if (!currentRoom || !currentRoom.has(id)) return;
    const me = currentRoom.get(id);

    if (m.t === 'car') {
      const car = getCar(roomName);
      if (m.a === 'enter') {
        if (me.dead) return;
        if (car.driver && currentRoom.has(car.driver)) { ws.send(JSON.stringify({ t: 'car', a: 'deny' })); return; }
        if (Math.hypot(me.x - car.x, me.z - car.z) > 6.5) { ws.send(JSON.stringify({ t: 'car', a: 'deny' })); return; }
        car.driver = id;
        broadcast(currentRoom, { t: 'car', a: 'enter', id, x: car.x, z: car.z, yaw: car.yaw });
      } else if (m.a === 'exit') {
        releaseCar(currentRoom, roomName, id, m);
      }
      return;
    }

    if (m.t === 'cs') {
      const car = getCar(roomName);
      if (car.driver !== id || me.dead) return;
      car.x = clampNum(m.x, -108, 108, car.x);
      car.z = clampNum(m.z, -108, 108, car.z);
      car.yaw = clampNum(m.y, -1000, 1000, car.yaw);
      broadcast(currentRoom, {
        t: 'cs', id, x: car.x, z: car.z, y: car.yaw,
        v: clampNum(m.v, -40, 40), st: clampNum(m.st, -1, 1)
      }, id);
      return;
    }

    if (m.t === 'nick') {
      me.name = sanitizeName(m.name);
      broadcast(currentRoom, {
        t: 'nick',
        id,
        name: me.name
      });
      return;
    }

    if (m.t === 's') {
      if (me.dead) return;
      me.x = Number(m.x) || 0;
      me.z = Number(m.z) || 0;
      me.y = Number(m.y) || 0;
      broadcast(currentRoom, {
        t: 's',
        id,
        x: me.x,
        z: me.z,
        y: me.y,
        p: m.p ? 1 : 0
      }, id);
      return;
    }

    if (m.t === 'outfit') {
      me.outfit = sanitizeOutfit(m.outfit);
      broadcast(currentRoom, {
        t: 'outfit',
        id,
        outfit: me.outfit
      }, id);
      return;
    }

    if (m.t === 'weapon') {
      me.weapon = sanitizeWeapon(m.w);
      broadcast(currentRoom, {
        t: 'weapon',
        id,
        w: me.weapon
      }, id);
      return;
    }

    if (m.t === 'shot') {
      if (me.dead) return;
      broadcast(currentRoom, {
        t: 'shot',
        id,
        w: m.w,
        x: me.x,
        z: me.z
      }, id);
      return;
    }

    if (m.t === 'boom') {
      if (me.dead) return;
      broadcast(currentRoom, {
        t: 'boom',
        id,
        x: Number(m.x) || 0,
        y: Number(m.y) || 0,
        z: Number(m.z) || 0
      }, id);
      return;
    }

    if (m.t === 'hit') {
      if (me.dead) return;
      const target = currentRoom.get(String(m.target));
      if (!target || target.dead) return;

      const dmg = Math.max(1, Math.min(100, Math.round(Number(m.dmg) || 0)));
      const dx = Number(m.dx) || 0;
      const dz = Number(m.dz) || 0;

      target.hp = Math.max(0, target.hp - dmg);
      if (target.hp === 0) target.dead = true;
      if (target.dead) releaseCar(currentRoom, roomName, target.id, null);

      broadcast(currentRoom, {
        t: 'hp',
        id: target.id,
        from: id,
        hp: target.hp,
        dmg,
        dead: target.dead,
        dx,
        dz
      });
      return;
    }

    if (m.t === 'respawn') {
      if (!me.dead && me.hp > 0) return;
      const sp = SPAWN_POINTS[Math.floor(Math.random() * SPAWN_POINTS.length)];
      me.hp = MAX_HP;
      me.dead = false;
      me.x = sp.x;
      me.z = sp.z;

      broadcast(currentRoom, {
        t: 'respawn',
        id,
        hp: me.hp,
        x: sp.x,
        z: sp.z
      });
    }
  });

  ws.on('close', () => {
    if (!currentRoom) return;
    releaseCar(currentRoom, roomName, id, null);
    currentRoom.delete(id);
    broadcast(currentRoom, { t: 'leave', id });
    if (currentRoom.size === 0) { rooms.delete(roomName); roomCars.delete(roomName); }
  });
});

server.listen(PORT, () => {
  console.log(`Сервер запущен: http://localhost:${PORT}`);
});
