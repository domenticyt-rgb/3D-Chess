const assert = require('assert');
const crypto = require('crypto');
const { io } = require('socket.io-client');
const { perft, initial } = require('./shared/chessEngine');

const URL = process.env.TEST_URL || 'http://localhost:3000';
const tok = () => crypto.randomBytes(32).toString('hex');

function emitReq(socket, payload) {
  return new Promise((resolve, reject) => {
    socket.timeout(10000).emit('request', payload, (err, res) => {
      if (err) return reject(err);
      resolve(res);
    });
  });
}

function waitState(socket, predicate) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for state')), 10000);
    const handler = (st) => {
      if (predicate(st)) {
        clearTimeout(timer);
        socket.off('state', handler);
        resolve(st);
      }
    };
    socket.on('state', handler);
  });
}

async function run() {
  // 1. Verify chess rules engine perft(3) === 8902
  const perft3 = perft(initial(), 3);
  assert.strictEqual(perft3, 8902, `Expected perft(3)=8902, got ${perft3}`);
  console.log('✓ Chess engine perft(3) = 8902 verified');

  const whiteToken = tok();
  const blackToken = tok();
  const outsiderToken = tok();

  const p1 = io(URL, { transports: ['websocket'] });
  const p2 = io(URL, { transports: ['websocket'] });
  await Promise.all([
    new Promise(r => p1.on('connect', r)),
    new Promise(r => p2.on('connect', r))
  ]);

  // 2. Player 1 creates room
  const created = await emitReq(p1, { type: 'create', token: whiteToken });
  assert(!created.error, created.error);
  const code = created.state.code;
  assert.match(code, /^[A-Z2-9]{6}$/);
  assert.strictEqual(created.state.seat, 'w');
  assert.strictEqual(created.state.ready, false);
  console.log(`✓ Player 1 created room ${code} (White)`);

  // 3. Player 2 joins with room code
  const p1Ready = waitState(p1, s => s.ready === true);
  const joined = await emitReq(p2, { type: 'join', code, token: blackToken });
  assert(!joined.error, joined.error);
  assert.strictEqual(joined.state.seat, 'b');
  assert.strictEqual(joined.state.ready, true);
  await p1Ready;
  console.log('✓ Player 2 joined room (Black) and Player 1 synced');

  // 4. Third player must be rejected
  const p3 = io(URL, { transports: ['websocket'] });
  await new Promise(r => p3.on('connect', r));
  const blocked = await emitReq(p3, { type: 'join', code, token: outsiderToken });
  assert.strictEqual(blocked.error, 'Room is full');
  p3.disconnect();
  console.log('✓ 3rd player correctly blocked (Room is full)');

  // 5. Real-time moves (4-move Scholar's mate!) + wrong-turn rejection
  const wrongTurn = await emitReq(p2, { type: 'move', rev: joined.state.rev, move: 'e7e5' });
  assert.strictEqual(wrongTurn.error, 'Not your turn');

  let rev = joined.state.rev;
  const moves = [
    [p1, p2, 'e2e4'],
    [p2, p1, 'e7e5'],
    [p1, p2, 'd1h5'],
    [p2, p1, 'b8c6'],
    [p1, p2, 'f1c4'],
    [p2, p1, 'g8f6'],
    [p1, p2, 'h5f7']
  ];
  for (const [mover, listener, move] of moves) {
    const seen = waitState(listener, s => s.game.history.at(-1)?.uci === move);
    const res = await emitReq(mover, { type: 'move', rev, move });
    assert(!res.error, `Move ${move} failed: ${res.error}`);
    rev = res.state.rev;
    await seen;
  }
  const finalCheck = await emitReq(p1, { type: 'join', code, token: whiteToken });
  assert.strictEqual(finalCheck.state.game.result, 'Checkmate');
  console.log('✓ Real-time 4-move Checkmate synced cleanly across both players');

  // 6. Disconnect & rejoin test for Black
  p2.disconnect();
  await new Promise(r => setTimeout(r, 150));
  const p2b = io(URL, { transports: ['websocket'] });
  await new Promise(r => p2b.on('connect', r));
  const rejoined = await emitReq(p2b, { type: 'join', code, token: blackToken });
  assert(!rejoined.error, rejoined.error);
  assert.strictEqual(rejoined.state.seat, 'b');
  assert.strictEqual(rejoined.state.game.result, 'Checkmate');
  console.log('✓ Disconnect & rejoin preserved exact seat and match state');

  // 7. Rematch swaps colors cleanly
  const r1 = await emitReq(p1, { type: 'rematch', rev: rejoined.state.rev });
  assert.strictEqual(r1.state.vote, 'w');
  const p1Round2 = waitState(p1, s => s.round === 2);
  const r2 = await emitReq(p2b, { type: 'rematch', rev: r1.state.rev });
  const p1St = await p1Round2;
  assert.strictEqual(r2.state.round, 2);
  assert.strictEqual(r2.state.seat, 'w', 'Former Black should now be White');
  assert.strictEqual(p1St.seat, 'b', 'Former White should now be Black');
  console.log('✓ Instant same-room Rematch swapped White/Black cleanly');

  p1.disconnect();
  p2b.disconnect();
  console.log('\nALL MULTIPLAYER TESTS PASSED!');
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
