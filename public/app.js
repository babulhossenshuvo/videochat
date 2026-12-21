'use strict';

const $ = (id) => document.getElementById(id);

const ui = {
  gate: $('gate'),
  ageCheck: $('ageCheck'),
  enterBtn: $('enterBtn'),
  gateError: $('gateError'),
  bannedModal: $('bannedModal'),
  bannedText: $('bannedText'),
  localVideo: $('localVideo'),
  remoteVideo: $('remoteVideo'),
  remoteOverlay: $('remoteOverlay'),
  remoteStatus: $('remoteStatus'),
  spinner: $('spinner'),
  messages: $('messages'),
  typing: $('typing'),
  chatForm: $('chatForm'),
  chatInput: $('chatInput'),
  sendBtn: $('sendBtn'),
  startBtn: $('startBtn'),
  stopBtn: $('stopBtn'),
  reportBtn: $('reportBtn'),
  micBtn: $('micBtn'),
  camBtn: $('camBtn'),
  onlineCount: $('onlineCount'),
};

const socket = io();

let localStream = null;
let iceConfig = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
let pc = null;
let pendingCandidates = [];
let state = 'idle'; // idle | searching | chatting
let typingTimer = null;
let remoteTypingTimer = null;
let matchTimer = null;
let lastNotice = { text: '', at: 0 };

const MATCH_CONNECT_TIMEOUT_MS = 20000; // give up on a match whose video never connects
const REJOIN_INTERVAL_MS = 5000; // while searching, re-check we are really in the queue

/* ---------- UI helpers ---------- */

function addMessage(text, who) {
  const el = document.createElement('div');
  el.className = `msg ${who}`;
  el.textContent = text; // textContent: never render stranger input as HTML
  ui.messages.appendChild(el);
  ui.messages.scrollTop = ui.messages.scrollHeight;
}

function clearMessages() {
  ui.messages.innerHTML = '';
}

// A system note that should survive into the next chat if a new match
// arrives right away (e.g. "Stranger has disconnected.").
function notice(text) {
  addMessage(text, 'sys');
  lastNotice = { text, at: Date.now() };
}

function showOverlay(text, loading) {
  ui.remoteStatus.innerHTML = text;
  ui.spinner.classList.toggle('hidden', !loading);
  ui.remoteOverlay.classList.remove('hidden');
}

function setState(next) {
  state = next;
  const chatting = state === 'chatting';
  ui.startBtn.textContent = state === 'idle' ? 'Start' : 'Next';
  ui.stopBtn.disabled = state === 'idle';
  ui.reportBtn.disabled = !chatting;
  ui.chatInput.disabled = !chatting;
  ui.sendBtn.disabled = !chatting;
  ui.typing.classList.add('hidden');

  if (state === 'idle') showOverlay('Press <b>Start</b> to meet someone new', false);
  if (state === 'searching') {
    showOverlay(socket.connected ? 'Looking for someone you can chat with…' : 'Connecting to server…', true);
  }
  if (chatting) showOverlay('Connecting video…', true);
}

/* ---------- WebRTC ---------- */

function closePeer() {
  clearTimeout(matchTimer);
  if (pc) {
    pc.ontrack = null;
    pc.onicecandidate = null;
    pc.onconnectionstatechange = null;
    pc.close();
    pc = null;
  }
  pendingCandidates = [];
  ui.remoteVideo.srcObject = null;
}

function createPeer(initiator) {
  closePeer();
  pc = new RTCPeerConnection(iceConfig);
  localStream.getTracks().forEach((track) => pc.addTrack(track, localStream));
  // Without a microphone we still want to hear the stranger.
  if (initiator && localStream.getAudioTracks().length === 0) {
    pc.addTransceiver('audio', { direction: 'recvonly' });
  }

  pc.onicecandidate = (e) => {
    if (e.candidate) socket.emit('signal', { candidate: e.candidate });
  };

  pc.ontrack = (e) => {
    ui.remoteVideo.srcObject = e.streams[0];
  };

  pc.onconnectionstatechange = () => {
    if (!pc) return;
    if (pc.connectionState === 'connected') {
      clearTimeout(matchTimer);
      ui.remoteOverlay.classList.add('hidden');
    } else if (pc.connectionState === 'failed') {
      notice('Video connection failed. Finding someone else…');
      findNext();
    }
  };
}

async function handleSignal(data) {
  if (!pc) return;
  try {
    if (data.sdp) {
      await pc.setRemoteDescription(data.sdp);
      for (const c of pendingCandidates) await pc.addIceCandidate(c);
      pendingCandidates = [];
      if (data.sdp.type === 'offer') {
        await pc.setLocalDescription(await pc.createAnswer());
        socket.emit('signal', { sdp: pc.localDescription });
      }
    } else if (data.candidate) {
      if (pc.remoteDescription) await pc.addIceCandidate(data.candidate);
      else pendingCandidates.push(data.candidate);
    }
  } catch (err) {
    console.error('Signal error', err);
  }
}

/* ---------- Actions ---------- */

// Leave the current chat (if any) and look for someone new.
function findNext() {
  closePeer();
  setState('searching');
  if (socket.connected) socket.emit('find');
  // If offline, the 'connect' handler re-joins the queue once we are back.
}

// Safe "make sure I'm in the queue": the server ignores it if we are already
// waiting or chatting, so it can be sent any time without breaking a match.
function rejoinQueue() {
  if (state === 'searching' && socket.connected) socket.emit('ensure-queue');
}

function stopChat() {
  closePeer();
  socket.emit('stop');
  if (state === 'chatting') addMessage('You have disconnected.', 'sys');
  setState('idle');
}

// Turns a getUserMedia error into a message that says how to fix it.
function mediaErrorMessage(err) {
  switch (err && err.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Camera access is blocked for this site. Tap the lock icon (🔒) next to the address, set Camera and Microphone to "Allow", then press the button again. On a Mac, also check System Settings → Privacy & Security → Camera.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No camera was found on this device. Connect a webcam, or open this link on your phone.';
    case 'NotReadableError':
    case 'AbortError':
      return 'Your camera is busy in another app or browser tab (Zoom, WhatsApp, another VideoChat tab…). Close it and press the button again.';
    default:
      return 'Could not start your camera. Please allow camera access and press the button again.';
  }
}

// Camera + microphone, falling back to camera only (e.g. a webcam with no
// microphone, or a camera that rejects our size hints).
async function getLocalMedia() {
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
      audio: { echoCancellation: true, noiseSuppression: true },
    });
  } catch (err) {
    if (err.name === 'NotAllowedError' || err.name === 'SecurityError') throw err;
    return navigator.mediaDevices.getUserMedia({ video: true });
  }
}

function showGateError(text) {
  ui.gateError.textContent = text;
  ui.gateError.classList.remove('hidden');
  ui.enterBtn.textContent = 'Try again';
  ui.enterBtn.disabled = false;
}

async function enter() {
  ui.gateError.classList.add('hidden');
  if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showGateError("This browser can't use the camera. Open the link in Chrome or Safari, not inside Facebook, Messenger or another app.");
    return;
  }
  ui.enterBtn.disabled = true;
  try {
    localStream = await getLocalMedia();
  } catch (err) {
    console.warn('Camera error', err && err.name, err && err.message);
    showGateError(mediaErrorMessage(err));
    return;
  }
  ui.localVideo.srcObject = localStream;
  ui.micBtn.disabled = localStream.getAudioTracks().length === 0;
  ui.camBtn.disabled = false;

  try {
    const res = await fetch('/ice');
    if (res.ok) iceConfig = await res.json();
  } catch (_) {
    /* keep default STUN */
  }

  ui.gate.classList.add('hidden');
  findNext();
}

/* ---------- Socket events ---------- */

socket.on('online', (n) => {
  ui.onlineCount.textContent = Number(n).toLocaleString();
});

socket.on('waiting', () => setState('searching'));

socket.on('matched', async ({ initiator }) => {
  const carry = Date.now() - lastNotice.at < 5000 ? lastNotice.text : '';
  clearMessages();
  if (carry) addMessage(carry, 'sys');
  addMessage("You're now chatting with a random stranger. Say hi!", 'sys');
  setState('chatting');
  createPeer(initiator);
  matchTimer = setTimeout(() => {
    if (state === 'chatting' && pc && pc.connectionState !== 'connected') {
      notice("Couldn't connect video with this person. Finding someone else…");
      findNext();
    }
  }, MATCH_CONNECT_TIMEOUT_MS);
  if (initiator) {
    await pc.setLocalDescription(await pc.createOffer());
    socket.emit('signal', { sdp: pc.localDescription });
  }
  ui.chatInput.focus();
});

socket.on('signal', handleSignal);

socket.on('chat', (text) => {
  ui.typing.classList.add('hidden');
  addMessage(text, 'them');
});

socket.on('typing', (isTyping) => {
  ui.typing.classList.toggle('hidden', !isTyping);
  clearTimeout(remoteTypingTimer);
  if (isTyping) remoteTypingTimer = setTimeout(() => ui.typing.classList.add('hidden'), 4000);
});

socket.on('partner-left', () => {
  if (state !== 'chatting') return;
  notice('Stranger has disconnected.');
  closePeer();
  setState('searching');
  rejoinQueue();
});

socket.on('reported', () => {
  notice('Thanks. The user was reported and you will not be matched with them again.');
  findNext();
});

socket.on('banned', ({ hours }) => {
  closePeer();
  setState('idle');
  ui.gate.classList.add('hidden');
  ui.bannedText.textContent = `You were reported by several users for breaking the rules. Try again in about ${hours} hour(s).`;
  ui.bannedModal.classList.remove('hidden');
});

// Phones drop the connection when the screen locks or the user switches
// apps. Keep searching and re-join the queue as soon as we are back online.
socket.on('disconnect', () => {
  if (state === 'idle') return;
  if (state === 'chatting') notice('Connection lost. Reconnecting…');
  closePeer();
  setState('searching');
});

socket.on('connect', () => {
  if (state !== 'searching') return;
  setState('searching'); // refresh the overlay text
  rejoinQueue();
});

setInterval(rejoinQueue, REJOIN_INTERVAL_MS);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') rejoinQueue();
});

/* ---------- DOM events ---------- */

ui.ageCheck.addEventListener('change', () => {
  ui.enterBtn.disabled = !ui.ageCheck.checked;
});

ui.enterBtn.addEventListener('click', enter);

ui.startBtn.addEventListener('click', () => {
  if (!localStream) {
    ui.gate.classList.remove('hidden');
    return;
  }
  findNext();
});

ui.stopBtn.addEventListener('click', stopChat);

ui.reportBtn.addEventListener('click', () => {
  if (state !== 'chatting') return;
  if (confirm('Report this user for breaking the rules?')) socket.emit('report');
});

ui.micBtn.addEventListener('click', () => {
  const track = localStream && localStream.getAudioTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  ui.micBtn.classList.toggle('off', !track.enabled);
});

ui.camBtn.addEventListener('click', () => {
  const track = localStream && localStream.getVideoTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  ui.camBtn.classList.toggle('off', !track.enabled);
});

ui.chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = ui.chatInput.value.trim();
  if (!text || state !== 'chatting') return;
  socket.emit('chat', text);
  socket.emit('typing', false);
  addMessage(text, 'me');
  ui.chatInput.value = '';
});

ui.chatInput.addEventListener('input', () => {
  socket.emit('typing', true);
  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => socket.emit('typing', false), 1500);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && localStream && ui.gate.classList.contains('hidden')) findNext();
});
