// Mountain race server: listens to gifts on a TikTok LIVE and sends the game state
// to the screen page (for OBS / TikTok LIVE Studio) and to the control panel.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { TikTokLiveConnection, WebcastEvent, ControlEvent } from 'tiktok-live-connector';
import { createGame, startRound, addGift, checkTimer, finish, ranking, updateSettings, prizeCoins } from './game.js';

const dir = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8080;
const dataDir = path.join(dir, 'data');
const stateFile = path.join(dataDir, 'state.json');
const winnersFile = path.join(dataDir, 'winners.json');
fs.mkdirSync(dataDir, { recursive: true });

// ---------- saved state ----------
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
const { username: savedUsername = '', ...savedGame } = readJson(stateFile, {});
const game = Object.assign(createGame(), savedGame);
let username = savedUsername;
let winners = readJson(winnersFile, []);

function writeJson(file, value) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2));
  } catch (err) {
    console.error(`[save] לא הצלחתי לשמור את ${path.basename(file)}: ${err.message}`);
  }
}
function save() { writeJson(stateFile, { ...game, username }); }

// ---------- TikTok connection ----------
let connection = null;
let live = { status: 'offline', message: 'לא מחובר' }; // offline | connecting | connected | error
let wantConnected = false;
let retryTimer = null;

function setLive(status, message) {
  live = { status, message };
  console.log(`[tiktok] ${status}: ${message}`);
  broadcast();
}

async function connectTikTok(name) {
  disconnectTikTok();
  username = String(name || '').trim().replace(/^@/, '');
  if (!username) return setLive('error', 'צריך להכניס שם משתמש');
  wantConnected = true;
  save();
  setLive('connecting', `מתחבר ל-@${username}...`);

  const conn = new TikTokLiveConnection(username, { enableExtendedGiftInfo: true });
  connection = conn;

  conn.on(WebcastEvent.GIFT, (data) => {
    const details = data.giftDetails || {};
    // Gifts that can be sent in a streak arrive many times; count them once, when the streak ends.
    if (details.giftType === 1 && !data.repeatEnd) return;
    const perGift = details.diamondCount || data.extendedGiftInfo?.diamond_count || 0;
    const count = data.repeatCount || 1;
    handleGift({
      userId: data.user?.userId || data.user?.uniqueId,
      name: data.user?.nickname || data.user?.uniqueId,
      avatar: data.user?.profilePicture?.urls?.[0] || '',
      giftName: details.giftName || data.extendedGiftInfo?.name || 'מתנה',
      image: details.giftImage?.giftPictureUrl || data.extendedGiftInfo?.image?.url_list?.[0] || '',
      coins: perGift * count,
    });
  });
  conn.on(WebcastEvent.STREAM_END, () => {
    wantConnected = false;
    setLive('offline', 'הלייב הסתיים');
  });
  conn.on(ControlEvent.DISCONNECTED, () => {
    if (connection !== conn) return;
    if (wantConnected) scheduleRetry('החיבור נפל, מנסה שוב');
    else setLive('offline', 'מנותק');
  });

  try {
    const state = await conn.connect();
    if (connection !== conn) return;
    setLive('connected', `מחובר ל-@${username} (חדר ${state.roomId})`);
  } catch (err) {
    if (connection !== conn) return;
    const text = String(err?.message || err);
    const offline = /offline|not live|UserOffline/i.test(text) || err?.name === 'UserOfflineError';
    scheduleRetry(offline ? `@${username} לא בלייב כרגע, מנסה שוב` : `שגיאה: ${text}`);
  }
}

function scheduleRetry(message) {
  setLive('error', `${message} בעוד 20 שניות`);
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => { if (wantConnected) connectTikTok(username); }, 20_000);
}

function disconnectTikTok() {
  wantConnected = false;
  clearTimeout(retryTimer);
  const old = connection;
  connection = null;
  if (old) { try { old.disconnect(); } catch {} }
  if (live.status !== 'offline') setLive('offline', 'מנותק');
}

// ---------- game ----------
function handleGift(gift) {
  const result = addGift(game, gift);
  console.log(`[gift] ${gift.name}: ${gift.giftName} (${gift.coins} מטבעות)${result.counted ? '' : ' - לא נספר, אין סיבוב פעיל'}`);
  if (!result.counted) return;
  if (result.won) recordWinner();
  save();
  broadcast({ type: 'gift', gift: game.lastGift, won: result.won });
}

function recordWinner() {
  if (!game.winner) return;
  winners.unshift(game.winner);
  winners = winners.slice(0, 100);
  writeJson(winnersFile, winners);
  console.log(`[winner] ${game.winner.name} זכה! פרס: ${game.winner.prize} מטבעות מתוך ${game.winner.totalCoins}`);
}

setInterval(() => {
  if (checkTimer(game)) {
    recordWinner();
    save();
    broadcast({ type: 'finished' });
  }
}, 1000);

function snapshot() {
  return {
    type: 'state',
    game: { ...game, ranking: ranking(game), prize: prizeCoins(game) },
    live,
    username,
    winners: winners.slice(0, 10),
    now: Date.now(),
  };
}

// ---------- web server ----------
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.mp3': 'audio/mpeg' };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  let file = url.pathname === '/' ? '/control.html' : url.pathname;
  if (file === '/overlay') file = '/overlay.html';
  const full = path.join(dir, 'public', path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
  if (!full.startsWith(path.join(dir, 'public'))) { res.writeHead(403); return res.end(); }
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

wss.on('connection', (socket) => {
  socket.send(JSON.stringify(snapshot()));
  socket.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    switch (msg.action) {
      case 'connect': connectTikTok(msg.username); break;
      case 'disconnect': disconnectTikTok(); break;
      case 'start': startRound(game); save(); broadcast({ type: 'start' }); break;
      case 'stop': // ends the round now: whoever is highest wins
        if (game.status === 'running') { finish(game, ranking(game)[0] || null); recordWinner(); save(); broadcast({ type: 'finished' }); }
        break;
      case 'settings':
        updateSettings(game, { summitCoins: Number(msg.summitCoins), roundSeconds: Number(msg.roundSeconds), prizeShare: Number(msg.prizeShare) });
        save(); broadcast(); break;
      case 'test-gift': // test button in the control panel
        handleGift({
          userId: 'test-' + String(msg.name || 'צופה').slice(0, 30),
          name: String(msg.name || 'צופה').slice(0, 30),
          giftName: String(msg.giftName || 'מתנת בדיקה').slice(0, 30),
          coins: Number(msg.coins) || 1,
        });
        break;
    }
  });
});

server.listen(PORT, () => {
  console.log('');
  console.log('  🏔️  מירוץ ההר פועל!');
  console.log(`  לוח בקרה:        http://localhost:${PORT}`);
  console.log(`  מסך לשידור (OBS): http://localhost:${PORT}/overlay`);
  console.log('');
  if (username && process.env.AUTO_CONNECT !== '0') {
    // reconnect to the last username after a restart
    connectTikTok(username);
  }
});
