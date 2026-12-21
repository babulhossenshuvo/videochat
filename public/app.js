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
  if (state === 'searching') showOverlay('Looking for someone you can chat with…', true);
  if (chatting) showOverlay('Connecting video…', true);
}

/* ---------- WebRTC ---------- */

function closePeer() {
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

function createPeer() {
  closePeer();
  pc = new RTCPeerConnection(iceConfig);
  localStream.getTracks().forEach((track) => pc.addTrack(track, localStream));

  pc.onicecandidate = (e) => {
    if (e.candidate) socket.emit('signal', { candidate: e.candidate });
  };

  pc.ontrack = (e) => {
    ui.remoteVideo.srcObject = e.streams[0];
  };

  pc.onconnectionstatechange = () => {
    if (!pc) return;
    if (pc.connectionState === 'connected') {
      ui.remoteOverlay.classList.add('hidden');
    } else if (pc.connectionState === 'failed') {
      addMessage('Video connection failed. Finding someone else…', 'sys');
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

function findNext() {
  closePeer();
  setState('searching');
  socket.emit('find');
}

function stopChat() {
  closePeer();
  socket.emit('stop');
  if (state === 'chatting') addMessage('You have disconnected.', 'sys');
  setState('idle');
}

async function enter() {
  ui.gateError.classList.add('hidden');
  ui.enterBtn.disabled = true;
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
      audio: { echoCancellation: true, noiseSuppression: true },
    });
  } catch (err) {
    ui.gateError.textContent = 'Camera and microphone access is required. Please allow it in your browser and try again.';
    ui.gateError.classList.remove('hidden');
    ui.enterBtn.disabled = false;
    return;
  }
  ui.localVideo.srcObject = localStream;
  ui.micBtn.disabled = false;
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
  clearMessages();
  addMessage("You're now chatting with a random stranger. Say hi!", 'sys');
  setState('chatting');
  createPeer();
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
  addMessage('Stranger has disconnected.', 'sys');
  closePeer();
  setState('searching');
  setTimeout(() => {
    if (state === 'searching') socket.emit('find');
  }, 1200);
});

socket.on('reported', () => {
  addMessage('Thanks. The user was reported and you were moved to someone new.', 'sys');
  findNext();
});

socket.on('banned', ({ hours }) => {
  closePeer();
  setState('idle');
  ui.gate.classList.add('hidden');
  ui.bannedText.textContent = `You were reported by several users for breaking the rules. Try again in about ${hours} hour(s).`;
  ui.bannedModal.classList.remove('hidden');
});

socket.on('disconnect', () => {
  if (state !== 'idle') {
    closePeer();
    setState('idle');
    addMessage('Lost connection to the server. Press Start to try again.', 'sys');
  }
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
