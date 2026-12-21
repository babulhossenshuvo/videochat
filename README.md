# VideoChat

Free random 1-on-1 video chat with strangers. Click **Start** and you're connected to a random person with video, audio and text chat. Press **Next** (or `Esc`) to meet someone new.

Video and audio go **peer-to-peer (WebRTC)**. The server only matches people and passes small signaling messages, so the whole app runs on free hosting.

## Features

- Random matching with an in-memory queue (avoids instantly rematching your last partner when others are online)
- HD video + audio over WebRTC, free Google STUN, optional TURN
- Text chat with "Stranger is typing…" indicator, plus a message rate limit
- Next / Stop, and `Esc` to skip
- Mic and camera on/off
- 18+ gate with community rules
- **Report system:** an IP reported by 3 different users is banned for 24 hours (configurable)
- Live online-user counter
- Responsive: desktop (side-by-side) and mobile (full-screen stranger, picture-in-picture you)

## Tech stack

| Part | Tool |
|---|---|
| Server | Node.js, Express, Socket.io |
| Video | WebRTC (browser built-in) |
| Front-end | Plain HTML, CSS and JavaScript (no build step) |

## Run locally

```bash
npm install
npm start
# open http://localhost:3000 in two browser windows
```

Camera access needs **HTTPS** on real domains (localhost is allowed without it). Free hosts like Render give you HTTPS automatically.

## Deploy for free (Render)

1. Push this repo to GitHub.
2. Go to <https://render.com>, sign up free, and choose **New → Blueprint**.
3. Select this repo. Render reads `render.yaml` and creates a free web service.
4. Open the `https://<your-app>.onrender.com` URL. Done.

Free-plan notes: the service sleeps after about 15 minutes without visitors (the first visit then takes ~30–60 s to wake), and bans/reports reset when it restarts. Upgrade to a small paid instance or VPS when you get real traffic.

## Deploy on a VPS (Ubuntu/Debian)

1. Add a DNS **A record** for your domain (e.g. `chat.example.com`) pointing to the VPS IP. On Cloudflare choose **DNS only** (grey cloud), otherwise bans see Cloudflare's IP instead of the visitor's.
2. On the VPS, clone this repo and run:

```bash
sudo bash deploy/vps.sh chat.example.com you@example.com
```

The script sets up a systemd service, an nginx site and a free Let's Encrypt certificate. It uses a private Node.js and its own site file, and stops before changing anything if it finds aaPanel, a non-nginx web server, a busy port, or a domain that does not point to the server. To update, run `git pull` and the same command again.

Settings are in `/etc/videochat.env` (run `systemctl restart videochat` after editing). Logs: `journalctl -u videochat -f`.

## TURN server (optional, recommended)

STUN alone connects most users. Some users on strict mobile data or office networks need a **TURN** relay. Several providers have a free tier (for example Metered's Open Relay or Cloudflare TURN). Add these environment variables in Render (or in `/etc/videochat.env` on a VPS):

| Variable | Example |
|---|---|
| `TURN_URLS` | `turn:global.relay.example.com:80,turns:global.relay.example.com:443` |
| `TURN_USERNAME` | your TURN username |
| `TURN_CREDENTIAL` | your TURN password |

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `HOST` | all interfaces | Address to listen on (`127.0.0.1` behind a reverse proxy) |
| `REPORTS_TO_BAN` | `3` | Different users who must report someone before a ban |
| `BAN_HOURS` | `24` | Ban length in hours |

## Project structure

```
server.js          matching, signaling relay, chat relay, reports and bans
public/index.html  page layout, 18+ gate
public/style.css   responsive design
public/app.js      camera, WebRTC connection, chat, buttons
render.yaml        free Render deployment
deploy/vps.sh      VPS deployment (nginx, systemd, SSL)
```

## Roadmap

- Automatic nudity detection in the browser (e.g. NSFWJS) to blur and auto-report
- Country and gender filters, interest tags
- Admin panel for reports and bans (needs a database such as free MongoDB Atlas or Supabase)
- Flutter mobile app using the same server
- Premium plan (filters, no ads) and virtual gifts
