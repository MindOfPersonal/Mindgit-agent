'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { TextDecoder } = require('util');
const { isGitRepo } = require('../git/repo');

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_DIRECTORY_ENTRIES = 2000;

function fileError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function relativeParts(value, allowRoot = false) {
  if (typeof value !== 'string' || value.includes('\0')) throw fileError('INVALID_PATH', 'Invalid file path');
  if (value === '' && allowRoot) return [];
  const normalized = value.replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw fileError('INVALID_PATH', 'Use a relative path inside the repository');
  }
  const parts = normalized.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    throw fileError('INVALID_PATH', 'This path is not allowed');
  }
  if (normalized.length > 2000 || parts.length > 100) throw fileError('INVALID_PATH', 'File path is too long');
  return parts;
}

async function repoRoot(repoPath) {
  if (!repoPath || !isGitRepo(repoPath)) throw fileError('NOT_GIT_REPO', 'Path is not a Git repository');
  try {
    return await fs.promises.realpath(repoPath);
  } catch {
    throw fileError('REPO_UNAVAILABLE', 'Repository directory is unavailable');
  }
}

function assertInside(root, target) {
  const relative = path.relative(root, target);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw fileError('INVALID_PATH', 'Path is outside the repository');
  }
}

async function walk(root, parts, allowMissingLeaf = false) {
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    assertInside(root, current);
    let stat;
    try {
      stat = await fs.promises.lstat(current);
    } catch (error) {
      if (allowMissingLeaf && i === parts.length - 1 && error.code === 'ENOENT') return { target: current, exists: false };
      if (error.code === 'ENOENT') throw fileError('NOT_FOUND', 'File or directory not found');
      throw error;
    }
    if (stat.isSymbolicLink()) throw fileError('SYMLINK_NOT_ALLOWED', 'Files accessed through symlinks are not supported');
    if (i < parts.length - 1 && !stat.isDirectory()) throw fileError('NOT_DIRECTORY', 'A path component is not a directory');
  }
  return { target: current, exists: true };
}

function hash(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function listDirectory(repoPath, relativePath, offset = 0) {
  const root = await repoRoot(repoPath);
  const parts = relativeParts(relativePath || '', true);
  const target = parts.length ? (await walk(root, parts)).target : root;
  if (!(await fs.promises.lstat(target)).isDirectory()) throw fileError('NOT_DIRECTORY', 'Selected path is not a directory');

  const entries = [];
  const items = await fs.promises.readdir(target, { withFileTypes: true });
  for (const item of items) {
    if (item.name.toLowerCase() === '.git') continue;
    let stat;
    try { stat = await fs.promises.lstat(path.join(target, item.name)); } catch { continue; }
    const type = stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : stat.isSymbolicLink() ? 'symlink' : 'other';
    entries.push({
      name: item.name,
      path: [...parts, item.name].join('/'),
      type,
      size: stat.size,
      modifiedAt: stat.mtime.toISOString(),
      hidden: item.name.startsWith('.'),
    });
  }
  entries.sort((a, b) => (a.type === 'directory' ? 0 : 1) - (b.type === 'directory' ? 0 : 1)
    || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  const safeOffset = Number.isSafeInteger(Number(offset)) && Number(offset) > 0 ? Number(offset) : 0;
  return {
    path: parts.join('/'),
    parent: parts.length ? parts.slice(0, -1).join('/') : null,
    entries: entries.slice(safeOffset, safeOffset + MAX_DIRECTORY_ENTRIES),
    offset: safeOffset,
    hasMore: safeOffset + MAX_DIRECTORY_ENTRIES < entries.length,
    total: entries.length,
  };
}

async function readFile(repoPath, relativePath) {
  const root = await repoRoot(repoPath);
  const parts = relativeParts(relativePath);
  const { target } = await walk(root, parts);
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const handle = await fs.promises.open(target, fs.constants.O_RDONLY | noFollow);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw fileError('NOT_FILE', 'This is not a regular file');
    if (stat.size > MAX_FILE_BYTES) throw fileError('FILE_TOO_LARGE', 'Files larger than 1 MB are read-only');
    const buffer = await handle.readFile();
    if (buffer.includes(0)) throw fileError('BINARY_FILE', 'Binary files cannot be opened in the text editor');
    let content;
    try { content = new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
    catch { throw fileError('BINARY_FILE', 'This file is not valid UTF-8 text'); }
    return { path: parts.join('/'), content, hash: hash(buffer), size: stat.size, modifiedAt: stat.mtime.toISOString() };
  } finally {
    await handle.close().catch(() => {});
  }
}

function contentBuffer(content) {
  if (typeof content !== 'string') throw fileError('INVALID_CONTENT', 'File content must be text');
  const buffer = Buffer.from(content, 'utf8');
  if (buffer.length > MAX_FILE_BYTES) throw fileError('FILE_TOO_LARGE', 'Files may not exceed 1 MB');
  if (buffer.includes(0)) throw fileError('BINARY_FILE', 'Binary content cannot be saved from the editor');
  return buffer;
}

async function writeFile(repoPath, relativePath, content, expectedHash) {
  if (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedHash)) {
    throw fileError('VERSION_REQUIRED', 'Reload the file before saving');
  }
  const root = await repoRoot(repoPath);
  const parts = relativeParts(relativePath);
  const { target } = await walk(root, parts);
  const current = await readFile(repoPath, parts.join('/'));
  if (current.hash !== expectedHash) throw fileError('FILE_CHANGED', 'The file changed on disk; reload it to avoid overwriting changes');
  const buffer = contentBuffer(content);
  const stat = await fs.promises.lstat(target);
  if (!stat.isFile() || stat.isSymbolicLink()) throw fileError('NOT_FILE', 'Only regular files can be edited');
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.mindgit-${crypto.randomBytes(8).toString('hex')}.tmp`);
  assertInside(root, temp);
  let handle;
  try {
    handle = await fs.promises.open(temp, 'wx', stat.mode & 0o777);
    await handle.writeFile(buffer);
    await handle.sync();
    await handle.close();
    handle = null;
    const check = await readFile(repoPath, parts.join('/'));
    if (check.hash !== expectedHash) throw fileError('FILE_CHANGED', 'The file changed on disk; reload it to avoid overwriting changes');
    await fs.promises.rename(temp, target);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await fs.promises.rm(temp, { force: true }).catch(() => {});
  }
  return readFile(repoPath, parts.join('/'));
}

async function createFile(repoPath, relativePath, content) {
  const root = await repoRoot(repoPath);
  const parts = relativeParts(relativePath);
  const buffer = contentBuffer(content == null ? '' : content);
  const parentParts = parts.slice(0, -1);
  const parent = parentParts.length ? await walk(root, parentParts) : { target: root };
  if (!(await fs.promises.lstat(parent.target)).isDirectory()) throw fileError('NOT_DIRECTORY', 'Target directory not found');
  const target = path.join(parent.target, parts[parts.length - 1]);
  assertInside(root, target);
  let handle;
  let created = false;
  try {
    handle = await fs.promises.open(target, 'wx', 0o644);
    created = true;
    await handle.writeFile(buffer);
    await handle.sync();
  } catch (error) {
    if (created) await fs.promises.unlink(target).catch(() => {});
    if (error.code === 'EEXIST') throw fileError('ALREADY_EXISTS', 'A file with that name already exists');
    throw error;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
  return readFile(repoPath, parts.join('/'));
}

async function renameFile(repoPath, relativePath, newRelativePath) {
  const root = await repoRoot(repoPath);
  const sourceParts = relativeParts(relativePath);
  const destParts = relativeParts(newRelativePath);
  const { target: source } = await walk(root, sourceParts);
  const sourceStat = await fs.promises.lstat(source);
  if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) throw fileError('NOT_FILE', 'Only regular files can be renamed');
  const parentParts = destParts.slice(0, -1);
  const parent = parentParts.length ? await walk(root, parentParts) : { target: root };
  if (!(await fs.promises.lstat(parent.target)).isDirectory()) throw fileError('NOT_DIRECTORY', 'Target directory not found');
  const destination = path.join(parent.target, destParts[destParts.length - 1]);
  assertInside(root, destination);
  try {
    await fs.promises.lstat(destination);
    throw fileError('ALREADY_EXISTS', 'A file with that name already exists');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await fs.promises.rename(source, destination);
  return { path: destParts.join('/') };
}

async function deleteFile(repoPath, relativePath, expectedHash) {
  if (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedHash)) {
    throw fileError('VERSION_REQUIRED', 'Reload the file before deleting');
  }
  const root = await repoRoot(repoPath);
  const parts = relativeParts(relativePath);
  const { target } = await walk(root, parts);
  const current = await readFile(repoPath, parts.join('/'));
  if (current.hash !== expectedHash) throw fileError('FILE_CHANGED', 'The file changed on disk; reload before deleting');
  const stat = await fs.promises.lstat(target);
  if (!stat.isFile() || stat.isSymbolicLink()) throw fileError('NOT_FILE', 'Only regular files can be deleted');
  await fs.promises.unlink(target);
  return { path: parts.join('/') };
}

async function executeListFilesTask(payload) {
  return { success: true, ...await listDirectory(payload.repoPath, payload.path || '', payload.offset || 0) };
}

async function executeReadFileTask(payload) {
  return { success: true, file: await readFile(payload.repoPath, payload.path) };
}

async function executeWriteFileTask(payload) {
  return { success: true, file: await writeFile(payload.repoPath, payload.path, payload.content, payload.expectedHash) };
}

async function executeCreateFileTask(payload) {
  return { success: true, file: await createFile(payload.repoPath, payload.path, payload.content) };
}

async function executeRenameFileTask(payload) {
  return { success: true, ...await renameFile(payload.repoPath, payload.path, payload.newPath) };
}

async function executeDeleteFileTask(payload) {
  return { success: true, ...await deleteFile(payload.repoPath, payload.path, payload.expectedHash) };
}

module.exports = {
  MAX_FILE_BYTES,
  relativeParts,
  listDirectory,
  readFile,
  writeFile,
  createFile,
  renameFile,
  deleteFile,
  executeListFilesTask,
  executeReadFileTask,
  executeWriteFileTask,
  executeCreateFileTask,
  executeRenameFileTask,
  executeDeleteFileTask,
};
