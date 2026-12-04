// Mountain race server: listens to gifts on a TikTok LIVE and sends the game state
// to the stream screen (for OBS / TikTok LIVE Studio) and to the control panel.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { TikTokLiveConnection, WebcastEvent, ControlEvent } from 'tiktok-live-connector';
import { createGame, startRound, addGift, checkTimer, finish, ranking, updateSettings, prizeCoins, DEFAULT_SETTINGS } from './game.js';

const dir = path.dirname(fileURLToPath(import.meta.url));
const START_PORT = Number(process.env.PORT) || 8080;
const dataDir = path.join(dir, 'data');
const stateFile = path.join(dataDir, 'state.json');
const winnersFile = path.join(dataDir, 'winners.json');
const configFile = path.join(dataDir, 'config.json'); // private: never sent to the screens
const supportersFile = path.join(dataDir, 'supporters.json'); // all-time totals per viewer

// ---------- saved state ----------
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, value) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, file);
  } catch (err) {
    console.error(`[save] could not save ${path.basename(file)}: ${err.message}`);
  }
}

const { username: savedUsername = '', ...savedGame } = readJson(stateFile, {});
const game = Object.assign(createGame(), savedGame);
game.settings = { ...DEFAULT_SETTINGS, ...(savedGame.settings || {}) };
let username = savedUsername;
let winners = readJson(winnersFile, []);
let config = readJson(configFile, {});
let supporters = readJson(supportersFile, {});
let nextRoundTimer = null;
let nextRoundAt = null;

const save = () => writeJson(stateFile, { ...game, username });
const saveWinners = () => writeJson(winnersFile, winners);
const saveSupporters = () => writeJson(supportersFile, supporters);

// Sends a one-off event (likes, follows...) to the screens, without the full state.
function emit(event) {
  const text = JSON.stringify(event);
  for (const client of wss.clients) if (client.readyState === 1) client.send(text);
}

// ---------- TikTok connection ----------
let connection = null;
let live = { status: 'offline', message: 'לא מחובר' }; // offline | connecting | connected | error
let wantConnected = false;
let retryTimer = null;
let retryDelay = 15_000;

function setLive(status, message, detail = '') {
  live = { status, message };
  console.log(`[tiktok] ${status}${username ? ' @' + username : ''}${detail ? ' - ' + detail : ''}`);
  broadcast();
}

async function connectTikTok(name) {
  stopConnection();
  username = String(name || '').trim().replace(/^https?:\/\/(www\.)?tiktok\.com\//i, '').replace(/^@/, '').replace(/[/?#].*$/, '');
  if (!username) return setLive('error', 'צריך להכניס שם משתמש');
  wantConnected = true;
  save();
  setLive('connecting', `מתחבר ל-@${username}...`);

  const options = { enableExtendedGiftInfo: true };
  if (config.signApiKey) options.signApiKey = config.signApiKey;
  let conn;
  try {
    conn = new TikTokLiveConnection(username, options);
  } catch (err) {
    return scheduleRetry(`שגיאה: ${err.message}`);
  }
  connection = conn;

  conn.on(WebcastEvent.GIFT, (data) => {
    if (connection !== conn) return;
    const details = data.giftDetails || {};
    const extra = data.extendedGiftInfo || {};
    // Gifts that can be sent in a streak arrive many times; count them once, when the streak ends.
    if (details.giftType === 1 && !data.repeatEnd) return;
    const perGift = details.diamondCount || extra.diamond_count || 0;
    const count = data.repeatCount || 1;
    handleGift({
      userId: data.user?.userId || data.user?.uniqueId,
      name: data.user?.nickname || data.user?.uniqueId,
      avatar: data.user?.profilePicture?.urls?.[0] || '',
      giftName: details.giftName || extra.name || 'מתנה',
      image: details.giftImage?.giftPictureUrl || extra.image?.url_list?.[0] || '',
      coins: perGift * count,
      count,
    });
  });
  conn.on(WebcastEvent.LIKE, (data) => {
    if (connection === conn) handleLike(data.user?.nickname || data.user?.uniqueId || '', data.likeCount || 1);
  });
  conn.on(WebcastEvent.FOLLOW, (data) => {
    if (connection === conn) emit({ type: 'social', kind: 'follow', name: data.user?.nickname || data.user?.uniqueId || '' });
  });
  conn.on(WebcastEvent.SHARE, (data) => {
    if (connection === conn) emit({ type: 'social', kind: 'share', name: data.user?.nickname || data.user?.uniqueId || '' });
  });
  conn.on(WebcastEvent.STREAM_END, () => {
    if (connection !== conn) return;
    wantConnected = false;
    stopConnection();
    setLive('offline', 'הלייב הסתיים');
  });
  conn.on(ControlEvent.DISCONNECTED, () => {
    if (connection !== conn) return;
    if (wantConnected) scheduleRetry('החיבור נפל');
    else setLive('offline', 'מנותק');
  });
  conn.on(ControlEvent.ERROR, (err) => {
    if (connection === conn) console.error('[tiktok] error:', err?.info || err?.message || err);
  });

  try {
    const state = await conn.connect();
    if (connection !== conn) return;
    retryDelay = 15_000;
    setLive('connected', `מחובר ל-@${username} ✓`);
    console.log(`[tiktok] room ${state.roomId}`);
  } catch (err) {
    if (connection !== conn) return;
    scheduleRetry(explainError(err), String(err?.message || err));
  }
}

function explainError(err) {
  const text = String(err?.message || err);
  if (err?.name === 'UserOfflineError' || /offline|not live|isn't online/i.test(text)) return `@${username} לא בלייב כרגע`;
  if (/room ?id/i.test(text)) return `לא מצאתי לייב פעיל של @${username}. ודא שאתה בלייב ושהשם נכון`;
  if (/not found|doesn't exist|user_not_found/i.test(text)) return `לא מצאתי את המשתמש @${username}`;
  if (/rate|429|limit/i.test(text)) return 'יותר מדי ניסיונות. אפשר להוסיף מפתח Euler בהגדרות המתקדמות';
  if (/ENOTFOUND|ECONN|ETIMEDOUT|network|socket/i.test(text)) return 'אין חיבור לאינטרנט';
  return `שגיאה: ${text.slice(0, 120)}`;
}

function scheduleRetry(message, detail = '') {
  const seconds = Math.round(retryDelay / 1000);
  setLive('error', `${message}. מנסה שוב בעוד ${seconds} שניות`, `${detail || 'failed'} (retry in ${seconds}s)`);
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => { if (wantConnected) connectTikTok(username); }, retryDelay);
  retryDelay = Math.min(retryDelay * 2, 120_000);
}

function stopConnection() {
  clearTimeout(retryTimer);
  const old = connection;
  connection = null;
  if (old) { try { old.disconnect(); } catch {} }
}

function disconnectTikTok() {
  wantConnected = false;
  retryDelay = 15_000;
  stopConnection();
  setLive('offline', 'מנותק');
}

// ---------- game ----------
// Likes come in many small events; they are added up and sent a few times a second.
let pendingLikes = 0, likeNames = [], likeTimer = null;
function handleLike(name, count) {
  pendingLikes += count;
  if (name && !likeNames.includes(name)) likeNames.push(name);
  if (likeTimer) return;
  likeTimer = setTimeout(() => {
    emit({ type: 'like', count: pendingLikes, names: likeNames.slice(0, 3) });
    pendingLikes = 0; likeNames = []; likeTimer = null;
  }, 400);
}

function handleGift(gift) {
  const result = addGift(game, gift);
  if (result.counted) {
    const s = supporters[gift.userId] || (supporters[gift.userId] = { id: gift.userId, name: gift.name, avatar: '', coins: 0, wins: 0 });
    s.name = gift.name || s.name;
    if (gift.avatar) s.avatar = gift.avatar;
    s.coins += Math.max(0, Math.floor(gift.coins));
    saveSupporters();
  }
  console.log(`[gift] ${gift.name}: ${gift.giftName}${gift.count > 1 ? ' x' + gift.count : ''} = ${gift.coins} coins${result.counted ? '' : ' (not counted: no round running)'}`);
  if (!result.counted) return;
  if (result.won) recordWinner();
  save();
  broadcast({ type: 'gift', gift: { ...game.lastGift, count: gift.count || 1, avatar: result.climber.avatar }, won: result.won });
}

function recordWinner() {
  if (!game.winner) return;
  winners.unshift({ ...game.winner, round: game.round, paid: false });
  winners = winners.slice(0, 200);
  saveWinners();
  console.log(`\n  *** WINNER: ${game.winner.name} - prize ${game.winner.prize} coins (of ${game.winner.totalCoins}) ***\n`);
  const s = supporters[game.winner.id];
  if (s) { s.wins = (s.wins || 0) + 1; saveSupporters(); }
  scheduleNextRound();
}

function scheduleNextRound() {
  clearTimeout(nextRoundTimer);
  nextRoundAt = null;
  const seconds = game.settings.autoNextSeconds;
  if (!seconds) return;
  nextRoundAt = Date.now() + seconds * 1000;
  nextRoundTimer = setTimeout(() => newRound(), seconds * 1000);
}

function newRound() {
  clearTimeout(nextRoundTimer);
  nextRoundAt = null;
  startRound(game);
  save();
  console.log(`[round] round ${game.round} started`);
  broadcast({ type: 'start' });
}

function endRound() {
  if (game.status !== 'running') return;
  finish(game, ranking(game)[0] || null);
  recordWinner();
  save();
  broadcast({ type: 'finished' });
}

setInterval(() => {
  if (checkTimer(game)) {
    recordWinner();
    save();
    broadcast({ type: 'finished' });
  }
}, 500);

function snapshot() {
  return {
    type: 'state',
    game: { ...game, ranking: ranking(game), prize: prizeCoins(game) },
    live,
    username,
    hasApiKey: Boolean(config.signApiKey),
    winners: winners.slice(0, 30),
    nextRoundAt,
    supporters: Object.values(supporters).sort((a, b) => b.coins - a.coins).slice(0, 10),
    unpaid: winners.filter((w) => !w.paid).reduce((sum, w) => sum + w.prize, 0),
    now: Date.now(),
  };
}

// ---------- web server ----------
const publicDir = path.join(dir, 'public');
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const server = http.createServer((req, res) => {
  let file;
  try { file = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400); return res.end(); }
  if (file === '/') file = '/control.html';
  if (file === '/overlay') file = '/overlay.html';
  const full = path.join(publicDir, path.normalize(file));
  if (!full.startsWith(publicDir + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, body) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': types[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(body);
  });
});

const wss = new WebSocketServer({ server, path: '/ws' });
function broadcast(event) {
  const messages = [JSON.stringify(snapshot())];
  if (event) messages.unshift(JSON.stringify(event));
  for (const client of wss.clients) {
    if (client.readyState === 1) for (const m of messages) client.send(m);
  }
}

let testCounter = 0;
wss.on('connection', (socket, req) => {
  // only this computer may control the game
  const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  socket.send(JSON.stringify(snapshot()));
  socket.on('message', (raw) => {
    if (!local) return;
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    switch (msg.action) {
      case 'connect': connectTikTok(msg.username); break;
      case 'disconnect': disconnectTikTok(); break;
      case 'start': newRound(); break;
      case 'stop': endRound(); break;
      case 'settings':
        updateSettings(game, {
          summitCoins: Number(msg.summitCoins), roundSeconds: Number(msg.roundSeconds), prizeShare: Number(msg.prizeShare),
          title: msg.title, sound: msg.sound, social: msg.social, autoNextSeconds: Number(msg.autoNextSeconds),
        });
        save(); broadcast(); break;
      case 'api-key':
        config.signApiKey = String(msg.key || '').trim();
        writeJson(configFile, config);
        broadcast(); break;
      case 'mark-paid': {
        const w = winners.find((x) => x.at === msg.at);
        if (w) { w.paid = Boolean(msg.paid); saveWinners(); broadcast(); }
        break;
      }
      case 'clear-winners': winners = []; saveWinners(); broadcast(); break;
      case 'clear-supporters': supporters = {}; saveSupporters(); broadcast(); break;
      case 'cancel-next': clearTimeout(nextRoundTimer); nextRoundAt = null; broadcast(); break;
      case 'test-like': handleLike(String(msg.name || 'צופה').slice(0, 30), 15); break;
      case 'test-follow': emit({ type: 'social', kind: 'follow', name: String(msg.name || 'צופה חדש').slice(0, 30) }); break;
      case 'test-share': emit({ type: 'social', kind: 'share', name: String(msg.name || 'צופה').slice(0, 30) }); break;
      case 'test-gift': {
        const name = String(msg.name || `צופה ${++testCounter}`).slice(0, 30);
        handleGift({ userId: 'test-' + name, name, giftName: String(msg.giftName || 'מתנה').slice(0, 30), coins: Number(msg.coins) || 1, image: '', count: 1 });
        break;
      }
    }
  });
});

function openBrowser(url) {
  if (process.env.OPEN_BROWSER !== '1') return;
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true }).unref(); } catch {}
}

function listen(port) {
  server.once('error', (err) => {
    if (err.code === 'EADDRINUSE' && port < START_PORT + 20) return listen(port + 1);
    console.error('Could not start the server:', err.message);
    process.exit(1);
  });
  server.listen(port, () => {
    console.log('');
    console.log('  ==============================================');
    console.log('  MOUNTAIN RACE is running');
    console.log(`  Control panel:          http://localhost:${port}`);
    console.log(`  Stream screen (OBS):    http://localhost:${port}/overlay`);
    console.log('  Keep this window open during the LIVE. Close it to stop.');
    console.log('  ==============================================');
    console.log('');
    openBrowser(`http://localhost:${port}`);
    if (username && process.env.AUTO_CONNECT !== '0') connectTikTok(username);
  });
}
listen(START_PORT);
