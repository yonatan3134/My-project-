// Game rules for the mountain race. No network code here, so it can be tested on its own.
//
// Each viewer is a climber. Every coin a viewer sends lifts them one step up the mountain.
// The first climber to reach the summit wins. If a round timer is set and runs out first,
// the climber who is highest wins. The prize is a share (default: a third) of all coins
// sent during the round.

export const DEFAULT_SETTINGS = {
  summitCoins: 1000, // coins a single viewer needs to reach the top
  roundSeconds: 0, // 0 = no timer, the round ends only when someone reaches the top
  prizeShare: 1 / 3, // part of the round's coins that goes to the winner
  title: 'מירוץ ההר', // shown at the top of the stream screen
  sound: true, // play sounds on the stream screen
  autoNextSeconds: 0, // start a new round by itself this many seconds after a win (0 = off)
  social: true, // show likes, follows and shares on the stream screen
};

export function createGame(settings = {}) {
  return {
    settings: { ...DEFAULT_SETTINGS, ...settings },
    round: 0, // counts rounds, so screens know when a new one starts
    giftCount: 0,
    status: 'waiting', // waiting | running | finished
    climbers: {}, // userId -> { id, name, avatar, coins }
    totalCoins: 0,
    startedAt: null,
    endsAt: null,
    winner: null,
    lastGift: null,
  };
}

export function startRound(game, now = Date.now()) {
  game.status = 'running';
  game.round = (game.round || 0) + 1;
  game.giftCount = 0;
  game.climbers = {};
  game.totalCoins = 0;
  game.winner = null;
  game.lastGift = null;
  game.startedAt = now;
  game.endsAt = game.settings.roundSeconds > 0 ? now + game.settings.roundSeconds * 1000 : null;
  return game;
}

export function updateSettings(game, changes) {
  const s = game.settings;
  if (Number.isFinite(changes.summitCoins) && changes.summitCoins >= 1) s.summitCoins = Math.floor(changes.summitCoins);
  if (Number.isFinite(changes.roundSeconds) && changes.roundSeconds >= 0) s.roundSeconds = Math.floor(changes.roundSeconds);
  if (Number.isFinite(changes.prizeShare) && changes.prizeShare > 0 && changes.prizeShare <= 1) s.prizeShare = changes.prizeShare;
  if (typeof changes.title === 'string') s.title = changes.title.trim().slice(0, 40) || DEFAULT_SETTINGS.title;
  if (typeof changes.sound === 'boolean') s.sound = changes.sound;
  if (typeof changes.social === 'boolean') s.social = changes.social;
  if (Number.isFinite(changes.autoNextSeconds) && changes.autoNextSeconds >= 0) s.autoNextSeconds = Math.min(600, Math.floor(changes.autoNextSeconds));
  return game;
}

export function prizeCoins(game) {
  return Math.floor(game.totalCoins * game.settings.prizeShare);
}

export function ranking(game) {
  return Object.values(game.climbers).sort((a, b) => b.coins - a.coins || a.reachedAt - b.reachedAt);
}

// Adds a gift. Returns what happened so the screen can react:
// { counted: false } when no round is running, otherwise the climber and whether they won.
export function addGift(game, gift, now = Date.now()) {
  if (game.status !== 'running') return { counted: false };
  const coins = Math.max(0, Math.floor(gift.coins));
  if (!gift.userId || coins === 0) return { counted: false };

  let climber = game.climbers[gift.userId];
  if (!climber) {
    climber = { id: gift.userId, name: gift.name || gift.userId, avatar: gift.avatar || '', coins: 0, reachedAt: now };
    game.climbers[gift.userId] = climber;
  }
  if (gift.name) climber.name = gift.name;
  if (gift.avatar) climber.avatar = gift.avatar;
  climber.coins += coins;
  climber.gifts = (climber.gifts || 0) + 1;
  game.giftCount = (game.giftCount || 0) + 1;
  climber.reachedAt = now; // ties go to whoever got there first
  game.totalCoins += coins;
  game.lastGift = { userId: gift.userId, name: climber.name, giftName: gift.giftName || '', coins, image: gift.image || '', at: now };

  let won = false;
  if (climber.coins >= game.settings.summitCoins) {
    finish(game, climber, now);
    won = true;
  }
  return { counted: true, climber, won };
}

// Ends the round when the timer has run out. Returns true if it ended now.
export function checkTimer(game, now = Date.now()) {
  if (game.status !== 'running' || !game.endsAt || now < game.endsAt) return false;
  finish(game, ranking(game)[0] || null, now);
  return true;
}

export function finish(game, climber, now = Date.now()) {
  game.status = 'finished';
  game.endsAt = null;
  game.winner = climber
    ? { id: climber.id, name: climber.name, avatar: climber.avatar, coins: climber.coins, prize: prizeCoins(game), totalCoins: game.totalCoins, at: now }
    : null;
  return game;
}
