const $ = (sel) => document.querySelector(sel);

const state = {
  mode: 'login',
  user: null,
  files: [],
  folders: [],
  shared: [],
  sharedFolders: [],
  usage: { used: 0, quota: 1, unlimited: false },
  maxMb: 1024,
  pendingShare: null,
  folderFilter: null,
  selected: new Set(),
  shareTarget: null,
  uploading: false,
  uploadQueue: [],
  admin: { users: [], defaults: { quotaMb: 500, maxFileMb: 1024 } },
};

const MAX_FILE_SETTING_MB = 1_000_000_000;

// --- helpers ---------------------------------------------------------------

const OFFLINE_MESSAGE =
  window.location.protocol === 'file:'
    ? 'Open the app at http://localhost:3000 — double-clicking index.html cannot reach the server.'
    : 'Cannot reach the server. Make sure it is running (npm start) and that you opened http://localhost:3000.';

async function api(path, { method = 'GET', body } = {}) {
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  let res;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body && !isForm ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
    });
  } catch {
    throw new Error(OFFLINE_MESSAGE);
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** i;
  return `${value >= 10 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

function formatDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function iconFor(name) {
  const ext = name.split('.').pop().toLowerCase();
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif'].includes(ext)) return '🖼';
  if (['mp4', 'mov', 'mkv', 'webm', 'avi'].includes(ext)) return '🎬';
  if (['mp3', 'wav', 'flac', 'ogg', 'm4a'].includes(ext)) return '🎧';
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return '🗜';
  if (['pdf'].includes(ext)) return '📕';
  if (['doc', 'docx', 'txt', 'md', 'rtf'].includes(ext)) return '📄';
  if (['xls', 'xlsx', 'csv'].includes(ext)) return '📊';
  return '📦';
}

function mediaKind(file) {
  const ext = String(file.name).split('.').pop().toLowerCase();
  if (['mp4', 'm4v', 'webm', 'ogv', 'mov'].includes(ext)) return 'video';
  if (['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac'].includes(ext)) return 'audio';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico'].includes(ext)) return 'image';
  const mime = String(file.mime || '').toLowerCase();
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('image/') && !mime.includes('svg')) return 'image';
  return null;
}

function showError(el, message) {
  if (!el) return;
  if (!message) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.textContent = message;
  el.classList.remove('hidden');
}

function showView(loggedIn) {
  $('#authView').classList.toggle('hidden', loggedIn);
  $('#appView').classList.toggle('hidden', !loggedIn);
  $('#userBar').classList.toggle('hidden', !loggedIn);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function escapeAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// --- auth UI ---------------------------------------------------------------

function setMode(mode) {
  state.mode = mode;
  const isLogin = mode === 'login';
  $('#tabLogin').classList.toggle('active', isLogin);
  $('#tabRegister').classList.toggle('active', !isLogin);
  $('#authSubmit').textContent = isLogin ? 'Sign in' : 'Create account';
  $('#password').setAttribute('autocomplete', isLogin ? 'current-password' : 'new-password');
  showError($('#authError'), '');
}

function setUser(user) {
  state.user = user;
  if (user) {
    $('#userName').textContent = user.username;
    $('#adminBadge').classList.toggle('hidden', !user.isAdmin);
    showView(true);
    loadFiles();
    if (user.isAdmin) loadAdmin();
    if (state.pendingShare) triggerShareDownload();
  } else {
    showView(false);
    state.files = [];
    state.folders = [];
    state.shared = [];
    state.sharedFolders = [];
    state.selected.clear();
    state.folderFilter = null;
    state.shareTarget = null;
    $('#adminCard').classList.add('hidden');
    setMode('login');
  }
}

function triggerShareDownload() {
  const token = state.pendingShare;
  state.pendingShare = null;
  window.history.replaceState({}, '', '/');
  window.location.href = `/s/${encodeURIComponent(token)}`;
}

async function submitAuth(event) {
  event.preventDefault();
  const username = $('#username').value.trim();
  const password = $('#password').value;
  const button = $('#authSubmit');

  showError($('#authError'), '');
  if (!username || !password) {
    showError($('#authError'), 'Enter a username and password.');
    return;
  }

  button.disabled = true;
  const original = button.textContent;
  button.textContent = state.mode === 'login' ? 'Signing in…' : 'Creating account…';

  try {
    const path = state.mode === 'login' ? '/api/auth/login' : '/api/auth/register';
    const data = await api(path, { method: 'POST', body: { username, password } });
    $('#authForm').reset();
    setUser(data.user);
  } catch (err) {
    showError($('#authError'), err.message);
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

async function logout() {
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  setUser(null);
}

// --- folders ---------------------------------------------------------------

function folderById(id) {
  return state.folders.find((f) => f.id === id) || null;
}

function currentFolder() {
  return state.folderFilter ? folderById(state.folderFilter) : null;
}

function selectFolder(id) {
  state.folderFilter = id || null;
  state.selected.clear();
  renderFolders();
  renderFiles();
}

function renderFolders() {
  const wrap = $('#folderChips');
  wrap.replaceChildren();

  const allBtn = el('button', 'folder-chip', `All files (${state.files.length})`);
  allBtn.type = 'button';
  allBtn.classList.toggle('active', !state.folderFilter);
  allBtn.addEventListener('click', () => selectFolder(null));
  wrap.append(allBtn);

  for (const folder of state.folders) {
    const btn = el('button', 'folder-chip', `📁 ${folder.name} (${folder.fileCount})`);
    btn.type = 'button';
    btn.title = `${folder.name} — ${formatBytes(folder.size)} · ${folder.sharedWithCount} shared${folder.sharedWithCount === 1 ? ' user' : ' users'}`;
    btn.classList.toggle('active', state.folderFilter === folder.id);
    btn.addEventListener('click', () => selectFolder(folder.id));
    wrap.append(btn);
  }

  const active = currentFolder();
  $('#folderTools').classList.toggle('hidden', !active);
  if (active) {
    $('#folderToolsName').textContent = `${active.name} · ${active.fileCount} file(s) · ${formatBytes(active.size)}`;
    $('#filesTitle').textContent = active.name;
    $('#dropHint').textContent = `Files upload into “${active.name}” — multiple files allowed`;
  } else {
    $('#filesTitle').textContent = 'Your files';
    $('#dropHint').textContent = 'or click to browse — multiple files allowed';
  }

  const move = $('#moveTarget');
  const previous = move.value;
  move.replaceChildren();
  const root = el('option', null, 'No folder (All files)');
  root.value = '';
  move.append(root);
  for (const folder of state.folders) {
    const option = el('option', null, folder.name);
    option.value = folder.id;
    move.append(option);
  }
  if ([...move.options].some((o) => o.value === previous)) move.value = previous;

  if (state.folderFilter && !active) {
    state.folderFilter = null;
  }
}

async function createFolder(event) {
  event.preventDefault();
  const input = $('#folderName');
  const name = input.value.trim();
  if (!name) return;

  showError($('#folderError'), '');
  try {
    const data = await api('/api/folders', { method: 'POST', body: { name } });
    input.value = '';
    await loadFiles();
    selectFolder(data.folder.id);
  } catch (err) {
    showError($('#folderError'), err.message);
  }
}

async function renameFolder() {
  const folder = currentFolder();
  if (!folder) return;
  const name = window.prompt('Rename folder', folder.name);
  if (!name || name.trim() === folder.name) return;

  showError($('#folderError'), '');
  try {
    await api(`/api/folders/${encodeURIComponent(folder.id)}`, {
      method: 'PATCH',
      body: { name: name.trim() },
    });
    await loadFiles();
  } catch (err) {
    showError($('#folderError'), err.message);
  }
}

async function deleteFolder() {
  const folder = currentFolder();
  if (!folder) return;
  if (
    !window.confirm(
      `Delete the folder "${folder.name}"? Its files stay in All files, but the folder and its shares are removed.`,
    )
  ) {
    return;
  }

  showError($('#folderError'), '');
  try {
    await api(`/api/folders/${encodeURIComponent(folder.id)}`, { method: 'DELETE' });
    state.folderFilter = null;
    await loadFiles();
  } catch (err) {
    showError($('#folderError'), err.message);
  }
}

// --- files -----------------------------------------------------------------

function visibleFiles() {
  if (!state.folderFilter) return state.files;
  return state.files.filter((f) => f.folderId === state.folderFilter);
}

function renderFiles() {
  const tbody = $('#fileRows');
  const table = $('#fileTable');
  const empty = $('#emptyState');
  tbody.replaceChildren();

  const files = visibleFiles();
  const hasFiles = files.length > 0;
  table.classList.toggle('hidden', !hasFiles);
  empty.classList.toggle('hidden', hasFiles);
  empty.textContent = state.folderFilter
    ? 'This folder is empty. Upload files while it is selected.'
    : 'No files yet — upload your first one above.';

  for (const file of files) {
    const tr = document.createElement('tr');

    const pickTd = el('td', 'pick');
    const pick = document.createElement('input');
    pick.type = 'checkbox';
    pick.checked = state.selected.has(file.id);
    pick.setAttribute('aria-label', `Select ${file.name}`);
    pick.addEventListener('change', () => {
      if (pick.checked) state.selected.add(file.id);
      else state.selected.delete(file.id);
      updateBulkBar();
    });
    pickTd.append(pick);

    const nameTd = document.createElement('td');
    const nameWrap = el('div', 'file-name');
    nameWrap.append(el('span', 'file-icon', iconFor(file.name)));
    const label = el('span', null, file.name);
    label.title = file.name;
    nameWrap.append(label);
    if (!state.folderFilter && file.folderId) {
      const folder = folderById(file.folderId);
      if (folder) nameWrap.append(el('span', 'folder-tag', folder.name));
    }
    nameTd.append(nameWrap);
    if (file.sharedWithCount > 0) {
      nameWrap.append(el('span', 'shared-badge', `${file.sharedWithCount} shared`));
    }

    const sizeTd = el('td', 'num', formatBytes(file.size));
    const dateTd = el('td', 'num', formatDate(file.createdAt));

    const actionsTd = el('td', 'actions');

    if (mediaKind(file)) {
      const play = el('button', 'btn ghost', 'Play');
      play.type = 'button';
      play.addEventListener('click', () => openPreview(file));
      actionsTd.append(play);
    }

    const shareBtn = el('button', 'btn ghost', 'Share');
    shareBtn.type = 'button';
    shareBtn.addEventListener('click', () =>
      openShare({ kind: 'file', id: file.id, name: file.name }),
    );

    const dl = document.createElement('a');
    dl.className = 'download';
    dl.href = `/api/files/${encodeURIComponent(file.id)}/download`;
    dl.textContent = 'Download';

    const del = el('button', 'btn danger', 'Delete');
    del.type = 'button';
    del.addEventListener('click', () => deleteFile(file));

    actionsTd.append(shareBtn, dl, del);
    tr.append(pickTd, nameTd, sizeTd, dateTd, actionsTd);
    tbody.append(tr);
  }

  updateBulkBar();
}

function updateBulkBar() {
  const files = visibleFiles();
  const count = state.selected.size;
  $('#bulkBar').classList.toggle('hidden', count === 0);
  $('#bulkCount').textContent = `${count} selected`;

  const selectAll = $('#selectAll');
  selectAll.checked = files.length > 0 && files.every((f) => state.selected.has(f.id));
  selectAll.indeterminate = !selectAll.checked && files.some((f) => state.selected.has(f.id));
}

function renderShared() {
  const card = $('#sharedCard');
  const list = $('#sharedList');
  list.replaceChildren();

  const hasShared = state.sharedFolders.length > 0 || state.shared.length > 0;
  card.classList.toggle('hidden', !hasShared);
  if (!hasShared) return;

  for (const folder of state.sharedFolders) {
    const group = el('div', 'shared-group');
    const head = el('div', 'shared-head');
    head.append(el('strong', null, `📁 ${folder.name}`));
    head.append(
      el('span', 'muted small', `from ${folder.owner} · ${folder.files.length} file(s)`),
    );
    if (folder.files.length > 0) {
      const zip = el('button', 'btn ghost small', 'Download all (.zip)');
      zip.type = 'button';
      zip.addEventListener('click', () => {
        const ids = folder.files.map((f) => encodeURIComponent(f.id)).join(',');
        window.location.href = `/api/files/zip?ids=${ids}`;
      });
      head.append(zip);
    }
    group.append(head);

    for (const file of folder.files) group.append(sharedRow(file, folder.name));
    list.append(group);
  }

  for (const file of state.shared) list.append(sharedRow(file, file.folder));
}

function sharedRow(file, folderName) {
  const row = el('div', 'shared-row');
  row.append(el('span', 'file-icon', iconFor(file.name)));
  const name = el('span', 'shared-name', file.name);
  name.title = file.name;
  row.append(name);

  const meta = folderName ? `${file.owner} · ${folderName}` : file.owner;
  row.append(el('span', 'muted small nowrap', `${meta} · ${formatBytes(file.size)}`));

  if (mediaKind(file)) {
    const play = el('button', 'btn ghost small', 'Play');
    play.type = 'button';
    play.addEventListener('click', () => openPreview(file));
    row.append(play);
  }

  const dl = document.createElement('a');
  dl.className = 'download';
  dl.href = `/api/files/${encodeURIComponent(file.id)}/download`;
  dl.textContent = 'Download';
  row.append(dl);

  return row;
}

function renderUsage() {
  const { used, quota, unlimited } = state.usage;
  if (unlimited || quota === 0) {
    $('#quotaLabel').textContent = `${formatBytes(used)} of Unlimited`;
    return;
  }
  const pct = quota > 0 ? Math.min(100, Math.round((used / quota) * 100)) : 0;
  $('#quotaLabel').textContent = `${formatBytes(used)} of ${formatBytes(quota)} · ${pct}%`;
}

async function loadFiles() {
  try {
    const data = await api('/api/files');
    state.files = data.files;
    state.folders = data.folders || [];
    state.shared = data.shared || [];
    state.sharedFolders = data.sharedFolders || [];
    state.usage = data.usage;
    if (data.limits?.maxFileMb) {
      state.maxMb = data.limits.maxFileMb;
      $('#maxMb').textContent = data.limits.maxFileMb;
    }

    const ids = new Set(state.files.map((f) => f.id));
    for (const id of [...state.selected]) {
      if (!ids.has(id)) state.selected.delete(id);
    }
    if (state.folderFilter && !folderById(state.folderFilter)) state.folderFilter = null;

    renderFolders();
    renderFiles();
    renderShared();
    renderUsage();
    if ($('#shareDialog').open) renderShareDialog();
  } catch (err) {
    if (err.status === 401) setUser(null);
    else showError($('#uploadError'), err.message);
  }
}

async function deleteFile(file) {
  if (!window.confirm(`Delete "${file.name}"? This cannot be undone.`)) return;
  try {
    await api(`/api/files/${encodeURIComponent(file.id)}`, { method: 'DELETE' });
    state.selected.delete(file.id);
    await loadFiles();
  } catch (err) {
    showError($('#uploadError'), err.message);
  }
}

// --- selection actions -----------------------------------------------------

async function bulkMove() {
  const ids = [...state.selected];
  if (ids.length === 0) return;
  const target = $('#moveTarget').value || null;

  showError($('#uploadError'), '');
  try {
    for (const id of ids) {
      await api(`/api/files/${encodeURIComponent(id)}/move`, {
        method: 'POST',
        body: { folderId: target },
      });
    }
    state.selected.clear();
    await loadFiles();
  } catch (err) {
    showError($('#uploadError'), err.message);
  }
}

async function bulkDelete() {
  const ids = [...state.selected];
  if (ids.length === 0) return;
  if (!window.confirm(`Delete ${ids.length} selected file(s)? This cannot be undone.`)) return;

  showError($('#uploadError'), '');
  try {
    for (const id of ids) {
      await api(`/api/files/${encodeURIComponent(id)}`, { method: 'DELETE' });
    }
    state.selected.clear();
    await loadFiles();
  } catch (err) {
    showError($('#uploadError'), err.message);
  }
}

function bulkZip() {
  const ids = [...state.selected];
  if (ids.length === 0) return;
  window.location.href = `/api/files/zip?ids=${ids.map(encodeURIComponent).join(',')}`;
}

// --- uploads ---------------------------------------------------------------

function pickFiles(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  if (state.uploading) {
    state.uploadQueue.push(...files);
    showError($('#uploadError'), '');
    return;
  }

  uploadBatch(files);
}

async function uploadBatch(files) {
  if (state.uploading) {
    state.uploadQueue.push(...files);
    return;
  }

  state.uploading = true;
  const wrap = $('#progressWrap');
  const bar = $('#progressBar');
  const text = $('#progressText');
  const zone = $('#dropzone');

  showError($('#uploadError'), '');
  wrap.classList.remove('hidden');
  bar.style.width = '0%';
  zone.setAttribute('aria-busy', 'true');

  const failures = [];
  let done = 0;
  let index = 0;

  try {
    while (index < files.length) {
      const file = files[index];
      const position = index + 1;
      bar.style.width = '0%';
      text.textContent = `Uploading ${position} of ${files.length} — ${file.name}… 0%`;

      try {
        await uploadOne(file, (pct) => {
          bar.style.width = `${pct}%`;
          text.textContent = `Uploading ${position} of ${files.length} — ${file.name}… ${pct}%`;
        });
        done += 1;
      } catch (err) {
        if (err.status === 401) {
          setUser(null);
          return;
        }
        failures.push(`${file.name}: ${err.message}`);
        showError($('#uploadError'), failures.join(' · '));
      }
      index += 1;
    }

    bar.style.width = '100%';
    text.textContent =
      failures.length === 0
        ? `${done} of ${files.length} file(s) uploaded.`
        : `${done} of ${files.length} file(s) uploaded, ${failures.length} failed.`;
    setTimeout(() => wrap.classList.add('hidden'), 1800);

    await loadFiles();
    const me = await api('/api/me').catch(() => null);
    if (me?.usage) state.usage = me.usage;
    renderUsage();
  } finally {
    zone.removeAttribute('aria-busy');
    state.uploading = false;

    if (state.uploadQueue.length > 0) {
      const next = state.uploadQueue.splice(0);
      uploadBatch(next);
    }
  }
}

function uploadOne(file, onProgress) {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append('file', file, file.name);
    if (state.folderFilter) form.append('folderId', state.folderFilter);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/files');
    xhr.withCredentials = true;

    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100));
    });

    xhr.addEventListener('load', () => {
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        /* ignore */
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        if (data?.usage) state.usage = data.usage;
        resolve(data);
        return;
      }

      const err = new Error(data?.error || `Upload failed (${xhr.status}).`);
      err.status = xhr.status;
      reject(err);
    });

    xhr.addEventListener('error', () => reject(new Error('Network error during upload.')));
    xhr.send(form);
  });
}

// --- preview ---------------------------------------------------------------

function openPreview(file) {
  const kind = mediaKind(file);
  if (!kind) return;

  $('#previewTitle').textContent = file.name;
  const body = $('#previewBody');
  body.replaceChildren();

  const src = `/api/files/${encodeURIComponent(file.id)}/raw`;
  let node;

  if (kind === 'video') {
    node = document.createElement('video');
    node.controls = true;
    node.autoplay = true;
    node.playsInline = true;
    node.src = src;
  } else if (kind === 'audio') {
    node = document.createElement('audio');
    node.controls = true;
    node.autoplay = true;
    node.src = src;
  } else {
    node = document.createElement('img');
    node.src = src;
    node.alt = file.name;
  }

  body.append(node);

  const dialog = $('#previewDialog');
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}

function closePreview() {
  const dialog = $('#previewDialog');
  $('#previewBody').replaceChildren();
  if (dialog.open) dialog.close();
}

// --- sharing ---------------------------------------------------------------

function shareEntity() {
  const target = state.shareTarget;
  if (!target) return null;
  if (target.kind === 'folder') return state.folders.find((f) => f.id === target.id) || null;
  return state.files.find((f) => f.id === target.id) || null;
}

function sharePath(suffix = '') {
  const target = state.shareTarget;
  const base = target.kind === 'folder' ? '/api/folders/' : '/api/files/';
  return `${base}${encodeURIComponent(target.id)}${suffix}`;
}

function openShare(target) {
  state.shareTarget = target;
  $('#shareTitle').textContent = target.kind === 'folder' ? 'Share folder' : 'Share file';
  $('#shareFileName').textContent =
    target.kind === 'folder' ? `Folder · ${target.name}` : target.name;
  $('#shareUsername').value = '';
  showError($('#shareError'), '');
  renderShareDialog();

  const dialog = $('#shareDialog');
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}

function renderShareDialog() {
  const entity = shareEntity();
  if (!entity) return;

  const hasLink = Boolean(entity.shareToken);
  $('#linkNone').classList.toggle('hidden', hasLink);
  $('#linkExists').classList.toggle('hidden', !hasLink);
  if (hasLink) {
    const base = state.admin.settings?.publicUrl || window.location.origin;
    $('#shareLinkInput').value = entity.shareUrl || `${base}/s/${entity.shareToken}`;
  }

  const list = $('#shareUserList');
  list.replaceChildren();

  const people = entity.sharedWith || [];
  if (people.length === 0) {
    list.append(el('li', 'muted small', 'Not shared with any account yet.'));
    return;
  }

  for (const person of people) {
    const li = document.createElement('li');
    li.append(el('span', 'who', person.username));
    const remove = el('button', 'btn danger small', 'Remove');
    remove.type = 'button';
    remove.addEventListener('click', () => unshareUser(person));
    li.append(remove);
    list.append(li);
  }
}

async function createShareLink() {
  try {
    const data = await api(sharePath('/share/link'), { method: 'POST' });
    const entity = shareEntity();
    if (entity) {
      entity.shareToken = data.token;
      entity.shareUrl = data.url;
    }
    await loadFiles();
    renderShareDialog();
  } catch (err) {
    showError($('#shareError'), err.message);
  }
}

async function revokeShareLink() {
  if (!window.confirm('Revoke this link? Anyone who already has it will lose access.')) return;
  try {
    await api(sharePath('/share/link'), { method: 'DELETE' });
    const entity = shareEntity();
    if (entity) {
      entity.shareToken = null;
      entity.shareUrl = null;
    }
    $('#shareLinkInput').value = '';
    await loadFiles();
    renderShareDialog();
  } catch (err) {
    showError($('#shareError'), err.message);
  }
}

async function copyShareLink() {
  const input = $('#shareLinkInput');
  const button = $('#copyLinkBtn');
  try {
    await navigator.clipboard.writeText(input.value);
  } catch {
    input.select();
    document.execCommand('copy');
  }
  button.textContent = 'Copied!';
  setTimeout(() => {
    button.textContent = 'Copy';
  }, 1400);
}

async function shareWithUser(event) {
  event.preventDefault();
  const username = $('#shareUsername').value.trim();
  if (!username) return;

  showError($('#shareError'), '');
  try {
    const data = await api(sharePath('/share'), { method: 'POST', body: { username } });
    $('#shareUsername').value = '';
    const entity = shareEntity();
    if (entity) entity.sharedWith = data.sharedWith;
    renderShareDialog();
    loadFiles();
  } catch (err) {
    showError($('#shareError'), err.message);
  }
}

async function unshareUser(person) {
  try {
    await api(sharePath(`/share/${encodeURIComponent(person.id)}`), { method: 'DELETE' });
    const entity = shareEntity();
    if (entity) {
      entity.sharedWith = (entity.sharedWith || []).filter((p) => p.id !== person.id);
    }
    renderShareDialog();
    loadFiles();
  } catch (err) {
    showError($('#shareError'), err.message);
  }
}

// --- admin -----------------------------------------------------------------

async function loadAdmin() {
  if (!state.user?.isAdmin) return;
  try {
    const [usersData, settingsData] = await Promise.all([
      api('/api/admin/users'),
      api('/api/admin/settings'),
    ]);
    state.admin = {
      users: usersData.users,
      defaults: usersData.defaults,
      settings: settingsData,
    };
    renderAdmin();
  } catch (err) {
    showError($('#adminError'), err.message);
  }
}

function renderAdmin() {
  $('#adminCard').classList.remove('hidden');
  const settings = state.admin.settings || {};
  $('#adminDefaultQuota').textContent = settings.defaultQuotaMb ?? state.admin.defaults.quotaMb;
  $('#adminMaxFile').textContent = settings.maxFileMb ?? state.admin.defaults.maxFileMb;

  const settingsWrap = document.createElement('div');
  settingsWrap.className = 'admin-settings';
  settingsWrap.innerHTML = `
    <h3 style="margin:0 0 10px;font-size:0.9rem;text-transform:uppercase;letter-spacing:0.08em;color:var(--muted)">Global settings</h3>
    <div class="inline-form settings-form">
      <label style="margin:0 8px 0 0;font-size:0.82rem;color:var(--muted)">Max file size (MB):</label>
      <input type="number" id="adminMaxFileSizeInput" min="1" max="${MAX_FILE_SETTING_MB}" value="${settings.maxFileMb ?? state.admin.defaults.maxFileMb}" class="settings-input" style="width:120px" />
      <label style="margin:0 8px 0 0;font-size:0.82rem;color:var(--muted)">Default quota (MB):</label>
      <input type="number" id="adminDefaultQuotaInput" min="0" max="1000000" value="${settings.defaultQuotaMb === null ? '' : settings.defaultQuotaMb ?? state.admin.defaults.quotaMb}" class="settings-input" placeholder="server default" title="0 = unlimited, empty = server default" />
      <button id="adminSaveSettingsBtn" class="btn primary">Save settings</button>
    </div>
    <div class="inline-form settings-form" style="margin-top:10px">
      <label for="adminPublicUrlInput" style="font-size:0.82rem;color:var(--muted)">Public site URL (used in share links):</label>
      <input type="url" id="adminPublicUrlInput" class="settings-input wide" value="${escapeAttr(settings.publicUrl || '')}" placeholder="https://your-domain.example" />
      <span class="muted tiny">Leave empty to use the browser address.</span>
    </div>
    <p id="adminSettingsError" class="error hidden" style="margin-top:8px;font-size:0.85rem"></p>
  `;

  // Insert settings section before the admin table.
  const adminCard = $('#adminCard');
  const existingSettings = adminCard.querySelector('.admin-settings');
  if (existingSettings) existingSettings.remove();
  const adminWrap = adminCard.querySelector('.admin-wrap');
  adminWrap.parentNode.insertBefore(settingsWrap, adminWrap);

  document.getElementById('adminSaveSettingsBtn').addEventListener('click', saveAdminSettings);

  const tbody = $('#adminRows');
  tbody.replaceChildren();

  for (const user of state.admin.users) {
    const tr = document.createElement('tr');
    const isSelf = user.id === state.user.id;

    const nameTd = document.createElement('td');
    const name = el('div', 'admin-name', user.username);
    const note = el('span', 'muted tiny', isSelf ? 'you' : formatDate(user.createdAt));
    name.append(' ', note);
    nameTd.append(name);

    const usedTd = el(
      'td',
      'num',
      `${formatBytes(user.usedBytes)} · ${user.fileCount} file(s)`,
    );

    const quotaTd = document.createElement('td');
    const quota = document.createElement('input');
    quota.type = 'number';
    quota.min = '0';
    quota.max = '1000000';
    quota.className = 'quota-input';
    quota.placeholder = 'default';
    quota.value = user.quotaMb === null ? '' : String(user.quotaMb);
    quota.title = '0 = unlimited, empty = server default';
    quotaTd.append(quota);

    const uploadTd = document.createElement('td');
    const uploadBox = document.createElement('input');
    uploadBox.type = 'checkbox';
    uploadBox.checked = user.canUpload;
    uploadBox.setAttribute('aria-label', `Allow uploads for ${user.username}`);
    uploadTd.append(uploadBox);

    const adminTd = document.createElement('td');
    const adminBox = document.createElement('input');
    adminBox.type = 'checkbox';
    adminBox.checked = user.isAdmin;
    adminBox.disabled = isSelf;
    adminBox.setAttribute('aria-label', `Admin access for ${user.username}`);
    adminTd.append(adminBox);

    const actionsTd = el('td', 'actions');
    const save = el('button', 'btn primary', 'Save');
    save.type = 'button';
    save.addEventListener('click', () => saveAdminUser(user, quota, uploadBox, adminBox));

    const reset = el('button', 'btn ghost', 'Password');
    reset.type = 'button';
    reset.addEventListener('click', () => resetAdminPassword(user));

    const remove = el('button', 'btn danger', 'Delete');
    remove.type = 'button';
    remove.disabled = isSelf;
    remove.addEventListener('click', () => deleteAdminUser(user));

    actionsTd.append(save, reset, remove);
    tr.append(nameTd, usedTd, quotaTd, uploadTd, adminTd, actionsTd);
    tbody.append(tr);
  }
}

async function saveAdminUser(user, quotaInput, uploadBox, adminBox) {
  showError($('#adminError'), '');
  const raw = quotaInput.value.trim();
  let quotaMb = null;
  if (raw !== '') {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) {
      showError($('#adminError'), 'Quota must be 0 (unlimited) or a whole number of MB.');
      return;
    }
    quotaMb = n;
  }

  try {
    await api(`/api/admin/users/${encodeURIComponent(user.id)}`, {
      method: 'PATCH',
      body: { quotaMb, canUpload: uploadBox.checked, isAdmin: adminBox.checked },
    });
    await loadAdmin();
  } catch (err) {
    showError($('#adminError'), err.message);
  }
}

async function saveAdminSettings() {
  const maxFileInput = document.getElementById('adminMaxFileSizeInput');
  const quotaInput = document.getElementById('adminDefaultQuotaInput');
  const errorEl = document.getElementById('adminSettingsError');
  errorEl.classList.add('hidden');
  errorEl.textContent = '';

  const maxFileMb = Number(maxFileInput.value);
  if (!Number.isInteger(maxFileMb) || maxFileMb < 1 || maxFileMb > MAX_FILE_SETTING_MB) {
    errorEl.textContent = `Max file size must be 1 to ${MAX_FILE_SETTING_MB} MB.`;
    errorEl.classList.remove('hidden');
    return;
  }

  const quotaRaw = quotaInput.value.trim();
  let defaultQuotaMb = null;
  if (quotaRaw !== '') {
    const n = Number(quotaRaw);
    if (!Number.isInteger(n) || n < 0 || n > MAX_QUOTA_MB) {
      errorEl.textContent = `Default quota must be 0 (unlimited) to ${MAX_QUOTA_MB} MB, or empty for server default.`;
      errorEl.classList.remove('hidden');
      return;
    }
    defaultQuotaMb = n;
  }

  const publicUrl = document.getElementById('adminPublicUrlInput').value.trim();
  if (publicUrl && !/^https?:\/\//i.test(publicUrl)) {
    errorEl.textContent = 'Public site URL must start with https:// or http://.';
    errorEl.classList.remove('hidden');
    return;
  }

  try {
    const data = await api('/api/admin/settings', {
      method: 'PATCH',
      body: { maxFileMb, defaultQuotaMb, publicUrl },
    });
    state.admin.settings = data;
    renderAdmin();
    showAdminSiteStatus('Public site URL saved. New share links will use it.');
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.classList.remove('hidden');
  }
}

function showAdminSiteStatus(message, isError = false) {
  const status = $('#adminSiteStatus');
  status.textContent = message;
  status.classList.remove('hidden');
  status.classList.toggle('error', isError);
}

async function updateSiteFromGithub() {
  if (
    !window.confirm(
      'Replace the website files with the latest version from GitHub? Accounts, uploaded files and settings are kept.',
    )
  ) {
    return;
  }

  const button = $('#adminGithubBtn');
  const original = button.textContent;
  button.disabled = true;
  button.textContent = 'Updating…';
  showAdminSiteStatus('Downloading the latest site files from GitHub…');

  try {
    const data = await api('/api/admin/site/github', { method: 'POST' });
    showAdminSiteStatus(`${data.message} (${data.copied} file(s) installed.)`);
    if (data.dependencyWarning) showAdminSiteStatus(data.dependencyWarning, true);
    if (data.restarted) setTimeout(() => window.location.reload(), 2500);
  } catch (err) {
    showAdminSiteStatus(err.message, true);
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

async function uploadSiteZip() {
  const input = $('#adminSiteZip');
  const file = input.files?.[0];
  if (!file) {
    showAdminSiteStatus('Choose a .zip file first.', true);
    return;
  }
  if (!/\.zip$/i.test(file.name)) {
    showAdminSiteStatus('Only .zip files can be used to update the site.', true);
    return;
  }
  if (
    !window.confirm(
      'Replace the website files with this zip? Accounts, uploaded files and settings are kept.',
    )
  ) {
    return;
  }

  const form = new FormData();
  form.append('site', file, file.name);

  const button = $('#adminSiteUploadBtn');
  const original = button.textContent;
  button.disabled = true;
  button.textContent = 'Uploading…';
  showAdminSiteStatus(`Installing ${file.name}…`);

  try {
    const data = await api('/api/admin/site/upload', { method: 'POST', body: form });
    input.value = '';
    showAdminSiteStatus(`${data.message} (${data.copied} file(s) installed.)`);
    if (data.dependencyWarning) showAdminSiteStatus(data.dependencyWarning, true);
    if (data.restarted) setTimeout(() => window.location.reload(), 2500);
  } catch (err) {
    showAdminSiteStatus(err.message, true);
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

async function restartSite() {
  if (!window.confirm('Restart the site now?')) return;
  const button = $('#adminRestartBtn');
  const original = button.textContent;
  button.disabled = true;
  button.textContent = 'Restarting…';

  try {
    const data = await api('/api/admin/site/restart', { method: 'POST' });
    showAdminSiteStatus(data.message);
    if (data.restarted) setTimeout(() => window.location.reload(), 2500);
  } catch (err) {
    showAdminSiteStatus(err.message, true);
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

async function resetAdminPassword(user) {
  const password = window.prompt(`New password for "${user.username}" (at least 8 characters)`);
  if (!password) return;
  showError($('#adminError'), '');
  try {
    await api(`/api/admin/users/${encodeURIComponent(user.id)}/password`, {
      method: 'POST',
      body: { password },
    });
    window.alert(`Password updated for ${user.username}.`);
  } catch (err) {
    showError($('#adminError'), err.message);
  }
}

async function deleteAdminUser(user) {
  if (
    !window.confirm(
      `Delete "${user.username}" and all of their files and folders? This cannot be undone.`,
    )
  ) {
    return;
  }
  showError($('#adminError'), '');
  try {
    await api(`/api/admin/users/${encodeURIComponent(user.id)}`, { method: 'DELETE' });
    await loadAdmin();
  } catch (err) {
    showError($('#adminError'), err.message);
  }
}

// --- wiring ----------------------------------------------------------------

function wire() {
  $('#tabLogin').addEventListener('click', () => setMode('login'));
  $('#tabRegister').addEventListener('click', () => setMode('register'));
  $('#authForm').addEventListener('submit', submitAuth);
  $('#logoutBtn').addEventListener('click', logout);
  $('#refreshBtn').addEventListener('click', loadFiles);

  $('#folderForm').addEventListener('submit', createFolder);
  $('#folderShareBtn').addEventListener('click', () => {
    const folder = currentFolder();
    if (folder) openShare({ kind: 'folder', id: folder.id, name: folder.name });
  });
  $('#folderRenameBtn').addEventListener('click', renameFolder);
  $('#folderDeleteBtn').addEventListener('click', deleteFolder);

  $('#selectAll').addEventListener('change', () => {
    const files = visibleFiles();
    if ($('#selectAll').checked) {
      for (const file of files) state.selected.add(file.id);
    } else {
      for (const file of files) state.selected.delete(file.id);
    }
    renderFiles();
  });

  $('#bulkZipBtn').addEventListener('click', bulkZip);
  $('#bulkMoveBtn').addEventListener('click', bulkMove);
  $('#bulkDeleteBtn').addEventListener('click', bulkDelete);
  $('#bulkClearBtn').addEventListener('click', () => {
    state.selected.clear();
    renderFiles();
  });

  $('#shareClose').addEventListener('click', () => $('#shareDialog').close());
  $('#createLinkBtn').addEventListener('click', createShareLink);
  $('#revokeLinkBtn').addEventListener('click', revokeShareLink);
  $('#copyLinkBtn').addEventListener('click', copyShareLink);
  $('#shareUserForm').addEventListener('submit', shareWithUser);

  const shareDialog = $('#shareDialog');
  shareDialog.addEventListener('click', (event) => {
    if (event.target === shareDialog) shareDialog.close();
  });

  $('#previewClose').addEventListener('click', closePreview);
  const previewDialog = $('#previewDialog');
  previewDialog.addEventListener('click', (event) => {
    if (event.target === previewDialog) closePreview();
  });
  previewDialog.addEventListener('close', () => $('#previewBody').replaceChildren());

  $('#adminRefreshBtn').addEventListener('click', loadAdmin);
  $('#adminGithubBtn').addEventListener('click', updateSiteFromGithub);
  $('#adminSiteUploadBtn').addEventListener('click', uploadSiteZip);
  $('#adminRestartBtn').addEventListener('click', restartSite);

  const zone = $('#dropzone');
  const input = $('#fileInput');

  zone.addEventListener('click', () => input.click());
  zone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      input.click();
    }
  });

  input.addEventListener('change', () => {
    pickFiles(input.files);
    input.value = '';
  });

  for (const type of ['dragenter', 'dragover']) {
    zone.addEventListener(type, (event) => {
      event.preventDefault();
      zone.classList.add('dragover');
    });
  }
  for (const type of ['dragleave', 'drop']) {
    zone.addEventListener(type, (event) => {
      event.preventDefault();
      zone.classList.remove('dragover');
    });
  }
  zone.addEventListener('drop', (event) => {
    pickFiles(event.dataTransfer?.files);
  });

  // Keep the page from navigating when a file is dropped outside the zone.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());
}

async function init() {
  wire();
  setMode('login');

  state.pendingShare = new URLSearchParams(window.location.search).get('share');
  if (state.pendingShare) {
    const notice = $('#shareNotice');
    notice.textContent = 'Sign in or create an account to open the shared file or folder.';
    notice.classList.remove('hidden');
  }

  try {
    const me = await api('/api/me');
    setUser(me.user);
  } catch (err) {
    showView(false);
    showError($('#authError'), err.message);
  }
}

init();
