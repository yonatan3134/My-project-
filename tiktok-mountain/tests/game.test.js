import test from 'node:test';
import assert from 'node:assert/strict';
import { createGame, startRound, addGift, checkTimer, prizeCoins, ranking } from '../game.js';

test('gifts before the round starts are not counted', () => {
  const g = createGame();
  assert.equal(addGift(g, { userId: 'a', coins: 5 }).counted, false);
  assert.equal(g.totalCoins, 0);
});

test('first to reach the summit wins a third of all coins', () => {
  const g = startRound(createGame({ summitCoins: 100 }));
  addGift(g, { userId: 'a', name: 'A', coins: 60 });
  addGift(g, { userId: 'b', name: 'B', coins: 90 });
  const r = addGift(g, { userId: 'a', name: 'A', coins: 50 });
  assert.equal(r.won, true);
  assert.equal(g.status, 'finished');
  assert.equal(g.winner.name, 'A');
  assert.equal(g.winner.totalCoins, 200);
  assert.equal(g.winner.prize, 66);
  assert.equal(addGift(g, { userId: 'b', coins: 50 }).counted, false);
});

test('when the timer ends, the highest climber wins', () => {
  const g = startRound(createGame({ summitCoins: 1000, roundSeconds: 60 }), 0);
  addGift(g, { userId: 'a', name: 'A', coins: 30 }, 1000);
  addGift(g, { userId: 'b', name: 'B', coins: 40 }, 2000);
  assert.equal(checkTimer(g, 59_000), false);
  assert.equal(checkTimer(g, 60_000), true);
  assert.equal(g.winner.name, 'B');
  assert.equal(g.winner.prize, 23);
});

test('ties go to whoever got there first', () => {
  const g = startRound(createGame(), 0);
  addGift(g, { userId: 'a', coins: 10 }, 1);
  addGift(g, { userId: 'b', coins: 10 }, 2);
  assert.equal(ranking(g)[0].id, 'a');
  assert.equal(prizeCoins(g), 6);
});

test('settings ignore bad values and keep good ones', async () => {
  const { updateSettings } = await import('../game.js');
  const g = createGame();
  updateSettings(g, { summitCoins: -5, roundSeconds: NaN, prizeShare: 2, title: '  ', sound: 'yes' });
  assert.equal(g.settings.summitCoins, 1000);
  assert.equal(g.settings.prizeShare, 1 / 3);
  assert.equal(g.settings.title, 'מירוץ ההר');
  assert.equal(g.settings.sound, true);
  updateSettings(g, { summitCoins: 500, roundSeconds: 90, prizeShare: 0.5, title: 'הקרב הגדול', sound: false });
  assert.deepEqual([g.settings.summitCoins, g.settings.roundSeconds, g.settings.prizeShare, g.settings.title, g.settings.sound], [500, 90, 0.5, 'הקרב הגדול', false]);
});

test('a new round clears the climbers and counts up', () => {
  const g = startRound(createGame());
  addGift(g, { userId: 'a', coins: 5 });
  startRound(g);
  assert.equal(g.round, 2);
  assert.equal(g.totalCoins, 0);
  assert.equal(Object.keys(g.climbers).length, 0);
});

test('auto next round and social settings are validated', async () => {
  const { updateSettings } = await import('../game.js');
  const g = createGame();
  assert.equal(g.settings.autoNextSeconds, 0);
  assert.equal(g.settings.social, true);
  updateSettings(g, { autoNextSeconds: 9999, social: false });
  assert.equal(g.settings.autoNextSeconds, 600);
  assert.equal(g.settings.social, false);
  updateSettings(g, { autoNextSeconds: -1 });
  assert.equal(g.settings.autoNextSeconds, 600);
});
