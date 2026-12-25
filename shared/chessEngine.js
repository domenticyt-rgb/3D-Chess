// Shared standard chess rules engine (identical to client index.html).
// Square 0 = a1. A state is plain JSON and never mutated by an action.
const files = 'abcdefgh', promotions = ['q', 'r', 'b', 'n'];
const square = i => files[i & 7] + (1 + (i >> 3));
const index = s => files.indexOf(s[0]) + 8 * (Number(s[1]) - 1);
const other = c => c === 'w' ? 'b' : 'w';
const side = p => !p ? null : p === p.toUpperCase() ? 'w' : 'b';
const colored = (p, c) => c === 'w' ? p.toUpperCase() : p;
const ortho = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const diag = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
const around = ortho.concat(diag);
const leaps = diag.flatMap(([x, y]) => [[2 * x, y], [x, 2 * y]]);

function step(i, dx, dy) {
  const x = (i & 7) + dx, y = (i >> 3) + dy;
  return x < 0 || x > 7 || y < 0 || y > 7 ? -1 : x + 8 * y;
}

function attacked(b, i, c) {
  for (const [x, y] of leaps) if (b[step(i, x, y)] === colored('n', c)) return true;
  for (const [x, y] of around) {
    let j = i;
    for (let n = 1; (j = step(j, x, y)) >= 0; n++) {
      const p = b[j];
      if (!p) continue;
      if (side(p) === c) {
        const t = p.toLowerCase();
        if (t === 'q' || t === (x * y ? 'b' : 'r') || n === 1 && (t === 'k' || t === 'p' && x && y === (c === 'w' ? -1 : 1))) return true;
      }
      break;
    }
  }
  return false;
}

const danger = (b, c) => attacked(b, b.indexOf(colored('k', c)), other(c));

function simulate(s, m) {
  const b = s.board.slice();
  b[m.from] = '';
  if (m.ep) b[m.victim] = '';
  if (m.rook != null) { b[m.rookTo] = b[m.rook]; b[m.rook] = ''; }
  b[m.to] = m.promo ? colored(m.promo, s.turn) : m.piece;
  return b;
}

function legal(s, only) {
  if (s.result) return [];
  const b = s.board, c = s.turn, enemy = other(c), all = [];
  for (let i = 0; i < 64; i++) {
    if (only != null && i !== only || side(b[i]) !== c) continue;
    const piece = b[i], t = piece.toLowerCase();
    function add(j, extra = {}) {
      if (j < 0 || side(b[j]) === c || b[j] === colored('k', enemy)) return;
      const victim = extra.ep ? j + (c === 'w' ? -8 : 8) : j;
      const m = { from: i, to: j, piece, victim, captured: b[victim], ...extra };
      if (danger(simulate(s, m), c)) return;
      if (t === 'p' && (j < 8 || j >= 56)) for (const promo of promotions) all.push({ ...m, promo });
      else all.push(m);
    }
    if (t === 'p') {
      const d = c === 'w' ? 1 : -1, j = step(i, 0, d);
      if (j >= 0 && !b[j]) {
        add(j);
        if ((i >> 3) === (d > 0 ? 1 : 6) && !b[j + 8 * d]) add(j + 8 * d);
      }
      for (const x of [-1, 1]) {
        const k = step(i, x, d);
        if (k >= 0 && side(b[k]) === enemy) add(k);
        else if (k >= 0 && k === s.ep && b[k - 8 * d] === colored('p', enemy)) add(k, { ep: true });
      }
    } else if (t === 'k' || t === 'n') {
      for (const [x, y] of t === 'k' ? around : leaps) add(step(i, x, y));
      if (t === 'k' && i === (c === 'w' ? 4 : 60) && !danger(b, c)) {
        for (const d of [-1, 1]) {
          const rook = i + (d > 0 ? 3 : -4);
          if (!s.rights.includes(colored(d > 0 ? 'k' : 'q', c)) || b[rook] !== colored('r', c)) continue;
          if (b[i + d] || b[i + 2 * d] || d < 0 && b[i - 3]) continue;
          if (!danger(simulate(s, { from: i, to: i + d, piece }), c)) add(i + 2 * d, { rook, rookTo: i + d });
        }
      }
    } else {
      for (const [x, y] of t === 'q' ? around : t === 'r' ? ortho : diag) {
        let j = i;
        while ((j = step(j, x, y)) >= 0) { add(j); if (b[j]) break; }
      }
    }
  }
  return all;
}

function placement(b) {
  return Array.from({ length: 8 }, (_, r) => b.slice(56 - 8 * r, 64 - 8 * r).map(p => p || '1').join('').replace(/1+/g, x => x.length)).join('/');
}

function fen(s) {
  return [placement(s.board), s.turn, s.rights || '-', s.ep < 0 ? '-' : square(s.ep), s.half, s.full].join(' ');
}

function key(s, moves) {
  return [placement(s.board), s.turn, s.rights, moves.some(m => m.ep) ? square(s.ep) : '-'].join(' ');
}

function insufficient(b) {
  const a = b.map((p, i) => [p.toLowerCase(), i]).filter(([p]) => p && p !== 'k');
  return a.length === 0 || a.length === 1 && 'nb'.includes(a[0][0]) ||
    a.every(([p]) => p === 'b') && new Set(a.map(([, i]) => ((i & 7) + (i >> 3)) % 2)).size === 1;
}

function evaluate(s) {
  const moves = legal(s), k = key(s, moves), n = (s.counts[k] || 0) + 1;
  s.counts[k] = n;
  s.fen = fen(s);
  s.check = danger(s.board, s.turn);
  s.claim = n >= 3 ? 'Threefold repetition' : s.half >= 100 ? '50-move rule' : null;
  if (!moves.length) s.result = s.check ? 'Checkmate' : 'Stalemate';
  else if (insufficient(s.board)) s.result = 'Insufficient material';
  else if (n >= 5) s.result = 'Fivefold repetition';
  else if (s.half >= 150) s.result = '75-move rule';
  return s;
}

function initial(f = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1') {
  const [rows, turn, rights, ep, h, n] = f.split(' ');
  const board = rows.split('/').reverse().join('').replace(/[1-8]/g, d => ' '.repeat(+d)).split('').map(x => x.trim());
  return evaluate({ board, turn, rights: rights.replace('-', ''), ep: ep === '-' ? -1 : index(ep), half: +h, full: +n, history: [], counts: {}, result: null });
}

const notation = m => square(m.from) + square(m.to) + (m.promo || '');

function play(s, uci) {
  if (typeof uci !== 'string' || !/^([a-h][1-8]){2}[qrbn]?$/.test(uci)) throw Error('Invalid move');
  const m = legal(s, index(uci)).find(x => notation(x) === uci);
  if (!m) throw Error('Illegal move');
  const pawn = m.piece.toLowerCase() === 'p';
  let rights = s.rights;
  for (const [i, r] of [[0, 'Q'], [7, 'K'], [56, 'q'], [63, 'k']]) if (m.from === i || m.to === i) rights = rights.replace(r, '');
  if (m.piece === 'k') rights = rights.replace(/[kq]/g, '');
  if (m.piece === 'K') rights = rights.replace(/[KQ]/g, '');
  return evaluate({
    board: simulate(s, m), turn: other(s.turn), rights,
    ep: pawn && Math.abs(m.to - m.from) === 16 ? (m.from + m.to) / 2 : -1,
    half: pawn || m.captured ? 0 : s.half + 1, full: s.full + (s.turn === 'b' ? 1 : 0),
    history: [...s.history, { ...m, uci }], counts: pawn || m.captured || rights !== s.rights ? {} : { ...s.counts }, result: null
  });
}

function claimDraw(s, uci) {
  if (s.result) throw Error('Game over');
  const reason = uci ? play(s, uci).claim : s.claim;
  if (!reason) throw Error('Draw unavailable');
  return { ...s, result: reason, intended: uci || null };
}

function perft(s, d) {
  if (!d) return 1;
  const moves = legal(s);
  if (d === 1) return moves.length;
  return moves.reduce((n, m) => n + perft(play(s, notation(m)), d - 1), 0);
}

module.exports = { square, index, other, side, legal, fen, initial, notation, play, claimDraw, perft };
