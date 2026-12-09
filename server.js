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

// ---- транспорт ----
// КАК ДОБАВИТЬ НОВУЮ МАШИНУ: добавь запись в CAR_DEFS (и такую же в VEH_DEFS в index.html).
//   c — уникальный id, type — тип из VEHICLE_TYPES клиента, seats — число мест (место 0 = водитель).
const CAR_DEFS = [
  { c: 'car1', type: 'sedan', seats: 4, x: -25, z: 14, yaw: 0 }
];
const MAX_ENTER_DIST = 6.5;

const roomCars = new Map(); // имя комнаты -> Map(id машины -> состояние)
function getCars(name) {
  if (!roomCars.has(name)) {
    const m = new Map();
    for (const d of CAR_DEFS) {
      m.set(d.c, { c: d.c, type: d.type, x: d.x, z: d.z, yaw: d.yaw, seats: new Array(d.seats).fill(null) });
    }
    roomCars.set(name, m);
  }
  return roomCars.get(name);
}
function carsSnapshot(name) {
  return [...getCars(name).values()].map(car => ({
    c: car.c, type: car.type, x: car.x, z: car.z, yaw: car.yaw, seats: car.seats.slice()
  }));
}
function cleanSeats(room, car) {
  for (let i = 0; i < car.seats.length; i++) {
    if (car.seats[i] && !room.has(car.seats[i])) car.seats[i] = null;
  }
}
function findSeatOf(cars, id) {
  for (const car of cars.values()) {
    const i = car.seats.indexOf(id);
    if (i >= 0) return { car, i };
  }
  return null;
}
function clampNum(v, lo, hi, fb = 0) {
  v = Number(v);
  if (!Number.isFinite(v)) return fb;
  return Math.max(lo, Math.min(hi, v));
}
function applyCarPose(car, pose) {
  car.x = clampNum(pose.x, -108, 108, car.x);
  car.z = clampNum(pose.z, -108, 108, car.z);
  car.yaw = clampNum(pose.yaw, -1000, 1000, car.yaw);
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

// Освободить место игрока в любой машине комнаты. Если уходил водитель — запоминаем позу машины.
function releaseSeat(room, name, id, pose) {
  const f = findSeatOf(getCars(name), id);
  if (!f) return;
  const { car, i } = f;
  if (pose && i === 0) applyCarPose(car, pose);
  car.seats[i] = null;
  broadcast(room, { t: 'car', a: 'exit', c: car.c, s: i, id, x: car.x, z: car.z, yaw: car.yaw });
}

// ---- НПС: хост комнаты считает их, сервер только пересылает (нагрузка минимальная) ----
function hostOf(room) { return room.keys().next().value; }   // первый вошедший, потом следующий по очереди
function allow(ws, key, max) {                                // простой лимит сообщений в секунду
  const now = Date.now();
  const b = ws._rl || (ws._rl = {});
  const e = b[key] || (b[key] = { t: now, n: 0 });
  if (now - e.t >= 1000) { e.t = now; e.n = 0; }
  return ++e.n <= max;
}
function sendTo(room, id, obj) {
  const c = room.get(id);
  if (c && c.ws.readyState === 1) c.ws.send(JSON.stringify(obj));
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

      for (const car of getCars(roomName).values()) cleanSeats(room, car);

      ws.send(JSON.stringify({
        t: 'welcome',
        id,
        name,
        hp: playerState.hp,
        spawn: sp,
        host: hostOf(room),
        cars: carsSnapshot(roomName),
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
      if (hostOf(room) !== id) sendTo(room, hostOf(room), { t: 'nreq' });   // хосту: пришли полный снимок НПС
      return;
    }

    if (!currentRoom || !currentRoom.has(id)) return;
    const me = currentRoom.get(id);

    if (m.t === 'car') {
      const cars = getCars(roomName);
      if (m.a === 'enter') {
        if (me.dead) return;
        if (findSeatOf(cars, id)) return;
        const car = cars.get(String(m.c));
        if (!car) { ws.send(JSON.stringify({ t: 'car', a: 'deny' })); return; }
        cleanSeats(currentRoom, car);
        if (Math.hypot(me.x - car.x, me.z - car.z) > MAX_ENTER_DIST) { ws.send(JSON.stringify({ t: 'car', a: 'deny' })); return; }
        let seat = Number.isInteger(m.s) && m.s >= 0 && m.s < car.seats.length && car.seats[m.s] === null ? m.s : car.seats.indexOf(null);
        if (seat < 0) { ws.send(JSON.stringify({ t: 'car', a: 'deny' })); return; }
        car.seats[seat] = id;
        broadcast(currentRoom, { t: 'car', a: 'enter', c: car.c, s: seat, id, x: car.x, z: car.z, yaw: car.yaw });
      } else if (m.a === 'exit') {
        releaseSeat(currentRoom, roomName, id, m);
      } else if (m.a === 'seat') {
        const f = findSeatOf(cars, id);
        if (!f) return;
        const { car, i: from } = f;
        cleanSeats(currentRoom, car);
        const to = Number(m.s);
        if (!Number.isInteger(to) || to < 0 || to >= car.seats.length || to === from || car.seats[to] !== null) {
          ws.send(JSON.stringify({ t: 'car', a: 'deny' }));
          return;
        }
        if (from === 0) applyCarPose(car, m);
        car.seats[from] = null;
        car.seats[to] = id;
        const msg = { t: 'car', a: 'seat', c: car.c, id, from, to };
        if (from === 0 || to === 0) { msg.x = car.x; msg.z = car.z; msg.yaw = car.yaw; }
        broadcast(currentRoom, msg);
      }
      return;
    }

    if (m.t === 'cs') {
      if (me.dead) return;
      const cars = getCars(roomName);
      const car = cars.get(String(m.c));
      if (!car || car.seats[0] !== id) return;
      car.x = clampNum(m.x, -108, 108, car.x);
      car.z = clampNum(m.z, -108, 108, car.z);
      car.yaw = clampNum(m.y, -1000, 1000, car.yaw);
      broadcast(currentRoom, {
        t: 'cs', c: car.c, id, x: car.x, z: car.z, y: car.yaw,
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
      // погибший покидает своё место в машине (водитель или пассажир)
      if (target.dead) releaseSeat(currentRoom, roomName, target.id, null);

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

    // ---- НПС ----
    if (m.t === 'np') {                                   // снимок НПС: хост -> остальные
      if (hostOf(currentRoom) !== id || currentRoom.size < 2 || !Array.isArray(m.p)) return;
      const p = m.p.slice(0, 32).filter(e => Array.isArray(e) && e.length === 7 && e.every(Number.isFinite));
      if (p.length) broadcast(currentRoom, { t: 'np', p }, id);
      return;
    }
    if (m.t === 'nd' || m.t === 'ns' || m.t === 'nsh') {  // события НПС от хоста: смерть, реплика, выстрел
      if (hostOf(currentRoom) !== id || currentRoom.size < 2 || !allow(ws, 'nev', 40)) return;
      const i = Math.max(0, Math.min(31, Math.floor(Number(m.i) || 0)));
      if (m.t === 'nd') broadcast(currentRoom, { t: 'nd', i, kx: clampNum(m.kx, -1.5, 1.5), kz: clampNum(m.kz, -1.5, 1.5) }, id);
      else if (m.t === 'ns') broadcast(currentRoom, { t: 'ns', i, x: String(m.x || '').slice(0, 40) }, id);
      else broadcast(currentRoom, { t: 'nsh', i, tx: clampNum(m.tx, -120, 120), tz: clampNum(m.tz, -120, 120), h: m.h ? 1 : 0 }, id);
      return;
    }
    if (m.t === 'nh' || m.t === 'na') {                   // действия игрока над НПС: идут только хосту
      const host = hostOf(currentRoom);
      if (host === id || me.dead || !allow(ws, m.t, 60)) return;
      const i = Math.max(0, Math.min(31, Math.floor(Number(m.i) || 0)));
      if (m.t === 'nh') {
        sendTo(currentRoom, host, { t: 'nh', from: id, i, d: clampNum(m.d, 1, 9999, 1), dx: clampNum(m.dx, -1.5, 1.5), dz: clampNum(m.dz, -1.5, 1.5), k: m.k === 'p' ? 'p' : 'g' });
      } else {
        sendTo(currentRoom, host, { t: 'na', from: id, i, h: clampNum(m.h, 0, 999), u: m.u ? 1 : 0, n: m.n ? 1 : 0, pv: m.pv ? 1 : 0, x: String(m.x || '').slice(0, 30) });
      }
      return;
    }
    if (m.t === 'nhit') {                                 // урон игроку от НПС (применяет только хост)
      if (hostOf(currentRoom) !== id || !allow(ws, 'nhit', 12)) return;
      const target = currentRoom.get(String(m.target));
      if (!target || target.dead) return;
      const dmg = Math.max(1, Math.min(20, Math.round(Number(m.dmg) || 0)));
      target.hp = Math.max(0, target.hp - dmg);
      if (target.hp === 0) target.dead = true;
      if (target.dead) releaseSeat(currentRoom, roomName, target.id, null);
      broadcast(currentRoom, {
        t: 'hp', id: target.id, from: 'npc', hp: target.hp, dmg, dead: target.dead,
        dx: clampNum(m.dx, -1.5, 1.5), dz: clampNum(m.dz, -1.5, 1.5)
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
    releaseSeat(currentRoom, roomName, id, null);
    const wasHost = hostOf(currentRoom) === id;
    currentRoom.delete(id);
    broadcast(currentRoom, { t: 'leave', id });
    if (wasHost && currentRoom.size > 0) broadcast(currentRoom, { t: 'host', id: hostOf(currentRoom) });   // НПС берёт следующий игрок
    if (currentRoom.size === 0) { rooms.delete(roomName); roomCars.delete(roomName); }
  });
});

server.listen(PORT, () => {
  console.log(`Сервер запущен: http://localhost:${PORT}`);
});
