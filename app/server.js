// Local server for the QuantumChess app.
//
// Serves the browser UI from ./public and runs the engine binary as a child
// process, speaking UCI over its stdin/stdout.  One engine process is shared;
// requests are queued so only one search runs at a time.
//
//   node server.js            (then open http://localhost:8777)
//
// Environment:
//   PORT          port to listen on (default 8777)
//   ENGINE_PATH   engine binary  (default ../engine/build/chess_engine)
//   SYZYGY_PATH   tablebase dir  (default ../syzygy if it exists)
//   ENGINE_HASH_MB  hash size in MB (default 256)

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT || 8777);
const PUBLIC = path.join(__dirname, 'public');
const ENGINE_PATH = path.resolve(process.env.ENGINE_PATH || path.join(__dirname, '..', 'engine', 'build', 'chess_engine'));
const DEFAULT_TB = path.join(__dirname, '..', 'syzygy');
const SYZYGY_PATH = process.env.SYZYGY_PATH || (fs.existsSync(DEFAULT_TB) ? DEFAULT_TB : '');
const HASH_MB = process.env.ENGINE_HASH_MB || '256';

// ---------------------------------------------------------------------------
// UCI engine wrapper
// ---------------------------------------------------------------------------

class Engine {
  constructor() {
    this.name = 'engine';
    this.queue = Promise.resolve();
    this.waiter = null;      // { lines, until, resolve, reject, timer }
    this.proc = null;
    this.ready = this.enqueue(() => this.boot());
  }

  spawn() {
    if (!fs.existsSync(ENGINE_PATH)) throw new Error(`Engine binary not found at ${ENGINE_PATH}`);
    const proc = spawn(ENGINE_PATH, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    let buf = '';
    proc.stdout.on('data', chunk => {
      buf += chunk.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        this.onLine(line);
      }
    });
    proc.stderr.on('data', d => process.stderr.write(`[engine] ${d}`));
    proc.on('exit', (code, sig) => {
      console.error(`[engine] exited (code=${code} signal=${sig})`);
      if (this.proc === proc) this.proc = null;
      if (this.waiter) {
        const w = this.waiter; this.waiter = null;
        clearTimeout(w.timer);
        w.reject(new Error(`Engine exited (code=${code} signal=${sig})`));
      }
    });
    proc.on('error', err => console.error('[engine] spawn error:', err.message));
  }

  onLine(line) {
    const w = this.waiter;
    if (!w) return;
    w.lines.push(line);
    if (w.until(line)) {
      this.waiter = null;
      clearTimeout(w.timer);
      w.resolve(w.lines);
    }
  }

  send(cmd) {
    if (!this.proc) throw new Error('Engine is not running');
    this.proc.stdin.write(cmd + '\n');
  }

  // Send commands and collect output lines until `until(line)` is true.
  run(cmds, until, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        try { this.proc && this.proc.kill('SIGKILL'); } catch {}
        reject(new Error('Engine did not answer in time'));
      }, timeoutMs);
      this.waiter = { lines: [], until, resolve, reject, timer };
      try { for (const c of cmds) this.send(c); }
      catch (e) { clearTimeout(timer); this.waiter = null; reject(e); }
    });
  }

  async boot() {
    this.spawn();
    const lines = await this.run(['uci'], l => l === 'uciok', 10000);
    const id = lines.find(l => l.startsWith('id name '));
    if (id) this.name = id.slice(8).trim();
    this.send(`setoption name Hash value ${HASH_MB}`);
    if (SYZYGY_PATH) this.send(`setoption name SyzygyPath value ${SYZYGY_PATH}`);
    await this.run(['isready'], l => l === 'readyok', 30000);
    this.send('ucinewgame');
  }

  // Run fn with exclusive use of the engine; restart the engine if it died.
  enqueue(fn) {
    const next = this.queue.then(async () => {
      if (!this.proc && this.ready) await this.boot();
      return fn();
    });
    this.queue = next.catch(() => {});
    return next;
  }
}

const engine = new Engine();
engine.ready.then(
  () => console.log(`Engine ready: ${engine.name}${SYZYGY_PATH ? '  (tablebases: ' + SYZYGY_PATH + ')' : ''}`),
  err => console.error('Engine failed to start:', err.message));

// ---------------------------------------------------------------------------
// UCI helpers
// ---------------------------------------------------------------------------

const MOVE_RE = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
const cleanMoves = list => (Array.isArray(list) ? list : []).filter(m => typeof m === 'string' && MOVE_RE.test(m));
const cleanFen = fen => (typeof fen === 'string' && /^[1-8pnbrqkPNBRQK\/]+ [wb] (-|[KQkq]+) (-|[a-h][36]) \d+ \d+$/.test(fen.trim())) ? fen.trim() : null;

function positionCmd(body) {
  const fen = cleanFen(body.fen);
  const moves = cleanMoves(body.moves);
  return `position ${fen ? 'fen ' + fen : 'startpos'}${moves.length ? ' moves ' + moves.join(' ') : ''}`;
}

function goCmd(body) {
  const parts = ['go'];
  const depth = Number(body.depth), nodes = Number(body.nodes), movetime = Number(body.movetime);
  if (depth > 0) parts.push('depth', Math.min(60, Math.floor(depth)));
  else if (nodes > 0) parts.push('nodes', Math.min(50_000_000, Math.floor(nodes)));
  else parts.push('movetime', Math.max(60, Math.min(60000, Math.floor(movetime || 1000))));
  const sm = cleanMoves(body.searchmoves);
  if (sm.length) parts.push('searchmoves', ...sm);
  return parts.join(' ');
}

// "info depth 12 score cp 31 nodes 1234 nps 99 time 12 hashfull 3 pv e2e4 e7e5"
function parseInfo(line) {
  const t = line.split(/\s+/);
  const out = {};
  for (let i = 1; i < t.length; i++) {
    switch (t[i]) {
      case 'depth': out.depth = Number(t[++i]); break;
      case 'nodes': out.nodes = Number(t[++i]); break;
      case 'nps':   out.nps = Number(t[++i]); break;
      case 'time':  out.time = Number(t[++i]); break;
      case 'score':
        if (t[i + 1] === 'cp') out.cp = Number(t[i + 2]);
        else if (t[i + 1] === 'mate') out.mate = Number(t[i + 2]);
        i += 2; break;
      case 'pv': out.pv = t.slice(i + 1); i = t.length; break;
      default: break;
    }
  }
  return out;
}

async function search(body) {
  const lines = await engine.run([positionCmd(body), goCmd(body)], l => l.startsWith('bestmove'), 90000);
  const infos = lines.filter(l => l.startsWith('info depth')).map(parseInfo).filter(i => i.pv && i.pv.length);
  const bm = lines[lines.length - 1].split(/\s+/);
  return { bestmove: bm[1] === '(none)' ? null : bm[1], infos };
}

async function staticEval(body) {
  // The engine prints the table without flushing; "isready" forces it out.
  const lines = await engine.run([positionCmd(body), 'eval', 'isready'], l => l === 'readyok', 10000);
  const terms = [];
  let phase = null, total = null;
  for (const l of lines) {
    const ph = l.match(/phase=(\d+)\/24/);
    if (ph) phase = Number(ph[1]);
    const m = l.match(/^(.{16})\s*(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s*$/);
    if (m) terms.push({ name: m[1].trim(), wmg: +m[2], weg: +m[3], bmg: +m[4], beg: +m[5], net: +m[6] });
    const tempo = l.match(/^Tempo\s+(-?\d+)\s*$/);
    if (tempo) terms.push({ name: 'Tempo', net: +tempo[1] });
    const tot = l.match(/^TOTAL\s+(-?\d+)\s*$/);
    if (tot) total = +tot[1];
  }
  return { phase, total, terms };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
               '.svg': 'image/svg+xml', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.ico': 'image/x-icon' };

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 2_000_000) { reject(new Error('Request too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('Bad JSON')); } });
    req.on('error', reject);
  });
}

const api = {
  '/api/status': async () => { await engine.ready.catch(() => {}); return { engine: engine.name, running: !!engine.proc, tablebases: !!SYZYGY_PATH }; },
  '/api/newgame': async () => engine.enqueue(async () => { engine.send('ucinewgame'); await engine.run(['isready'], l => l === 'readyok', 30000); return { ok: true }; }),
  '/api/search': async body => engine.enqueue(() => search(body)),
  '/api/eval': async body => engine.enqueue(() => staticEval(body)),
  // Score every candidate move separately with a small, equal search each.
  '/api/candidates': async body => engine.enqueue(async () => {
    const out = [];
    for (const mv of cleanMoves(body.candidates).slice(0, 120)) {
      const r = await search({ fen: body.fen, moves: body.moves, depth: body.depth || 8, searchmoves: [mv] });
      const last = r.infos[r.infos.length - 1] || {};
      out.push({ move: mv, cp: last.cp, mate: last.mate, depth: last.depth, pv: last.pv || [mv] });
    }
    return { candidates: out };
  }),
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (api[url.pathname]) {
      const body = req.method === 'POST' ? await readBody(req) : {};
      const result = await api[url.pathname](body);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(result));
      return;
    }
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    const file = path.normalize(path.join(PUBLIC, rel));
    if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String(err.message || err) }));
  }
});

// Local use only: listen on the loopback interface.
server.listen(PORT, '127.0.0.1', () => console.log(`QuantumChess app: http://localhost:${PORT}`));

function shutdown() { try { engine.proc && engine.send('quit'); } catch {} process.exit(0); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
