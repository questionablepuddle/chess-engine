// QuantumChess local app — play the engine, review games, inspect its decisions.
import { Chess } from './vendor/chess.js';

// ===========================================================================
// Helpers
// ===========================================================================

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const FILES = 'abcdefgh';
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const MATE_CP = 10000;

async function api(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({ error: 'Bad response from server' }));
  if (!r.ok || j.error) throw new Error(j.error || r.statusText);
  return j;
}

function store(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); return true; } catch { return false; }
}
function load(key, dflt) {
  try { const v = JSON.parse(localStorage.getItem(key)); return v ?? dflt; } catch { return dflt; }
}

let toastTimer = null;
function toast(msg, ms = 3200) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

const parseUci = u => ({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
const fmtNodes = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n ?? 0);

// ---- evaluation maths -------------------------------------------------------
// Scores from the engine are centipawns from the side to move's point of view.
function infoCp(info) {            // -> centipawns, side to move's view, mates folded in
  if (!info) return 0;
  if (info.mate != null) return info.mate > 0 ? MATE_CP - info.mate * 10 : -MATE_CP - info.mate * 10;
  return clamp(info.cp ?? 0, -9000, 9000);
}
const winPct = cp => 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);   // white's winning chances, 0..100
function fmtEval(cp, mate, digits = 2) {
  if (mate != null && mate !== 0) return (mate > 0 ? '+' : '−') + 'M' + Math.abs(mate);
  if (mate === 0) return '#';
  if (Math.abs(cp) >= 8900) return cp > 0 ? '+Win' : '−Win';
  return (cp > 0 ? '+' : cp < 0 ? '−' : '') + (Math.abs(cp) / 100).toFixed(digits);
}

// Convert a line of UCI moves to SAN from a position; stops at the first move that doesn't fit.
function lineToSan(fen, uciMoves) {
  const c = new Chess(fen), out = [];
  for (const u of uciMoves || []) {
    try { const m = c.move(parseUci(u)); out.push({ san: m.san, uci: u, fen: c.fen(), from: m.from, to: m.to, color: m.color }); }
    catch { break; }
  }
  return out;
}
const sanOf = (fen, uci) => (lineToSan(fen, [uci])[0] || {}).san || uci;

// ===========================================================================
// State
// ===========================================================================

const LEVELS = [
  { id: '1', name: 'Beginner', desc: 'Looks one move ahead. Will hang pieces to simple tactics.', go: { depth: 1 } },
  { id: '2', name: 'Casual',   desc: 'Looks three moves ahead.', go: { depth: 3 } },
  { id: '3', name: 'Club',     desc: 'Looks six moves ahead. Tactically solid.', go: { depth: 6 } },
  { id: '4', name: 'Strong',   desc: 'Half a second per move.', go: { movetime: 550 } },
  { id: '5', name: 'Full',     desc: 'Three seconds per move, the setting used in its bot games.', go: { movetime: 3000 } },
];
const REVIEW_SPEEDS = {
  fast: { name: 'Quick', ms: 200 },
  std:  { name: 'Standard', ms: 500 },
  deep: { name: 'Deep', ms: 1500 },
};
const CLS = {
  best:       { label: 'Best',       glyph: '★',  color: 'var(--c-best)' },
  excellent:  { label: 'Excellent',  glyph: '✓',  color: 'var(--c-excellent)' },
  good:       { label: 'Good',       glyph: '•',  color: 'var(--c-good)' },
  inaccuracy: { label: 'Inaccuracy', glyph: '?!', color: 'var(--c-inaccuracy)' },
  mistake:    { label: 'Mistake',    glyph: '?',  color: 'var(--c-mistake)' },
  blunder:    { label: 'Blunder',    glyph: '??', color: 'var(--c-blunder)' },
  forced:     { label: 'Forced',     glyph: '→',  color: 'var(--c-forced)' },
};
const CLS_ORDER = ['best', 'excellent', 'good', 'inaccuracy', 'mistake', 'blunder'];

const settings = Object.assign({ color: 'w', level: '4', reviewSpeed: 'std' }, load('qc.settings', {}));

let G = null;            // current game
let chess = null;        // chess.js position after all of G.moves
let view = 0;            // number of plies shown on the board
let orientation = 'w';
let tab = 'play';
let showSetup = true;
let thinkToken = 0, thinking = 0;
let selected = null;
let preview = null;      // { fen, from, to, label }
let extraArrows = [];    // [{from,to,color}]
let reviewRun = null;    // { gid, done, total, cancelled }
let insightCache = new Map();
let insightToken = 0;
let showAllCands = false;
let engineName = 'QuantumChess';

// ===========================================================================
// Game model
// ===========================================================================

function makeGame(opts) {
  return Object.assign({
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    date: new Date().toISOString(),
    human: null, level: null, white: 'White', black: 'Black',
    startFen: START_FEN, moves: [], result: null, review: null, keys: null,
  }, opts);
}

const fenAt = i => (i <= 0 ? G.startFen : G.moves[i - 1].fen);
const uciList = n => G.moves.slice(0, n).map(m => m.uci);
const posBody = n => Object.assign({ moves: uciList(n) }, G.startFen !== START_FEN ? { fen: G.startFen } : {});
const isLive = () => !!(G && G.human && !G.result);
const canMove = () => isLive() && !preview && view === G.moves.length && shownPly() === view && chess.turn() === G.human && !thinking;

function pushMove(m, engineInfos) {
  const rec = { uci: m.from + m.to + (m.promotion || ''), san: m.san, fen: m.after, color: m.color, piece: m.piece,
                captured: m.captured, from: m.from, to: m.to, promotion: m.promotion };
  if (engineInfos) rec.engine = { infos: engineInfos };
  G.moves.push(rec);
  return rec;
}

function setGame(game, startView) {
  G = game;
  chess = new Chess(G.startFen);
  const recs = G.moves; G.moves = [];
  for (const r of recs) {
    const m = chess.move(parseUci(typeof r === 'string' ? r : r.uci));
    pushMove(m, r.engine && r.engine.infos);
  }
  view = startView ?? G.moves.length;
  orientation = G.human || 'w';
  selected = null; preview = null; extraArrows = []; reviewRun = null; showAllCands = false;
  insightCache = new Map(); insightToken++;
}

function newGame() {
  let color = settings.color;
  if (color === 'r') color = Math.random() < 0.5 ? 'w' : 'b';
  const lvl = LEVELS.find(l => l.id === settings.level) || LEVELS[3];
  const eng = `${engineName} (${lvl.name})`;
  setGame(makeGame({ human: color, level: lvl.id, white: color === 'w' ? 'You' : eng, black: color === 'b' ? 'You' : eng }));
  showSetup = false; tab = 'play';
  api('/api/newgame').catch(() => {});
  saveGame(); renderAll();
  engineTurn();
}

function gameEndState() {
  if (chess.isCheckmate()) return { score: chess.turn() === 'w' ? '0-1' : '1-0', reason: 'checkmate' };
  if (chess.isStalemate()) return { score: '½-½', reason: 'stalemate' };
  if (chess.isInsufficientMaterial()) return { score: '½-½', reason: 'insufficient material' };
  if (chess.isThreefoldRepetition()) return { score: '½-½', reason: 'repetition' };
  if (chess.isDraw()) return { score: '½-½', reason: '50-move rule' };
  return null;
}

function finishIfOver() {
  const end = gameEndState();
  if (end) { G.result = end; saveGame(); sound('end'); }
  return !!end;
}

function resultText() {
  if (!G || !G.result) return '';
  const { score, reason } = G.result;
  if (score === '*') return 'Imported game';
  if (score === '½-½') return `Draw by ${reason}`;
  const winner = score === '1-0' ? 'w' : 'b';
  if (G.human) return (winner === G.human ? 'You won' : `${engineName} won`) + ` by ${reason}`;
  return `${winner === 'w' ? G.white : G.black} won by ${reason}`;
}

// ---- user and engine moves --------------------------------------------------

function playMove(mv, engineInfos, animate = true) {
  let m;
  try { m = chess.move(mv); } catch { return false; }
  pushMove(m, engineInfos);
  view = G.moves.length; selected = null;
  sound(m.captured ? 'capture' : 'move');
  saveGame();
  renderAll(animate ? { from: m.from, to: m.to } : null);
  return true;
}

function attemptUserMove(from, to, animate) {
  if (!canMove()) return;
  const legal = chess.moves({ square: from, verbose: true }).filter(m => m.to === to);
  if (!legal.length) { selected = null; renderBoard(); return; }
  if (legal.some(m => m.promotion)) { askPromotion(from, to, animate); return; }
  if (playMove({ from, to }, null, animate) && !finishIfOver()) engineTurn(); else renderAll();
}

function askPromotion(from, to, animate) {
  const box = $('#promo'), c = G.human;
  box.innerHTML = `<div class="box">${['q', 'r', 'b', 'n'].map(p => `<button data-p="${p}"><img src="pieces/${c}${p.toUpperCase()}.svg" alt="${p}"></button>`).join('')}</div>`;
  box.hidden = false;
  box.onclick = e => {
    const b = e.target.closest('button'); box.hidden = true; box.onclick = null;
    if (!b) { selected = null; renderBoard(); return; }
    if (playMove({ from, to, promotion: b.dataset.p }, null, animate) && !finishIfOver()) engineTurn(); else renderAll();
  };
}

async function engineTurn() {
  if (!isLive() || chess.turn() === G.human) return;
  const gid = G.id, n = G.moves.length, token = ++thinkToken;
  thinking = token; renderPlayers(); renderBoard();
  try {
    const lvl = LEVELS.find(l => l.id === G.level) || LEVELS[3];
    const t0 = performance.now();
    const r = await api('/api/search', Object.assign(posBody(n), lvl.go));
    const wait = 380 - (performance.now() - t0);
    if (wait > 0) await sleep(wait);
    if (!G || G.id !== gid || G.moves.length !== n || G.result) return;
    if (!r.bestmove) throw new Error('the engine returned no move');
    if (thinking === token) thinking = 0;
    if (!playMove(parseUci(r.bestmove), compactInfos(r.infos))) throw new Error(`the engine played an illegal move (${r.bestmove})`);
    finishIfOver();
  } catch (e) {
    toast('Engine error: ' + e.message, 6000);
  } finally {
    if (thinking === token) thinking = 0;
    renderAll();
  }
}

const compactInfos = infos => (infos || []).map(i => ({ depth: i.depth, cp: i.cp, mate: i.mate, nodes: i.nodes, nps: i.nps, time: i.time, pv: (i.pv || []).slice(0, 10) }));

function takeBack() {
  if (!isLive() || thinking || !G.moves.length) return;
  let n = chess.turn() === G.human ? 2 : 1;
  n = Math.min(n, G.moves.length);
  for (let i = 0; i < n; i++) { chess.undo(); G.moves.pop(); }
  view = G.moves.length; selected = null; insightCache = new Map();
  saveGame(); renderAll();
  engineTurn();
}

function resign() {
  if (!isLive()) return;
  thinkToken++; thinking = 0;
  G.result = { score: G.human === 'w' ? '0-1' : '1-0', reason: 'resignation' };
  saveGame(); renderAll();
}

// ===========================================================================
// Board
// ===========================================================================

const boardEl = $('#board');

function parseFenBoard(fen) {
  const map = {};
  const rows = fen.split(' ')[0].split('/');
  rows.forEach((row, ri) => {
    let f = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) { f += Number(ch); continue; }
      map[FILES[f] + (8 - ri)] = (ch === ch.toUpperCase() ? 'w' : 'b') + ch.toUpperCase();
      f++;
    }
  });
  return map;
}

const displayXY = sq => {                       // column,row of a square as drawn
  const f = FILES.indexOf(sq[0]), r = Number(sq[1]) - 1;
  return orientation === 'w' ? [f, 7 - r] : [7 - f, r];
};
function squareAt(x, y) {
  const rc = boardEl.getBoundingClientRect();
  const cx = Math.floor((x - rc.left) / (rc.width / 8)), cy = Math.floor((y - rc.top) / (rc.height / 8));
  if (cx < 0 || cx > 7 || cy < 0 || cy > 7) return null;
  return orientation === 'w' ? FILES[cx] + (8 - cy) : FILES[7 - cx] + (cy + 1);
}

// The Engine tab explains a decision, so there the board shows the position
// in which that decision was made (the one before the highlighted move).
function shownPly() { return tab === 'engine' && G && G.moves.length ? insightIndex() : view; }
function currentFen() { return preview ? preview.fen : fenAt(shownPly()); }
function currentLast() {
  if (preview) return preview.from ? { from: preview.from, to: preview.to } : null;
  const n = shownPly();
  return n > 0 ? G.moves[n - 1] : null;
}

function renderBoard(anim) {
  if (!G) return;
  const fen = currentFen(), pieces = parseFenBoard(fen), last = currentLast();
  const pos = new Chess(fen);
  let checkSq = null;
  if (pos.inCheck()) checkSq = Object.keys(pieces).find(s => pieces[s] === pos.turn() + 'K');
  const movable = canMove();
  const targets = new Map();
  if (movable && selected) for (const m of chess.moves({ square: selected, verbose: true })) targets.set(m.to, !!m.captured || m.flags.includes('e'));
  const sp = shownPly();
  const cls = (!preview && G.review && sp > 0) ? G.review.cls[sp - 1] : null;

  let html = '';
  for (let row = 0; row < 8; row++) for (let col = 0; col < 8; col++) {
    const f = orientation === 'w' ? col : 7 - col, r = orientation === 'w' ? 7 - row : row;
    const sq = FILES[f] + (r + 1), p = pieces[sq];
    const c = ['sq', (f + r) % 2 ? 'l' : 'd'];
    if (last && (sq === last.from || sq === last.to)) c.push('last');
    if (sq === selected) c.push('sel');
    if (sq === checkSq) c.push('chk');
    if (targets.has(sq)) c.push(targets.get(sq) ? 'ring' : 'dot');
    if (movable && p && p[0] === G.human) c.push('own');
    html += `<div class="${c.join(' ')}" data-sq="${sq}">`
      + (col === 0 ? `<span class="coord r">${r + 1}</span>` : '')
      + (row === 7 ? `<span class="coord f">${FILES[f]}</span>` : '')
      + (p ? `<img class="piece" src="pieces/${p}.svg" alt="${p}" draggable="false">` : '')
      + (cls && last && sq === last.to && cls !== 'good' ? `<span class="badge" style="background:${CLS[cls].color}">${CLS[cls].glyph}</span>` : '')
      + '</div>';
  }
  boardEl.innerHTML = html;
  boardEl.classList.toggle('can-move', movable);

  if (anim) {
    const img = $(`.sq[data-sq="${anim.to}"] .piece`, boardEl);
    if (img) {
      const [fx, fy] = displayXY(anim.from), [tx, ty] = displayXY(anim.to);
      img.style.zIndex = 4;
      img.style.transform = `translate(${(fx - tx) * 100}%, ${(fy - ty) * 100}%)`;
      img.getBoundingClientRect();
      img.style.transition = 'transform .17s ease-out';
      img.style.transform = '';
    }
  }
  renderArrows();
  const tag = $('#previewTag');
  tag.hidden = !preview;
  if (preview) tag.textContent = `${preview.label} — click to return`;
}

function renderArrows() {
  const svg = $('#arrows');
  const list = [...extraArrows];
  // In review, show the engine's preferred move when the played one was not it.
  if (!preview && G && tab === 'engine' && G.moves.length && !list.length) {
    // The decision on the board: the move played (amber) and the engine's choice (violet).
    const idx = insightIndex(), d = insightCache.get(idx + ':' + G.moves.length), played = G.moves[idx];
    list.push({ from: played.from, to: played.to, color: '#e6a23c' });
    if (d && d.bestmove && d.bestmove !== played.uci) list.push({ from: d.bestmove.slice(0, 2), to: d.bestmove.slice(2, 4), color: '#7c6cf0' });
  } else if (!preview && G && G.review && view > 0 && tab !== 'engine') {
    const i = view - 1, c = G.review.cls[i], best = G.review.pos[i].best;
    if (best && c !== 'best' && c !== 'forced') list.push({ from: best.slice(0, 2), to: best.slice(2, 4), color: '#2fb8a6' });
  }
  const centre = sq => { const [x, y] = displayXY(sq); return [x * 100 + 50, y * 100 + 50]; };
  svg.innerHTML = list.map(a => {
    const [x1, y1] = centre(a.from), [x2, y2] = centre(a.to);
    const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1, ux = dx / len, uy = dy / len;
    const sx = x1 + ux * 30, sy = y1 + uy * 30, ex = x2 - ux * 34, ey = y2 - uy * 34;   // shaft
    const hx = x2 - ux * 8, hy = y2 - uy * 8, px = -uy, py = ux;                         // head tip & normal
    return `<g opacity="${a.opacity ?? 0.85}"><line x1="${sx}" y1="${sy}" x2="${ex}" y2="${ey}" stroke="${a.color}" stroke-width="17" stroke-linecap="round"/>`
         + `<polygon points="${hx},${hy} ${ex + px * 24},${ey + py * 24} ${ex - px * 24},${ey - py * 24}" fill="${a.color}"/></g>`;
  }).join('');
}

// ---- pointer interaction ------------------------------------------------------

let drag = null;
boardEl.addEventListener('pointerdown', e => {
  if (!G || e.button > 0) return;
  if (preview) { clearPreview(); return; }
  const sq = squareAt(e.clientX, e.clientY);
  if (!sq || !canMove()) return;
  e.preventDefault();
  const p = chess.get(sq);
  if (selected && selected !== sq && chess.moves({ square: selected, verbose: true }).some(m => m.to === sq)) {
    attemptUserMove(selected, sq, true); return;
  }
  if (p && p.color === G.human) {
    selected = sq; renderBoard();
    drag = { sq, x0: e.clientX, y0: e.clientY, ghost: null, code: p.color + p.type.toUpperCase() };
  } else if (selected) { selected = null; renderBoard(); }
});
window.addEventListener('pointermove', e => {
  if (!drag) return;
  if (!drag.ghost) {
    if (Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 5) return;
    drag.ghost = Object.assign(document.createElement('img'), { className: 'drag-ghost', src: `pieces/${drag.code}.svg` });
    document.body.appendChild(drag.ghost);
    const img = $(`.sq[data-sq="${drag.sq}"] .piece`, boardEl); if (img) img.classList.add('dragging');
  }
  drag.ghost.style.left = e.clientX + 'px'; drag.ghost.style.top = e.clientY + 'px';
});
window.addEventListener('pointerup', e => {
  if (!drag) return;
  const d = drag; drag = null;
  if (!d.ghost) return;                         // plain click: piece stays selected
  d.ghost.remove();
  const to = squareAt(e.clientX, e.clientY);
  if (to && to !== d.sq) attemptUserMove(d.sq, to, false); else renderBoard();
});

function clearPreview() { preview = null; extraArrows = []; renderAll(); }

// ===========================================================================
// Player bars, eval bar, navigation
// ===========================================================================

const PIECE_VAL = { P: 1, N: 3, B: 3, R: 5, Q: 9 };
const START_COUNT = { P: 8, N: 2, B: 2, R: 2, Q: 1 };

function renderPlayers() {
  if (!G) return;
  const pieces = Object.values(parseFenBoard(currentFen()));
  const count = c => { const o = { P: 0, N: 0, B: 0, R: 0, Q: 0 }; for (const p of pieces) if (p[0] === c && p[1] !== 'K') o[p[1]]++; return o; };
  const cnt = { w: count('w'), b: count('b') };
  const mat = c => Object.entries(cnt[c]).reduce((s, [k, v]) => s + PIECE_VAL[k] * v, 0);
  const diff = mat('w') - mat('b');
  const bar = (el, c) => {
    const opp = c === 'w' ? 'b' : 'w';
    let caps = '';
    for (const k of ['P', 'N', 'B', 'R', 'Q']) {
      const n = Math.max(0, START_COUNT[k] - cnt[opp][k]);
      if (n) caps += `<span class="grp">${`<img src="pieces/${opp}${k}.svg" alt="">`.repeat(n)}</span>`;
    }
    const lead = c === 'w' ? diff : -diff;
    $('.name', el).textContent = c === 'w' ? G.white : G.black;
    $('.caps', el).innerHTML = caps + (lead > 0 ? `<span class="diff">+${lead}</span>` : '');
    $('.avatar', el).style.backgroundImage = `url(pieces/${c}K.svg)`;
    $('.think', el).hidden = !(thinking && isLive() && c !== G.human);
  };
  bar($('#playerTop'), orientation === 'w' ? 'b' : 'w');
  bar($('#playerBottom'), orientation);
}

function renderEvalBar() {
  const el = $('#evalbar');
  let cpW = null, mateW = null;
  if (G && G.review && !preview) { const p = G.review.pos[shownPly()]; if (p) { cpW = p.cpW; mateW = p.mateW; } }
  el.hidden = cpW == null;
  if (cpW == null) return;
  el.classList.toggle('flipped', orientation === 'b');
  $('.fill', el).style.height = clamp(winPct(cpW), 3, 97) + '%';
  const num = $('.num', el);
  num.textContent = fmtEval(Math.abs(cpW), mateW != null ? Math.abs(mateW) : null, 1).replace(/^[+−]/, '');
  num.className = 'num ' + (cpW >= 0 ? 'w' : 'b');
}

function setView(v, step) {
  if (!G) return;
  v = clamp(v, 0, G.moves.length);
  const prev = view;
  preview = null; extraArrows = []; selected = null;
  view = v;
  let anim = null;
  if (step !== false) {
    if (v === prev + 1) anim = { from: G.moves[v - 1].from, to: G.moves[v - 1].to };
    else if (v === prev - 1) anim = { from: G.moves[prev - 1].to, to: G.moves[prev - 1].from };
  }
  if (v !== prev && v > 0) sound(G.moves[v - 1].captured ? 'capture' : 'move');
  renderAll(anim);
  if (tab === 'engine') loadInsight();      // the Engine tab follows the board
}

function renderNav() {
  const n = G ? G.moves.length : 0;
  $('#navFirst').disabled = $('#navPrev').disabled = !G || view === 0;
  $('#navNext').disabled = $('#navLast').disabled = !G || view >= n;
}

$('#navFirst').onclick = () => setView(0);
$('#navPrev').onclick = () => setView(view - 1);
$('#navNext').onclick = () => setView(view + 1);
$('#navLast').onclick = () => setView(G ? G.moves.length : 0);
$('#navFlip').onclick = () => { orientation = orientation === 'w' ? 'b' : 'w'; renderAll(); };
$('#previewTag').onclick = clearPreview;

window.addEventListener('keydown', e => {
  if (e.target.matches('textarea, input, select') || e.metaKey || e.ctrlKey) return;
  if (e.key === 'ArrowLeft') { setView(view - 1); e.preventDefault(); }
  else if (e.key === 'ArrowRight') { setView(view + 1); e.preventDefault(); }
  else if (e.key === 'Home') { setView(0); e.preventDefault(); }
  else if (e.key === 'End') { setView(G ? G.moves.length : 0); e.preventDefault(); }
  else if (e.key === 'f' || e.key === 'F') $('#navFlip').click();
  else if (e.key === 'Escape' && preview) clearPreview();
});

// ---- sound: short synthesised clicks -------------------------------------------
let audio = null;
function sound(kind) {
  try {
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    const t = audio.currentTime, o = audio.createOscillator(), g = audio.createGain();
    o.type = kind === 'end' ? 'sine' : 'triangle';
    o.frequency.setValueAtTime(kind === 'capture' ? 190 : kind === 'end' ? 520 : 310, t);
    o.frequency.exponentialRampToValueAtTime(kind === 'end' ? 260 : 120, t + (kind === 'end' ? 0.35 : 0.07));
    g.gain.setValueAtTime(kind === 'capture' ? 0.22 : 0.14, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + (kind === 'end' ? 0.4 : 0.09));
    o.connect(g).connect(audio.destination); o.start(t); o.stop(t + 0.45);
  } catch { /* no audio available */ }
}

// ===========================================================================
// Tabs
// ===========================================================================

function setTab(t) {
  tab = t; preview = null; extraArrows = [];
  renderAll();
  if (t === 'engine') loadInsight();
}

function renderTabs() {
  for (const b of $$('.tabs button, .rail-btn')) b.classList.toggle('on', b.dataset.tab === tab);
  for (const t of ['play', 'review', 'engine', 'games']) $('#tab-' + t).hidden = t !== tab;
  if (tab === 'play') renderPlayTab();
  else if (tab === 'review') renderReviewTab();
  else if (tab === 'engine') renderEngineTab();
  else renderGamesTab();
}

function renderAll(anim) {
  renderBoard(anim); renderPlayers(); renderEvalBar(); renderNav(); renderTabs();
}

for (const b of $$('.tabs button, .rail-btn')) b.onclick = () => setTab(b.dataset.tab);

// ---- Play tab -------------------------------------------------------------------

function setupHtml() {
  const lvl = LEVELS.find(l => l.id === settings.level) || LEVELS[3];
  return `
    <h3>New game against ${esc(engineName)}</h3>
    <div class="field"><label>Play as</label>
      <div class="seg" data-seg="color">
        ${[['w', 'White'], ['r', 'Random'], ['b', 'Black']].map(([v, n]) => `<button data-v="${v}" class="${settings.color === v ? 'on' : ''}">${n}</button>`).join('')}
      </div></div>
    <div class="field"><label>Engine strength</label>
      <div class="seg" data-seg="level">
        ${LEVELS.map(l => `<button data-v="${l.id}" class="${settings.level === l.id ? 'on' : ''}">${l.name}</button>`).join('')}
      </div>
      <div class="level-desc">${esc(lvl.desc)}</div></div>
    <button class="btn primary big block" data-act="start">Play</button>
    ${G && (G.human || G.moves.length) ? `<button class="btn ghost block" style="margin-top:8px" data-act="cancel-setup">Back to current game</button>` : ''}`;
}

function movesHtml() {
  if (!G.moves.length) return `<p class="muted">${G.human === 'w' ? 'Your move. Drag a piece or click it, then click a square.' : 'Waiting for the first move…'}</p>`;
  const first = new Chess(G.startFen), startNo = first.moveNumber(), blackFirst = first.turn() === 'b';
  let html = '<div class="moves">';
  const cell = i => {
    if (i < 0 || i >= G.moves.length) return '<span></span>';
    const c = G.review ? G.review.cls[i] : null;
    const tag = c && ['best', 'inaccuracy', 'mistake', 'blunder'].includes(c) ? `<span class="tag" style="background:${CLS[c].color}">${CLS[c].glyph}</span>` : '';
    return `<span class="m ${view === i + 1 ? 'on' : ''}" data-act="goto" data-i="${i + 1}">${esc(G.moves[i].san)}${tag}</span>`;
  };
  const off = blackFirst ? 1 : 0;
  for (let k = 0; k * 2 - off < G.moves.length; k++) {
    html += `<span class="n">${startNo + k}.</span>${cell(k * 2 - off)}${cell(k * 2 + 1 - off)}`;
  }
  return html + '</div>';
}

function renderPlayTab() {
  const el = $('#tab-play');
  if (!G || showSetup) { el.innerHTML = setupHtml(); return; }
  let top = '';
  if (G.result) {
    top = `<div class="result-banner"><div class="big">${esc(resultText())}</div><div class="muted small">${esc(G.result.score)} · ${G.moves.length} plies</div>
      <div class="actions"><button class="btn primary" data-act="go-review">Game review</button><button class="btn" data-act="new">New game</button></div></div>`;
  }
  let actions = '';
  if (isLive()) {
    actions = `<div class="actions three"><button class="btn" data-act="takeback" ${thinking || !G.moves.length ? 'disabled' : ''}>Take back</button>
      <button class="btn" data-act="resign">Resign</button><button class="btn" data-act="new">New game</button></div>`;
  } else if (!G.result) {
    actions = `<div class="actions"><button class="btn primary" data-act="go-review">Game review</button><button class="btn" data-act="new">New game</button></div>`;
  }
  el.innerHTML = top + movesHtml() + actions;
  const on = $('.m.on', el); if (on) on.scrollIntoView({ block: 'nearest' });
}

// ---- Review tab -----------------------------------------------------------------

function classify(pos) {
  const n = G.moves.length, cls = [], loss = [], accs = { w: [], b: [] };
  for (let i = 0; i < n; i++) {
    const mover = G.moves[i].color, sgn = mover === 'w' ? 1 : -1;
    const before = sgn > 0 ? winPct(pos[i].cpW) : 100 - winPct(pos[i].cpW);
    const after = sgn > 0 ? winPct(pos[i + 1].cpW) : 100 - winPct(pos[i + 1].cpW);
    const l = Math.max(0, before - after);
    loss.push(l);
    let c;
    if (pos[i].legal === 1) c = 'forced';
    else if (G.moves[i].uci === pos[i].best) c = 'best';
    else if (l < 2) c = 'excellent';
    else if (l < 5) c = 'good';
    else if (l < 10) c = 'inaccuracy';
    else if (l < 20) c = 'mistake';
    else c = 'blunder';
    cls.push(c);
    accs[mover].push(clamp(103.1668 * Math.exp(-0.04354 * l) - 3.1669, 0, 100));
  }
  const mean = a => a.length ? a.reduce((s, v) => s + v, 0) / a.length : null;
  return { pos, cls, loss, acc: { w: mean(accs.w), b: mean(accs.b) } };
}

async function startReview() {
  if (!G || reviewRun || !G.moves.length) return;
  const speed = REVIEW_SPEEDS[settings.reviewSpeed] || REVIEW_SPEEDS.std;
  const gid = G.id, n = G.moves.length;
  const run = reviewRun = { gid, done: 0, total: n + 1, cancelled: false };
  renderTabs();
  const pos = [];
  try {
    for (let i = 0; i <= n; i++) {
      if (run.cancelled || !G || G.id !== gid) return;
      const c = new Chess(fenAt(i));
      if (c.isCheckmate()) pos.push({ cpW: c.turn() === 'w' ? -MATE_CP : MATE_CP, mateW: 0, terminal: true });
      else if (c.isStalemate() || c.isInsufficientMaterial()) pos.push({ cpW: 0, terminal: true });
      else {
        const r = await api('/api/search', Object.assign(posBody(i), { movetime: speed.ms }));
        const last = r.infos[r.infos.length - 1] || {};
        const s = c.turn() === 'w' ? 1 : -1;
        pos.push({ cpW: s * infoCp(last), mateW: last.mate != null ? s * last.mate : null, best: r.bestmove,
                   pv: (last.pv || []).slice(0, 10), depth: last.depth, legal: c.moves().length });
      }
      run.done = i + 1;
      const bar = $('#reviewProgress'); if (bar) bar.style.width = (100 * run.done / run.total) + '%';
      const lbl = $('#reviewProgressLabel'); if (lbl) lbl.textContent = `Analysing move ${Math.min(i + 1, n)} of ${n}`;
    }
    if (!G || G.id !== gid) return;
    G.review = Object.assign(classify(pos), { speed: settings.reviewSpeed });
    saveGame();
  } catch (e) {
    toast('Review failed: ' + e.message, 6000);
  } finally {
    if (reviewRun === run) reviewRun = null;
    renderAll();
  }
}

function graphSvg() {
  const R = G.review, n = G.moves.length, W = 400, H = 96;
  const x = i => n ? (i / n) * W : 0, y = i => H - winPct(R.pos[i].cpW) / 100 * H;
  let d = `M0,${H} `;
  for (let i = 0; i <= n; i++) d += `L${x(i).toFixed(1)},${y(i).toFixed(1)} `;
  d += `L${W},${H} Z`;
  let dots = '';
  for (let i = 0; i < n; i++) {
    const c = R.cls[i];
    if (c === 'inaccuracy' || c === 'mistake' || c === 'blunder')
      dots += `<circle cx="${x(i + 1).toFixed(1)}" cy="${y(i + 1).toFixed(1)}" r="${c === 'inaccuracy' ? 2.6 : 3.6}" fill="${CLS[c].color}" stroke="#15161a" stroke-width="1" vector-effect="non-scaling-stroke"/>`;
  }
  return `<svg class="graph" id="graph" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    <path d="${d}" fill="#eceef3"/>
    <line x1="0" x2="${W}" y1="${H / 2}" y2="${H / 2}" stroke="#7b8496" stroke-width="1" stroke-dasharray="3 3" vector-effect="non-scaling-stroke"/>
    ${dots}
    <line x1="${x(view)}" x2="${x(view)}" y1="0" y2="${H}" stroke="var(--accent)" stroke-width="2" vector-effect="non-scaling-stroke"/>
  </svg>`;
}

function moveLabel(i) {            // "12." or "12…" for the move at index i
  const first = new Chess(G.startFen), base = first.moveNumber() * 2 - (first.turn() === 'w' ? 2 : 1);
  const ply = base + i;
  return `${Math.floor(ply / 2) + 1}${ply % 2 ? '…' : '.'}`;
}

function lineChips(fen, uciMoves, firstIndex, attrs = '') {
  const line = lineToSan(fen, uciMoves);
  let html = '';
  line.forEach((m, k) => {
    const i = firstIndex + k;
    if (k === 0 || m.color === 'w') html += `<span class="chip num">${moveLabel(i)}</span>`;
    html += `<span class="chip" data-act="preview" data-k="${k}" ${attrs}>${esc(m.san)}</span>`;
  });
  return html;
}

function commentHtml() {
  const R = G.review;
  if (view === 0) return `<div class="card"><div class="muted">Step through the game with ◀ ▶ (or the arrow keys) to see each move rated.</div></div>`;
  const i = view - 1, m = G.moves[i], c = R.cls[i], p = R.pos[i], q = R.pos[i + 1];
  const bestSan = p.best ? sanOf(fenAt(i), p.best) : null;
  const who = m.color === 'w' ? 'w' : 'b';
  let text;
  switch (c) {
    case 'best':       text = `${m.san} is the engine's top choice.`; break;
    case 'excellent':  text = `${m.san} is as good as the top choice${bestSan ? `, ${bestSan}` : ''}.`; break;
    case 'good':       text = `${m.san} is fine. ${bestSan} was slightly better.`; break;
    case 'inaccuracy': text = `${m.san} gives up a little. ${bestSan} was better.`; break;
    case 'mistake':    text = `${m.san} is a mistake. ${bestSan} was better.`; break;
    case 'blunder':    text = `${m.san} is a blunder. ${bestSan} was much better.`; break;
    default:           text = `${m.san} was the only legal move.`;
  }
  const sgn = who === 'w' ? 1 : -1;
  if (c !== 'best' && c !== 'forced') {
    if (q.mateW != null && q.mateW * sgn < 0) text += ` It allows mate in ${Math.abs(q.mateW)}.`;
    else if (p.mateW != null && p.mateW * sgn > 0 && !(q.mateW != null && q.mateW * sgn > 0)) text += ` It misses mate in ${Math.abs(p.mateW)}.`;
  }
  const pill = (cp, mate) => `<span class="evalpill ${cp >= 0 ? 'w' : 'b'}">${fmtEval(cp, mate)}</span>`;
  const showLine = p.pv && p.pv.length && c !== 'best' && c !== 'forced';
  return `<div class="card">
    <div class="comment"><div class="ic" style="background:${CLS[c].color}">${CLS[c].glyph}</div>
      <div><div class="t">${moveLabel(i)} ${esc(text)}</div>
        <div class="small muted" style="margin-top:4px">Evaluation ${pill(p.cpW, p.mateW)} → ${pill(q.cpW, q.mateW)}</div></div></div>
    ${showLine ? `<div class="small muted" style="margin-top:10px">Engine's line instead</div><div class="line">${lineChips(fenAt(i), p.pv, i, 'data-src="review"')}</div>` : ''}
    <div class="actions"><button class="btn" data-act="next-key">Next key moment ▸</button><button class="btn" data-act="explain">How the engine sees it</button></div>
  </div>`;
}

function renderReviewTab() {
  const el = $('#tab-review');
  if (!G) { el.innerHTML = `<p class="muted">Play or load a game first.</p>`; return; }
  if (reviewRun) {
    el.innerHTML = `<div class="card"><h3>Reviewing game</h3><div class="progress"><i id="reviewProgress" style="width:${100 * reviewRun.done / reviewRun.total}%"></i></div>
      <div class="small muted" id="reviewProgressLabel">Starting…</div>
      <button class="btn ghost" style="margin-top:10px" data-act="cancel-review">Cancel</button></div>`;
    return;
  }
  if (!G.review) {
    const none = !G.moves.length;
    el.innerHTML = `<div class="card"><h3>Game review</h3>
      <p class="muted" style="margin-top:0">${engineName} analyses every position, rates each move and scores both sides' accuracy.</p>
      <div class="field"><label>Depth</label><div class="seg" data-seg="reviewSpeed">
        ${Object.entries(REVIEW_SPEEDS).map(([k, s]) => `<button data-v="${k}" class="${settings.reviewSpeed === k ? 'on' : ''}">${s.name}</button>`).join('')}</div>
        <div class="level-desc">${(REVIEW_SPEEDS[settings.reviewSpeed].ms / 1000)} s per move${none ? '' : ` · about ${Math.ceil((G.moves.length + 1) * REVIEW_SPEEDS[settings.reviewSpeed].ms / 1000)} s for this game`}</div></div>
      <button class="btn primary big block" data-act="start-review" ${none ? 'disabled' : ''}>Start review</button>
      ${isLive() ? `<p class="small muted">The game is still in progress; the review covers the moves so far.</p>` : ''}</div>`;
    return;
  }
  const R = G.review;
  const cnt = { w: {}, b: {} };
  R.cls.forEach((c, i) => { const s = G.moves[i].color; cnt[s][c] = (cnt[s][c] || 0) + 1; });
  const a = v => v == null ? '–' : v.toFixed(1);
  el.innerHTML = `
    <div class="acc">
      <div class="side w"><div class="small muted">${esc(G.white)}</div><div class="v">${a(R.acc.w)}</div><div class="small muted">accuracy</div></div>
      <div class="side b"><div class="small muted">${esc(G.black)}</div><div class="v">${a(R.acc.b)}</div><div class="small muted">accuracy</div></div>
    </div>
    ${graphSvg()}
    <div style="height:12px"></div>
    ${commentHtml()}
    <div class="card"><table class="counts">
      ${CLS_ORDER.map(k => `<tr><td class="c">${cnt.w[k] || 0}</td><td class="k"><span class="tag" style="background:${CLS[k].color}">${CLS[k].glyph}</span>${CLS[k].label}</td><td class="c">${cnt.b[k] || 0}</td></tr>`).join('')}
    </table></div>
    <div class="row small muted"><span>Reviewed at ${REVIEW_SPEEDS[R.speed || 'std'].ms / 1000} s per move.</span><span style="flex:1"></span><button class="btn ghost small" data-act="redo-review">Run again</button></div>`;
  $('#graph', el).onclick = e => {
    const rc = e.currentTarget.getBoundingClientRect();
    setView(Math.round((e.clientX - rc.left) / rc.width * G.moves.length), false);
  };
}

function nextKeyMoment() {
  const R = G.review; if (!R) return;
  const key = c => c === 'inaccuracy' || c === 'mistake' || c === 'blunder';
  for (let i = view; i < G.moves.length; i++) if (key(R.cls[i])) { setView(i + 1, false); return; }
  for (let i = 0; i < view; i++) if (key(R.cls[i])) { setView(i + 1, false); return; }
  toast('No inaccuracies, mistakes or blunders in this game.');
}

// ---- Engine tab: how the engine decided ----------------------------------------

const CAND_DEPTH = 12;
const INSIGHT_MS = 3000;      // same thinking time the engine used in its bot games
const insightIndex = () => (G && G.moves.length ? clamp(view - 1, 0, G.moves.length - 1) : 0);
const changesOfMind = infos => infos.reduce((n, i, k) => n + (k > 0 && infos[k - 1].pv[0] !== i.pv[0] ? 1 : 0), 0);

// Moves worth opening in the Engine tab: notes that come with the game, or the
// engine's own moves where its preferred move changed most often during the search.
function keyDecisions() {
  if (G.keys && G.keys.length) return G.keys;
  const list = [];
  G.moves.forEach((m, i) => {
    const inf = m.engine && m.engine.infos;
    if (!inf || inf.length < 4) return;
    const ch = changesOfMind(inf);
    if (ch >= 2) list.push({ i, ch, text: `changed its mind ${ch} times` });
  });
  return list.sort((a, b) => b.ch - a.ch).slice(0, 4).sort((a, b) => a.i - b.i);
}

function keyDecisionsHtml(idx) {
  const keys = keyDecisions();
  if (!keys.length) return '';
  return `<div class="card"><h3>Decisions worth a look</h3>
    ${keys.map(k => `<div class="keyrow ${k.i === idx ? 'on' : ''}" data-act="goto" data-i="${k.i + 1}"><b>${moveLabel(k.i)} ${esc(G.moves[k.i].san)}</b><span class="muted small">${esc(k.text)}</span></div>`).join('')}</div>`;
}

async function loadInsight() {
  if (!G) return;
  const idx = insightIndex(), key = idx + ':' + G.moves.length;
  if (insightCache.has(key)) { renderEngineTab(); return; }
  const token = ++insightToken, gid = G.id;
  const fen = fenAt(idx), played = G.moves[idx] || null;
  const data = { idx, fen, played, stage: 'search' };
  insightCache.set(key, data);
  const stale = () => !G || G.id !== gid || token !== insightToken;
  const paint = () => { if (!stale() && tab === 'engine') { renderEngineTab(); if (!preview) renderArrows(); } };
  paint();
  try {
    const c = new Chess(fen);
    if (c.isGameOver()) { data.stage = 'done'; data.over = true; paint(); return; }
    // 1. The search itself: the one recorded during the game if the engine made this move, otherwise a fresh one.
    if (played && played.engine && played.engine.infos && played.engine.infos.length) {
      data.infos = played.engine.infos; data.source = 'game'; data.bestmove = played.uci;
    } else {
      const r = await api('/api/search', Object.assign(posBody(idx), { movetime: INSIGHT_MS }));
      if (stale()) return;
      data.infos = compactInfos(r.infos); data.source = 'rerun'; data.bestmove = r.bestmove;
    }
    data.stage = 'candidates'; paint();
    // 2. Every legal move scored with an equal, shallower search.
    const legal = c.moves({ verbose: true }).map(m => m.from + m.to + (m.promotion || ''));
    const cr = await api('/api/candidates', Object.assign(posBody(idx), { candidates: legal, depth: CAND_DEPTH }));
    if (stale()) return;
    data.candidates = cr.candidates.map(x => Object.assign(x, { score: infoCp(x) })).sort((a, b) => b.score - a.score);
    data.stage = 'eval'; paint();
    // 3. Static evaluation of the position, term by term.
    data.evalTerms = await api('/api/eval', posBody(idx));
    if (stale()) return;
    data.stage = 'done'; paint();
  } catch (e) {
    data.stage = 'error'; data.error = e.message; paint();
  }
}

const MOVE_COLORS = ['#7c6cf0', '#2fb8a6', '#e6c229', '#ef8a34', '#e5484d', '#5fa8f5', '#c77dff', '#8fa3b8'];

function depthChart(infos) {
  const W = 392, H = 150, L = 34, Rm = 10, T = 14, B = 22;
  const vals = infos.map(i => clamp(infoCp(i), -1500, 1500) / 100);
  let lo = Math.min(...vals, 0), hi = Math.max(...vals, 0);
  const pad = Math.max(0.25, (hi - lo) * 0.18); lo -= pad; hi += pad;
  const x = k => L + (infos.length > 1 ? k / (infos.length - 1) : 0.5) * (W - L - Rm);
  const y = v => T + (hi - v) / (hi - lo) * (H - T - B);
  const colorOf = new Map();
  infos.forEach(i => { const m = i.pv[0]; if (!colorOf.has(m)) colorOf.set(m, MOVE_COLORS[colorOf.size % MOVE_COLORS.length]); });
  const ticks = [lo + pad, 0, hi - pad].filter((v, i, a) => a.indexOf(v) === i);
  let g = ticks.map(v => `<line x1="${L}" x2="${W - Rm}" y1="${y(v)}" y2="${y(v)}" stroke="${v === 0 ? '#6b7385' : '#343946'}" stroke-dasharray="${v === 0 ? '' : '2 4'}"/>
    <text x="${L - 6}" y="${y(v) + 4}" text-anchor="end" font-size="10" fill="#9aa2b4">${v > 0 ? '+' : ''}${v.toFixed(1)}</text>`).join('');
  g += `<polyline fill="none" stroke="#596178" stroke-width="1.5" points="${infos.map((_, k) => `${x(k).toFixed(1)},${y(vals[k]).toFixed(1)}`).join(' ')}"/>`;
  const step = Math.ceil(infos.length / 12);
  infos.forEach((i, k) => {
    const changed = k === 0 || infos[k - 1].pv[0] !== i.pv[0];
    if (changed && k > 0) g += `<line x1="${x(k)}" x2="${x(k)}" y1="${T}" y2="${H - B}" stroke="${colorOf.get(i.pv[0])}" stroke-opacity=".35" stroke-dasharray="3 3"/>`;
    g += `<circle cx="${x(k).toFixed(1)}" cy="${y(vals[k]).toFixed(1)}" r="${changed ? 5 : 3.6}" fill="${colorOf.get(i.pv[0])}" stroke="#282b33" stroke-width="1.5"><title>depth ${i.depth}: ${i.pv[0]} ${vals[k].toFixed(2)}</title></circle>`;
    if (k % step === 0 || k === infos.length - 1) g += `<text x="${x(k)}" y="${H - 6}" text-anchor="middle" font-size="10" fill="#9aa2b4">${i.depth}</text>`;
  });
  return { svg: `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Evaluation by search depth">${g}</svg>`, colorOf };
}

function treeSvg(data, rows) {
  const W = 392, RH = 34, T = 8, H = T * 2 + rows.length * RH, X0 = 50, CW = 74, PW = 62, PH = 22;
  const rootY = H / 2;
  let g = `<rect x="2" y="${rootY - 13}" width="40" height="26" rx="13" fill="#191b20" stroke="#596178"/><text x="22" y="${rootY + 4}" text-anchor="middle" font-size="10.5" fill="#c9cfdb">now</text>`;
  rows.forEach((row, r) => {
    const yc = T + r * RH + RH / 2, chosen = row.move === data.bestmove;
    const line = lineToSan(data.fen, row.pv).slice(0, 4);
    const col = chosen ? 'var(--accent)' : '#596178';
    g += `<path d="M42,${rootY} C${X0 - 4},${rootY} ${X0 - 12},${yc} ${X0},${yc}" fill="none" stroke="${col}" stroke-width="${chosen ? 2.4 : 1.4}"/>`;
    line.forEach((m, k) => {
      const xx = X0 + k * CW;
      if (k > 0) g += `<line x1="${xx - (CW - PW)}" x2="${xx}" y1="${yc}" y2="${yc}" stroke="${col}" stroke-width="${chosen ? 2.4 : 1.4}"/>`;
      const white = m.color === 'w';
      g += `<rect x="${xx}" y="${yc - PH / 2}" width="${PW}" height="${PH}" rx="6" fill="${white ? '#eef0f4' : '#101115'}" stroke="${chosen && k === 0 ? 'var(--accent)' : '#596178'}" stroke-width="${chosen && k === 0 ? 2.4 : 1}"/>`
         + `<text x="${xx + PW / 2}" y="${yc + 4}" text-anchor="middle" font-size="11.5" font-weight="700" fill="${white ? '#1c1e24' : '#eceef3'}">${esc(m.san)}</text>`;
    });
    const sc = fmtEval(row.score, row.mate);
    g += `<text x="${W - 2}" y="${yc + 4}" text-anchor="end" font-size="11.5" font-weight="700" fill="${chosen ? '#a99cff' : '#c9cfdb'}">${sc}</text>`;
  });
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Lines the engine weighed">${g}</svg>`;
}

function renderEngineTab() {
  const el = $('#tab-engine');
  if (!G) { el.innerHTML = `<p class="muted">Play or load a game first.</p>`; return; }
  const idx = insightIndex(), data = insightCache.get(idx + ':' + G.moves.length);
  if (!data) { el.innerHTML = `<p class="muted"><span class="spinner"></span>Loading…</p>`; queueMicrotask(loadInsight); return; }
  const turn = data.fen.split(' ')[1], side = turn === 'w' ? 'White' : 'Black';
  const head = `<h3>${data.played ? `Move ${moveLabel(idx)} ${esc(data.played.san)}` : 'Current position'} · ${side} to move</h3>`;
  if (data.over) { el.innerHTML = head + `<p class="muted">The game is over in this position.</p>`; return; }
  if (data.stage === 'error') { el.innerHTML = head + `<div class="card">Could not analyse this position: ${esc(data.error)}</div>`; return; }
  if (!data.infos) { el.innerHTML = head + `<p class="muted"><span class="spinner"></span>Searching this position…</p>`; return; }

  const infos = data.infos, last = infos[infos.length - 1];
  const bestSan = sanOf(data.fen, data.bestmove);
  const changes = changesOfMind(infos);
  let settled = infos.length - 1; while (settled > 0 && infos[settled - 1].pv[0] === last.pv[0]) settled--;
  const { svg: chart, colorOf } = depthChart(infos);
  const legend = [...colorOf.entries()].map(([m, c]) => `<span><i style="background:${c}"></i>${esc(sanOf(data.fen, m))}</span>`).join('');
  const playedOther = data.played && data.played.uci !== data.bestmove;
  const srcNote = data.source === 'game'
    ? 'This is the search the engine ran when it made this move in the game. The board shows the position it was looking at.'
    : `Fresh ${INSIGHT_MS / 1000}-second search of the position on the board${data.played ? (playedOther ? `. The move played was ${esc(data.played.san)} (amber arrow); the engine now prefers ${esc(bestSan)} (violet arrow).` : '. It agrees with the move played (amber arrow).') : '.'}`;

  let html = head + keyDecisionsHtml(idx) + `<div class="card">
      <div class="row"><div style="font-size:24px;font-weight:750">${esc(bestSan)}</div>
        <span class="evalpill ${infoCp(last) >= 0 ? 'w' : 'b'}">${fmtEval(infoCp(last), last.mate)}</span>
        <span class="muted small">for ${side}</span></div>
      <div class="small muted" style="margin-top:4px">${srcNote}</div>
      <div class="stat-row">
        <div class="stat"><b>${last.depth}</b><span>depth</span></div>
        <div class="stat"><b>${fmtNodes(last.nodes)}</b><span>positions</span></div>
        <div class="stat"><b>${last.time != null ? (last.time / 1000).toFixed(2) + 's' : '–'}</b><span>time</span></div>
        <div class="stat"><b>${changes}</b><span>changes of mind</span></div>
      </div></div>

    <div class="card"><h3>Depth by depth</h3>${chart}
      <div class="legend">${legend}</div>
      <div class="small muted" style="margin-top:6px">Each dot is one deeper pass; its colour is the move preferred at that depth and its height the score for ${side}.
        ${changes ? `It settled on ${esc(bestSan)} at depth ${infos[settled].depth}.` : `${esc(bestSan)} was the first choice at every depth.`}</div></div>`;

  if (data.candidates) {
    const cands = data.candidates, top = cands[0].score;
    const shown = showAllCands ? cands : cands.slice(0, 8);
    const width = c => clamp(100 - (winPct(top) - winPct(c.score)) * 2.2, 4, 100);
    html += `<div class="card"><h3>Candidate moves</h3>
      ${shown.map(c => `<div class="cand ${c.move === data.bestmove ? 'chosen' : ''} ${data.played && c.move === data.played.uci ? 'played' : ''}" data-act="cand" data-move="${c.move}">
          <span class="mv">${esc(sanOf(data.fen, c.move))}</span><span class="bar"><i style="width:${width(c)}%"></i></span><span class="sc">${fmtEval(c.score, c.mate)}</span></div>`).join('')}
      ${cands.length > 8 ? `<button class="btn ghost small block" style="margin-top:8px" data-act="toggle-cands">${showAllCands ? 'Show top 8' : `Show all ${cands.length} legal moves`}</button>` : ''}
      <div class="small muted" style="margin-top:8px">All ${cands.length} legal moves, each searched on its own to depth ${CAND_DEPTH}, so this ranking is shallower than the main search and can differ from it.
        Violet is the engine's choice${data.played ? '; ● marks the move played' : ''}. Hover for an arrow, click to see the line.</div></div>`;

    const rows = [];
    const chosen = cands.find(c => c.move === data.bestmove);
    if (chosen) rows.push(Object.assign({}, chosen, { pv: last.pv, score: infoCp(last), mate: last.mate }));
    for (const c of cands) if (rows.length < 5 && c.move !== data.bestmove) rows.push(c);
    html += `<div class="card"><h3>Lines it weighed</h3>${treeSvg(data, rows)}
      <div class="small muted" style="margin-top:6px">The chosen move and the strongest alternatives, with the replies the engine expects and the score at the end of each line.</div></div>`;
  } else {
    html += `<p class="muted"><span class="spinner"></span>Scoring every legal move…</p>`;
  }

  html += `<div class="card"><h3>Planned line</h3><div class="line">${lineChips(data.fen, last.pv, idx, 'data-src="insight"')}</div>
    <div class="small muted" style="margin-top:6px">What the engine expects both sides to play. Click a move to see the position.</div></div>`;

  if (data.evalTerms) {
    const terms = data.evalTerms.terms.filter(t => t.name !== 'Tempo');
    const maxAbs = Math.max(50, ...terms.map(t => Math.abs(t.net)));
    const names = { PST: 'Piece placement', 'Pieces/endgame': 'Outposts / endgame' };
    html += `<div class="card"><h3>Static evaluation</h3>
      ${terms.map(t => { const w = Math.abs(t.net) / maxAbs * 50;
        return `<div class="term"><span>${esc(names[t.name] || t.name)}</span><span class="track">${t.net ? `<i class="${t.net > 0 ? 'w' : 'b'}" style="width:${w}%"></i>` : ''}</span><span class="v">${fmtEval(t.net)}</span></div>`; }).join('')}
      <div class="small muted" style="margin-top:8px">How the position scores before any search, in pawns. Bars to the right favour White, to the left Black.
        The search then looks ahead from here; its result is the number at the top.</div></div>`;
  } else if (data.candidates) {
    html += `<p class="muted"><span class="spinner"></span>Reading the static evaluation…</p>`;
  }
  el.innerHTML = html;

  for (const row of $$('.cand', el)) {
    row.onmouseenter = () => { const m = row.dataset.move; extraArrows = [{ from: m.slice(0, 2), to: m.slice(2, 4), color: '#7c6cf0' }]; renderArrows(); };
    row.onmouseleave = () => { extraArrows = []; renderArrows(); };
  }
}

function previewLine(fen, uciMoves, k, firstIndex) {
  const line = lineToSan(fen, uciMoves).slice(0, k + 1);
  if (!line.length) return;
  const end = line[line.length - 1];
  preview = { fen: end.fen, from: end.from, to: end.to, label: `Line: ${line.map((m, j) => (j === 0 || m.color === 'w' ? moveLabel(firstIndex + j) + ' ' : '') + m.san).join(' ')}` };
  extraArrows = [];
  renderBoard(); renderPlayers(); renderEvalBar();
}

// ---- Games tab --------------------------------------------------------------------

const SAMPLE = {
  white: 'QuantumChess', black: '2500 bot', result: { score: '½-½', reason: 'repetition' },
  keys: [
    { i: 16, text: 'gives up the e-pawn for piece activity' },
    { i: 20, text: 'lets the pawn go; the drawing queen chase is already in its line' },
    { i: 36, text: 'starts the repetition instead of playing on a pawn down' },
  ],
  moves: 'e2e4 c7c5 g1f3 e7e6 b1c3 a7a6 d2d4 c5d4 f3d4 d8c7 c1g5 b7b5 d1f3 h7h6 g5e3 g8f6 e4e5 c8b7 f3g3 f6h5 g3g4 c7e5 d4f3 b7f3 g4f3 b8c6 e1c1 h5f6 h2h3 f8c5 e3f4 e5h5 g2g4 h5h4 f4g3 h4g5 g3f4 g5h4 f4g3 h4g5 g3f4'.split(' '),
};

function savedGames() { return load('qc.games', []); }

function saveGame() {
  if (!G || !G.moves.length) return;
  const rec = { id: G.id, date: G.date, human: G.human, level: G.level, white: G.white, black: G.black, startFen: G.startFen,
                result: G.result, review: G.review, keys: G.keys, moves: G.moves.map(m => (m.engine ? { uci: m.uci, engine: m.engine } : m.uci)) };
  let list = savedGames().filter(g => g.id !== G.id);
  list.unshift(rec);
  list = list.slice(0, 40);
  // Recorded searches are the bulky part; keep them only for recent games if space runs out.
  for (let keep = list.length; keep >= 0; keep--) {
    const slim = list.map((g, i) => (i < keep ? g : Object.assign({}, g, { moves: g.moves.map(m => (typeof m === 'string' ? m : m.uci)) })));
    if (store('qc.games', slim)) return;
  }
}

function openSaved(id) {
  const rec = savedGames().find(g => g.id === id);
  if (!rec) return;
  setGame(makeGame(JSON.parse(JSON.stringify(rec))), rec.result ? 0 : undefined);
  showSetup = false; tab = rec.result ? (rec.review ? 'review' : 'play') : 'play';
  renderAll();
  if (isLive()) engineTurn();
}

function importPgn(text) {
  const c = new Chess();
  try { c.loadPgn(text.trim()); } catch (e) { toast('Could not read that PGN: ' + e.message, 6000); return; }
  const hist = c.history({ verbose: true });
  if (!hist.length) { toast('That PGN has no moves.'); return; }
  const hd = (c.getHeaders ? c.getHeaders() : c.header()) || {};
  const map = { '1-0': '1-0', '0-1': '0-1', '1/2-1/2': '½-½' };
  const game = makeGame({ white: hd.White && hd.White !== '?' ? hd.White : 'White', black: hd.Black && hd.Black !== '?' ? hd.Black : 'Black',
    startFen: hist[0].before, moves: hist.map(m => m.from + m.to + (m.promotion || '')),
    result: { score: map[hd.Result] || '*', reason: (hd.Termination || 'imported game').toLowerCase() } });
  setGame(game, 0); showSetup = false; tab = 'review';
  saveGame(); renderAll();
}

function exportPgn() {
  const c = new Chess(G.startFen);
  for (const m of G.moves) c.move(parseUci(m.uci));
  const set = (k, v) => { try { (c.setHeader ? c.setHeader(k, v) : c.header(k, v)); } catch { /* header API differs */ } };
  set('White', G.white); set('Black', G.black); set('Date', G.date.slice(0, 10).replace(/-/g, '.'));
  set('Result', G.result ? G.result.score.replace('½-½', '1/2-1/2') : '*');
  return c.pgn();
}

function renderGamesTab() {
  const el = $('#tab-games'), list = savedGames();
  el.innerHTML = `
    <h3>Saved games</h3>
    ${list.length ? list.map(g => `<div class="game-item" data-act="open" data-id="${g.id}">
        <div><b>${esc(g.white)}</b> <span class="muted">vs</span> <b>${esc(g.black)}</b></div><div class="res">${g.result ? esc(g.result.score) : 'in progress'}</div>
        <div class="small muted">${new Date(g.date).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} · ${g.moves.length} plies${g.review ? ' · reviewed' : ''}</div>
        <div class="del" data-act="delete" data-id="${g.id}">delete</div></div>`).join('')
      : `<p class="muted">Games you play here are saved in this browser automatically.</p>`}
    <div style="height:10px"></div>
    <h3>Example</h3>
    <div class="game-item" data-act="sample"><div><b>QuantumChess</b> <span class="muted">vs</span> <b>2500 bot</b></div><div class="res">½-½</div>
      <div class="small muted">The engine's draw by repetition on chess.com, 2 Dec 2026 · 41 plies</div><div></div></div>
    <div style="height:10px"></div>
    <h3>Import a game (PGN)</h3>
    <textarea id="pgnIn" placeholder="Paste a PGN here, for example one downloaded from a game page"></textarea>
    <div class="actions"><button class="btn primary" data-act="import">Load for review</button>
      <button class="btn" data-act="copy-pgn" ${G && G.moves.length ? '' : 'disabled'}>Copy current game as PGN</button></div>
    <p class="small muted" style="margin-top:16px">Rules and notation: chess.js (BSD-2-Clause). Piece images: “cburnett” set by Colin M.L. Burnett (GPLv2+).
      Accuracy uses the win-probability model published by Lichess.</p>`;
}

// ---- click handling for all tab bodies -------------------------------------------

document.querySelector('.panel').addEventListener('click', e => {
  const seg = e.target.closest('[data-seg] button');
  if (seg) {
    settings[seg.parentElement.dataset.seg] = seg.dataset.v; store('qc.settings', settings); renderTabs(); return;
  }
  const t = e.target.closest('[data-act]'); if (!t) return;
  switch (t.dataset.act) {
    case 'start': newGame(); break;
    case 'new': showSetup = true; tab = 'play'; renderTabs(); break;
    case 'cancel-setup': showSetup = false; renderTabs(); break;
    case 'goto': setView(Number(t.dataset.i), false); break;
    case 'takeback': takeBack(); break;
    case 'resign': resign(); break;
    case 'go-review': setTab('review'); if (!G.review) startReview(); break;
    case 'start-review': startReview(); break;
    case 'redo-review': G.review = null; renderAll(); break;
    case 'cancel-review': if (reviewRun) reviewRun.cancelled = true; reviewRun = null; renderTabs(); break;
    case 'next-key': nextKeyMoment(); break;
    case 'explain': setTab('engine'); break;
    case 'toggle-cands': showAllCands = !showAllCands; renderEngineTab(); break;
    case 'preview': {
      const k = Number(t.dataset.k);
      if (t.dataset.src === 'review') { const i = view - 1; previewLine(fenAt(i), G.review.pos[i].pv, k, i); }
      else { const d = insightCache.get(insightIndex() + ':' + G.moves.length); if (d) previewLine(d.fen, d.infos[d.infos.length - 1].pv, k, d.idx); }
      break;
    }
    case 'cand': {
      const d = insightCache.get(insightIndex() + ':' + G.moves.length);
      const c = d && d.candidates && d.candidates.find(x => x.move === t.dataset.move);
      if (c) previewLine(d.fen, c.pv, Math.min(c.pv.length, 6) - 1, d.idx);
      break;
    }
    case 'open': if (!e.target.closest('[data-act="delete"]')) openSaved(t.dataset.id); break;
    case 'delete': store('qc.games', savedGames().filter(g => g.id !== t.dataset.id)); renderTabs(); e.stopPropagation(); break;
    case 'sample': setGame(makeGame({ white: SAMPLE.white, black: SAMPLE.black, result: SAMPLE.result, keys: SAMPLE.keys, moves: [...SAMPLE.moves], date: '2026-12-02T21:13:00Z' }), 0);
                   showSetup = false; tab = 'review'; renderAll(); break;
    case 'import': importPgn($('#pgnIn').value); break;
    case 'copy-pgn': navigator.clipboard.writeText(exportPgn()).then(() => toast('PGN copied.'), () => toast('Could not copy.')); break;
    default: break;
  }
});

// ===========================================================================
// Start-up
// ===========================================================================

async function init() {
  const st = $('#engineStatus');
  try {
    const r = await fetch('/api/status').then(x => x.json());
    engineName = (r.engine || 'QuantumChess').replace(/\s+\d[\d.]*$/, '') || 'QuantumChess';
    st.classList.add(r.running ? 'ok' : 'bad');
    $('.lbl', st).textContent = r.running ? (r.tablebases ? 'engine + TB' : 'engine on') : 'engine off';
    st.title = `${r.engine || 'engine'}${r.tablebases ? ' with endgame tablebases' : ''}`;
  } catch {
    st.classList.add('bad'); $('.lbl', st).textContent = 'offline';
    toast('Cannot reach the local server. Start it with: node app/server.js', 8000);
  }
  // Resume the most recent unfinished game, otherwise show the new-game form.
  const recent = savedGames()[0];
  if (recent && !recent.result && recent.human) { openSaved(recent.id); return; }
  setGame(makeGame({ white: 'White', black: 'Black' }));
  showSetup = true;
  renderAll();
}

init();
