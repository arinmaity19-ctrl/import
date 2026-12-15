import { promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Tiny persistent JSON store. Good enough for a single-instance app and keeps
 * the project free of native dependencies. All writes are serialized and
 * atomic (write temp file, then rename).
 */
export class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.dbPath = path.join(dataDir, 'db.json');
    this.uploadDir = path.join(dataDir, 'uploads');
    this.db = { users: [], files: [], folders: [], settings: {} };
    this.writeQueue = Promise.resolve();
  }

  async init() {
    await fs.mkdir(this.uploadDir, { recursive: true });
    try {
      const raw = await fs.readFile(this.dbPath, 'utf8');
      const parsed = JSON.parse(raw);
      this.db.users = Array.isArray(parsed.users) ? parsed.users : [];
      this.db.files = Array.isArray(parsed.files) ? parsed.files : [];
      this.db.folders = Array.isArray(parsed.folders) ? parsed.folders : [];
      this.db.settings =
        parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {};

      // Migrate older records in place.
      for (const file of this.db.files) {
        file.folderId = file.folderId || null;
        file.sharedWith = Array.isArray(file.sharedWith) ? file.sharedWith : [];
      }
      for (const folder of this.db.folders) {
        folder.sharedWith = Array.isArray(folder.sharedWith) ? folder.sharedWith : [];
        folder.shareToken = folder.shareToken || null;
      }
      for (const user of this.db.users) {
        user.isAdmin = Boolean(user.isAdmin);
        user.canUpload = user.canUpload !== false;
        user.quotaMb = Number.isFinite(user.quotaMb) ? user.quotaMb : null;
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      await this._persist();
    }
  }

  async _persist() {
    const tmp = `${this.dbPath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.db, null, 2), 'utf8');
    await fs.rename(tmp, this.dbPath);
  }

  save() {
    this.writeQueue = this.writeQueue.then(() => this._persist());
    return this.writeQueue;
  }

  // --- settings ------------------------------------------------------------

  getSettings() {
    return this.db.settings;
  }

  async updateSettings(patch) {
    this.db.settings = { ...this.db.settings, ...patch };
    await this.save();
    return this.db.settings;
  }

  // --- users ---------------------------------------------------------------

  findUserByUsername(username) {
    const needle = username.trim().toLowerCase();
    return this.db.users.find((u) => u.usernameLower === needle) || null;
  }

  findUserById(id) {
    return this.db.users.find((u) => u.id === id) || null;
  }

  async createUser({ username, passwordHash, isAdmin = false, canUpload = true, quotaMb = null }) {
    const user = {
      id: crypto.randomUUID(),
      username,
      usernameLower: username.trim().toLowerCase(),
      passwordHash,
      isAdmin: Boolean(isAdmin),
      canUpload: canUpload !== false,
      quotaMb: Number.isFinite(quotaMb) ? quotaMb : null,
      createdAt: new Date().toISOString(),
    };
    this.db.users.push(user);
    await this.save();
    return user;
  }

  async updateUser(id, patch) {
    const user = this.findUserById(id);
    if (!user) return null;
    if (typeof patch.isAdmin === 'boolean') user.isAdmin = patch.isAdmin;
    if (typeof patch.canUpload === 'boolean') user.canUpload = patch.canUpload;
    if (patch.quotaMb === null || Number.isFinite(patch.quotaMb)) user.quotaMb = patch.quotaMb;
    if (typeof patch.passwordHash === 'string') user.passwordHash = patch.passwordHash;
    await this.save();
    return user;
  }

  listUsers() {
    return [...this.db.users].sort((a, b) => a.username.localeCompare(b.username));
  }

  /** Remove a user, their files/folders, and every share reference to them. */
  async deleteUser(id) {
    const user = this.findUserById(id);
    if (!user) return null;

    const ownedFiles = this.db.files.filter((f) => f.userId === id);
    const ownedFolders = this.db.folders.filter((f) => f.userId === id);

    this.db.files = this.db.files
      .filter((f) => f.userId !== id)
      .map((f) => ({ ...f, sharedWith: (f.sharedWith || []).filter((uid) => uid !== id) }));
    this.db.folders = this.db.folders
      .filter((f) => f.userId !== id)
      .map((f) => ({ ...f, sharedWith: (f.sharedWith || []).filter((uid) => uid !== id) }));
    this.db.users = this.db.users.filter((u) => u.id !== id);

    await this.save();
    await Promise.all(
      ownedFiles.map((f) => fs.unlink(path.join(this.uploadDir, f.id)).catch(() => {})),
    );
    return { user, files: ownedFiles.length, folders: ownedFolders.length };
  }

  // --- folders -------------------------------------------------------------

  listFolders(userId) {
    return this.db.folders
      .filter((f) => f.userId === userId)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getFolder(id) {
    return this.db.folders.find((f) => f.id === id) || null;
  }

  findFolderByName(userId, name) {
    const needle = name.trim().toLowerCase();
    return (
      this.db.folders.find((f) => f.userId === userId && f.nameLower === needle) || null
    );
  }

  listFoldersSharedWith(userId) {
    return this.db.folders
      .filter((f) => (f.sharedWith || []).includes(userId))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  findFolderByShareToken(token) {
    return this.db.folders.find((f) => f.shareToken && f.shareToken === token) || null;
  }

  listFolderFiles(folderId) {
    return this.db.files
      .filter((f) => f.folderId === folderId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async createFolder({ id, userId, name }) {
    const folder = {
      id,
      userId,
      name,
      nameLower: name.trim().toLowerCase(),
      createdAt: new Date().toISOString(),
      shareToken: null,
      sharedWith: [],
    };
    this.db.folders.push(folder);
    await this.save();
    return folder;
  }

  async renameFolder(id, name) {
    const folder = this.getFolder(id);
    if (!folder) return null;
    folder.name = name;
    folder.nameLower = name.trim().toLowerCase();
    await this.save();
    return folder;
  }

  async setFolderShareToken(id, token) {
    const folder = this.getFolder(id);
    if (!folder) return null;
    folder.shareToken = token;
    await this.save();
    return folder;
  }

  async addFolderSharedUser(id, userId) {
    const folder = this.getFolder(id);
    if (!folder) return null;
    folder.sharedWith = [...new Set([...(folder.sharedWith || []), userId])];
    await this.save();
    return folder;
  }

  async removeFolderSharedUser(id, userId) {
    const folder = this.getFolder(id);
    if (!folder) return null;
    folder.sharedWith = (folder.sharedWith || []).filter((uid) => uid !== userId);
    await this.save();
    return folder;
  }

  /** Delete a folder, keeping its files (they move back to "All files"). */
  async removeFolder(id) {
    const index = this.db.folders.findIndex((f) => f.id === id);
    if (index === -1) return null;
    const [folder] = this.db.folders.splice(index, 1);
    for (const file of this.db.files) {
      if (file.folderId === id) file.folderId = null;
    }
    await this.save();
    return folder;
  }

  // --- files ---------------------------------------------------------------

  listFiles(userId) {
    return this.db.files
      .filter((f) => f.userId === userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  listSharedWithMe(userId) {
    return this.db.files
      .filter((f) => (f.sharedWith || []).includes(userId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  findByShareToken(token) {
    return this.db.files.find((f) => f.shareToken && f.shareToken === token) || null;
  }

  getFile(id) {
    return this.db.files.find((f) => f.id === id) || null;
  }

  usedBytes(userId) {
    return this.db.files
      .filter((f) => f.userId === userId)
      .reduce((sum, f) => sum + f.size, 0);
  }

  async addFile({ id, userId, name, size, mime, folderId = null }) {
    const file = {
      id,
      userId,
      name,
      size,
      mime: mime || 'application/octet-stream',
      folderId: folderId || null,
      createdAt: new Date().toISOString(),
      shareToken: null,
      sharedWith: [],
    };
    this.db.files.push(file);
    await this.save();
    return file;
  }

  async setFileFolder(id, folderId) {
    const file = this.getFile(id);
    if (!file) return null;
    file.folderId = folderId || null;
    await this.save();
    return file;
  }

  async setShareToken(id, token) {
    const file = this.getFile(id);
    if (!file) return null;
    file.shareToken = token;
    await this.save();
    return file;
  }

  async addSharedUser(id, userId) {
    const file = this.getFile(id);
    if (!file) return null;
    file.sharedWith = [...new Set([...(file.sharedWith || []), userId])];
    await this.save();
    return file;
  }

  async removeSharedUser(id, userId) {
    const file = this.getFile(id);
    if (!file) return null;
    file.sharedWith = (file.sharedWith || []).filter((uid) => uid !== userId);
    await this.save();
    return file;
  }

  async removeFile(id) {
    const index = this.db.files.findIndex((f) => f.id === id);
    if (index === -1) return null;
    const [file] = this.db.files.splice(index, 1);
    await this.save();
    await fs.unlink(path.join(this.uploadDir, file.id)).catch(() => {});
    return file;
  }
}
