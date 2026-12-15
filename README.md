# Dropzone Lite

A small full-stack file-sharing web app: create an account, upload files, download them again.
Files are private to the account that uploaded them.

Built with Node.js + Express + a tiny JSON store, so there are no native dependencies and no
database to install.

## Features

- Username/password accounts with scrypt password hashing
- Signed, `HttpOnly` session cookies (7 days; `SameSite=None` over HTTPS so embedded previews work)
- Drag & drop uploads with progress, multiple files at once, 1 GB per-file limit and per-user quota
- **Folders**: group files, rename, delete, move files in bulk
- **Multi-select**: tick files to download them as one `.zip`, move or delete together
- **Inline preview**: play video/audio and view images without downloading (HTTP Range streaming)
- Download and delete your own files; nobody else can see or touch them
- **Share links** (`/s/<secret>`) for files *and* folders, revocable anytime
- **Per-account sharing**: send a file or folder to another username; it appears in their “Shared with me” list
- **Admin panel**: list users, set storage quota (0 = unlimited), allow/block uploads, grant admin, reset passwords, delete accounts, set the public share URL, and update the site from GitHub or a `.zip` file
- If port 3000 is busy, the server automatically tries 3001, 3002, … (unless `PORT` was set)
- Rate limiting on login/registration, CSRF origin check, security headers
- Zero external services: metadata in `data/db.json`, files in `data/uploads/`
- Dockerfile, Render blueprint, and GitHub Actions CI included

## Quick start

```bash
npm install
cp .env.example .env        # Windows: copy .env.example .env
node --env-file=.env server.js
```

Then open <http://localhost:3000>.

On Windows you can also just double-click **`start.bat`** — it installs dependencies, creates
`.env` with a random secret if needed, opens the browser, and runs the server. Keep that window
open while you use the app; closing it stops the server.

> Node 20+ is required. `--env-file` is built into Node 20.6+, so you don't need dotenv.

Without a `.env` file:

```bash
npm start
```

The app will use port 3000, `./data` for storage, and a random session secret. That is fine for
local testing but **not** for production — sessions reset on restart.

## Configuration

| Variable         | Default  | Meaning                                                        |
| ---------------- | -------- | -------------------------------------------------------------- |
| `PORT`           | `3000`   | HTTP port                                                      |
| `SESSION_SECRET` | random   | HMAC key for session cookies. **Required** when `NODE_ENV=production`. |
| `DATA_DIR`       | `./data` | Where `db.json` and `uploads/` live. Mount a volume here.       |
| `MAX_FILE_MB`    | `1024`   | Maximum size of one upload (1 GB)                              |
| `QUOTA_MB`       | `500`    | Default total storage per user; admins can override per account |
| `ADMIN_USERNAME` | `admin`  | Admin account created on first start                            |
| `ADMIN_PASSWORD` | random   | Admin password; if unset it is generated, logged and saved to `data/ADMIN_PASSWORD.txt` |
| `NODE_ENV`       | —        | Set to `production` behind HTTPS (secure cookies, strict secret) |
| `PUBLIC_URL`     | derived  | Optional base URL for share links, e.g. `https://my-domain.example`. You can also set it in the admin panel. |

On first start the app creates an admin account. If `ADMIN_PASSWORD` is not set, the password is
printed in the server logs and written to `data/ADMIN_PASSWORD.txt` — read it, sign in, and change it
from the admin panel. The admin has unlimited storage and can manage every account.

Generate a secret:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## API

All endpoints are JSON except the upload/download routes.

| Method   | Path                      | Auth | Description                          |
| -------- | ------------------------- | ---- | ------------------------------------ |
| `POST`   | `/api/auth/register`      | —    | `{ username, password }` → account   |
| `POST`   | `/api/auth/login`         | —    | `{ username, password }` → account   |
| `POST`   | `/api/auth/logout`        | —    | Clears the session cookie            |
| `GET`    | `/api/me`                 | —    | `{ user }` or `{ user: null }`       |
| `GET`    | `/api/files`              | ✓    | List your files, folders, shared items and usage |
| `POST`   | `/api/files`              | ✓    | multipart form field `file`, optional `folderId` |
| `GET`    | `/api/files/zip?ids=a,b`  | ✓    | Download several accessible files as one `.zip` |
| `GET`    | `/api/files/:id/raw`      | ✓    | Inline stream (Range-aware) for video/audio/image |
| `GET`    | `/api/files/:id/download` | ✓    | Download a file you own or one shared with you |
| `POST`   | `/api/files/:id/move`     | ✓    | `{ folderId }` → move a file (or `null` for no folder) |
| `DELETE` | `/api/files/:id`          | ✓    | Delete a file you own                |
| `POST`   | `/api/folders`            | ✓    | `{ name }` → create a folder         |
| `PATCH`  | `/api/folders/:id`        | ✓    | `{ name }` → rename                  |
| `DELETE` | `/api/folders/:id`        | ✓    | Delete a folder (files move to “All files”) |
| `POST`   | `/api/files/:id/share/link` | ✓  | Create/reuse a revocable share link  |
| `DELETE` | `/api/files/:id/share/link` | ✓  | Revoke the share link                |
| `POST`   | `/api/files/:id/share`    | ✓    | `{ username }` → share with an account |
| `DELETE` | `/api/files/:id/share/:userId` | ✓ | Stop sharing with an account      |
| `POST`   | `/api/folders/:id/share/link` | ✓ | Create/reuse a folder share link   |
| `DELETE` | `/api/folders/:id/share/link` | ✓ | Revoke the folder share link       |
| `POST`   | `/api/folders/:id/share`  | ✓    | `{ username }` → share a folder with an account |
| `DELETE` | `/api/folders/:id/share/:userId` | ✓ | Stop sharing a folder        |
| `GET`    | `/api/admin/users`        | admin | List accounts with usage, quota and flags |
| `PATCH`  | `/api/admin/users/:id`    | admin | `{ quotaMb, canUpload, isAdmin }` |
| `POST`   | `/api/admin/users/:id/password` | admin | `{ password }` → reset a password |
| `DELETE` | `/api/admin/users/:id`    | admin | Delete an account and its files      |
| `GET`    | `/api/admin/settings`     | admin | Current max file size, default quota and public URL |
| `PATCH`  | `/api/admin/settings`     | admin | `{ maxFileMb, defaultQuotaMb, publicUrl }` |
| `POST`   | `/api/admin/site/upload`  | admin | multipart field `site` with a `.zip` of the site |
| `POST`   | `/api/admin/site/github`  | admin | Install the latest `arinmaity19-ctrl/import` files |
| `POST`   | `/api/admin/site/restart` | admin | Restart the Node process             |
| `GET`    | `/s/:token`               | ✓    | File share: redirects to sign-in, then downloads |
| `GET`    | `/s/:token`               | ✓    | Folder share: browse page with previews          |

## Tests

```bash
npm test
```

The integration tests boot the real server on a random port with a temporary data directory and
cover registration, login, uploads, downloads, deletion, cross-account isolation, share links,
public share URLs, folders, folder sharing, Range requests, bulk zip, the admin API and site-zip
updates.

## Update the site from the admin panel

Sign in as the admin, open the **Admin** card, then choose one of these:

1. **Update from GitHub** — downloads the latest files from
   `https://github.com/arinmaity19-ctrl/import`.
2. **Upload zip** — choose a `.zip` containing `server.js` and `package.json` at the root (or
   inside one folder), then click **Upload zip**.
3. Wait for the message that the files were installed. The site restarts automatically; if it
   does not, click **Restart now**.

Accounts, uploaded files, `.env`, `node_modules` and the `data/` folder are kept. Only the website
files are replaced.

If people open the site through a custom address such as a Cloudflare domain, put that full address
(the `https://…` part) in **Public site URL** under **Global settings** and click **Save settings**.
New share links will then use that address.

## Android APK

The Android app is a small WebView wrapper that opens:

```text
https://3001-agrhiwyhp6xjngan63qibk745m.instabox.tech/
```

Get the built APK:

1. Open <https://github.com/arinmaity19-ctrl/dropzone-lite/releases/tag/apk-latest>.
2. Download `app-debug.apk`.
3. On the Android phone, open the downloaded file.
4. If asked, allow **Install unknown apps** for your browser or file manager, then tap **Install**.
5. Open **Dropzone Lite** from the app drawer.

To change the address inside the APK:

1. Edit `android/app/src/main/res/values/strings.xml`.
2. Change the `site_url` value.
3. Commit and push the change.
4. Run the **Build Dropzone Lite APK** workflow in the **Actions** tab.
5. Download the new APK from the `apk-latest` release again.

The APK source lives in `android/` and is built automatically by
`.github/workflows/build-apk.yml`. It is not part of the website zip or the `import` repo.

The logo is stored at `public/logo.png` for the website and as Android launcher icons under
`android/app/src/main/res/mipmap-*/ic_launcher.png`.

## Windows EXE

The Windows app is a small WebView wrapper that opens the same URL:

```text
https://3001-agrhiwyhp6xjngan63qibk745m.instabox.tech/
```

Get the built EXE:

1. Open <https://github.com/arinmaity19-ctrl/dropzone-lite/releases/tag/exe-latest>.
2. Download `DropzoneLite.exe`.
3. Run the file.
4. If Windows warns about an unknown publisher, choose **More info**, then **Run anyway**.

The app uses WebView2, which is included with Windows 11 and recent Windows 10 updates.
If WebView2 is missing, the app opens the site in your default browser instead.

To change the address inside the EXE:

1. Edit `desktop/Program.cs`.
2. Change `SiteUrl`.
3. Commit and push the change.
4. Run the **Build Dropzone Lite EXE** workflow in the **Actions** tab.
5. Download the new EXE from the `exe-latest` release again.

The EXE source lives in `desktop/` and is built automatically by
`.github/workflows/build-exe.yml`. It is not part of the website zip or the `import` repo.

## iOS IPA

The iOS app is a SwiftUI WebView wrapper that opens:

```text
https://3001-agrhiwyhp6xjngan63qibk745m.instabox.tech/
```

Get the built IPA:

1. Open <https://github.com/arinmaity19-ctrl/dropzone-lite/releases/tag/ipa-latest>.
2. Download `DropzoneLite.ipa`.

Install on iPhone (requires re-signing — see below):

- **AltStore** — no Apple Developer account, refresh every 7 days
- **Sideloadly** — Windows/macOS/Linux
- **Xcode** — macOS only, install via **Devices & Simulators**
- **Apple Configurator 2** — macOS only

⚠️ **Important:** The GitHub Actions build runs **without an Apple Developer account**, so the IPA is **unsigned**. You must sign it yourself before it will run on a real device:

```bash
# Example using fastlane (macOS only)
fastlane sigh --adhoc --output ./DropzoneLite.ipa
```

Or use **AltStore** / **Sideloadly** which handle re-signing automatically.

To change the address inside the IPA:

1. Edit `ios/DropzoneLite/ContentView.swift`.
2. Change the `siteURL` constant.
3. Commit and push the change.
4. Run the **Build Dropzone Lite IPA** workflow in the **Actions** tab.
5. Download the new IPA from the `ipa-latest` release again.

The IPA source lives in `ios/` and is built automatically by
`.github/workflows/build-ipa.yml`. It is not part of the website zip or the `import` repo.

## Deploy

GitHub **Pages** cannot host this app: it only serves static files, and Dropzone Lite needs a
running Node process for accounts and uploads. Use one of these instead.

### Tailscale (public URL from your own PC)

Good if you want a stable HTTPS address without a cloud host and don't mind your computer staying
on. Tailscale must be installed and signed in (`tailscale up`).

```powershell
npm start                                  # leave the server running
tailscale funnel --bg 3000                 # public HTTPS → localhost:3000
tailscale funnel status                    # shows your https://<machine>.<tailnet>.ts.net URL
```

The first `funnel` run may ask you to enable Funnel/HTTPS for the machine in the Tailscale admin
console — follow the printed link. Then set `PUBLIC_URL` in `.env` to that `https://…ts.net`
address so generated share links use it, and restart the server.

- `tailscale funnel reset` turns public access off.
- `tailscale serve --bg 3000` instead exposes the app only to devices on your own tailnet
  (not the public internet).
- Caveat: the URL only works while the PC is on and the server is running. Funnel is public, so
  anyone who learns the address can reach the sign-up page; keep your quota/rate limits in mind.

### CodeSandbox (temporary, browser-based)

`.codesandbox/tasks.json` is included, so the devbox installs dependencies, creates a `.env` with
a random session secret, and starts the server automatically.

1. Go to [codesandbox.io/dashboard](https://codesandbox.io/dashboard) → **New** →
   **Import from GitHub** (or **New Devbox → Import**).
2. Grant the CodeSandbox GitHub app access to `dropzone-lite`, then pick the repo.
3. Wait for setup; the **Dropzone Lite** task starts on port **3000**.
4. In the preview panel (or **Ports** tab), open port `3000` and set its visibility to
   **Public**. Copy the `https://<id>-3000.csb.app` URL and share it.

Caveats: free VMs hibernate after ~5 minutes of inactivity (the next visit wakes them in a few
seconds) and draw from a ~40 hour/month credit pool; when credits run out the workspace freezes
until the next cycle. The filesystem survives hibernation but not deleting the sandbox. Not
intended as production hosting.

### GitHub Codespaces (fastest public URL, temporary)

A `.devcontainer` and `start.sh` are included.

1. Open your repo's Codespace.
2. In the terminal:

   ```bash
   chmod +x start.sh && ./start.sh
   ```

   (The dev container installs dependencies automatically; `start.sh` does it too if needed.)
3. Open the **Ports** tab next to the terminal, right-click port **3000** →
   **Port Visibility → Public**.
4. Copy the forwarded address, which looks like
   `https://<codespace-name>-3000.app.github.dev`. Anyone can open it.

Caveats: the URL dies when the Codespace stops (idle timeout or shutdown), and GitHub Codespaces
is not intended as production hosting. Files live in the Codespace and disappear if it is deleted.
Re-run `./start.sh` and re-check the public visibility after restarting it.

### GitHub Actions (temporary demo tunnel, manual)

A second workflow, **Public demo tunnel** (`.github/workflows/public-tunnel.yml`), can put the
app online from a GitHub runner for a limited time:

1. Repo → **Actions** → **Public demo tunnel** → **Run workflow**.
2. Choose minutes (default 60, max 350) and start it.
3. When the run reaches its Summary, the public URL is displayed there.

It tries **Tailscale Funnel** first using the `TAILSCALE_AUTH_KEY` repository secret, and falls
back to a Cloudflare quick tunnel if Funnel isn't enabled for your tailnet. This is a demo, not
hosting: the job is killed after 6 hours at most, the URL changes on every run, accounts/files
reset each run, and a private repo consumes your Actions minutes (60 min per default run).

### Render (permanent, no PC needed)

1. Push this repo to GitHub.
2. In Render: **New → Blueprint**, pick the repo, click **Apply**.
   `render.yaml` creates the web service and generates `SESSION_SECRET`.
3. Wait for the first deploy, then open the `https://….onrender.com` URL.

The blueprint defaults to the **free** plan:

- The service sleeps after ~15 minutes without visitors; the next visit takes ~30–60 s to wake.
- The filesystem is ephemeral, so **accounts and uploaded files reset on every deploy/restart**.

To keep data permanently, change `plan: free` to `plan: starter` and uncomment the `disk` block
in `render.yaml` (1 GB disk at `/var/data`, about $7/month). Render's free plan includes 750
instance hours per month, plenty for a single always-on service.

### Docker

```bash
docker build -t dropzone-lite .
docker run -p 3000:3000 -e SESSION_SECRET=change-me -v dropzone-data:/app/data dropzone-lite
```

### Any VPS / Fly / Railway

Set `NODE_ENV=production`, a strong `SESSION_SECRET`, and a persistent `DATA_DIR`, then run
`npm ci --omit=dev && npm start`.

## Project layout

```
server.js              entry point
src/app.js             Express app, routes, auth, sharing, admin, streaming
src/auth.js            scrypt hashing + signed session tokens
src/store.js           JSON persistence for users/files/folders/shares
src/zip.js             tiny dependency-free streaming zip writer
public/                static frontend (HTML/CSS/JS, no build step)
test/app.test.js       node:test integration tests (16)
android/               Android WebView app that opens the site as an APK
desktop/               Windows WebView app that opens the site as an EXE
ios/                   iOS WebView app that opens the site as an IPA
render.yaml            Render blueprint
Dockerfile             container image
start.bat / start.sh   one-command local / Codespaces launcher
.devcontainer/         Codespaces config (Node 22, port 3000 public)
.github/workflows/     CI, public demo tunnel, APK build, EXE build and IPA build
```

## Security notes

- Passwords are hashed with scrypt (N=16384) and compared in constant time.
- Sessions are HMAC-SHA256 signed; cookies are `HttpOnly`, with `SameSite=None; Secure` over HTTPS
  (needed for embedded previews) and `SameSite=Lax` on local HTTP.
- Uploaded bytes are stored under random UUID filenames, so user-supplied names never touch the filesystem path.
- Ownership is checked on every file operation; other users get a 404.
- Folder shares and per-account shares are checked on every read/download; recipients can never
  delete, move or re-share someone else’s files.
- Admin routes require `isAdmin`; admins cannot demote or delete their own account.
- State-changing requests with a foreign `Origin` are rejected.

This is a compact starter, not a hardened product. For real-world use add: email verification,
password reset, HTTPS termination, backups of `DATA_DIR`, antivirus scanning for uploads, and a
proper database/object store if you expect more than one instance.
