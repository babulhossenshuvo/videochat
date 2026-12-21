'use strict';

/**
 * Random video chat server.
 *
 * - Serves the web client from /public
 * - Matches two waiting users at random (in-memory queue)
 * - Relays WebRTC signaling (offer / answer / ICE) between the pair
 * - Relays text chat
 * - Report system: an IP reported by REPORTS_TO_BAN different users is banned for BAN_HOURS
 *
 * Video and audio go peer-to-peer (WebRTC), so the server only carries tiny
 * signaling messages. That is what keeps hosting free.
 */

const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || undefined; // e.g. 127.0.0.1 behind nginx; default: all interfaces
const REPORTS_TO_BAN = Number(process.env.REPORTS_TO_BAN) || 3;
const BAN_HOURS = Number(process.env.BAN_HOURS) || 24;
const MAX_MSG_LEN = 500;
const MSG_LIMIT = 8; // messages allowed ...
const MSG_WINDOW_MS = 5000; // ... per this window

const app = express();
app.set('trust proxy', true);
app.use(express.static(path.join(__dirname, 'public')));

// ICE servers for WebRTC. Free Google STUN works for most users.
// Add a TURN server (free tiers exist) through env vars so users behind
// strict mobile / office networks can connect too.
app.get('/ice', (req, res) => {
  const iceServers = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  ];
  if (process.env.TURN_URLS) {
    iceServers.push({
      urls: process.env.TURN_URLS.split(',').map((u) => u.trim()).filter(Boolean),
      username: process.env.TURN_USERNAME || '',
      credential: process.env.TURN_CREDENTIAL || '',
    });
  }
  res.json({ iceServers });
});

app.get('/health', (req, res) => res.send('ok'));

const server = http.createServer(app);
// Short ping settings so a phone that went to sleep is dropped from the
// queue in ~20 s instead of ~45 s, and nobody gets matched with it.
const io = new Server(server, {
  maxHttpBufferSize: 100 * 1024,
  pingInterval: 10000,
  pingTimeout: 10000,
});

const waiting = []; // socket ids waiting for a partner, oldest first
const partners = new Map(); // socket id -> partner socket id
const bans = new Map(); // ip -> ban expiry (ms timestamp)
const reports = new Map(); // reported ip -> Set of reporter ips

function clientIp(socket) {
  const fwd = socket.handshake.headers['x-forwarded-for'];
  return (fwd ? fwd.split(',')[0] : socket.handshake.address || '').trim();
}

function banHoursLeft(ip) {
  const until = bans.get(ip);
  if (!until) return 0;
  if (Date.now() >= until) {
    bans.delete(ip);
    return 0;
  }
  return Math.ceil((until - Date.now()) / 3600000);
}

function removeFromQueue(id) {
  const i = waiting.indexOf(id);
  if (i !== -1) waiting.splice(i, 1);
}

// Ends the current pair (if any) and tells the other side.
function endChat(socket) {
  const partnerId = partners.get(socket.id);
  if (!partnerId) return;
  partners.delete(socket.id);
  partners.delete(partnerId);
  io.to(partnerId).emit('partner-left');
}

function pair(a, b) {
  partners.set(a.id, b.id);
  partners.set(b.id, a.id);
  a.data.lastPartner = b.id;
  b.data.lastPartner = a.id;
  // The newest arrival creates the WebRTC offer.
  a.emit('matched', { initiator: true });
  b.emit('matched', { initiator: false });
}

function findPartner(socket) {
  const hours = banHoursLeft(socket.data.ip);
  if (hours) {
    socket.emit('banned', { hours });
    return;
  }
  endChat(socket);
  removeFromQueue(socket.id);

  // Drop sockets that are gone, then prefer someone other than the last partner.
  for (let i = waiting.length - 1; i >= 0; i--) {
    if (!io.sockets.sockets.has(waiting[i])) waiting.splice(i, 1);
  }
  // Never pair people where one reported the other.
  const allowed = (id) => {
    const other = io.sockets.sockets.get(id);
    return id !== socket.id && !socket.data.avoid.has(id) && !other.data.avoid.has(socket.id);
  };
  let idx = waiting.findIndex(
    (id) => allowed(id) && id !== socket.data.lastPartner && io.sockets.sockets.get(id).data.lastPartner !== socket.id
  );
  if (idx === -1) idx = waiting.findIndex(allowed); // nobody else online: allow a rematch

  if (idx === -1) {
    waiting.push(socket.id);
    socket.emit('waiting');
    return;
  }
  const [otherId] = waiting.splice(idx, 1);
  pair(socket, io.sockets.sockets.get(otherId));
  console.log(`[match] paired, ${waiting.length} still waiting, ${io.engine.clientsCount} online`);
}

function handleReport(socket) {
  const partnerId = partners.get(socket.id);
  if (!partnerId) return;
  const partner = io.sockets.sockets.get(partnerId);
  endChat(socket);
  socket.data.avoid.add(partnerId);
  socket.emit('reported');
  if (!partner) return;

  const ip = partner.data.ip;
  if (!reports.has(ip)) reports.set(ip, new Set());
  const reporters = reports.get(ip);
  reporters.add(socket.data.ip);
  console.log(`[report] ${ip} reported (${reporters.size}/${REPORTS_TO_BAN})`);

  if (reporters.size >= REPORTS_TO_BAN) {
    bans.set(ip, Date.now() + BAN_HOURS * 3600000);
    reports.delete(ip);
    console.log(`[ban] ${ip} banned for ${BAN_HOURS}h`);
    for (const s of io.sockets.sockets.values()) {
      if (s.data.ip !== ip) continue;
      endChat(s);
      removeFromQueue(s.id);
      s.emit('banned', { hours: BAN_HOURS });
      s.disconnect(true);
    }
  }
}

io.on('connection', (socket) => {
  socket.data.ip = clientIp(socket);
  socket.data.msgTimes = [];
  socket.data.avoid = new Set(); // socket ids this user reported

  const hours = banHoursLeft(socket.data.ip);
  if (hours) {
    socket.emit('banned', { hours });
    socket.disconnect(true);
    return;
  }

  socket.emit('online', io.engine.clientsCount);

  socket.on('find', () => findPartner(socket));

  // Safe re-join: only queues the user if they are neither waiting nor
  // chatting, so it can never end a fresh match. The client sends it after
  // reconnecting, after waking up, and every few seconds while searching.
  socket.on('ensure-queue', () => {
    if (partners.has(socket.id) || waiting.includes(socket.id)) return;
    findPartner(socket);
  });

  socket.on('stop', () => {
    endChat(socket);
    removeFromQueue(socket.id);
  });

  socket.on('signal', (data) => {
    const partnerId = partners.get(socket.id);
    if (partnerId && data && typeof data === 'object') io.to(partnerId).emit('signal', data);
  });

  socket.on('chat', (text) => {
    const partnerId = partners.get(socket.id);
    if (!partnerId || typeof text !== 'string') return;
    const msg = text.trim().slice(0, MAX_MSG_LEN);
    if (!msg) return;
    const now = Date.now();
    socket.data.msgTimes = socket.data.msgTimes.filter((t) => now - t < MSG_WINDOW_MS);
    if (socket.data.msgTimes.length >= MSG_LIMIT) return;
    socket.data.msgTimes.push(now);
    io.to(partnerId).emit('chat', msg);
  });

  socket.on('typing', (isTyping) => {
    const partnerId = partners.get(socket.id);
    if (partnerId) io.to(partnerId).emit('typing', Boolean(isTyping));
  });

  socket.on('report', () => handleReport(socket));

  socket.on('disconnect', (reason) => {
    if (reason === 'ping timeout') console.log('[drop] unresponsive client removed (ping timeout)');
    endChat(socket);
    removeFromQueue(socket.id);
  });
});

// Online counter for the header: at most one broadcast per second.
let onlineTimer = null;
function broadcastOnline() {
  if (onlineTimer) return;
  onlineTimer = setTimeout(() => {
    onlineTimer = null;
    io.emit('online', io.engine.clientsCount);
  }, 1000);
}
io.on('connection', (socket) => {
  broadcastOnline();
  socket.on('disconnect', broadcastOnline);
});

server.listen(PORT, HOST, () => {
  console.log(`VideoChat running on http://localhost:${PORT}`);
});
