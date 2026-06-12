# LinkedIn Poster

A small, self-hosted **multi-tenant** app that posts to LinkedIn personal profiles via the
official **Posts API** — with scheduling, a Telegram approval step, a recurring drip queue,
and one-click "post now". No browser automation, so accounts stay inside LinkedIn's ToS.

Each customer gets their own dashboard at `/<slug>`, connects their own LinkedIn, and their
access token is stored **encrypted** (AES-256-GCM). One LinkedIn developer app and one Telegram
bot serve everyone — tenants are multiplexed through a single OAuth callback, Buffer/Hootsuite
style. Runs fine for a single user too (it's just one tenant).

Supports **text, single image, multi-image, PDF "carousels", and video** posts.

---

## How it works

```
/<slug>/compose  ->  pending_approval  --Telegram ✅-->  approved  --cron(1 min)-->  LinkedIn
                                         --Telegram ❌-->  rejected
```

- **Per-tenant dashboard** (`/<slug>/`) — queue, status, Approve / Post-now / Retry / Delete.
- **Compose** (`/<slug>/compose`) — caption + creative(s) + optional schedule + optional repeat.
- **Telegram bot** — DMs the tenant a preview with **Approve / Reject** buttons (one bot, all tenants).
- **Scheduler** — a `node-cron` job every minute publishes approved posts that are due, retries
  failures (cap 3), and seeds the next occurrence of recurring posts.
- **OAuth** — one global `/oauth/callback`; the tenant is carried in the session/`state`. Access
  token (60 d) refreshes silently; refresh token lasts ~365 d, so each tenant re-clicks
  **Connect LinkedIn** about once a year (the bot pings them when it's due).
- **Isolation** — per-tenant scrypt password, per-tenant encrypted token, per-tenant media dir,
  per-tenant timezone. The session is bound to one tenant at a time.

Stack: Node + Express + EJS + better-sqlite3 + multer + node-cron. SQLite DB in `data/`,
creatives on disk in `media/`.

---

## 1. Prerequisites (one-time)

### LinkedIn developer app (one app for all tenants)
1. <https://developer.linkedin.com/> → **Create app**, associated with a **Company Page** you
   control (ownership/verification only — posts still go to each tenant's personal profile).
   Click **Verify** and complete the page-admin link.
2. **Products** tab → add **"Sign In with LinkedIn using OpenID Connect"** and
   **"Share on LinkedIn"** (the latter grants `w_member_social`). Both are self-serve.
3. **Auth** tab:
   - Copy **Client ID** + **Client Secret** → `.env`.
   - Add **one** Authorized redirect URL matching `REDIRECT_URL` exactly
     (prod: `https://<your-domain>/oauth/callback`).
   - Enable **programmatic refresh tokens** so access tokens refresh silently.

### Telegram approval bot (one bot for all tenants)
1. Message **@BotFather** → `/newbot` → copy the token → `.env` (`TELEGRAM_BOT_TOKEN`).
2. Each tenant links their own Telegram from their dashboard (or seed the first tenant's chat id
   via `TELEGRAM_CHAT_ID`).

### Creatives
- Carousels must be a **single PDF** (LinkedIn removed image/video carousels in 2023).
- Video as `.mp4` / `.mov` / `.webm`. Images as jpg/png/gif/webp.

---

## 2. Configure

```bash
cp .env.example .env      # fill in LinkedIn + Telegram + SESSION_SECRET + PUBLIC_URL (prod)
npm install
```

| var | meaning |
|-----|---------|
| `LINKEDIN_CLIENT_ID` / `_SECRET` | from the LinkedIn app's Auth tab |
| `REDIRECT_URL` | must match the LinkedIn app's redirect URL exactly (`.../oauth/callback`) |
| `SESSION_SECRET` | signs cookies **and** derives the token-encryption key — long, random, **never change once tenants exist** |
| `PUBLIC_URL` | prod https base (e.g. `https://linkedin.example.com`); enables the Telegram webhook; blank locally = long-polling |
| `SECURE_COOKIE` | `1` behind an https reverse proxy |
| `TELEGRAM_BOT_TOKEN` | the @BotFather token (one bot, all tenants) |
| `LINKEDIN_VERSION` | API version `YYYYMM`; bump occasionally |

---

## 3. Add a tenant

```bash
node scripts/add-tenant.js "Customer Name" [slug] [email]
```

Prints the customer's dashboard URL + a temporary password. Hand those two lines over; they log
in, change the password under **Account**, then click **Connect LinkedIn**. Locked out? Use
`node scripts/reset-password.js`.

## 4. Run locally

```bash
npm start          # http://localhost:3000
```

Add a tenant, open `/<slug>`, log in, **Connect LinkedIn**, approve consent. Locally the Telegram
bot long-polls (no public URL needed), so Approve/Reject still works.

---

## 5. Deploy

```bash
# push to a server (exclude local-only state)
rsync -av --exclude node_modules --exclude .env --exclude 'data/*.db*' --exclude 'media/*' \
      ./ user@host:~/apps/linkedin-poster/

ssh user@host && cd ~/apps/linkedin-poster
npm ci --omit=dev
cp .env.example .env && nano .env          # prod values: SECURE_COOKIE=1, PUBLIC_URL=...

# systemd --user service (enable linger so it survives logout/reboot)
mkdir -p ~/.config/systemd/user
cp deploy/linkedin-poster.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now linkedin-poster
journalctl --user -u linkedin-poster -f

# nginx: adapt deploy/nginx.conf.example (server_name, cert paths), then certbot + reload.
```

The Telegram webhook is set automatically on boot from `PUBLIC_URL`. Make sure the LinkedIn app's
redirect URL and `.env` `REDIRECT_URL` are the **https** URL, not localhost.

---

## 6. Smoke-test (run once after deploy)

Use **Post now** for each so you don't wait on the scheduler:

1. **Text** → appears on the feed.
2. **Single image** → renders with the image.
3. **Multi-image** (2–3) → multi-image post.
4. **PDF** → swipeable document/carousel.
5. **Video** (`.mp4`) → publishes *after* processing (can take a minute).
6. **Schedule** a post 2 min out → scheduler flips it to `posted`.
7. **Recurring** (`every:60` for the test) → after it posts, a new `approved` row appears for +60 min.
8. **Approval** → submit, tap **Approve** in Telegram → publishes; tap **Reject** on another.
9. **Failure** → break something (e.g. disconnect), confirm it lands in `failed` and **Retry** works.

---

## Notes / by design

- **Backups:** the only state is `data/app.db` (tenants, queue, encrypted tokens) and `media/`
  (creatives). `.env` is **not** in the repo — back up `SESSION_SECRET` separately; without it the
  stored tokens can't be decrypted.
- Recurring posts are pre-approved as a series — each occurrence does **not** re-prompt on Telegram.
- Image/video carousels are impossible via the API; only PDF documents render as carousels.
- Rate limit: ~100 posts/day/member — a non-issue here.
- Bump `LINKEDIN_VERSION` (`YYYYMM`) every few months to stay in the supported window.

## License

MIT — see [LICENSE](LICENSE). Not affiliated with or endorsed by LinkedIn.
