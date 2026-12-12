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

// ---- ТРАФИК (v24) ----
// Машины-«пулы» tr0..tr{N-1}. Едут сами (их симулирует хост комнаты, см. index.html, раздел 19).
// В сидениях сидят NPC — в seats это строка 'npc'. Игрок может угнать машину ('jack'):
// NPC выбрасываются, машина становится обычной (traffic=false) и управляется игроком.
// Заброшенную угнанную машину хост возвращает в трафик ('tcar' → 'recycle').
// TRAFFIC_COUNT должен совпадать с TR_COUNT в index.html.
const TRAFFIC_COUNT = 12;
const JACK_MAX_SPEED = 10;       // клиент не даёт угнать быстрее 8.5; запас на задержку снимков хоста
const JACK_ENTER_DIST = 9;       // машина трафика тормозит в паре метров от человека, позиция от хоста чуть запаздывает      // м/с: на большей скорости угнать нельзя
function trafficSeats(idx) {
  const s = ['npc', null, null, null];
  if (idx % 3 === 0) s[1] = 'npc';   // у каждой третьей машины есть пассажир
  if (idx % 4 === 1) s[2] = 'npc';   // у некоторых — ещё и на заднем сиденье
  return s;
}

const roomCars = new Map(); // имя комнаты -> Map(id машины -> состояние)
function getCars(name) {
  if (!roomCars.has(name)) {
    const m = new Map();
    for (const d of CAR_DEFS) {
      m.set(d.c, { c: d.c, type: d.type, pool: false, traffic: false, hp: 100, ex: 0, v: 0, x: d.x, z: d.z, yaw: d.yaw, seats: new Array(d.seats).fill(null) });
    }
    for (let i = 0; i < TRAFFIC_COUNT; i++) {
      m.set('tr' + i, { c: 'tr' + i, type: 'sedan', pool: true, traffic: true, hp: 100, ex: 0, idx: i, v: 0, x: 0, z: 0, yaw: 0, seats: trafficSeats(i) });
    }
    roomCars.set(name, m);
  }
  return roomCars.get(name);
}
function carsSnapshot(name) {
  return [...getCars(name).values()].map(refreshCar).map(car => ({
    c: car.c, type: car.type, x: car.x, z: car.z, yaw: car.yaw, seats: car.seats.slice(),
    tr: car.traffic ? 1 : 0, v: car.v || 0,
    hp: car.hp == null ? 100 : car.hp, ex: isWreck(car) ? 1 : 0
  }));
}
// взорванная машина: остов, пока её не вернут в трафик (пул) / 90 с (личные)
function isWreck(car) { return !!car.ex && (car.pool || Date.now() - car.ex < 90000); }
// v25.1: личная машина через 90 с после взрыва чинится на клиентах — сервер тоже должен забыть hp=0,
// иначе любое следующее 'vhp' (min(0, …) = 0) мгновенно взрывало отремонтированную машину у всех
function refreshCar(car) {
  if (car.ex && !car.pool && Date.now() - car.ex >= 90000) { car.ex = 0; car.hp = 100; }
  return car;
}
function cleanSeats(room, car) {
  for (let i = 0; i < car.seats.length; i++) {
    if (car.seats[i] && car.seats[i] !== 'npc' && !room.has(car.seats[i])) car.seats[i] = null;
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
const roomHost = new Map(); // комната -> id игрока, который симулирует NPC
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
      { const hid = roomHost.get(roomName); if (!hid || !room.has(hid)) roomHost.set(roomName, id); }

      for (const car of getCars(roomName).values()) cleanSeats(room, car);

      ws.send(JSON.stringify({
        t: 'welcome',
        id,
        name,
        hp: playerState.hp,
        spawn: sp,
        cars: carsSnapshot(roomName),
        host: roomHost.get(roomName),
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

    // ---- NPC: хост комнаты симулирует, сервер только ретранслирует ----
    if (m.t === 'npcs' || m.t === 'nev') {
      if (roomHost.get(roomName) !== id) return;
      const out = { t: m.t };
      if (m.t === 'npcs') {
        if (!Array.isArray(m.d) || m.d.length > 24) return;
        out.d = m.d;
      } else {
        out.e = String(m.e || '').slice(0, 8);
        out.i = clampNum(m.i, 0, 63, 0) | 0;
        out.x = String(m.x || '').slice(0, 40);
        out.p = Array.isArray(m.p) ? m.p.slice(0, 8).map(v => clampNum(v, -400, 400, 0)) : [];
      }
      broadcast(currentRoom, out, id);
      return;
    }

    // удар / действие игрока по NPC -> только хосту
    if (m.t === 'nhit' || m.t === 'nact') {
      if (me.dead) return;
      const hid = roomHost.get(roomName);
      if (!hid || hid === id) return;
      const hc = currentRoom.get(hid);
      if (!hc || hc.ws.readyState !== 1) return;
      const out = { t: m.t, from: id, i: clampNum(m.i, 0, 63, 0) | 0 };
      if (m.t === 'nhit') {
        out.dmg = clampNum(m.dmg, 1, 9999, 1);
        out.dx = clampNum(m.dx, -50, 50, 0);
        out.dz = clampNum(m.dz, -50, 50, 0);
        out.pn = m.pn ? 1 : 0;
      } else {
        out.a = String(m.a || '').slice(0, 6);
        out.v = m.v ? 1 : 0;
      }
      hc.ws.send(JSON.stringify(out));
      return;
    }

    // результат ограбления от хоста -> игроку
    if (m.t === 'nres') {
      if (roomHost.get(roomName) !== id) return;
      const tc = currentRoom.get(String(m.to));
      if (tc && tc.ws.readyState === 1) {
        tc.ws.send(JSON.stringify({ t: 'nres', amt: clampNum(m.amt, 0, 5000, 0) | 0 }));
      }
      return;
    }

    // урон игроку от NPC (только от хоста)
    if (m.t === 'phit') {
      if (roomHost.get(roomName) !== id) return;
      const target = currentRoom.get(String(m.target));
      if (!target || target.dead) return;
      const dmg = Math.max(1, Math.min(30, Math.round(Number(m.dmg) || 0)));
      target.hp = Math.max(0, target.hp - dmg);
      if (target.hp === 0) target.dead = true;
      if (target.dead) releaseSeat(currentRoom, roomName, target.id, null);
      broadcast(currentRoom, {
        t: 'hp', id: target.id, from: 'npc', hp: target.hp, dmg, dead: target.dead,
        dx: clampNum(m.dx, -50, 50, 0), dz: clampNum(m.dz, -50, 50, 0)
      });
      return;
    }

    // ---- ТРАФИК: хост шлёт позиции машин, сервер запоминает их (для проверки угона) и ретранслирует ----
    if (m.t === 'trf') {
      if (roomHost.get(roomName) !== id) return;
      if (!Array.isArray(m.d) || m.d.length > 24) return;
      const cars = getCars(roomName), out = [];
      for (const e of m.d) {
        if (!Array.isArray(e)) continue;
        const car = cars.get('tr' + (e[0] | 0));
        if (!car || !car.traffic || car.seats[0] !== 'npc') continue;
        car.x = clampNum(e[1], -120, 120, car.x);
        car.z = clampNum(e[2], -120, 120, car.z);
        car.yaw = clampNum(e[3], -1000, 1000, car.yaw);
        car.v = clampNum(e[4], -40, 40, 0);
        out.push([e[0] | 0, car.x, car.z, car.yaw, car.v, clampNum(e[5], -1, 1, 0), clampNum(e[6], 0, 15, 0) | 0]);
      }
      broadcast(currentRoom, { t: 'trf', d: out, sg: clampNum(m.sg, 0, 1e7, 0) }, id);
      return;
    }

    // v25: здоровье и взрыв машин. Любой игрок сообщает о своих повреждениях, сервер хранит минимум hp и ретранслирует
    if (m.t === 'vhp') {
      const car = getCars(roomName).get(String(m.c));
      if (!car) return;
      refreshCar(car);
      car.hp = Math.min(car.hp == null ? 100 : car.hp, clampNum(m.hp, 0, 100, 100));
      broadcast(currentRoom, { t: 'vhp', c: car.c, hp: car.hp }, id);
      return;
    }
    if (m.t === 'vexp') {
      const car = getCars(roomName).get(String(m.c));
      if (!car) return;
      refreshCar(car);
      if (isWreck(car)) return;
      car.hp = 0; car.ex = Date.now();
      if (car.traffic) { car.traffic = false; car.seats = car.seats.map(x => (x === 'npc' ? null : x)); }   // водители вылетели
      broadcast(currentRoom, { t: 'vexp', c: car.c }, id);
      return;
    }

    // NPC вытащил игрока из машины (только от хоста): освобождаем место, все получат обычный 'exit'
    if (m.t === 'npckick') {
      if (roomHost.get(roomName) !== id) return;
      const tid = String(m.target);
      if (!currentRoom.has(tid)) return;
      releaseSeat(currentRoom, roomName, tid, null);
      return;
    }

    // хост возвращает брошенную угнанную машину обратно в трафик (в новом месте, вне видимости)
    if (m.t === 'tcar') {
      if (roomHost.get(roomName) !== id) return;
      if (m.a === 'abandon') {   // водители бросили разбитую/горящую машину
        const car = getCars(roomName).get(String(m.c));
        if (!car || !car.pool || !car.traffic) return;
        car.traffic = false;
        car.seats = car.seats.map(x => (x === 'npc' ? null : x));
        car.v = 0;
        broadcast(currentRoom, { t: 'car', a: 'abandon', c: car.c }, id);
        return;
      }
      if (m.a !== 'recycle') return;
      const car = getCars(roomName).get(String(m.c));
      if (!car || !car.pool || car.traffic) return;
      cleanSeats(currentRoom, car);
      if (car.seats.some(s => s !== null)) return;
      car.traffic = true;
      car.hp = 100; car.ex = 0;
      car.seats = trafficSeats(car.idx);
      car.x = clampNum(m.x, -120, 120, car.x);
      car.z = clampNum(m.z, -120, 120, car.z);
      car.yaw = clampNum(m.yaw, -1000, 1000, car.yaw);
      car.v = 0;
      broadcast(currentRoom, { t: 'car', a: 'recycle', c: car.c, x: car.x, z: car.z, yaw: car.yaw, seats: car.seats.slice() });
      return;
    }

    if (m.t === 'car') {
      const cars = getCars(roomName);
      if (m.a === 'jack') {
        // угон: сесть за руль едущей машины с NPC-водителем
        if (me.dead) { ws.send(JSON.stringify({ t: 'car', a: 'deny' })); return; }
        if (findSeatOf(cars, id)) { ws.send(JSON.stringify({ t: 'car', a: 'deny' })); return; }
        const car = cars.get(String(m.c));
        if (!car || !car.traffic || car.seats[0] !== 'npc') { ws.send(JSON.stringify({ t: 'car', a: 'deny' })); return; }
        if (Math.hypot(me.x - car.x, me.z - car.z) > JACK_ENTER_DIST) { ws.send(JSON.stringify({ t: 'car', a: 'deny' })); return; }
        if (Math.abs(car.v) > JACK_MAX_SPEED) { ws.send(JSON.stringify({ t: 'car', a: 'deny', r: 'fast' })); return; }
        const ej = [];
        for (let i = 0; i < car.seats.length; i++) if (car.seats[i] === 'npc') { car.seats[i] = null; ej.push(i); }
        car.traffic = false;
        car.seats[0] = id;
        broadcast(currentRoom, { t: 'car', a: 'jack', c: car.c, s: 0, id, x: car.x, z: car.z, yaw: car.yaw, v: car.v, ej });
        return;
      }
      if (m.a === 'enter') {
        if (me.dead) return;
        if (findSeatOf(cars, id)) return;
        const car = cars.get(String(m.c));
        if (!car || car.traffic || isWreck(car)) { ws.send(JSON.stringify({ t: 'car', a: 'deny' })); return; }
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
      if (!car) return;
      const driven = car.seats[0] === id;
      // v25.7: пустую машину (без водителя) можно толкнуть — позу присылает тот, кто в неё врезался.
      // Сервер хранит эту позу (нужна для проверки посадки) и ограничивает скачок за одно сообщение.
      if (!driven) {
        refreshCar(car);
        if (car.traffic || car.seats[0] !== null || isWreck(car)) return;
        if (Math.hypot(clampNum(m.x, -108, 108, car.x) - car.x, clampNum(m.z, -108, 108, car.z) - car.z) > 12) return;
      }
      car.x = clampNum(m.x, -108, 108, car.x);
      car.z = clampNum(m.z, -108, 108, car.z);
      car.yaw = clampNum(m.y, -1000, 1000, car.yaw);
      broadcast(currentRoom, {
        t: 'cs', c: car.c, id, x: car.x, z: car.z, y: car.yaw,
        v: clampNum(m.v, -40, 40), st: clampNum(m.st, -1, 1), p: driven ? 0 : 1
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
    currentRoom.delete(id);
    broadcast(currentRoom, { t: 'leave', id });
    if (roomHost.get(roomName) === id) {
      const next = currentRoom.keys().next().value;
      if (next) { roomHost.set(roomName, next); broadcast(currentRoom, { t: 'host', id: next }); }
      else roomHost.delete(roomName);
    }
    if (currentRoom.size === 0) { rooms.delete(roomName); roomCars.delete(roomName); roomHost.delete(roomName); }
  });
});

server.listen(PORT, () => {
  console.log(`Сервер запущен: http://localhost:${PORT}`);
});
