import test from 'node:test';
import assert from 'node:assert/strict';
import AdmZip from 'adm-zip';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createApp } from '../src/app.js';

let base;
let server;
let dataDir;
let siteRoot;

function cookieFrom(res) {
  const setCookies = res.headers.getSetCookie?.() ?? [];
  for (const cookie of setCookies) {
    const [pair] = cookie.split(';');
    if (pair.startsWith('sid=')) return pair;
  }
  return null;
}

async function call(pathname, { method = 'GET', body, cookie, form } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body) headers['Content-Type'] = 'application/json';

  const res = await fetch(base + pathname, {
    method,
    headers,
    body: form ?? (body ? JSON.stringify(body) : undefined),
  });

  const type = res.headers.get('content-type') || '';
  const data = type.includes('application/json') ? await res.json() : await res.text();
  return { res, data, cookie: cookieFrom(res) };
}

async function register(username, password = 'password123') {
  const { res, data, cookie } = await call('/api/auth/register', {
    method: 'POST',
    body: { username, password },
  });
  assert.equal(res.status, 201, JSON.stringify(data));
  return { user: data.user, cookie };
}

test.before(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dropzone-test-'));
  siteRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dropzone-site-'));
  const app = await createApp({
    dataDir,
    siteRoot,
    installDepsOnUpdate: false,
    secret: 'test-secret',
    env: 'test',
    adminUsername: 'admin',
    adminPassword: 'admin-test-password',
  });
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(dataDir, { recursive: true, force: true });
  await fs.rm(siteRoot, { recursive: true, force: true });
});

test('register, session and logout', async () => {
  const { user, cookie } = await register('alice');
  assert.equal(user.username, 'alice');
  assert.ok(cookie, 'expected a session cookie');

  const me = await call('/api/me', { cookie });
  assert.equal(me.data.user.username, 'alice');

  const out = await call('/api/auth/logout', { method: 'POST', cookie });
  assert.equal(out.res.status, 204);

  const anon = await call('/api/me');
  assert.equal(anon.data.user, null);
});

test('rejects bad input and duplicate usernames', async () => {
  const short = await call('/api/auth/register', {
    method: 'POST',
    body: { username: 'ab', password: 'password123' },
  });
  assert.equal(short.res.status, 400);

  const weak = await call('/api/auth/register', {
    method: 'POST',
    body: { username: 'weakling', password: 'short' },
  });
  assert.equal(weak.res.status, 400);

  const dup = await call('/api/auth/register', {
    method: 'POST',
    body: { username: 'ALICE', password: 'password123' },
  });
  assert.equal(dup.res.status, 409);
});

test('login rejects wrong password and accepts the right one', async () => {
  await register('bob', 'correct-horse');
  const wrong = await call('/api/auth/login', {
    method: 'POST',
    body: { username: 'bob', password: 'wrong-password' },
  });
  assert.equal(wrong.res.status, 401);

  const right = await call('/api/auth/login', {
    method: 'POST',
    body: { username: 'bob', password: 'correct-horse' },
  });
  assert.equal(right.res.status, 200);
  assert.ok(right.cookie);
});

test('upload, list, download and delete a file', async () => {
  const { cookie } = await register('carol');

  const form = new FormData();
  form.append('file', new Blob(['hello world']), 'hello.txt');

  const uploaded = await call('/api/files', { method: 'POST', cookie, form });
  assert.equal(uploaded.res.status, 201, JSON.stringify(uploaded.data));
  const file = uploaded.data.file;
  assert.equal(file.name, 'hello.txt');
  assert.equal(file.size, 11);

  const list = await call('/api/files', { cookie });
  assert.equal(list.data.files.length, 1);
  assert.equal(list.data.usage.used, 11);

  const download = await call(`/api/files/${file.id}/download`, { cookie });
  assert.equal(download.res.status, 200);
  assert.equal(download.data, 'hello world');
  assert.match(download.res.headers.get('content-disposition'), /attachment/);

  const removed = await call(`/api/files/${file.id}`, { method: 'DELETE', cookie });
  assert.equal(removed.res.status, 204);

  const empty = await call('/api/files', { cookie });
  assert.equal(empty.data.files.length, 0);
});

test('files are private to their owner', async () => {
  const alice = await register('dave');
  const mallory = await register('mallory');

  const form = new FormData();
  form.append('file', new Blob(['secret']), 'secret.txt');
  const uploaded = await call('/api/files', { method: 'POST', cookie: alice.cookie, form });
  assert.equal(uploaded.res.status, 201);
  const fileId = uploaded.data.file.id;

  const stolen = await call(`/api/files/${fileId}/download`, { cookie: mallory.cookie });
  assert.equal(stolen.res.status, 404);

  const malloryList = await call('/api/files', { cookie: mallory.cookie });
  assert.equal(malloryList.data.files.length, 0);

  const stolenDelete = await call(`/api/files/${fileId}`, {
    method: 'DELETE',
    cookie: mallory.cookie,
  });
  assert.equal(stolenDelete.res.status, 404);
});

test('api requires authentication', async () => {
  const list = await call('/api/files');
  assert.equal(list.res.status, 401);

  const upload = await call('/api/files', { method: 'POST' });
  assert.equal(upload.res.status, 401);
});

test('shares a file with another account, download only', async () => {
  const owner = await register('sharon');
  const friend = await register('victor');

  const form = new FormData();
  form.append('file', new Blob(['shared payload']), 'notes.txt');
  const uploaded = await call('/api/files', { method: 'POST', cookie: owner.cookie, form });
  const fileId = uploaded.data.file.id;

  const notYet = await call(`/api/files/${fileId}/download`, { cookie: friend.cookie });
  assert.equal(notYet.res.status, 404);

  const shared = await call(`/api/files/${fileId}/share`, {
    method: 'POST',
    cookie: owner.cookie,
    body: { username: 'victor' },
  });
  assert.equal(shared.res.status, 201, JSON.stringify(shared.data));
  assert.equal(shared.data.sharedWith[0].username, 'victor');
  assert.ok(shared.data.sharedWith[0].id);

  const friendList = await call('/api/files', { cookie: friend.cookie });
  assert.equal(friendList.data.shared.length, 1);
  assert.equal(friendList.data.shared[0].owner, 'sharon');
  assert.equal(friendList.data.files.length, 0);

  const download = await call(`/api/files/${fileId}/download`, { cookie: friend.cookie });
  assert.equal(download.res.status, 200);
  assert.equal(download.data, 'shared payload');

  const deleteAttempt = await call(`/api/files/${fileId}`, { method: 'DELETE', cookie: friend.cookie });
  assert.equal(deleteAttempt.res.status, 404);

  const removed = await call(`/api/files/${fileId}/share/${shared.data.sharedWith[0].id}`, {
    method: 'DELETE',
    cookie: owner.cookie,
  });
  assert.equal(removed.res.status, 204);

  const afterRemove = await call(`/api/files/${fileId}/download`, { cookie: friend.cookie });
  assert.equal(afterRemove.res.status, 404);
});

test('share links require sign-in and can be revoked', async () => {
  const owner = await register('wendy');
  const stranger = await register('xavier');

  const form = new FormData();
  form.append('file', new Blob(['link payload']), 'link.txt');
  const uploaded = await call('/api/files', { method: 'POST', cookie: owner.cookie, form });
  const fileId = uploaded.data.file.id;

  const link = await call(`/api/files/${fileId}/share/link`, { method: 'POST', cookie: owner.cookie });
  assert.equal(link.res.status, 200);
  assert.ok(link.data.token);
  assert.match(link.data.url, /\/s\/[A-Za-z0-9_-]+$/);

  const anon = await fetch(`${base}/s/${link.data.token}`, { redirect: 'manual' });
  assert.equal(anon.status, 302);
  assert.match(anon.headers.get('location'), /^\/\?share=/);

  const signedIn = await call(`/s/${link.data.token}`, { cookie: stranger.cookie });
  assert.equal(signedIn.res.status, 200);
  assert.equal(signedIn.data, 'link payload');

  const thief = await call(`/api/files/${fileId}/share/link`, { method: 'POST', cookie: stranger.cookie });
  assert.equal(thief.res.status, 404);

  const revoked = await call(`/api/files/${fileId}/share/link`, { method: 'DELETE', cookie: owner.cookie });
  assert.equal(revoked.res.status, 204);

  const dead = await call(`/s/${link.data.token}`, { cookie: stranger.cookie });
  assert.equal(dead.res.status, 404);
});

test('blocks cross-origin writes but allows same-origin', async () => {
  const evil = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ username: 'csrf_victim', password: 'password123' }),
  });
  assert.equal(evil.status, 403);

  const same = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ username: 'csrf_same_origin', password: 'password123' }),
  });
  assert.equal(same.status, 201);
});

test('folders: create, upload into, move, rename and delete', async () => {
  const { cookie } = await register('frank');

  const created = await call('/api/folders', {
    method: 'POST',
    cookie,
    body: { name: 'Photos' },
  });
  assert.equal(created.res.status, 201, JSON.stringify(created.data));
  const folder = created.data.folder;
  assert.equal(folder.name, 'Photos');

  const dupe = await call('/api/folders', {
    method: 'POST',
    cookie,
    body: { name: 'photos' },
  });
  assert.equal(dupe.res.status, 409);

  const bad = await call('/api/folders', {
    method: 'POST',
    cookie,
    body: { name: 'a/b' },
  });
  assert.equal(bad.res.status, 400);

  const form = new FormData();
  form.append('file', new Blob(['inside folder']), 'pic.txt');
  form.append('folderId', folder.id);
  const uploaded = await call('/api/files', { method: 'POST', cookie, form });
  assert.equal(uploaded.res.status, 201, JSON.stringify(uploaded.data));
  const file = uploaded.data.file;
  assert.equal(file.folderId, folder.id);

  let list = await call('/api/files', { cookie });
  assert.equal(list.data.folders.length, 1);
  assert.equal(list.data.folders[0].fileCount, 1);
  assert.equal(list.data.folders[0].size, file.size);

  const renamed = await call(`/api/folders/${folder.id}`, {
    method: 'PATCH',
    cookie,
    body: { name: 'Pictures' },
  });
  assert.equal(renamed.res.status, 200);
  assert.equal(renamed.data.folder.name, 'Pictures');

  const moved = await call(`/api/files/${file.id}/move`, {
    method: 'POST',
    cookie,
    body: { folderId: null },
  });
  assert.equal(moved.res.status, 200);
  assert.equal(moved.data.file.folderId, null);

  const removed = await call(`/api/folders/${folder.id}`, { method: 'DELETE', cookie });
  assert.equal(removed.res.status, 204);

  list = await call('/api/files', { cookie });
  assert.equal(list.data.folders.length, 0);
  assert.equal(list.data.files.length, 1, 'files survive folder deletion');
});

test('folder share links show contents and support range playback', async () => {
  const owner = await register('gina');
  const visitor = await register('henry');

  const created = await call('/api/folders', {
    method: 'POST',
    cookie: owner.cookie,
    body: { name: 'Clips' },
  });
  const folder = created.data.folder;

  const form = new FormData();
  form.append('file', new Blob(['0123456789']), 'clip.mp4');
  form.append('folderId', folder.id);
  const uploaded = await call('/api/files', { method: 'POST', cookie: owner.cookie, form });
  const file = uploaded.data.file;

  const link = await call(`/api/folders/${folder.id}/share/link`, {
    method: 'POST',
    cookie: owner.cookie,
  });
  assert.equal(link.res.status, 200);
  assert.match(link.data.url, /\/s\/[A-Za-z0-9_-]+$/);
  const token = link.data.token;

  const anon = await fetch(`${base}/s/${token}`, { redirect: 'manual' });
  assert.equal(anon.status, 302);
  assert.match(anon.headers.get('location'), /^\/\?share=/);

  const page = await call(`/s/${token}`, { cookie: visitor.cookie });
  assert.equal(page.res.status, 200);
  assert.match(page.data, /Clips/);
  assert.match(page.data, /clip\.mp4/);

  const download = await call(`/s/${token}/file/${file.id}`, { cookie: visitor.cookie });
  assert.equal(download.res.status, 200);
  assert.equal(download.data, '0123456789');

  const raw = await fetch(`${base}/s/${token}/file/${file.id}/raw`, {
    headers: { Cookie: visitor.cookie, Range: 'bytes=2-5' },
  });
  assert.equal(raw.status, 206);
  assert.equal(raw.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(raw.headers.get('accept-ranges'), 'bytes');
  assert.equal(await raw.text(), '2345');

  const revoked = await call(`/api/folders/${folder.id}/share/link`, {
    method: 'DELETE',
    cookie: owner.cookie,
  });
  assert.equal(revoked.res.status, 204);
  const dead = await call(`/s/${token}`, { cookie: visitor.cookie });
  assert.equal(dead.res.status, 404);
});

test('folders can be shared with an account (download only)', async () => {
  const owner = await register('iris');
  const friend = await register('jack');

  const created = await call('/api/folders', {
    method: 'POST',
    cookie: owner.cookie,
    body: { name: 'Reports' },
  });
  const folder = created.data.folder;

  const form = new FormData();
  form.append('file', new Blob(['quarterly']), 'q1.txt');
  form.append('folderId', folder.id);
  const uploaded = await call('/api/files', { method: 'POST', cookie: owner.cookie, form });
  const file = uploaded.data.file;

  const shared = await call(`/api/folders/${folder.id}/share`, {
    method: 'POST',
    cookie: owner.cookie,
    body: { username: 'jack' },
  });
  assert.equal(shared.res.status, 201, JSON.stringify(shared.data));

  const friendList = await call('/api/files', { cookie: friend.cookie });
  assert.equal(friendList.data.sharedFolders.length, 1);
  assert.equal(friendList.data.sharedFolders[0].name, 'Reports');
  assert.equal(friendList.data.sharedFolders[0].files.length, 1);

  const download = await call(`/api/files/${file.id}/download`, { cookie: friend.cookie });
  assert.equal(download.res.status, 200);
  assert.equal(download.data, 'quarterly');

  const del = await call(`/api/files/${file.id}`, { method: 'DELETE', cookie: friend.cookie });
  assert.equal(del.res.status, 404);

  const unshared = await call(`/api/folders/${folder.id}/share/${friend.user.id}`, {
    method: 'DELETE',
    cookie: owner.cookie,
  });
  assert.equal(unshared.res.status, 204);

  const after = await call(`/api/files/${file.id}/download`, { cookie: friend.cookie });
  assert.equal(after.res.status, 404);
});

test('bulk zip download returns a valid archive', async () => {
  const { cookie } = await register('kate');

  const ids = [];
  for (const [name, text] of [
    ['one.txt', 'first'],
    ['two.txt', 'second'],
  ]) {
    const form = new FormData();
    form.append('file', new Blob([text]), name);
    const uploaded = await call('/api/files', { method: 'POST', cookie, form });
    ids.push(uploaded.data.file.id);
  }

  const res = await fetch(`${base}/api/files/zip?ids=${ids.join(',')}`, {
    headers: { Cookie: cookie },
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/zip/);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.readUInt32LE(0), 0x04034b50, 'zip local header magic');
  assert.ok(buf.includes(Buffer.from('one.txt')));
  assert.ok(buf.includes(Buffer.from('two.txt')));

  const none = await call('/api/files/zip?ids=missing-id', { cookie });
  assert.equal(none.res.status, 404);
});

test('admin can set quotas, toggle uploads and manage accounts', async () => {
  const admin = await call('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'admin-test-password' },
  });
  assert.equal(admin.res.status, 200);
  const adminCookie = admin.cookie;

  const member = await register('liam');

  const forbidden = await call('/api/admin/users', { cookie: member.cookie });
  assert.equal(forbidden.res.status, 403);

  const list = await call('/api/admin/users', { cookie: adminCookie });
  assert.equal(list.res.status, 200);
  const liam = list.data.users.find((u) => u.username === 'liam');
  assert.ok(liam);
  assert.equal(liam.quotaMb, null);
  assert.equal(liam.canUpload, true);

  const off = await call(`/api/admin/users/${liam.id}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { canUpload: false, quotaMb: 1 },
  });
  assert.equal(off.res.status, 200);
  assert.equal(off.data.user.canUpload, false);
  assert.equal(off.data.user.quotaMb, 1);

  const form = new FormData();
  form.append('file', new Blob(['blocked']), 'blocked.txt');
  const blocked = await call('/api/files', { method: 'POST', cookie: member.cookie, form });
  assert.equal(blocked.res.status, 403);

  await call(`/api/admin/users/${liam.id}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { canUpload: true, quotaMb: 1 },
  });

  const big = new FormData();
  big.append('file', new Blob([Buffer.alloc(2 * 1024 * 1024, 1)]), 'big.bin');
  const overQuota = await call('/api/files', { method: 'POST', cookie: member.cookie, form: big });
  assert.equal(overQuota.res.status, 413);

  const unlimited = await call(`/api/admin/users/${liam.id}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { quotaMb: 0 },
  });
  assert.equal(unlimited.data.user.quotaMb, 0);

  const small = new FormData();
  small.append('file', new Blob(['ok']), 'ok.txt');
  const allowed = await call('/api/files', { method: 'POST', cookie: member.cookie, form: small });
  assert.equal(allowed.res.status, 201);

  const reset = await call(`/api/admin/users/${liam.id}/password`, {
    method: 'POST',
    cookie: adminCookie,
    body: { password: 'new-password-123' },
  });
  assert.equal(reset.res.status, 204);

  const relogin = await call('/api/auth/login', {
    method: 'POST',
    body: { username: 'liam', password: 'new-password-123' },
  });
  assert.equal(relogin.res.status, 200);

  const deleted = await call(`/api/admin/users/${liam.id}`, {
    method: 'DELETE',
    cookie: adminCookie,
  });
  assert.equal(deleted.res.status, 204);

  const after = await call('/api/files', { cookie: relogin.cookie });
  assert.equal(after.res.status, 401);
});

test('share links use the public URL saved by the admin', async () => {
  const admin = await call('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'admin-test-password' },
  });
  assert.equal(admin.res.status, 200);

  const saved = await call('/api/admin/settings', {
    method: 'PATCH',
    cookie: admin.cookie,
    body: { publicUrl: 'https://files.example.com' },
  });
  assert.equal(saved.res.status, 200);
  assert.equal(saved.data.publicUrl, 'https://files.example.com');

  try {
    const owner = await register('publicurl');
    const form = new FormData();
    form.append('file', new Blob(['public link']), 'public.txt');
    const uploaded = await call('/api/files', { method: 'POST', cookie: owner.cookie, form });
    const link = await call(`/api/files/${uploaded.data.file.id}/share/link`, {
      method: 'POST',
      cookie: owner.cookie,
    });
    assert.equal(link.res.status, 200);
    assert.match(link.data.url, /^https:\/\/files\.example\.com\/s\/[A-Za-z0-9_-]+$/);
  } finally {
    await call('/api/admin/settings', {
      method: 'PATCH',
      cookie: admin.cookie,
      body: { publicUrl: '' },
    });
  }
});

test('admin can install a site zip while keeping accounts and local data', async () => {
  const admin = await call('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'admin-test-password' },
  });
  assert.equal(admin.res.status, 200);

  await fs.mkdir(path.join(siteRoot, 'data'), { recursive: true });
  await fs.writeFile(path.join(siteRoot, '.env'), 'keep me', 'utf8');
  await fs.writeFile(path.join(siteRoot, 'data', 'local.txt'), 'keep me too', 'utf8');

  const zip = new AdmZip();
  zip.addFile('website-main/server.js', Buffer.from('new server'));
  zip.addFile('website-main/package.json', Buffer.from('{"name":"website-main"}'));
  zip.addFile('website-main/public/index.html', Buffer.from('<h1>new site</h1>'));
  zip.addFile('website-main/data/db.json', Buffer.from('do not copy'));

  const form = new FormData();
  form.append(
    'site',
    new Blob([zip.toBuffer()], { type: 'application/zip' }),
    'site.zip',
  );

  const installed = await call('/api/admin/site/upload', {
    method: 'POST',
    cookie: admin.cookie,
    form,
  });
  assert.equal(installed.res.status, 200, JSON.stringify(installed.data));
  assert.equal(installed.data.restarted, false);
  assert.equal(await fs.readFile(path.join(siteRoot, 'server.js'), 'utf8'), 'new server');
  assert.equal(
    await fs.readFile(path.join(siteRoot, 'public', 'index.html'), 'utf8'),
    '<h1>new site</h1>',
  );
  assert.equal(await fs.readFile(path.join(siteRoot, '.env'), 'utf8'), 'keep me');
  assert.equal(await fs.readFile(path.join(siteRoot, 'data', 'local.txt'), 'utf8'), 'keep me too');
  assert.equal(await fs.stat(path.join(siteRoot, 'data', 'db.json')).catch(() => null), null);

  const me = await call('/api/me', { cookie: admin.cookie });
  assert.equal(me.data.user.username, 'admin');
});
