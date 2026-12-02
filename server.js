// BitCraft multiplayer server
// Run:  npm install && npm start      (listens on PORT, default 8080)
// Env:  PORT, MODE=creative (default survival), MAX_PLAYERS (default 16), DATA_FILE (default worlds.json)
const http = require('http');
const fs = require('fs');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const MODE = process.env.MODE === 'creative' ? 'c' : 's';
const MAX_PLAYERS = +process.env.MAX_PLAYERS || 16;
const FILE = process.env.DATA_FILE || 'worlds.json';
const W = 3200, D = 3200, H = 112;           // must match the game

// rooms[name] = { seed, t0, edits: { "x,y,z": blockId } }
let rooms = {};
try { rooms = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { /* first run */ }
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
const broadcast = (room, o, except) => {
  for (const c of live[room] || []) if (c !== except) send(c, o);
};
const cleanRoom = s => String(s || 'main').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24) || 'main';
const cleanName = s => String(s || 'Player').replace(/[^\w \-]/g, '').slice(0, 16) || 'Player';
const num = v => (typeof v === 'number' && isFinite(v)) ? v : 0;

wss.on('connection', ws => {
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.tokens = 500; ws.last = Date.now();       // simple flood protection (~200 msgs/s, bursts up to 500)

  ws.on('message', raw => {
    const now = Date.now();
    ws.tokens = Math.min(500, ws.tokens + (now - ws.last) * 0.2);
    ws.last = now;
    if (--ws.tokens < 0) return;

    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }

    if (m.t === 'join' && !ws.room) {
      const room = cleanRoom(m.room), name = cleanName(m.name);
      live[room] = live[room] || new Set();
      if (live[room].size >= MAX_PLAYERS) { send(ws, { t: 'error', msg: 'Room is full' }); ws.close(); return; }
      if (!rooms[room]) {
        rooms[room] = { seed: Math.floor(Math.random() * 3000), t0: Date.now(), edits: {} };
        dirty = true;
      }
      const R = rooms[room];
      ws.room = room; ws.id = nextId++; ws.name = name;
      ws.pos = { x: W / 2, y: 90, z: D / 2, yaw: 0 };
      const edits = Object.entries(R.edits).map(([k, v]) => { const [x, y, z] = k.split(',').map(Number); return [x, y, z, v]; });
      send(ws, {
        t: 'welcome', id: ws.id, room, seed: R.seed, mode: MODE,
        time: 120 + (Date.now() - R.t0) / 1000,
        edits,
        players: [...live[room]].map(c => ({ id: c.id, name: c.name, ...c.pos }))
      });
      live[room].add(ws);
      broadcast(room, { t: 'join', p: { id: ws.id, name, ...ws.pos } }, ws);
      console.log(`${name} joined room "${room}" (${live[room].size} online)`);
      return;
    }
    if (!ws.room) return;

    if (m.t === 'p') {                           // position update
      ws.pos = { x: num(m.x), y: num(m.y), z: num(m.z), yaw: num(m.yaw) };
      broadcast(ws.room, { t: 'p', id: ws.id, ...ws.pos }, ws);
    } else if (m.t === 'b') {                    // block edit
      const x = m.x, y = m.y, z = m.z, v = m.v;
      if (![x, y, z, v].every(Number.isInteger)) return;
      if (x < 0 || z < 0 || x >= W || z >= D || y < 1 || y >= H || v < 0 || v > 110) return;
      rooms[ws.room].edits[x + ',' + y + ',' + z] = v;
      dirty = true;
      broadcast(ws.room, { t: 'b', x, y, z, v }, ws);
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

// drop dead connections
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, () => console.log('BitCraft server listening on port ' + PORT));
