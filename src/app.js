import express from 'express';
import multer from 'multer';
import cookieParser from 'cookie-parser';
import AdmZip from 'adm-zip';
import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { Store } from './store.js';
import { sendZip } from './zip.js';
import {
  SESSION_COOKIE,
  SESSION_MAX_AGE_MS,
  SESSION_REFRESH_AFTER_MS,
  createSession,
  hashPassword,
  verifyPassword,
  verifySession,
} from './auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');

const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,32}$/;
const MAX_QUOTA_MB = 1_000_000;
const MAX_FILE_SETTING_MB = 1_000_000_000;
const GITHUB_SITE_ZIP = 'https://github.com/arinmaity19-ctrl/import/archive/refs/heads/main.zip';
const SITE_PROTECTED_NAMES = new Set(['data', 'node_modules', '.git', '.env']);

const EXT_TYPES = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  ogv: 'video/ogg',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
};

function inlineType(file) {
  const ext = String(file.name).split('.').pop().toLowerCase();
  if (EXT_TYPES[ext]) return EXT_TYPES[ext];
  const mime = String(file.mime || '').toLowerCase();
  if (/^(video|audio|image)\//.test(mime) && !mime.includes('svg')) return mime;
  return null;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** i;
  return `${value >= 10 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function cleanFolderName(value) {
  const name = String(value ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  if (name.length < 1 || name.length > 64) return null;
  if (/[\\/\u0000-\u001f]/.test(name)) return null;
  return name;
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    createdAt: user.createdAt,
    isAdmin: Boolean(user.isAdmin),
  };
}

function adminUserJson(user, store) {
  return {
    id: user.id,
    username: user.username,
    createdAt: user.createdAt,
    isAdmin: Boolean(user.isAdmin),
    canUpload: user.canUpload !== false,
    quotaMb: Number.isFinite(user.quotaMb) ? user.quotaMb : null,
    usedBytes: store.usedBytes(user.id),
    fileCount: store.listFiles(user.id).length,
    folderCount: store.listFolders(user.id).length,
  };
}

function hashIp(ip) {
  return crypto.createHash('sha256').update(String(ip)).digest('hex').slice(0, 16);
}

/** Very small fixed-window rate limiter, keyed by IP hash. */
function rateLimit({ windowMs, max }) {
  const hits = new Map();
  return (req, res, next) => {
    const key = hashIp(req.ip);
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    entry.count += 1;
    if (entry.count > max) {
      res.set('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ error: 'Too many attempts. Try again later.' });
    }
    return next();
  };
}

function isProtectedSiteName(name) {
  const first = String(name).split(/[\\/]/)[0];
  return SITE_PROTECTED_NAMES.has(first) || /\.zip$/i.test(name);
}

function safeZipEntryName(raw) {
  const name = String(raw).replace(/\\/g, '/').replace(/^\/+/, '');
  if (!name || name.split('/').includes('..') || /^[A-Za-z]:/i.test(name)) {
    throw new Error('The zip contains an unsafe file path.');
  }
  return name;
}

function siteRootPrefix(names) {
  const set = new Set(names);
  if (set.has('server.js') && set.has('package.json')) return '';

  const tops = new Set(names.map((name) => name.split('/')[0]));
  if (tops.size === 1) {
    const prefix = `${[...tops][0]}/`;
    if (set.has(`${prefix}server.js`) && set.has(`${prefix}package.json`)) return prefix;
  }

  throw new Error(
    'The zip must contain server.js and package.json at its root, or inside one top-level folder.',
  );
}

function shellQuote(value, platform) {
  const text = String(value);
  if (platform === 'win32') return `"${text.replace(/"/g, '""')}"`;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

async function installSiteZip(zip, { siteRoot, dataDir, installDeps = false }) {
  const entries = zip
    .getEntries()
    .map((entry) => ({ entry, name: safeZipEntryName(entry.entryName) }))
    .filter(({ entry }) => !entry.isDirectory);

  if (entries.length === 0) throw new Error('The zip is empty.');
  const prefix = siteRootPrefix(entries.map(({ name }) => name));

  const staging = path.join(dataDir, `site-stage-${crypto.randomUUID()}`);
  await fsp.mkdir(staging, { recursive: true });

  try {
    zip.extractAllTo(staging, true);
    const sourceRoot = prefix ? path.join(staging, prefix.slice(0, -1)) : staging;

    for (const required of ['server.js', 'package.json']) {
      try {
        await fsp.access(path.join(sourceRoot, required));
      } catch {
        throw new Error(`The zip is missing ${required}.`);
      }
    }

    let oldPackage = '';
    try {
      oldPackage = await fsp.readFile(path.join(siteRoot, 'package.json'), 'utf8');
    } catch {
      /* a new install has no previous package file */
    }

    for (const name of await fsp.readdir(siteRoot)) {
      if (isProtectedSiteName(name)) continue;
      await fsp.rm(path.join(siteRoot, name), { recursive: true, force: true });
    }

    let copied = 0;
    for (const name of await fsp.readdir(sourceRoot)) {
      if (isProtectedSiteName(name)) continue;
      await fsp.cp(path.join(sourceRoot, name), path.join(siteRoot, name), { recursive: true });
      copied += 1;
    }

    let dependencyWarning = null;
    if (installDeps) {
      const newPackage = await fsp
        .readFile(path.join(siteRoot, 'package.json'), 'utf8')
        .catch(() => '');
      if (newPackage && newPackage !== oldPackage) {
        const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
        const result = spawnSync(npm, ['install', '--no-audit', '--no-fund'], {
          cwd: siteRoot,
          env: process.env,
          encoding: 'utf8',
          timeout: 180_000,
          windowsHide: true,
        });
        if (result.error || result.status !== 0) {
          dependencyWarning =
            'The site files were installed, but dependencies changed and npm install failed. Run npm install manually before restarting.';
        }
      }
    }

    return { copied, dependencyWarning };
  } finally {
    await fsp.rm(staging, { recursive: true, force: true });
  }
}

function scheduleSiteRestart(siteRoot) {
  const args = [...process.execArgv, ...process.argv.slice(1)]
    .map((arg) => shellQuote(arg, process.platform))
    .join(' ');
  const node = shellQuote(process.execPath, process.platform);
  const command =
    process.platform === 'win32'
      ? `ping -n 2 127.0.0.1 >nul & cd /d ${shellQuote(siteRoot, 'win32')} & ${node} ${args}`
      : `sleep 1; cd ${shellQuote(siteRoot, 'posix')} && exec ${node} ${args}`;

  const child = spawn(
    process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
    process.platform === 'win32' ? ['/d', '/c', command] : ['-c', command],
    { detached: true, stdio: 'ignore', env: process.env, windowsHide: true },
  );
  child.once('error', () => {});
  child.unref();
  setTimeout(() => process.exit(0), 700);
}

export async function createApp(options = {}) {
  const isProd = (options.env || process.env.NODE_ENV) === 'production';
  const dataDir = options.dataDir || process.env.DATA_DIR || path.join(process.cwd(), 'data');
  const siteRoot = options.siteRoot ? path.resolve(options.siteRoot) : PROJECT_ROOT;
  const allowSiteUpdate = options.allowSiteUpdate !== false;
  const installDepsOnUpdate = options.installDepsOnUpdate !== false;
  const allowRestart =
    allowSiteUpdate && !process.env.DISABLE_SITE_RESTART && options.env !== 'test';
  const secret = options.secret || process.env.SESSION_SECRET;

  await fsp.mkdir(dataDir, { recursive: true });
  const siteTempDir = path.join(dataDir, 'site-temp');
  await fsp.mkdir(siteTempDir, { recursive: true });

  // Without SESSION_SECRET, generate one once and keep it in DATA_DIR so
  // restarts do not invalidate everyone's session. Production stays strict.
  let sessionSecret = secret;
  if (!sessionSecret) {
    if (isProd) {
      throw new Error('SESSION_SECRET must be set in production.');
    }
    const secretFile = path.join(dataDir, '.session-secret');
    try {
      sessionSecret = (await fsp.readFile(secretFile, 'utf8')).trim();
    } catch {
      sessionSecret = '';
    }
    if (!sessionSecret) {
      sessionSecret = crypto.randomBytes(32).toString('hex');
      await fsp.writeFile(secretFile, sessionSecret, { mode: 0o600 }).catch(() => {});
      console.warn('[warn] SESSION_SECRET not set; created one and saved it to', secretFile);
    }
  }

  const envMaxFileMb = Number(options.maxFileMb || process.env.MAX_FILE_MB || 1024);
  const envDefaultQuotaMb = Number(options.quotaBytes || process.env.QUOTA_MB || 500);

  const store = new Store(dataDir);
  await store.init();

  // Settings are editable from the admin panel and survive restarts. The
  // environment variables only supply the initial defaults.
  const currentSettings = store.getSettings();
  const settingsPatch = {};
  if (!Number.isFinite(currentSettings.maxFileMb)) settingsPatch.maxFileMb = envMaxFileMb;
  if (!Number.isFinite(currentSettings.defaultQuotaMb)) {
    settingsPatch.defaultQuotaMb = envDefaultQuotaMb;
  }
  if (Object.keys(settingsPatch).length > 0) await store.updateSettings(settingsPatch);

  function maxFileMb() {
    return store.getSettings().maxFileMb;
  }

  function maxFileBytes() {
    return maxFileMb() * 1024 * 1024;
  }

  function defaultQuotaBytes() {
    return store.getSettings().defaultQuotaMb * 1024 * 1024;
  }

  // --- admin bootstrap ------------------------------------------------------
  const adminUsername = String(options.adminUsername || process.env.ADMIN_USERNAME || 'admin').trim();
  const adminPassword = options.adminPassword || process.env.ADMIN_PASSWORD;

  if (!store.findUserByUsername(adminUsername)) {
    let password = adminPassword;
    let generated = false;
    if (!password) {
      password = crypto.randomBytes(9).toString('base64url');
      generated = true;
    }
    await store.createUser({
      username: adminUsername,
      passwordHash: await hashPassword(password),
      isAdmin: true,
      canUpload: true,
      quotaMb: 0, // unlimited
    });

    if (generated) {
      const credFile = path.join(dataDir, 'ADMIN_PASSWORD.txt');
      await fsp
        .writeFile(
          credFile,
          `Admin username: ${adminUsername}\nAdmin password: ${password}\n\n` +
            'Sign in with these, then change the password from your account or the admin panel.\n',
          { mode: 0o600 },
        )
        .catch(() => {});
      console.log(`[admin] Created admin "${adminUsername}".`);
      console.log(`[admin] Password: ${password}`);
      console.log(`[admin] Also saved to ${credFile}`);
    } else {
      console.log(`[admin] Created admin account "${adminUsername}".`);
    }
  }

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, store.uploadDir),
    filename: (_req, _file, cb) => cb(null, crypto.randomUUID()),
  });

  // The max upload size can be changed in the admin panel at runtime, so the
  // multer instance is rebuilt whenever the setting changes.
  let uploadCache = { mb: -1, middleware: null };
  function uploadForCurrentSettings() {
    const mb = maxFileMb();
    if (uploadCache.mb !== mb) {
      uploadCache = {
        mb,
        middleware: multer({ storage, limits: { fileSize: mb * 1024 * 1024, files: 1 } }),
      };
    }
    return uploadCache.middleware;
  }

  const siteUpload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => cb(null, siteTempDir),
      filename: (_req, _file, cb) => cb(null, `${crypto.randomUUID()}.zip`),
    }),
    limits: { fileSize: 1024 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, cb) => {
      const isZip =
        path.extname(file.originalname || '').toLowerCase() === '.zip' ||
        file.mimetype === 'application/zip' ||
        file.mimetype === 'application/x-zip-compressed';
      cb(isZip ? null : new Error('Please choose a .zip file.'), isZip);
    },
  });

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'same-origin');
    next();
  });

  app.use(cookieParser());
  app.use(express.json({ limit: '64kb' }));
  app.use(express.static(PUBLIC_DIR, { index: 'index.html', maxAge: isProd ? '1h' : 0 }));

  // Block cross-origin state-changing requests (basic CSRF guard on top of
  // SameSite=Lax cookies). Proxies such as Cloudflare Tunnel or CodeSandbox may
  // rewrite Host, so also trust X-Forwarded-Host, PUBLIC_URL, and the browser's
  // own same-origin signal.
  app.use((req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    if (req.headers['sec-fetch-site'] === 'same-origin') return next();

    const origin = req.headers.origin;
    if (!origin) return next();

    let originHost;
    try {
      originHost = new URL(origin).host;
    } catch {
      return res.status(403).json({ error: 'Bad Origin header.' });
    }

    const allowed = new Set();
    if (req.headers.host) allowed.add(req.headers.host);
    const forwardedHost = req.headers['x-forwarded-host'];
    if (forwardedHost) {
      const first = String(forwardedHost).split(',')[0].trim();
      if (first) allowed.add(first);
    }
    if (process.env.PUBLIC_URL) {
      try {
        allowed.add(new URL(process.env.PUBLIC_URL).host);
      } catch {
        /* ignore malformed PUBLIC_URL */
      }
    }

    if (!allowed.has(originHost)) {
      return res.status(403).json({ error: 'Cross-origin request blocked.' });
    }
    return next();
  });

  function currentUser(req) {
    const payload = verifySession(req.cookies?.[SESSION_COOKIE], sessionSecret);
    return payload ? store.findUserById(payload.uid) : null;
  }

  function requireAuth(req, res, next) {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in.' });
    req.user = user;
    return next();
  }

  function requireAdmin(req, res, next) {
    if (!req.user?.isAdmin) {
      return res.status(403).json({ error: 'Admin access required.' });
    }
    return next();
  }

  function setSession(req, res, user) {
    // Embedded previews (CodeSandbox, Codespaces) are third-party iframes, so
    // a Lax cookie would be dropped. Over HTTPS use SameSite=None; Secure. On
    // plain http (localhost) keep Lax so the cookie is accepted.
    const secureRequest = req.secure || process.env.PUBLIC_URL?.startsWith('https://');
    res.cookie(SESSION_COOKIE, createSession(user.id, sessionSecret), {
      httpOnly: true,
      sameSite: secureRequest ? 'none' : 'lax',
      secure: Boolean(secureRequest),
      path: '/',
      maxAge: SESSION_MAX_AGE_MS,
    });
  }

  // Sliding sessions: renew the cookie once it is more than half used so
  // active users are not signed out after 30 days, and embedded previews keep
  // a fresh cookie.
  app.use((req, res, next) => {
    const payload = verifySession(req.cookies?.[SESSION_COOKIE], sessionSecret);
    if (payload && payload.exp - Date.now() < SESSION_REFRESH_AFTER_MS) {
      const user = store.findUserById(payload.uid);
      if (user) setSession(req, res, user);
    }
    next();
  });

  function shareBase(req) {
    const configured = String(store.getSettings().publicUrl || process.env.PUBLIC_URL || '')
      .trim()
      .replace(/\/+$/, '');
    return configured || `${req.protocol}://${req.get('host')}`;
  }

  function effectiveQuota(user) {
    // null -> server default, 0 -> unlimited, otherwise MB override.
    if (!Number.isFinite(user.quotaMb)) return defaultQuotaBytes();
    return user.quotaMb === 0 ? 0 : user.quotaMb * 1024 * 1024;
  }

  function usageJson(user) {
    return {
      used: store.usedBytes(user.id),
      quota: effectiveQuota(user),
      unlimited: effectiveQuota(user) === 0,
    };
  }

  function ownFileJson(file, base) {
    return {
      id: file.id,
      name: file.name,
      size: file.size,
      mime: file.mime,
      folderId: file.folderId || null,
      createdAt: file.createdAt,
      shareToken: file.shareToken || null,
      shareUrl: file.shareToken && base ? `${base}/s/${file.shareToken}` : null,
      sharedWith: (file.sharedWith || [])
        .map((uid) => store.findUserById(uid))
        .filter(Boolean)
        .map((u) => ({ id: u.id, username: u.username })),
      sharedWithCount: (file.sharedWith || []).length,
    };
  }

  function folderJson(folder, base) {
    const files = store.listFolderFiles(folder.id);
    return {
      id: folder.id,
      name: folder.name,
      createdAt: folder.createdAt,
      fileCount: files.length,
      size: files.reduce((sum, f) => sum + f.size, 0),
      shareToken: folder.shareToken || null,
      shareUrl: folder.shareToken && base ? `${base}/s/${folder.shareToken}` : null,
      sharedWith: (folder.sharedWith || [])
        .map((uid) => store.findUserById(uid))
        .filter(Boolean)
        .map((u) => ({ id: u.id, username: u.username })),
      sharedWithCount: (folder.sharedWith || []).length,
    };
  }

  function sharedFileJson(file, folder) {
    const owner = store.findUserById(file.userId);
    return {
      id: file.id,
      name: file.name,
      size: file.size,
      mime: file.mime,
      createdAt: file.createdAt,
      owner: owner ? owner.username : 'unknown',
      folderId: folder ? folder.id : file.folderId || null,
      folder: folder ? folder.name : null,
      sharedWithCount: (file.sharedWith || []).length,
    };
  }

  function folderAccessible(file, userId) {
    if (!file.folderId) return false;
    const folder = store.getFolder(file.folderId);
    return Boolean(
      folder && folder.userId === file.userId && (folder.sharedWith || []).includes(userId),
    );
  }

  function canAccessFile(file, userId) {
    return (
      file.userId === userId ||
      (file.sharedWith || []).includes(userId) ||
      folderAccessible(file, userId)
    );
  }

  async function serveRaw(req, res, file) {
    const filePath = path.join(store.uploadDir, file.id);
    let stat;
    try {
      stat = await fsp.stat(filePath);
    } catch {
      return res.status(404).json({ error: 'File data is missing.' });
    }

    const type = inlineType(file);
    res.setHeader('Content-Type', type || 'application/octet-stream');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=0');
    res.setHeader(
      'Content-Disposition',
      `${type ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    );

    if (stat.size === 0) {
      res.setHeader('Content-Length', '0');
      return res.status(200).end();
    }

    let start = 0;
    let end = stat.size - 1;
    const rangeHeader = req.headers.range;

    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader));
      if (!match || (match[1] === '' && match[2] === '')) {
        res.setHeader('Content-Range', `bytes */${stat.size}`);
        return res.status(416).end();
      }
      if (match[1] === '') {
        const suffix = Number(match[2]);
        if (!suffix) {
          res.setHeader('Content-Range', `bytes */${stat.size}`);
          return res.status(416).end();
        }
        start = Math.max(0, stat.size - suffix);
      } else {
        start = Number(match[1]);
        if (match[2] !== '') end = Number(match[2]);
      }
      if (start >= stat.size || start > end) {
        res.setHeader('Content-Range', `bytes */${stat.size}`);
        return res.status(416).end();
      }
      end = Math.min(end, stat.size - 1);
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    }

    res.setHeader('Content-Length', String(end - start + 1));
    if (req.method === 'HEAD') return res.end();

    const stream = fs.createReadStream(filePath, { start, end });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
    return undefined;
  }

  const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30 });

  // --- auth ----------------------------------------------------------------

  app.post('/api/auth/register', authLimiter, async (req, res, next) => {
    try {
      const username = String(req.body?.username ?? '').trim();
      const password = String(req.body?.password ?? '');

      if (!USERNAME_RE.test(username)) {
        return res.status(400).json({
          error: 'Username must be 3-32 characters: letters, numbers, dot, dash or underscore.',
        });
      }
      if (password.length < 8 || password.length > 200) {
        return res.status(400).json({ error: 'Password must be 8-200 characters.' });
      }
      if (store.findUserByUsername(username)) {
        return res.status(409).json({ error: 'That username is taken.' });
      }

      const user = await store.createUser({
        username,
        passwordHash: await hashPassword(password),
      });
      setSession(req, res, user);
      return res.status(201).json({ user: publicUser(user) });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/auth/login', authLimiter, async (req, res, next) => {
    try {
      const username = String(req.body?.username ?? '').trim();
      const password = String(req.body?.password ?? '');
      const user = store.findUserByUsername(username);

      const ok = user
        ? await verifyPassword(password, user.passwordHash)
        : await verifyPassword(password, 'scrypt$16384$8$1$AAAA$AAAA');

      if (!user || !ok) {
        return res.status(401).json({ error: 'Wrong username or password.' });
      }
      setSession(req, res, user);
      return res.json({ user: publicUser(user) });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/auth/logout', (_req, res) => {
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    res.status(204).end();
  });

  app.get('/api/me', (req, res) => {
    const user = currentUser(req);
    res.json({ user: user ? publicUser(user) : null });
  });

  // --- files ---------------------------------------------------------------

  app.get('/api/files', requireAuth, (req, res) => {
    const base = shareBase(req);
    const user = req.user;

    const files = store.listFiles(user.id).map((f) => ownFileJson(f, base));
    const folders = store.listFolders(user.id).map((f) => folderJson(f, base));

    const sharedFolderRecords = store.listFoldersSharedWith(user.id);
    const sharedFolderIds = new Set(sharedFolderRecords.map((f) => f.id));
    const sharedFolders = sharedFolderRecords.map((folder) => {
      const owner = store.findUserById(folder.userId);
      return {
        id: folder.id,
        name: folder.name,
        owner: owner ? owner.username : 'unknown',
        createdAt: folder.createdAt,
        files: store.listFolderFiles(folder.id).map((f) => sharedFileJson(f, folder)),
      };
    });

    const shared = store
      .listSharedWithMe(user.id)
      .filter((f) => !f.folderId || !sharedFolderIds.has(f.folderId))
      .map((f) => sharedFileJson(f, f.folderId ? store.getFolder(f.folderId) : null));

    res.json({
      files,
      folders,
      shared,
      sharedFolders,
      usage: usageJson(user),
      limits: { maxFileMb: maxFileMb() },
    });
  });

  app.post('/api/files', requireAuth, (req, res, next) => {
    uploadForCurrentSettings().single('file')(req, res, async (err) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          await fsp.unlink(req.file?.path ?? '').catch(() => {});
          return res
            .status(413)
            .json({ error: `File is larger than ${maxFileMb()} MB.` });
        }
        return next(err);
      }
      if (!req.file) return res.status(400).json({ error: 'No file was uploaded.' });

      try {
        if (req.user.canUpload === false) {
          await fsp.unlink(req.file.path).catch(() => {});
          return res.status(403).json({ error: 'Uploads are disabled for your account by the admin.' });
        }

        let folderId = req.body?.folderId ? String(req.body.folderId) : null;
        if (folderId) {
          const folder = store.getFolder(folderId);
          if (!folder || folder.userId !== req.user.id) {
            await fsp.unlink(req.file.path).catch(() => {});
            return res.status(400).json({ error: 'That folder does not exist.' });
          }
        } else {
          folderId = null;
        }

        const quota = effectiveQuota(req.user);
        if (quota > 0 && store.usedBytes(req.user.id) + req.file.size > quota) {
          await fsp.unlink(req.file.path).catch(() => {});
          return res.status(413).json({
            error: quota === 0
              ? 'Storage quota exceeded.'
              : `Storage quota exceeded (${Math.round(quota / 1024 / 1024)} MB total).`,
          });
        }

        const original = path.basename(req.file.originalname || 'file').slice(0, 200) || 'file';

        const file = await store.addFile({
          id: req.file.filename,
          userId: req.user.id,
          name: original,
          size: req.file.size,
          mime: req.file.mimetype,
          folderId,
        });

        return res.status(201).json({
          file: ownFileJson(file, shareBase(req)),
          usage: usageJson(req.user),
        });
      } catch (e) {
        return next(e);
      }
    });
  });

  app.post('/api/files/:id/move', requireAuth, async (req, res, next) => {
    try {
      const file = store.getFile(req.params.id);
      if (!file || file.userId !== req.user.id) {
        return res.status(404).json({ error: 'File not found.' });
      }

      const folderId = req.body?.folderId ? String(req.body.folderId) : null;
      if (folderId) {
        const folder = store.getFolder(folderId);
        if (!folder || folder.userId !== req.user.id) {
          return res.status(400).json({ error: 'That folder does not exist.' });
        }
      }

      const updated = await store.setFileFolder(file.id, folderId);
      return res.json({ file: ownFileJson(updated, shareBase(req)) });
    } catch (err) {
      return next(err);
    }
  });

  app.get('/api/files/zip', requireAuth, async (req, res) => {
    const ids = String(req.query.ids || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 200);

    if (ids.length === 0) {
      return res.status(400).json({ error: 'No files selected.' });
    }

    const entries = [];
    for (const id of ids) {
      const file = store.getFile(id);
      if (!file || !canAccessFile(file, req.user.id)) continue;
      entries.push({ name: file.name, path: path.join(store.uploadDir, file.id), size: file.size });
    }

    if (entries.length === 0) {
      return res.status(404).json({ error: 'No accessible files selected.' });
    }

    try {
      await sendZip(res, entries);
    } catch (err) {
      if (res.headersSent) res.destroy(err);
      else res.status(500).json({ error: 'Could not build the zip.' });
    }
    return undefined;
  });

  app.get('/api/files/:id/raw', requireAuth, async (req, res) => {
    const file = store.getFile(req.params.id);
    if (!file || !canAccessFile(file, req.user.id)) {
      return res.status(404).json({ error: 'File not found.' });
    }
    return serveRaw(req, res, file);
  });

  app.get('/api/files/:id/download', requireAuth, (req, res, next) => {
    const file = store.getFile(req.params.id);
    if (!file || !canAccessFile(file, req.user.id)) {
      return res.status(404).json({ error: 'File not found.' });
    }

    res.type('application/octet-stream');
    return res.download(path.join(store.uploadDir, file.id), file.name, (err) => {
      if (err && !res.headersSent) next(err);
    });
  });

  app.delete('/api/files/:id', requireAuth, async (req, res, next) => {
    try {
      const file = store.getFile(req.params.id);
      if (!file || file.userId !== req.user.id) {
        return res.status(404).json({ error: 'File not found.' });
      }
      await store.removeFile(file.id);
      return res.status(204).end();
    } catch (err) {
      return next(err);
    }
  });

  // --- folders -------------------------------------------------------------

  app.post('/api/folders', requireAuth, async (req, res, next) => {
    try {
      const name = cleanFolderName(req.body?.name);
      if (!name) {
        return res.status(400).json({ error: 'Folder name must be 1-64 characters.' });
      }
      if (store.findFolderByName(req.user.id, name)) {
        return res.status(409).json({ error: 'You already have a folder with that name.' });
      }
      const folder = await store.createFolder({
        id: crypto.randomUUID(),
        userId: req.user.id,
        name,
      });
      return res.status(201).json({ folder: folderJson(folder, shareBase(req)) });
    } catch (err) {
      return next(err);
    }
  });

  app.patch('/api/folders/:id', requireAuth, async (req, res, next) => {
    try {
      const folder = store.getFolder(req.params.id);
      if (!folder || folder.userId !== req.user.id) {
        return res.status(404).json({ error: 'Folder not found.' });
      }
      const name = cleanFolderName(req.body?.name);
      if (!name) {
        return res.status(400).json({ error: 'Folder name must be 1-64 characters.' });
      }
      const clash = store.findFolderByName(req.user.id, name);
      if (clash && clash.id !== folder.id) {
        return res.status(409).json({ error: 'You already have a folder with that name.' });
      }
      const updated = await store.renameFolder(folder.id, name);
      return res.json({ folder: folderJson(updated, shareBase(req)) });
    } catch (err) {
      return next(err);
    }
  });

  app.delete('/api/folders/:id', requireAuth, async (req, res, next) => {
    try {
      const folder = store.getFolder(req.params.id);
      if (!folder || folder.userId !== req.user.id) {
        return res.status(404).json({ error: 'Folder not found.' });
      }
      await store.removeFolder(folder.id);
      return res.status(204).end();
    } catch (err) {
      return next(err);
    }
  });

  // --- folder sharing ------------------------------------------------------

  app.post('/api/folders/:id/share/link', requireAuth, async (req, res, next) => {
    try {
      const folder = store.getFolder(req.params.id);
      if (!folder || folder.userId !== req.user.id) {
        return res.status(404).json({ error: 'Folder not found.' });
      }
      let token = folder.shareToken;
      if (!token) {
        token = crypto.randomBytes(24).toString('base64url');
        await store.setFolderShareToken(folder.id, token);
      }
      return res.json({ token, url: `${shareBase(req)}/s/${token}` });
    } catch (err) {
      return next(err);
    }
  });

  app.delete('/api/folders/:id/share/link', requireAuth, async (req, res, next) => {
    try {
      const folder = store.getFolder(req.params.id);
      if (!folder || folder.userId !== req.user.id) {
        return res.status(404).json({ error: 'Folder not found.' });
      }
      await store.setFolderShareToken(folder.id, null);
      return res.status(204).end();
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/folders/:id/share', requireAuth, async (req, res, next) => {
    try {
      const folder = store.getFolder(req.params.id);
      if (!folder || folder.userId !== req.user.id) {
        return res.status(404).json({ error: 'Folder not found.' });
      }

      const username = String(req.body?.username ?? '').trim();
      if (!username) return res.status(400).json({ error: 'Enter a username.' });

      const target = store.findUserByUsername(username);
      if (!target) return res.status(404).json({ error: 'No account with that username.' });
      if (target.id === req.user.id) {
        return res.status(400).json({ error: 'You already own this folder.' });
      }

      const updated = await store.addFolderSharedUser(folder.id, target.id);
      return res.status(201).json({ sharedWith: folderJson(updated, shareBase(req)).sharedWith });
    } catch (err) {
      return next(err);
    }
  });

  app.delete('/api/folders/:id/share/:userId', requireAuth, async (req, res, next) => {
    try {
      const folder = store.getFolder(req.params.id);
      if (!folder || folder.userId !== req.user.id) {
        return res.status(404).json({ error: 'Folder not found.' });
      }
      await store.removeFolderSharedUser(folder.id, req.params.userId);
      return res.status(204).end();
    } catch (err) {
      return next(err);
    }
  });

  // --- file sharing --------------------------------------------------------

  app.post('/api/files/:id/share/link', requireAuth, async (req, res, next) => {
    try {
      const file = store.getFile(req.params.id);
      if (!file || file.userId !== req.user.id) {
        return res.status(404).json({ error: 'File not found.' });
      }
      let token = file.shareToken;
      if (!token) {
        token = crypto.randomBytes(24).toString('base64url');
        await store.setShareToken(file.id, token);
      }
      return res.json({ token, url: `${shareBase(req)}/s/${token}` });
    } catch (err) {
      return next(err);
    }
  });

  app.delete('/api/files/:id/share/link', requireAuth, async (req, res, next) => {
    try {
      const file = store.getFile(req.params.id);
      if (!file || file.userId !== req.user.id) {
        return res.status(404).json({ error: 'File not found.' });
      }
      await store.setShareToken(file.id, null);
      return res.status(204).end();
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/files/:id/share', requireAuth, async (req, res, next) => {
    try {
      const file = store.getFile(req.params.id);
      if (!file || file.userId !== req.user.id) {
        return res.status(404).json({ error: 'File not found.' });
      }

      const username = String(req.body?.username ?? '').trim();
      if (!username) return res.status(400).json({ error: 'Enter a username.' });

      const target = store.findUserByUsername(username);
      if (!target) return res.status(404).json({ error: 'No account with that username.' });
      if (target.id === req.user.id) {
        return res.status(400).json({ error: 'You already own this file.' });
      }

      const updated = await store.addSharedUser(file.id, target.id);
      return res.status(201).json({ sharedWith: ownFileJson(updated, shareBase(req)).sharedWith });
    } catch (err) {
      return next(err);
    }
  });

  app.delete('/api/files/:id/share/:userId', requireAuth, async (req, res, next) => {
    try {
      const file = store.getFile(req.params.id);
      if (!file || file.userId !== req.user.id) {
        return res.status(404).json({ error: 'File not found.' });
      }
      await store.removeSharedUser(file.id, req.params.userId);
      return res.status(204).end();
    } catch (err) {
      return next(err);
    }
  });

  // --- admin ---------------------------------------------------------------

  app.get('/api/admin/users', requireAuth, requireAdmin, (_req, res) => {
    res.json({
      users: store.listUsers().map((u) => adminUserJson(u, store)),
      defaults: {
        quotaMb: store.getSettings().defaultQuotaMb,
        maxFileMb: store.getSettings().maxFileMb,
      },
    });
  });

  app.patch('/api/admin/users/:id', requireAuth, requireAdmin, async (req, res, next) => {
    try {
      const target = store.findUserById(req.params.id);
      if (!target) return res.status(404).json({ error: 'User not found.' });

      const patch = {};
      const body = req.body || {};

      if (Object.prototype.hasOwnProperty.call(body, 'quotaMb')) {
        if (body.quotaMb === null || body.quotaMb === '') {
          patch.quotaMb = null;
        } else {
          const n = Number(body.quotaMb);
          if (!Number.isInteger(n) || n < 0 || n > MAX_QUOTA_MB) {
            return res.status(400).json({ error: `Quota must be 0 (unlimited) to ${MAX_QUOTA_MB} MB.` });
          }
          patch.quotaMb = n;
        }
      }

      if (Object.prototype.hasOwnProperty.call(body, 'canUpload')) {
        if (typeof body.canUpload !== 'boolean') {
          return res.status(400).json({ error: 'canUpload must be true or false.' });
        }
        patch.canUpload = body.canUpload;
      }

      if (Object.prototype.hasOwnProperty.call(body, 'isAdmin')) {
        if (typeof body.isAdmin !== 'boolean') {
          return res.status(400).json({ error: 'isAdmin must be true or false.' });
        }
        if (target.id === req.user.id && body.isAdmin === false) {
          return res.status(400).json({ error: "You can't remove your own admin access." });
        }
        patch.isAdmin = body.isAdmin;
      }

      const updated = await store.updateUser(target.id, patch);
      return res.json({ user: adminUserJson(updated, store) });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/admin/users/:id/password', requireAuth, requireAdmin, async (req, res, next) => {
    try {
      const target = store.findUserById(req.params.id);
      if (!target) return res.status(404).json({ error: 'User not found.' });

      const password = String(req.body?.password ?? '');
      if (password.length < 8 || password.length > 200) {
        return res.status(400).json({ error: 'Password must be 8-200 characters.' });
      }

      await store.updateUser(target.id, { passwordHash: await hashPassword(password) });
      return res.status(204).end();
    } catch (err) {
      return next(err);
    }
  });

  app.delete('/api/admin/users/:id', requireAuth, requireAdmin, async (req, res, next) => {
    try {
      const target = store.findUserById(req.params.id);
      if (!target) return res.status(404).json({ error: 'User not found.' });
      if (target.id === req.user.id) {
        return res.status(400).json({ error: "You can't delete your own account." });
      }
      await store.deleteUser(target.id);
      return res.status(204).end();
    } catch (err) {
      return next(err);
    }
  });

  // --- admin settings --------------------------------------------------------

  app.get('/api/admin/settings', requireAuth, requireAdmin, (_req, res) => {
    const settings = store.getSettings();
    res.json({
      maxFileMb: settings.maxFileMb,
      defaultQuotaMb: settings.defaultQuotaMb,
      publicUrl: settings.publicUrl || process.env.PUBLIC_URL || '',
    });
  });

  app.patch('/api/admin/settings', requireAuth, requireAdmin, async (req, res, next) => {
    try {
      const body = req.body || {};
      const patch = {};

      if (Object.prototype.hasOwnProperty.call(body, 'maxFileMb')) {
        const n = Number(body.maxFileMb);
        if (!Number.isInteger(n) || n < 1 || n > MAX_FILE_SETTING_MB) {
          return res.status(400).json({
            error: `Max file size must be 1 to ${MAX_FILE_SETTING_MB} MB.`,
          });
        }
        patch.maxFileMb = n;
      }

      if (Object.prototype.hasOwnProperty.call(body, 'defaultQuotaMb')) {
        const q = body.defaultQuotaMb;
        if (q === null || q === '') {
          patch.defaultQuotaMb = null;
        } else {
          const n = Number(q);
          if (!Number.isInteger(n) || n < 0 || n > MAX_QUOTA_MB) {
            return res.status(400).json({
              error: `Default quota must be 0 (unlimited) to ${MAX_QUOTA_MB} MB, or empty for server default.`,
            });
          }
          patch.defaultQuotaMb = n;
        }
      }

      if (Object.prototype.hasOwnProperty.call(body, 'publicUrl')) {
        const raw = String(body.publicUrl ?? '').trim().replace(/\/+$/, '');
        if (raw && raw.length <= 500) {
          try {
            const url = new URL(raw);
            if (!['http:', 'https:'].includes(url.protocol) || !url.host) throw new Error();
            patch.publicUrl = raw;
          } catch {
            return res.status(400).json({
              error: 'Public site URL must start with https:// or http://.',
            });
          }
        } else if (raw.length > 500) {
          return res.status(400).json({ error: 'Public site URL is too long.' });
        } else {
          patch.publicUrl = null;
        }
      }

      const settings = await store.updateSettings(patch);
      return res.json({
        maxFileMb: settings.maxFileMb,
        defaultQuotaMb: settings.defaultQuotaMb,
        publicUrl: settings.publicUrl || process.env.PUBLIC_URL || '',
      });
    } catch (err) {
      return next(err);
    }
  });

  // --- site updates ---------------------------------------------------------

  function restartAfterResponse(res) {
    if (!allowRestart) return false;
    res.once('finish', () => setTimeout(() => scheduleSiteRestart(siteRoot), 20));
    return true;
  }

  async function githubSiteZip() {
    const response = await fetch(GITHUB_SITE_ZIP, {
      headers: { 'User-Agent': 'dropzone-lite-admin' },
      redirect: 'follow',
    });
    if (!response.ok) throw new Error(`GitHub download failed (${response.status}).`);
    return new AdmZip(Buffer.from(await response.arrayBuffer()));
  }

  app.post('/api/admin/site/upload', requireAuth, requireAdmin, (req, res, next) => {
    if (!allowSiteUpdate) {
      return res.status(403).json({ error: 'Site updates are disabled.' });
    }

    siteUpload.single('site')(req, res, async (err) => {
      if (err) return next(err);
      if (!req.file) return res.status(400).json({ error: 'Choose a .zip file first.' });

      try {
        const zip = new AdmZip(req.file.path);
        const result = await installSiteZip(zip, {
          siteRoot,
          dataDir,
          installDeps: installDepsOnUpdate,
        });
        await fsp.rm(req.file.path, { force: true }).catch(() => {});

        const restarted = restartAfterResponse(res);
        return res.json({
          ok: true,
          ...result,
          restarted,
          message: restarted
            ? 'Site files installed. The site is restarting now.'
            : 'Site files installed. Restart the site to apply backend changes.',
        });
      } catch (updateErr) {
        await fsp.rm(req.file.path, { force: true }).catch(() => {});
        return next(updateErr);
      }
    });
  });

  app.post('/api/admin/site/github', requireAuth, requireAdmin, async (_req, res, next) => {
    if (!allowSiteUpdate) {
      return res.status(403).json({ error: 'Site updates are disabled.' });
    }

    try {
      const zip = await githubSiteZip();
      const result = await installSiteZip(zip, {
        siteRoot,
        dataDir,
        installDeps: installDepsOnUpdate,
      });
      const restarted = restartAfterResponse(res);
      return res.json({
        ok: true,
        ...result,
        restarted,
        message: restarted
          ? 'Site updated from GitHub. The site is restarting now.'
          : 'Site updated from GitHub. Restart the site to apply backend changes.',
      });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/admin/site/restart', requireAuth, requireAdmin, (_req, res) => {
    const restarted = restartAfterResponse(res);
    return res.json({
      ok: true,
      restarted,
      message: restarted ? 'Restarting now.' : 'Restart is disabled in this environment.',
    });
  });

  // --- share links ---------------------------------------------------------

  function notFoundPage(res) {
    return res
      .status(404)
      .type('html')
      .send(
        '<!doctype html><meta charset="utf-8"><title>Link not found</title>' +
          '<body style="font-family:system-ui;background:#0b0f16;color:#e7edf7;padding:48px">' +
          '<h1>Link not found</h1><p>This share link was revoked or never existed.</p>' +
          '<p><a style="color:#5eead4" href="/">Go to Dropzone Lite</a></p></body>',
      );
  }

  function folderPage(res, folder, token) {
    const owner = store.findUserById(folder.userId);
    const files = store.listFolderFiles(folder.id);
    const list = files.length
      ? files
          .map((file) => {
            const dl = `/s/${encodeURIComponent(token)}/file/${encodeURIComponent(file.id)}`;
            const raw = `${dl}/raw`;
            const type = inlineType(file);
            let media = '';
            if (type?.startsWith('video/')) {
              media = `<video controls preload="metadata" src="${raw}"></video>`;
            } else if (type?.startsWith('audio/')) {
              media = `<audio controls preload="metadata" src="${raw}"></audio>`;
            } else if (type?.startsWith('image/')) {
              media = `<img src="${raw}" alt="${escapeHtml(file.name)}" />`;
            }
            return (
              `<li><div class="row"><span class="name">${escapeHtml(file.name)}</span>` +
              `<span class="meta">${formatBytes(file.size)}</span></div>` +
              (media ? `<div class="media">${media}</div>` : '') +
              `<a class="btn" href="${dl}">Download</a></li>`
            );
          })
          .join('')
      : '<li class="empty">This folder is empty.</li>';

    return res.type('html').send(
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        `<title>${escapeHtml(folder.name)} — Dropzone Lite</title>` +
        '<style>' +
        'body{font-family:"Segoe UI",system-ui,sans-serif;background:#0b0f16;color:#e7edf7;margin:0;padding:32px}' +
        'main{width:min(760px,100%);margin:0 auto}h1{font-size:1.5rem;margin:0 0 4px}' +
        '.muted{color:#8b9bb4;margin:0 0 20px}ul{list-style:none;padding:0;display:flex;flex-direction:column;gap:12px}' +
        'li{background:#141c2b;border:1px solid #243145;border-radius:14px;padding:16px}' +
        '.row{display:flex;justify-content:space-between;gap:12px;margin-bottom:8px}.name{font-weight:600}' +
        '.meta{color:#8b9bb4;font-size:.85rem;white-space:nowrap}.empty{text-align:center;color:#8b9bb4}' +
        '.media{margin:10px 0}video,img,audio{width:100%;max-height:65vh;border-radius:10px;background:#000}' +
        '.btn{display:inline-block;color:#5eead4;border:1px solid rgba(94,234,212,.35);border-radius:8px;' +
        'padding:6px 12px;text-decoration:none;font-size:.85rem;font-weight:600}' +
        '</style><main><h1>' +
        escapeHtml(folder.name) +
        '</h1><p class="muted">Shared by ' +
        escapeHtml(owner ? owner.username : 'unknown') +
        ' · ' +
        files.length +
        ' file(s)</p><ul>' +
        list +
        '</ul></main>',
    );
  }

  // Share links require a signed-in account: anonymous visitors are sent to
  // the app with the token preserved so they can sign in or register first.
  app.get('/s/:token', (req, res, next) => {
    const token = req.params.token;
    const file = store.findByShareToken(token);
    const folder = file ? null : store.findFolderByShareToken(token);

    if (!file && !folder) return notFoundPage(res);

    const user = currentUser(req);
    if (!user) return res.redirect(302, `/?share=${encodeURIComponent(token)}`);

    if (file) {
      res.type('application/octet-stream');
      return res.download(path.join(store.uploadDir, file.id), file.name, (err) => {
        if (err && !res.headersSent) next(err);
      });
    }

    return folderPage(res, folder, token);
  });

  app.get('/s/:token/file/:fileId', (req, res, next) => {
    const folder = store.findFolderByShareToken(req.params.token);
    if (!folder) return notFoundPage(res);

    const user = currentUser(req);
    if (!user) return res.redirect(302, `/?share=${encodeURIComponent(req.params.token)}`);

    const file = store.getFile(req.params.fileId);
    if (!file || file.folderId !== folder.id) {
      return res.status(404).json({ error: 'File not found.' });
    }

    res.type('application/octet-stream');
    return res.download(path.join(store.uploadDir, file.id), file.name, (err) => {
      if (err && !res.headersSent) next(err);
    });
  });

  app.get('/s/:token/file/:fileId/raw', (req, res) => {
    const folder = store.findFolderByShareToken(req.params.token);
    if (!folder) return notFoundPage(res);

    const user = currentUser(req);
    if (!user) return res.redirect(302, `/?share=${encodeURIComponent(req.params.token)}`);

    const file = store.getFile(req.params.fileId);
    if (!file || file.folderId !== folder.id) {
      return res.status(404).json({ error: 'File not found.' });
    }

    return serveRaw(req, res, file);
  });

  // --- errors --------------------------------------------------------------

  app.use((err, _req, res, _next) => {
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Invalid JSON body.' });
    }
    if (err?.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'The zip is larger than 1 GB.' });
    }
    if (err?.message === 'Please choose a .zip file.') {
      return res.status(400).json({ error: err.message });
    }
    if (
      typeof err?.message === 'string' &&
      /zip|unsafe file path|server\.js|package\.json|GitHub download failed/i.test(err.message)
    ) {
      return res.status(400).json({ error: err.message });
    }
    console.error(err);
    return res.status(500).json({ error: 'Something went wrong.' });
  });

  app.locals.store = store;
  return app;
}
