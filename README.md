# WhatsApp AI Agent

A private, persistent AI agent that lives in WhatsApp, connected through [Baileys](https://github.com/WhiskeySockets/Baileys). It uses [Antigravity Manager](https://github.com/Draculabo/AntigravityManager) only as the local model gateway and multi-account router. The WhatsApp agent itself owns conversations, memory, tools, images, reminders, research, workspaces, and file delivery; it is not an Antigravity Manager frontend or extension.

## Features

- Allowlisted private users; groups, broadcasts, status messages, unknown users, and messages from the bot itself are ignored
- Named conversations with independent context and per-chat model selection
- Pi agent-core harness with structured live activity, shell access, live web research, PDF generation, and WhatsApp file delivery
- Durable foreground task records with queue positions, truthful stop/failure states, restart recovery, and no artificial task-duration limit
- JPEG, PNG, and WebP questions with captions and reply-to-image follow-ups
- PDF, TXT, Markdown, JSON, CSV, and DOCX understanding, including reply-to-document follow-ups
- Persistent, non-blocking reminders that survive service restarts
- One-time and recurring agent schedules bound to the chat where they were created
- Persistent systemd background jobs for multi-hour commands, with restart recovery and completion notifications
- WhatsApp typing presence plus coalesced, reconnect-aware progress with elapsed time, real tool activity, edit-failure recovery, and periodic rollover for very long work
- Markdown-to-WhatsApp formatting and code-fence-aware long-message chunking
- Inspectable global memory shared across a user's chats, per-chat controlled model fallback, aggregated statistics, and admin-managed access
- SQLite WAL storage, duplicate-message protection, media expiry, failure-isolated queues, ordered durable text/file delivery, and graceful shutdown
- Within-run Pi checkpoint compaction with a strict payload budget so hours of tool output do not grow into an HTTP 413 request or exhaust VPS memory
- Automatic model discovery through `/v1/models`

## Architecture

```text
Allowlisted WhatsApp user
          │
          ▼
   Baileys / Node.js ─── SQLite + per-chat workspace
          │
          ▼
 Antigravity Manager routing proxy
          │
          ▼
 Configured model accounts + automatic rotation
```

## Requirements

- Ubuntu 22.04 or 24.04 x64
- Node.js 22+
- Antigravity Manager as the local model gateway/account router, with its proxy enabled at `http://127.0.0.1:8045/v1`
- A dedicated WhatsApp number is strongly recommended
- `sqlite3` for the provided backup job
- `poppler-utils` and `unzip` for PDF and DOCX extraction
- `yt-dlp` for caption-based YouTube summaries; some servers require a fresh Netscape-format YouTube cookies file

## Install

```bash
sudo apt-get update
sudo apt-get install -y sqlite3 poppler-utils unzip
git clone https://github.com/kintogg/Whatsapp-Ai-Agent.git
cd Whatsapp-Ai-Agent
npm ci
npm run build
sudo install -d -m 755 /opt/wa-ai-bot
sudo cp -R dist node_modules package.json /opt/wa-ai-bot/
sudo install -d -m 700 /etc/wa-ai-bot /var/lib/wa-ai-bot
sudo cp deploy/env.example /etc/wa-ai-bot/env
sudo chmod 600 /etc/wa-ai-bot/env
```

Edit `/etc/wa-ai-bot/env` and set:

```dotenv
PROXY_URL=http://127.0.0.1:8045/v1
PROXY_API_KEY=replace-with-a-strong-key
ALLOWED_JIDS=15551234567@s.whatsapp.net
ADMIN_JID=15551234567@s.whatsapp.net
# Optional when YouTube challenges the VPS: YOUTUBE_COOKIES_PATH=/etc/wa-ai-bot/youtube-cookies.txt
```

Never commit that environment file. `ALLOWED_JIDS` accepts a comma-separated list, but begin with one private number while testing.

### Pair WhatsApp

```bash
cd /opt/wa-ai-bot
sudo env PAIRING_PHONE=15551234567 AUTH_DIR=/var/lib/wa-ai-bot/auth node dist/pair.js
```

On the dedicated phone, open **WhatsApp → Linked devices → Link a device → Link with phone number**, then enter the displayed pairing code. Treat `/var/lib/wa-ai-bot/auth` like an SSH private key.

### Run with systemd

```bash
sudo cp deploy/wa-ai-bot.service /etc/systemd/system/
sudo cp deploy/wa-ai-jobs.slice /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now wa-ai-bot.service
sudo systemctl status wa-ai-bot.service
```

For bounded journal retention on a small disk, copy `deploy/journald-wa-ai.conf` to `/etc/systemd/journald.conf.d/wa-ai.conf` and restart `systemd-journald` during a maintenance window.

The provided unit intentionally runs as `root` because the agent exposes unrestricted shell execution. If you do not need that behavior, change `User`, `Group`, workspace permissions, and tool exposure before deployment.

On a small VPS, the included bot, Manager, and background-job limits prioritize keeping WhatsApp responsive. Only one detached background command runs at a time; the interactive agent itself still has no artificial task-duration or tool-call ceiling.

## Account routing with Antigravity Manager

Example Xvfb, Manager, and localhost-only VNC units are included in `deploy/`. Install the official Antigravity Manager package first, create an unprivileged `antigravity` user, then adjust paths in the units for your installation.

Keep the API proxy on `127.0.0.1:8045`. Do not expose the proxy or VNC port publicly. For temporary UI access, start `antigravity-vnc.service` and tunnel it through SSH:

```bash
ssh -N -L 5900:127.0.0.1:5900 user@your-server
```

Connect your VNC client to `127.0.0.1:5900`, configure accounts and the proxy, then stop the VNC service.

## WhatsApp commands

```text
/help
/status
/usage
/stats
/models
/switch [number|model-id|auto]
/chat list
/chat new <name>
/chat use <name>
/tasks
/task <id>
/stop [id]
/steer <update for the running task>
/jobs
/job <id>
/cancel <id>
/researchpdf <topic>
/remember <fact>
/memory
/forget <id|all>
/reminders
/reminder cancel <id>
/schedule in <duration> <request>
/schedule every <duration> <request>
/schedule pause|resume|delete <id>
/schedules
/fallback on|off
/reset [confirm]
/add <country-code-and-number>   (main admin only)
/remove <country-code-and-number>   (main admin only)
/groupid   (run inside a group as the main admin)
/addgroup <group-jid>   (main admin only)
/removegroup <group-jid>   (main admin only)
/users   (main admin only)
```

Natural-language requests can use tools automatically. Examples:

```text
Research Layer 2 rollups and send the result as a PDF.
Remind me in 20 minutes to check the deployment.
Run this training command as a background job and tell me when it finishes.
Create a file in this chat's workspace and send it to me.
Every day, research the latest release notes and summarize what changed.
```

Normal agent tasks and background jobs are different: `/tasks` shows live AI turns, while `/jobs` shows detached systemd commands started by the agent. `/steer` changes a running AI task after its current tool step, `/stop` stops it, and `/cancel` stops a background command. `/remember` is intentionally global for that WhatsApp user; named chats keep their conversation history, model, and workspace separate.

## Development

```bash
npm ci
npm test
npm run typecheck
npm run build
```

## Backups

The optional backup script and systemd timer in `deploy/` create integrity-checked SQLite snapshots of the bot and Antigravity account database, plus the Baileys session and Antigravity master key, locally. These archives contain highly sensitive credentials. For real disaster recovery, copy them to an encrypted off-server destination and test restoration periodically.

Install and verify the daily backup job after the main service is configured:

```bash
sudo install -m 700 deploy/wa-ai-bot-backup /usr/local/sbin/wa-ai-bot-backup
sudo install -m 644 deploy/wa-ai-bot-backup.service /etc/systemd/system/wa-ai-bot-backup.service
sudo install -m 644 deploy/wa-ai-bot-backup.timer /etc/systemd/system/wa-ai-bot-backup.timer
sudo systemctl daemon-reload
sudo systemctl enable --now wa-ai-bot-backup.timer
sudo systemctl start wa-ai-bot-backup.service
sudo systemctl status --no-pager wa-ai-bot-backup.service wa-ai-bot-backup.timer
sudo find /var/backups/wa-ai-bot -maxdepth 2 -type f -printf '%TY-%Tm-%Td %TH:%TM %p\n' | sort
```

The manual run must finish successfully and produce fresh bot database, WhatsApp authentication, Antigravity state, and checksum artifacts before the backup is considered operational.

## Security

This project can turn an allowlisted WhatsApp session into unattended root shell access. A compromised WhatsApp account, linked-device session, model endpoint, or prompt-injected document/webpage can therefore compromise the entire VPS.

- Use a dedicated VPS and WhatsApp number.
- Keep the allowlist minimal.
- Never expose ports `8045` or `5900` publicly.
- Never commit `.env`, `auth/`, `data/`, SQLite databases, pairing images, API keys, account exports, or chat workspaces.
- Do not use the bot for bulk or unsolicited messaging.
- Baileys is an unofficial WhatsApp Web client; disconnects or account restrictions are possible.

## License

[MIT](LICENSE)
