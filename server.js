const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');

const C = 16, N = 32, S = N, T = 30, W = C * N, DX = [0, 1, 0, -1], DY = [-1, 0, 1, 0];
// чверть карти в блоках 2x2 клітинки, відображається дзеркально в обидва боки
const MAPS = [
  ['...S....', '.B..B.G.', '....B.G.', 'S.S.W..B', '.BB.W.B.', '...GB...', 'G.B...S.', 'G.B..BB.'],
  ['..B.....', '.B..BBB.', '.B.G..B.', '..BB.G..', 'B....BB.', '.BB.B...', '..G.B.B.', 'B...B..G'],
  ['.S......', '.S.BB.S.', '....G.S.', 'BB.WW...', '...W..B.', '.G..S.B.', '.G.B..BB', '...B..G.'],
  ['....S...', '.GG..GG.', '.G.B..G.', '..BBS...', 'S..B.GG.', '.GG....B', '.B.BG...', '..G...B.']
];
const MNAMES = ['Арена', 'Цегляний лабіринт', 'Фортеця', 'Зарості'];
const SP = [[1, 1], [W - T - 1, 1], [1, W - T - 1], [W - T - 1, W - T - 1]];
const BSP = [0, 6, 9, 11, 11]; // швидкість кулі за рангом

// Уся ігрова логіка живе тут, на сервері: кожна кімната має свій екземпляр гри.
function createGame(mapIdx, slots) {
  let map, sb, hp, ts, bl, pu, puCd, gt = 0, state = 'play', winner = null, paused = false, dirty = [];
function init() {
  map = []; hp = new Float32Array(N * N);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const bx = x >> 1, by = y >> 1;
    map.push(MAPS[mapIdx][Math.min(by, 15 - by)][Math.min(bx, 15 - bx)]); hp[y * N + x] = 1;
  }
  sb = new Uint8Array(S * S); // цегла (1) і залізо (2) зберігаються чвертями блоку (8x8 px)
  for (let i = 0; i < map.length; i++) {
    const v = map[i] === 'B' ? 1 : map[i] === 'S' ? 2 : 0;
    if (!v) continue;
    const cx = i % N, cy = Math.floor(i / N);
    sb[i] = v;
    map[i] = '.';
  }
  ts = SP.map((p, i) => !slots[i] ? null : ({ id: i, x: p[0], y: p[1], dir: i % 2 ? 3 : 1, d: -1, cd: 0, alive: true, rank: 1, ar: 0, sh: 0, bo: 0, fr: 0, inv: 60, t: 0, blocked: false, bot: !slots[i].human, name: slots[i].name, f: false })).filter(Boolean);
  bl = []; pu = []; puCd = 909; gt = 0; winner = null; paused = false;
  spawnPu(150); spawnPu(150); // на старті 2 бонуси, до яких треба доїхати
}
init();

const hitsMap = (x, y) => {
  for (let cy = Math.floor(y / C); cy <= Math.floor((y + T - 1) / C); cy++)
    for (let cx = Math.floor(x / C); cx <= Math.floor((x + T - 1) / C); cx++)
      if ('BSW'.includes(map[cy * N + cx])) return true;
  return false;
};
const can = (t, x, y) => {
  if (x < 0 || y < 0 || x + T > W || y + T > W || hitsMap(x, y) || hitsSub(x, y)) return false;
  return !ts.some(o => o !== t && o.alive && Math.abs(o.x - x) < T && Math.abs(o.y - y) < T);
};
function move(t) {
  if (t.d < 0) return true;
  if (t.d % 2 !== t.dir % 2) { // вирівнювання по сітці при повороті
    const sx = t.d % 2 === 0 ? Math.round(t.x / 8) * 8 : t.x, sy = t.d % 2 === 1 ? Math.round(t.y / 8) * 8 : t.y;
    if (can(t, sx, sy)) { t.x = sx; t.y = sy; }
  }
  t.dir = t.d;
  const sp = t.bo > 0 ? 3 : 2, nx = t.x + DX[t.d] * sp, ny = t.y + DY[t.d] * sp;
  if (can(t, nx, ny)) { t.x = nx; t.y = ny; return true; }
  return false;
}
function shoot(t) {
  if (t.fr > 0 || t.cd > 0 || bl.filter(b => b.o === t).length >= t.rank) return;
  bl.push({ x: t.x + T / 2, y: t.y + T / 2, d: t.dir, o: t, s: BSP[t.rank], r: t.rank });
  t.cd = [0, 14, 10, 7, 5][t.rank];
}
function hit(t) {
  if (t.inv > 0) return;
  if (t.sh > 0) { t.sh = 0; return; }   // щит поглинає одне влучання
  if (t.rank === 4 && t.ar > 0) { t.ar--; return; } if (t.rank > 1) { t.rank--; return; } // кожне влучання знижує ранг
  t.alive = false;
}
const near = (t, list) => list.reduce((b, o) => !b || Math.abs(o.x - t.x) + Math.abs(o.y - t.y) < Math.abs(b.x - t.x) + Math.abs(b.y - t.y) ? o : b, null);
function ai(t) {
  if (--t.t <= 0 || t.blocked) {
    const r = Math.random(), foes = ts.filter(o => o !== t && o.alive);
    const tg = r < 0.7 ? near(t, foes) : (pu.length ? near(t, pu) : near(t, foes));
    if (tg && r < 0.85) {
      const dx = tg.x - t.x, dy = tg.y - t.y;
      let d = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 1 : 3) : (dy > 0 ? 2 : 0);
      if (Math.random() < 0.35) d = (d + (Math.random() < 0.5 ? 1 : 3)) % 4;
      t.d = d;
    } else t.d = Math.floor(Math.random() * 4);
    t.t = 20 + Math.floor(Math.random() * 50);
  }
  for (const o of ts) if (o !== t && o.alive) { // стріляє, коли ворог на лінії вогню
    const v = t.dir % 2 === 0;
    if ((v && Math.abs(o.x - t.x) < T && (t.dir === 0 ? o.y < t.y : o.y > t.y)) || (!v && Math.abs(o.y - t.y) < T && (t.dir === 1 ? o.x > t.x : o.x < t.x)))
      if (Math.random() < 0.25) shoot(t);
  }
  if (Math.random() < 0.015) shoot(t);
}
function spawnPu(d = 44) {
  for (let k = 0; k < 80; k++) {
    const bx = Math.floor(Math.random() * 16), by = Math.floor(Math.random() * 16), x = bx * 32 + 16, y = by * 32 + 16;
    const free = [0, 1].every(a => [0, 1].every(b => emptyCell(bx * 2 + b, by * 2 + a)));
    if (free && !pu.some(p => p.x === x && p.y === y) && !ts.some(t => t.alive && Math.abs(t.x + 15 - x) < d && Math.abs(t.y + 15 - y) < d)) {
      pu.push({ x, y, type: ['shield', 'star', 'speed', 'freeze'][Math.floor(Math.random() * 4)] }); return;
    }
  }
}
function pick(t) {
  pu = pu.filter(p => {
    if (Math.abs(t.x + 15 - p.x) > 22 || Math.abs(t.y + 15 - p.y) > 22) return true;
    if (p.type === 'shield') t.sh = 240;
    else if (p.type === 'star') { if (t.rank < 4) { t.rank++; if (t.rank === 4) t.ar = 1; } }
    else if (p.type === 'freeze') { for (const o of ts) if (o !== t && o.alive) o.fr = 106; }
    else t.bo = 300;
    return false;
  });
}
function hitsSub(x, y) {
  for (let sy = Math.floor(y / C); sy <= Math.floor((y + T - 1) / C); sy++)
    for (let sx = Math.floor(x / C); sx <= Math.floor((x + T - 1) / C); sx++)
      if (sb[sy * S + sx]) return true;
  return false;
}
function emptyCell(cx, cy) {
  return map[cy * N + cx] === '.' && !sb[cy * N + cx];
}
// Покриття блоку кулею: ранг 1 — 1 чверть; ранг 2 — 2 чверті (повздовж краю блоку лише 1);
// ранг 3–4 — на всю глибину блоку (повністю, якщо по центру, і напів, якщо біля краю); залізо лише ранг 4
function hitBlock(b, sx, sy, v) {
  if (v === 2 && b.r < 4) return;
  const vert = b.d % 2 === 0, lat = vert ? b.x : b.y, m = ((lat % 32) + 32) % 32;
  const mid = m >= 8 && m < 24, li = m >= 16 ? 1 : 0, both = mid, deep = false;
  const bx = sx >> 1, by = sy >> 1, row = vert ? sy & 1 : sx & 1;
  for (let a = 0; a < 2; a++) for (let l = 0; l < 2; l++) {
    if (!(both || l === li) || (!deep && a !== row)) continue;
    const k = (by * 2 + (vert ? a : l)) * S + bx * 2 + (vert ? l : a);
    if (sb[k] === v || (b.r === 4 && sb[k])) { sb[k] = 0; dirty.push(k); }
  }
}
function sub(b, s) {
  b.x += DX[b.d] * s; b.y += DY[b.d] * s;
  const cx = Math.floor(b.x / C), cy = Math.floor(b.y / C);
  if (b.x < 0 || b.y < 0 || cx >= N || cy >= N) return false;
  const sx = cx, sy = cy, v = sb[cy * S + cx];
  if (v) {
    hitBlock(b, sx, sy, v);
    
    return false;
  }
  for (const t of ts) if (t.alive && t !== b.o && b.x > t.x && b.x < t.x + T && b.y > t.y && b.y < t.y + T) { hit(t); return false; }
  return true;
}
function step() {
  for (const t of ts) {
    if (!t.alive) continue;
    for (const k of ['cd', 'inv', 'sh', 'bo', 'fr']) if (t[k] > 0) t[k]--;
    if (t.fr > 0) { /* заморожений: не рухається і не стріляє */ } else if (t.bot) { ai(t); t.blocked = !move(t); } else { move(t); if (t.f) shoot(t); }
    pick(t);
  }
  gt++;
  if (--puCd <= 0) { // 1 бонус раз на 30 с; після 1 хв гри — по 2 бонуси раз на 26 с
    const late = gt >= 1818; puCd = late ? 796 : 909;
    for (let k = 0; k < (late ? 2 : 1); k++) if (pu.length < 6) spawnPu();
  }
  for (const a of bl) for (const b of bl) if (a.o !== b.o && Math.abs(a.x - b.x) < 6 && Math.abs(a.y - b.y) < 6) a.dead = b.dead = true;
  bl = bl.filter(b => {
    if (b.dead) return false;
    const n = Math.ceil(b.s / 3);
    for (let k = 0; k < n; k++) if (!sub(b, b.s / n)) return false;
    return true;
  });
  const alive = ts.filter(t => t.alive);
  if (alive.length <= 1) { state = 'over'; winner = alive[0] || null; }
}

  init();
  const snap = () => ({
    t: 's', st: state, w: winner ? winner.id : -1,
    p: ts.map(t => [t.id, Math.round(t.x), Math.round(t.y), t.dir, t.alive ? 1 : 0, t.rank, t.ar, t.sh, t.bo, t.fr, t.inv]),
    b: bl.map(b => [Math.round(b.x), Math.round(b.y)]), u: pu.map(p => [p.x, p.y, p.type]), c: dirty.splice(0),
  });
  const full = () => ({ t: 'go', map: mapIdx, w: map.join(''), sb: Array.from(sb).join(''), n: Object.fromEntries(ts.map(t => [t.id, t.name])) });
  return { step, snap, full, ts, get state() { return state; } };
}

// ---------------- кімнати ----------------
const rooms = new Map();
const send = (c, o) => { if (c.ws.readyState === 1) c.ws.send(JSON.stringify(o)); };
const cast = (r, o) => r.clients.forEach(c => send(c, o));
function lobby(r) {
  const players = r.clients.map(p => ({ slot: p.slot, name: p.name, host: p === r.host }));
  r.clients.forEach(c => send(c, { t: 'lobby', code: r.code, you: c.slot, host: r.host === c, map: r.map, bots: r.bots, players }));
}
function startGame(r) {
  const slots = [0, 1, 2, 3].map(i => {
    const c = r.clients.find(p => p.slot === i);
    return c ? { human: true, name: c.name } : r.bots ? { human: false, name: 'Бот ' + (i + 1) } : null;
  });
  if (slots.filter(Boolean).length < 2) return send(r.host, { t: 'err', msg: 'Потрібно щонайменше 2 танки: увімкни ботів або дочекайся друга' });
  r.game = createGame(r.map, slots);
  cast(r, r.game.full());
  r.timer = setInterval(() => {
    r.game.step(); cast(r, r.game.snap());
    if (r.game.state === 'over') { clearInterval(r.timer); r.timer = null; }
  }, 33);
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
  } else if (url === '/healthz') { res.writeHead(200); res.end('ok'); }
  else { res.writeHead(404); res.end('Not found'); }
});

new WebSocketServer({ server, maxPayload: 1024 }).on('connection', ws => {
  let r = null, me = null;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'join' && !r) {
      const code = String(m.room || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || 'MAIN';
      const room = rooms.get(code) || { code, clients: [], host: null, map: 0, bots: true, game: null, timer: null };
      const slot = [0, 1, 2, 3].find(i => !room.clients.some(c => c.slot === i));
      const fail = msg => { ws.send(JSON.stringify({ t: 'err', msg })); ws.close(); };
      if (room.game) return fail('У цій кімнаті гра вже йде. Спробуй пізніше або інший код');
      if (slot === undefined) return fail('Кімната заповнена (макс. 4 гравці)');
      r = room; rooms.set(code, r);
      me = { ws, slot, name: String(m.name || 'Гравець').slice(0, 12) };
      r.clients.push(me); if (!r.host) r.host = me;
      return lobby(r);
    }
    if (!r || !me) return;
    if (m.t === 'in') {
      const tk = r.game && r.game.ts.find(x => x.id === me.slot);
      if (tk && !tk.bot) { tk.d = Number.isInteger(m.d) && m.d >= -1 && m.d <= 3 ? m.d : -1; tk.f = !!m.f; }
    } else if (r.host === me) {
      if (r.game) { if (m.t === 'again' && r.game.state === 'over') { r.game = null; lobby(r); } return; }
      if (m.t === 'map' && Number.isInteger(m.i) && m.i >= 0 && m.i < MAPS.length) { r.map = m.i; lobby(r); }
      else if (m.t === 'bots') { r.bots = !!m.v; lobby(r); }
      else if (m.t === 'start') startGame(r);
    }
  });
  ws.on('close', () => {
    if (!r || !me) return;
    r.clients = r.clients.filter(c => c !== me);
    const tk = r.game && r.game.ts.find(x => x.id === me.slot);
    if (tk) tk.bot = true; // танк того, хто вийшов, переходить під керування бота
    if (!r.clients.length) { clearInterval(r.timer); rooms.delete(r.code); return; }
    if (r.host === me) r.host = r.clients[0];
    if (!r.game) lobby(r);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Танчики онлайн: http://localhost:' + PORT));
