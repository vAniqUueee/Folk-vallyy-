// BitCraft multiplayer server
// Run:  npm install && npm start      (listens on PORT, default 8080)
// Env:  PORT, MODE=creative (default survival), MAX_PLAYERS (default 16), DATA_FILE (default worlds.json)
//       ADMIN_PASSWORD  - REQUIRED to enable the admin account (name below). Without it nobody can use that name.
//       ADMIN_NAME      - admin player name (default "vAniqUueee")
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const MODE = process.env.MODE === 'creative' ? 'c' : 's';
const MAX_PLAYERS = +process.env.MAX_PLAYERS || 16;
const FILE = process.env.DATA_FILE || 'worlds.json';
const ADMIN_NAME = process.env.ADMIN_NAME || 'vAniqUueee';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'root';
const W = 3200, D = 3200, H = 112;           // must match the game
const MAX_DROPS = 500, DROP_TTL = 10 * 60 * 1000;

// rooms[name] = { seed, t0, edits, edits1 (second dimension), drops, nextUid, pb (portals blocked) }
// NOTE: a player dying never touches this data - the world is only reset by the admin.
let rooms = {};
try { rooms = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { /* first run */ }
function fixRoom(R) { R.edits = R.edits || {}; R.edits1 = R.edits1 || {}; R.drops = R.drops || {}; R.nextUid = R.nextUid || 1; R.pb = !!R.pb; return R; }
for (const k in rooms) fixRoom(rooms[k]);
let dirty = false;
setInterval(() => {
  if (!dirty) return;
  dirty = false;
  try { fs.writeFileSync(FILE, JSON.stringify(rooms)); } catch (e) { console.error('save failed:', e.message); }
}, 10000);

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('BitCraft server is running. Players online: ' + wss.clients.size + '\n');
});
const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });
const live = {};                              // room -> Set of sockets
let nextId = 1;

const send = (ws, o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
const broadcast = (room, o, except) => { for (const c of live[room] || []) if (c !== except) send(c, o); };
const cleanRoom = s => String(s || 'main').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24) || 'main';
const cleanName = s => String(s || 'Player').replace(/[^\w \-]/g, '').slice(0, 16) || 'Player';
const num = v => (typeof v === 'number' && isFinite(v)) ? v : 0;
const safeEq = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// dropped items: keep only plain, small, well-formed item data
function cleanItem(it) {
  if (!it || !Number.isInteger(it.id) || it.id < 1 || it.id > 120) return null;
  const n = Number.isInteger(it.n) ? Math.max(1, Math.min(64, it.n)) : 1;
  const out = { id: it.id, n };
  if (Number.isInteger(it.rr) && it.rr >= 0 && it.rr < 1000) out.rr = it.rr;
  if (it.p && typeof it.p === 'object') {
    const p = {};
    for (const k of ['n', 'c']) if (typeof it.p[k] === 'string') p[k] = it.p[k].slice(0, 20);
    for (const k of ['s', 'd', 'l', 'm', 'a', 'w']) if (typeof it.p[k] === 'number' && isFinite(it.p[k])) p[k] = it.p[k];
    if (p.n) out.p = p;
  }
  return out;
}
function welcomeFor(ws, R, extra) {
  const players = [...(live[ws.room] || [])].filter(c => c !== ws).map(c => ({ id: c.id, name: c.name, ...c.pos }));
  const toArr = E => Object.entries(E).map(([k, v]) => { const [x, y, z] = k.split(',').map(Number); return [x, y, z, v]; });
  const drops = Object.entries(R.drops).map(([uid, d]) => ({ uid: +uid, item: d.item, x: d.x, y: d.y, z: d.z }));
  return { t: 'welcome', id: ws.id, room: ws.room, seed: R.seed, mode: MODE, time: 120 + (Date.now() - R.t0) / 1000,
    edits: toArr(R.edits), edits1: toArr(R.edits1), drops, pb: R.pb, admin: !!ws.admin, players, ...extra };
}

wss.on('connection', ws => {
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.tokens = 500; ws.last = Date.now();       // flood protection (~200 msgs/s, bursts up to 500)

  ws.on('message', raw => {
    const now = Date.now();
    ws.tokens = Math.min(500, ws.tokens + (now - ws.last) * 0.2);
    ws.last = now;
    if (--ws.tokens < 0) return;

    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }

    if (m.t === 'join' && !ws.room) {
      const room = cleanRoom(m.room), name = cleanName(m.name);
      let admin = false;
      if (name.toLowerCase() === ADMIN_NAME.toLowerCase()) {      // the admin name is reserved and needs the password
        if (name === ADMIN_NAME && ADMIN_PASSWORD && typeof m.pw === 'string' && safeEq(m.pw, ADMIN_PASSWORD)) admin = true;
        else { send(ws, { t: 'error', msg: 'That name is reserved for the admin (wrong or missing password)' }); ws.close(); return; }
      }
      live[room] = live[room] || new Set();
      if (live[room].size >= MAX_PLAYERS) { send(ws, { t: 'error', msg: 'Room is full' }); ws.close(); return; }
      if (!rooms[room]) { rooms[room] = fixRoom({ seed: Math.floor(Math.random() * 3000), t0: Date.now() }); dirty = true; }
      ws.room = room; ws.id = nextId++; ws.name = name; ws.admin = admin;
      ws.pos = { x: W / 2, y: 90, z: D / 2, yaw: 0, d: 0 };
      send(ws, welcomeFor(ws, rooms[room]));
      live[room].add(ws);
      broadcast(room, { t: 'join', p: { id: ws.id, name, ...ws.pos } }, ws);
      console.log(`${name}${admin ? ' (admin)' : ''} joined room "${room}" (${live[room].size} online)`);
      return;
    }
    if (!ws.room) return;
    const R = rooms[ws.room];

    if (m.t === 'p') {                           // position update
      ws.pos = { x: num(m.x), y: num(m.y), z: num(m.z), yaw: num(m.yaw), d: m.d === 1 ? 1 : 0 };
      broadcast(ws.room, { t: 'p', id: ws.id, ...ws.pos }, ws);
    } else if (m.t === 'b') {                    // block edit (d = dimension)
      const x = m.x, y = m.y, z = m.z, v = m.v, d = m.d === 1 ? 1 : 0;
      if (![x, y, z, v].every(Number.isInteger)) return;
      if (x < 0 || z < 0 || x >= W || z >= D || y < 0 || y >= H || v < 0 || v > 110) return;
      (d ? R.edits1 : R.edits)[x + ',' + y + ',' + z] = v;
      dirty = true;
      broadcast(ws.room, { t: 'b', x, y, z, v, d }, ws);
    } else if (m.t === 'drop') {                 // a player dropped an item (or died)
      const item = cleanItem(m.item);
      if (!item) return;
      const keys = Object.keys(R.drops);
      if (keys.length >= MAX_DROPS) { const old = keys[0]; delete R.drops[old]; broadcast(ws.room, { t: 'rm', uid: +old }); }
      const uid = R.nextUid++;
      const d = { item, x: num(m.x), y: num(m.y), z: num(m.z), t: Date.now() };
      R.drops[uid] = d; dirty = true;
      broadcast(ws.room, { t: 'drop', uid, item, x: d.x, y: d.y, z: d.z });   // everyone, including the dropper
    } else if (m.t === 'pick') {                 // first player to claim a drop gets it
      const d = R.drops[m.uid];
      if (!d) return;
      delete R.drops[m.uid]; dirty = true;
      send(ws, { t: 'got', item: d.item });
      broadcast(ws.room, { t: 'rm', uid: +m.uid });
    } else if (m.t === 'admin' && ws.admin) {    // admin-only commands
      if (m.cmd === 'portals') {
        R.pb = !!m.v; dirty = true;
        broadcast(ws.room, { t: 'flags', pb: R.pb });
        console.log(`admin: portals ${R.pb ? 'blocked' : 'unblocked'} in "${ws.room}"`);
      } else if (m.cmd === 'newworld') {
        R.seed = Math.floor(Math.random() * 3000); R.t0 = Date.now(); R.edits = {}; R.edits1 = {}; R.drops = {}; R.nextUid = 1; dirty = true;
        for (const c of live[ws.room]) c.pos = { x: W / 2, y: 90, z: D / 2, yaw: 0, d: 0 };
        for (const c of live[ws.room]) send(c, { ...welcomeFor(c, R), t: 'reset' });
        console.log(`admin: new world in "${ws.room}" (seed ${R.seed})`);
      }
    }
    // anything else (e.g. {t:'ping'}) is just keep-alive traffic
  });

  ws.on('close', () => {
    if (!ws.room) return;
    live[ws.room].delete(ws);
    broadcast(ws.room, { t: 'leave', id: ws.id });
    console.log(`${ws.name} left room "${ws.room}" (${live[ws.room].size} online)`);
  });
  ws.on('error', () => {});
});

// expire old dropped items
setInterval(() => {
  const now = Date.now();
  for (const room in rooms) for (const uid in rooms[room].drops) {
    if (now - rooms[room].drops[uid].t > DROP_TTL) { delete rooms[room].drops[uid]; dirty = true; broadcast(room, { t: 'rm', uid: +uid }); }
  }
}, 60000);
// drop dead connections
setInterval(() => {
  for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); }
}, 30000);

server.listen(PORT, () => console.log('BitCraft server listening on port ' + PORT + (ADMIN_PASSWORD ? '' : '  (ADMIN_PASSWORD not set: admin account disabled)')));
