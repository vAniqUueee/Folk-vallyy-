// BitCraft multiplayer server
// Run:  npm install && npm start      (listens on PORT, default 8080)
//
// Environment variables
//   PORT            port to listen on (Render sets this for you)
//   MODE=creative   make the server a creative world (default: survival)
//   MAX_PLAYERS     players per room (default 16)
//   DATA_FILE       where worlds are saved (default worlds.json)
//   ADMIN_NAME      admin player name (default "vAniqUueee")
//   ADMIN_PASSWORD  REQUIRED to use the admin name. Without it nobody can join as the admin.
//   PVP             "off" to disable player-vs-player damage (default on)
//   PVP_REACH       max distance of a player hit in blocks (default 7)
//   PLUGIN_DIR      folder to search for *.plugin.js files (default: the working directory)
//   PLUGIN_WATCH=1  reload plugins automatically when a file changes (local development)
//
// PLAYER DATA: the server remembers each player's inventory, armor, position, coins, chests and furnaces per room and
// per name. A name is claimed by the browser token (and/or the optional password) that first used it, so nobody else can
// log in as you. Data is saved to DATA_FILE every few seconds and when the server shuts down.
//
// PLUGINS: every file named NAME.plugin.js found in the project (any sub-folder except node_modules/.git)
// is loaded on start-up. See plugins/README.md for the API.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const MODE = process.env.MODE === 'creative' ? 'c' : 's';
const MAX_PLAYERS = +process.env.MAX_PLAYERS || 16;
const FILE = process.env.DATA_FILE || 'worlds.json';
const ADMIN_NAME = process.env.ADMIN_NAME || 'vAniqUueee';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'test';
const PVP = String(process.env.PVP || 'on').toLowerCase() !== 'off';
const PVP_REACH = +process.env.PVP_REACH || 7;
const W = 64000, D = 64000, H = 112;          // must match the game
const MAX_DROPS = 500, DROP_TTL = 10 * 60 * 1000;

// rooms[name] = { seed, t0, edits, edits1 (second dimension), drops, nextUid, pb (portals blocked) }
// A player dying never touches this data - the world is only reset by the admin (or a plugin).
let rooms = {};
try { rooms = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { /* first run */ }
function fixRoom(R) { R.players = R.players || {}; R.edits = R.edits || {}; R.edits1 = R.edits1 || {}; R.drops = R.drops || {}; R.nextUid = R.nextUid || 1; R.pb = !!R.pb; return R; }
for (const k in rooms) fixRoom(rooms[k]);
let dirty = false;
setInterval(() => flush(), 5000);

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('BitCraft server is running. Players online: ' + wss.clients.size + '. Plugins: ' + plugins.map(p => p.name).join(', ') + '\n');
});
const wss = new WebSocketServer({ server, maxPayload: 256 * 1024 });   // saves are big; other messages are limited to 4 KB below
const live = {};                              // room -> Set of sockets
let nextId = 1;

const send = (ws, o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
const broadcast = (room, o, except) => { for (const c of live[room] || []) if (c !== except) send(c, o); };
const cleanRoom = s => String(s || 'main').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24) || 'main';
const cleanName = s => String(s || 'Player').replace(/[^\w \-]/g, '').slice(0, 16) || 'Player';
const cleanText = s => String(s || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200);
const num = v => (typeof v === 'number' && isFinite(v)) ? v : 0;
const safeEq = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };

function cleanItem(it) {                       // dropped items: keep only plain, small, well-formed data
  if (!it || !Number.isInteger(it.id) || it.id < 1 || it.id > 120) return null;
  const out = { id: it.id, n: Number.isInteger(it.n) ? Math.max(1, Math.min(64, it.n)) : 1 };
  if (Number.isInteger(it.rr) && it.rr >= 0 && it.rr < 1000) out.rr = it.rr;
  if (it.p && typeof it.p === 'object') {
    const p = {};
    for (const k of ['n', 'c']) if (typeof it.p[k] === 'string') p[k] = it.p[k].slice(0, 20);
    for (const k of ['s', 'd', 'l', 'm', 'a', 'w']) if (typeof it.p[k] === 'number' && isFinite(it.p[k])) p[k] = it.p[k];
    if (p.n) out.p = p;
  }
  return out;
}
const toArr = E => Object.entries(E).map(([k, v]) => { const [x, y, z] = k.split(',').map(Number); return [x, y, z, v]; });
// ---- per-player saved state (inventory, position, coins ...). Everything is re-built from whitelisted fields.
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
function cleanState(s) {
  if (!s || typeof s !== 'object') return null;
  const items = (a, n) => { const out = (Array.isArray(a) ? a.slice(0, n) : []).map(x => cleanItem(x)); while (out.length < n) out.push(null); return out; };
  const P = s.P && typeof s.P === 'object' ? s.P : {};
  const out = {
    inv: items(s.inv, 36), arm: items(s.arm, 4), off: cleanItem(s.off),
    cur: Number.isInteger(s.cur) && s.cur >= 0 && s.cur < 9 ? s.cur : 0,
    hp: typeof s.hp === 'number' && s.hp > 0 ? clamp(s.hp, 1, 20) : 20,
    fd: typeof s.fd === 'number' ? clamp(s.fd, 0, 20) : 20,
    coins: clamp(Math.floor(num(s.coins)), 0, 1e9),
    P: { x: clamp(num(P.x), 0, W - 1), y: clamp(num(P.y), 1, H - 1), z: clamp(num(P.z), 0, D - 1), yaw: num(P.yaw), pitch: clamp(num(P.pitch), -1.55, 1.55) },
    dim: s.dim === 1 ? 1 : 0, gm: !!s.gm, chest: {}, fur: {}, cnt: {}
  };
  let n = 0;
  for (const k of Object.keys(s.chest && typeof s.chest === 'object' ? s.chest : {})) { if (n++ >= 300) break; if (/^-?\d+,\d+,-?\d+$/.test(k)) out.chest[k] = items(s.chest[k], 9); }
  n = 0;
  for (const k of Object.keys(s.fur && typeof s.fur === 'object' ? s.fur : {})) { if (n++ >= 200) break; const f = s.fur[k]; if (/^-?\d+,\d+,-?\d+$/.test(k) && f && typeof f === 'object') out.fur[k] = { s: items(f.s, 3), burn: clamp(num(f.burn), 0, 1000), prog: clamp(num(f.prog), 0, 10) }; }
  n = 0;
  for (const k of Object.keys(s.cnt && typeof s.cnt === 'object' ? s.cnt : {})) { if (n++ >= 200) break; if (/^\d+$/.test(k) && Number.isInteger(s.cnt[k]) && s.cnt[k] >= 0 && s.cnt[k] < 1e6) out.cnt[k] = s.cnt[k]; }
  return JSON.stringify(out).length > 180000 ? null : out;
}
const sha = v => crypto.createHash('sha256').update(String(v)).digest('hex');
function flush() { if (!dirty) return; dirty = false; try { fs.writeFileSync(FILE, JSON.stringify(rooms)); } catch (e) { console.error('save failed:', e.message); } }
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { flush(); process.exit(0); });   // Render sends SIGTERM when it redeploys
function welcomeFor(ws, R, extra) {
  const players = [...(live[ws.room] || [])].filter(c => c !== ws).map(c => ({ id: c.id, name: c.name, ...c.pos }));
  const drops = Object.entries(R.drops).map(([uid, d]) => ({ uid: +uid, item: d.item, x: d.x, y: d.y, z: d.z, d: d.d || 0 }));
  return { t: 'welcome', id: ws.id, room: ws.room, seed: R.seed, mode: MODE, time: 120 + (Date.now() - R.t0) / 1000,
    edits: toArr(R.edits), edits1: toArr(R.edits1), drops, pb: R.pb, pvp: PVP, admin: !!ws.admin, save: ws.rec ? ws.rec.state : null, players, ...extra };
}
function setBlock(room, x, y, z, v, d) {        // used by the game protocol and by plugins
  const R = rooms[room];
  if (!R || ![x, y, z, v].every(Number.isInteger) || x < 0 || z < 0 || x >= W || z >= D || y < 0 || y >= H || v < 0 || v > 110) return false;
  (d === 1 ? R.edits1 : R.edits)[x + ',' + y + ',' + z] = v; dirty = true;
  return true;
}
function resetWorld(room) {
  const R = rooms[room]; if (!R) return;
  R.seed = Math.floor(Math.random() * 3000); R.t0 = Date.now(); R.edits = {}; R.edits1 = {}; R.drops = {}; R.nextUid = 1; dirty = true;
  for (const k in R.players) R.players[k].state = null;     // new world: inventories reset, name claims stay
  for (const c of live[room] || []) c.pos = { x: W / 2, y: 90, z: D / 2, yaw: 0, d: 0 };
  for (const c of live[room] || []) send(c, { ...welcomeFor(c, R), t: 'reset' });
}

// ===================================================== plugins
let plugins = [];
const builtinCmds = {};
function findPlugins(dir, out = [], depth = 0) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const e of ents) {
    if (['node_modules', '.git', 'plugin-data'].includes(e.name)) continue;
    const f = path.join(dir, e.name);
    if (e.isDirectory() && depth < 4) findPlugins(f, out, depth + 1);
    else if (e.isFile() && e.name.endsWith('.plugin.js')) out.push(f);
  }
  return out;
}
function playerOf(ws) {
  if (!ws.player) ws.player = {
    get id() { return ws.id; }, get name() { return ws.name; }, get room() { return ws.room; }, get admin() { return !!ws.admin; },
    get pos() { return { ...ws.pos }; },
    send: o => send(ws, o), tell: text => send(ws, { t: 'msg', text: String(text).slice(0, 300) }),
    kick: reason => { send(ws, { t: 'msg', text: 'You were kicked' + (reason ? ': ' + reason : '') }); ws.close(); }
  };
  return ws.player;
}
const allPlayers = room => [...wss.clients].filter(c => c.room && (!room || c.room === room)).map(playerOf);
function emit(ev, ...args) {                   // returns false if any handler cancels the event by returning false
  let ok = true;
  for (const pl of plugins) for (const fn of pl.handlers[ev] || []) {
    try { if (fn(...args) === false) ok = false; } catch (e) { console.error(`[plugin ${pl.name}] "${ev}" handler failed:`, e.message); }
  }
  return ok;
}
function makeApi(pl) {
  const dataFile = () => path.join(process.cwd(), 'plugin-data', pl.name.replace(/[^\w-]/g, '_') + '.json');
  let store = null;
  const loadStore = () => { if (store) return store; try { store = JSON.parse(fs.readFileSync(dataFile(), 'utf8')); } catch (e) { store = {}; } return store; };
  return {
    name: pl.name,
    on: (ev, fn) => { (pl.handlers[ev] = pl.handlers[ev] || []).push(fn); },
    command: (name, opts, fn) => { if (typeof opts === 'function') { fn = opts; opts = {}; } pl.cmds[String(name).toLowerCase()] = { fn, desc: opts.description || '', usage: opts.usage || '', admin: !!opts.admin }; },
    every: (seconds, fn) => { pl.timers.push(setInterval(() => { try { fn(); } catch (e) { console.error(`[plugin ${pl.name}] timer failed:`, e.message); } }, Math.max(0.2, seconds) * 1000)); },
    players: room => allPlayers(room),
    broadcast: (text, room) => { for (const p of allPlayers(room)) p.tell(text); },
    tell: (player, text) => player.tell(text),
    kick: (player, reason) => player.kick(reason),
    setBlock: (room, x, y, z, v, dim = 0) => { if (!setBlock(room, x, y, z, v, dim)) return false; broadcast(room, { t: 'b', x, y, z, v, d: dim === 1 ? 1 : 0 }); return true; },
    setPortalsBlocked: (room, v) => { if (!rooms[room]) return; rooms[room].pb = !!v; dirty = true; broadcast(room, { t: 'flags', pb: !!v }); },
    resetWorld: room => resetWorld(room),
    getSave: (room, name) => { const r = rooms[room] && rooms[room].players[String(name).toLowerCase()]; return r ? r.state : null; },
    setSave: (room, name, state) => { const r = rooms[room] && rooms[room].players[String(name).toLowerCase()]; const st = cleanState(state); if (!r || !st) return false; r.state = st; dirty = true; return true; },
    getRoom: room => { const R = rooms[room]; return R ? { seed: R.seed, portalsBlocked: R.pb, edits: Object.keys(R.edits).length + Object.keys(R.edits1).length, drops: Object.keys(R.drops).length, players: (live[room] || new Set()).size } : null; },
    storage: { get: (k, def) => (k in loadStore() ? store[k] : def), set: (k, v) => { loadStore()[k] = v; fs.mkdirSync(path.dirname(dataFile()), { recursive: true }); fs.writeFileSync(dataFile(), JSON.stringify(store)); } },
    log: (...a) => console.log(`[${pl.name}]`, ...a),
    env: process.env
  };
}
function unloadPlugins() {
  for (const pl of plugins) { try { pl.def.unload && pl.def.unload(); } catch (e) { /* ignore */ } pl.timers.forEach(t => clearInterval(t)); }
  plugins = [];
}
function loadPlugins() {
  unloadPlugins();
  const roots = [...new Set([process.env.PLUGIN_DIR || process.cwd(), __dirname].map(p => path.resolve(p)))];
  const files = [...new Set(roots.flatMap(r => findPlugins(r)))];
  for (const f of files) {
    try {
      delete require.cache[require.resolve(f)];
      const mod = require(f), def = typeof mod === 'function' ? { load: mod } : mod;
      const pl = { file: f, name: String(def.name || path.basename(f, '.plugin.js')), version: def.version || '', def, handlers: {}, cmds: {}, timers: [] };
      if (typeof def.load === 'function') def.load(makeApi(pl));
      plugins.push(pl);
      console.log(`plugin loaded: ${pl.name}${pl.version ? ' v' + pl.version : ''} (${path.relative(process.cwd(), f)})`);
    } catch (e) { console.error(`plugin FAILED to load (${path.relative(process.cwd(), f)}):`, e.message); }
  }
  if (!files.length) console.log('no *.plugin.js files found');
}
function runCommand(ws, text) {
  const player = playerOf(ws), parts = text.slice(1).trim().split(/\s+/), name = (parts.shift() || '').toLowerCase();
  if (!name) return;
  if (emit('command', player, name, parts) === false) return;
  if (builtinCmds[name]) return builtinCmds[name](player, parts);
  for (const pl of plugins) {
    const c = pl.cmds[name]; if (!c) continue;
    if (c.admin && !player.admin) return player.tell('That command is for admins only.');
    try { return c.fn({ player, args: parts, raw: text, room: ws.room, reply: t => player.tell(t) }); }
    catch (e) { console.error(`[plugin ${pl.name}] /${name} failed:`, e.message); return player.tell('That command failed.'); }
  }
  player.tell(`Unknown command /${name}. Try /help`);
}
builtinCmds.help = p => {
  const lines = ['/help  /who  ' + (p.admin ? '/plugins [list|reload]  ' : '/plugins  ')];
  for (const pl of plugins) for (const [n, c] of Object.entries(pl.cmds)) if (!c.admin || p.admin) lines.push(`/${n}${c.usage ? ' ' + c.usage : ''}${c.desc ? ' - ' + c.desc : ''}`);
  lines.forEach(l => p.tell(l));
};
builtinCmds.who = p => p.tell('Online: ' + allPlayers(p.room).map(x => x.name).join(', '));
builtinCmds.plugins = (p, a) => {
  if (a[0] === 'reload') { if (!p.admin) return p.tell('Admins only.'); loadPlugins(); return p.tell('Plugins reloaded: ' + (plugins.map(x => x.name).join(', ') || 'none')); }
  p.tell('Plugins: ' + (plugins.map(x => x.name + (x.version ? ' v' + x.version : '')).join(', ') || 'none'));
};
loadPlugins();
if (process.env.PLUGIN_WATCH === '1') {
  let t; try { fs.watch(path.resolve(process.env.PLUGIN_DIR || process.cwd()), { recursive: true }, (ev, f) => { if (f && String(f).endsWith('.plugin.js')) { clearTimeout(t); t = setTimeout(loadPlugins, 500); } }); } catch (e) { console.error('watch failed:', e.message); }
}
setInterval(() => emit('tick'), 1000);

// ===================================================== game protocol
wss.on('connection', ws => {
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.tokens = 500; ws.last = Date.now(); ws.lastHit = 0;       // flood protection (~200 msgs/s, bursts up to 500)

  ws.on('message', raw => {
    const now = Date.now();
    ws.tokens = Math.min(500, ws.tokens + (now - ws.last) * 0.2);
    ws.last = now;
    if (--ws.tokens < 0) return;

    let m;
    if (raw.length > 4096 && !(raw.length <= 256 * 1024 && String(raw).startsWith('{"t":"save"'))) return;   // only saves may be large
    try { m = JSON.parse(raw); } catch (e) { return; }

    if (m.t === 'join' && !ws.room) {
      const room = cleanRoom(m.room), name = cleanName(m.name);
      let admin = false;
      if (name.toLowerCase() === ADMIN_NAME.toLowerCase()) {      // the admin name is reserved and needs the password
        if (name === ADMIN_NAME && ADMIN_PASSWORD && typeof m.pw === 'string' && safeEq(m.pw, ADMIN_PASSWORD)) admin = true;
        else { send(ws, { t: 'error', msg: 'That name is reserved for the admin (wrong or missing password)' }); ws.close(); return; }
      }
      if (!rooms[room]) { rooms[room] = fixRoom({ seed: Math.floor(Math.random() * 3000), t0: Date.now() }); dirty = true; }
      // identity: a name is claimed by the browser token / password that first used it
      const key = name.toLowerCase(), hs = [m.tok, m.pw].filter(x => typeof x === 'string' && x.length >= 1 && x.length <= 200).map(sha);
      let rec = rooms[room].players[key];
      if (rec && !admin && !hs.some(h => rec.h.includes(h))) { send(ws, { t: 'error', msg: 'That name already belongs to another player. Use the same browser or the password you used before, or pick another name.' }); ws.close(); return; }
      if (!rec && hs.length) rec = rooms[room].players[key] = { name, h: [], state: null, t: Date.now() };
      if (rec) { for (const h of hs) if (!rec.h.includes(h)) rec.h.push(h); rec.h = rec.h.slice(-6); rec.name = name; dirty = true; }
      ws.rec = rec || null;                                          // guests (no token/password) are not saved
      live[room] = live[room] || new Set();
      for (const c of [...live[room]]) if (c.name && c.name.toLowerCase() === key) {   // same player logging in again: replace the old connection
        c.replaced = true; live[room].delete(c); broadcast(room, { t: 'leave', id: c.id }); send(c, { t: 'msg', text: 'You logged in from another place.' }); c.close();
      }
      if (live[room].size >= MAX_PLAYERS) { send(ws, { t: 'error', msg: 'Room is full' }); ws.close(); return; }
      ws.room = room; ws.id = nextId++; ws.name = name; ws.admin = admin;
      const st = ws.rec && ws.rec.state;
      ws.pos = st ? { x: st.P.x, y: st.P.y, z: st.P.z, yaw: st.P.yaw, d: st.dim } : { x: W / 2, y: 90, z: D / 2, yaw: 0, d: 0 };
      send(ws, welcomeFor(ws, rooms[room]));
      live[room].add(ws);
      broadcast(room, { t: 'join', p: { id: ws.id, name, ...ws.pos } }, ws);
      console.log(`${name}${admin ? ' (admin)' : ''} joined room "${room}" (${live[room].size} online)`);
      emit('join', playerOf(ws));
      return;
    }
    if (!ws.room) return;
    const R = rooms[ws.room], player = playerOf(ws);

    if (m.t === 'p') {                           // position update
      ws.pos = { x: num(m.x), y: num(m.y), z: num(m.z), yaw: num(m.yaw), d: m.d === 1 ? 1 : 0 };
      ws.posSeen = true;
      broadcast(ws.room, { t: 'p', id: ws.id, ...ws.pos }, ws);
    } else if (m.t === 'b') {                    // block edit (d = dimension)
      const x = m.x, y = m.y, z = m.z, v = m.v, d = m.d === 1 ? 1 : 0;
      if (![x, y, z, v].every(Number.isInteger) || x < 0 || z < 0 || x >= W || z >= D || y < 0 || y >= H || v < 0 || v > 110) return;
      if (emit('block', player, { x, y, z, v, d }) === false) {   // a plugin refused: put the old value back on that client
        const prev = (d ? R.edits1 : R.edits)[x + ',' + y + ',' + z];
        send(ws, prev !== undefined ? { t: 'b', x, y, z, v: prev, d } : { t: 'revert', x, y, z, d });
        return;
      }
      setBlock(ws.room, x, y, z, v, d);
      broadcast(ws.room, { t: 'b', x, y, z, v, d }, ws);
    } else if (m.t === 'save') {                   // the client's inventory/position/coins snapshot
      if (ws.replaced || !ws.rec) return;
      const st = cleanState(m.s);
      if (st) { ws.rec.state = st; ws.rec.t = Date.now(); dirty = true; }
    } else if (m.t === 'chat') {
      const text = cleanText(m.text);
      if (!text) return;
      if (text[0] === '/') return runCommand(ws, text);
      if (emit('chat', player, text) === false) return;
      broadcast(ws.room, { t: 'chat', from: ws.name, text });
    } else if (m.t === 'drop') {                 // a player dropped an item (or died)
      const item = cleanItem(m.item);
      if (!item) return;
      const d = { item, x: num(m.x), y: num(m.y), z: num(m.z), d: m.d === 1 ? 1 : 0, t: Date.now() };
      if (emit('drop', player, item, d) === false) { send(ws, { t: 'got', item }); return; }
      const keys = Object.keys(R.drops);
      if (keys.length >= MAX_DROPS) { const old = keys[0]; delete R.drops[old]; broadcast(ws.room, { t: 'rm', uid: +old }); }
      const uid = R.nextUid++;
      R.drops[uid] = d; dirty = true;
      broadcast(ws.room, { t: 'drop', uid, item, x: d.x, y: d.y, z: d.z, d: d.d });   // everyone, including the dropper
    } else if (m.t === 'pick') {                 // first player to claim a drop gets it
      const d = R.drops[m.uid];
      if (!d) return;
      if (emit('pick', player, d.item) === false) return;
      delete R.drops[m.uid]; dirty = true;
      send(ws, { t: 'got', item: d.item });
      broadcast(ws.room, { t: 'rm', uid: +m.uid });
    } else if (m.t === 'hit') {                  // player-vs-player damage, checked against the positions the server knows
      if (!PVP || now - ws.lastHit < 200) return;
      const target = [...(live[ws.room] || [])].find(c => c.id === m.id);
      if (!target || target === ws || (target.pos.d || 0) !== (ws.pos.d || 0)) return;
      if (Math.hypot(target.pos.x - ws.pos.x, target.pos.y - ws.pos.y, target.pos.z - ws.pos.z) > PVP_REACH + 2) return;
      const dmg = Math.max(1, Math.min(12, num(m.dmg) || 1));
      if (emit('hit', player, playerOf(target), dmg) === false) return;
      ws.lastHit = now;
      send(target, { t: 'hurt', dmg, from: ws.name });
    } else if (m.t === 'admin' && ws.admin) {    // admin-only commands from the in-game admin menu
      if (m.cmd === 'portals') {
        if (emit('admin', player, 'portals', !!m.v) === false) return;
        R.pb = !!m.v; dirty = true;
        broadcast(ws.room, { t: 'flags', pb: R.pb });
        console.log(`admin: portals ${R.pb ? 'blocked' : 'unblocked'} in "${ws.room}"`);
      } else if (m.cmd === 'newworld') {
        if (emit('admin', player, 'newworld', true) === false) return;
        resetWorld(ws.room);
        console.log(`admin: new world in "${ws.room}"`);
      }
    }
    // anything else (e.g. {t:'ping'}) is just keep-alive traffic
  });

  ws.on('close', () => {
    if (!ws.room || ws.replaced) return;
    if (ws.rec && ws.rec.state && ws.posSeen) { Object.assign(ws.rec.state.P, { x: clamp(ws.pos.x, 0, W - 1), y: clamp(ws.pos.y, 1, H - 1), z: clamp(ws.pos.z, 0, D - 1), yaw: ws.pos.yaw }); ws.rec.state.dim = ws.pos.d === 1 ? 1 : 0; dirty = true; }   // keep the latest position
    live[ws.room].delete(ws);
    broadcast(ws.room, { t: 'leave', id: ws.id });
    console.log(`${ws.name} left room "${ws.room}" (${live[ws.room].size} online)`);
    emit('leave', playerOf(ws));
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
