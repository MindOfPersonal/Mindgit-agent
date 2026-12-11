'use strict';

const fs = require('fs');
const path = require('path');
const { isGitRepo, git } = require('../git/repo');

const STATUS_LABELS = {
  A: 'added', M: 'modified', D: 'deleted', R: 'renamed',
  C: 'copied', T: 'typechange', U: 'conflict', '?': 'untracked',
};
const SENSITIVE_BASENAMES = new Set(['.env', '.env.local', '.env.production', '.npmrc', '.netrc', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'credentials', 'credentials.json']);
const SENSITIVE_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx', '.keystore', '.jks'];
const BULKY_EXTENSIONS = ['.zip', '.tar', '.gz', '.7z', '.rar', '.iso', '.dmg', '.exe', '.msi', '.bin', '.sqlite', '.sql', '.db', '.mp4', '.mov', '.mp3'];
const BULKY_DIRS = ['node_modules/', 'dist/', 'build/', '.next/', 'vendor/', 'coverage/'];

function statusLabel(x, y) {
  if (x === '?' && y === '?') return 'untracked';
  if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) return 'conflict';
  const code = x !== ' ' && x !== '?' ? x : y;
  return STATUS_LABELS[code] || 'modified';
}

function parseStatusZ(out) {
  if (!out) return [];
  const parts = out.split('\0');
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const item = {
      path: entry.slice(3), index: x, worktree: y,
      status: statusLabel(x, y),
      staged: x !== ' ' && x !== '?',
      untracked: x === '?' && y === '?',
      conflict: statusLabel(x, y) === 'conflict',
    };
    if (x === 'R' || x === 'C') item.origPath = parts[++i] || '';
    files.push(item);
  }
  return files;
}

function safeRepoFile(repoPath, file) {
  if (!file || typeof file !== 'string' || file.includes('\0')) return null;
  const root = path.resolve(repoPath);
  const abs = path.resolve(root, file);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  return abs;
}

async function executeGetChangesTask(payload, runtime) {
  const repoPath = payload.repoPath;
  const gitCtx = runtime.gitCtx;
  if (!isGitRepo(repoPath)) return { success: true, files: [], warnings: [], gitignore: '' };

  const status = await git(repoPath, ['status', '--porcelain', '-z'], gitCtx);
  const files = parseStatusZ(status.success ? status.stdout : '');
  const warnings = [];
  for (const file of files) {
    const abs = safeRepoFile(repoPath, file.path);
    if (!abs) continue;
    const base = path.basename(file.path).toLowerCase();
    const lower = file.path.toLowerCase();
    let reason = '';
    if (SENSITIVE_BASENAMES.has(base) || SENSITIVE_EXTENSIONS.some((ext) => base.endsWith(ext))) reason = 'secret';
    else if (BULKY_DIRS.some((dir) => lower.startsWith(dir) || lower.includes('/' + dir))) reason = 'build-output';
    else if (BULKY_EXTENSIONS.some((ext) => base.endsWith(ext))) reason = 'bulky';
    if (reason) {
      warnings.push({ path: file.path, reason });
      continue;
    }
    try {
      const stat = await fs.promises.stat(abs);
      if (stat.isFile() && stat.size > 5 * 1024 * 1024) warnings.push({ path: file.path, reason: 'large', size: stat.size });
    } catch {
      // Bestand kan verdwijnen of onleesbaar worden tijdens het statusoverzicht.
    }
  }

  let gitignore = '';
  try {
    gitignore = await fs.promises.readFile(path.join(repoPath, '.gitignore'), 'utf8');
  } catch {
    // Een repository zonder .gitignore is geldig.
  }
  return { success: true, files, warnings, gitignore };
}

async function executeStageTask(payload, runtime) {
  const safe = (payload.files || []).map((file) => safeRepoFile(payload.repoPath, file)).filter(Boolean);
  if (!safe.length) return { success: false, error: 'No valid files specified' };
  const relative = safe.map((file) => path.relative(path.resolve(payload.repoPath), file));
  const result = await git(payload.repoPath, ['add', '-A', '--', ...relative], runtime.gitCtx);
  return result.success ? { success: true } : { success: false, error: 'Staging failed', details: result.stderr };
}

async function executeUnstageTask(payload, runtime) {
  const safe = (payload.files || []).map((file) => safeRepoFile(payload.repoPath, file)).filter(Boolean);
  if (!safe.length) return { success: false, error: 'No valid files specified' };
  const relative = safe.map((file) => path.relative(path.resolve(payload.repoPath), file));
  const hasHead = await git(payload.repoPath, 'rev-parse --verify HEAD', runtime.gitCtx);
  const result = hasHead.success
    ? await git(payload.repoPath, ['reset', 'HEAD', '--', ...relative], runtime.gitCtx)
    : await git(payload.repoPath, ['rm', '-r', '--cached', '--ignore-unmatch', '--', ...relative], runtime.gitCtx);
  return result.success ? { success: true } : { success: false, error: 'Unstaging failed', details: result.stderr };
}

async function executeDiscardTask(payload, runtime) {
  const safe = (payload.files || []).map((file) => safeRepoFile(payload.repoPath, file)).filter(Boolean);
  if (!safe.length) return { success: false, error: 'No valid files specified' };
  const gitCtx = runtime.gitCtx;
  const hasHead = await git(payload.repoPath, 'rev-parse --verify HEAD', gitCtx);
  for (const abs of safe) {
    const relative = path.relative(path.resolve(payload.repoPath), abs);
    const tracked = await git(payload.repoPath, ['ls-files', '--error-unmatch', '--', relative], gitCtx);
    let result;
    if (tracked.success) {
      result = hasHead.success
        ? await git(payload.repoPath, ['restore', '--source=HEAD', '--staged', '--worktree', '--', relative], gitCtx)
        : await git(payload.repoPath, ['rm', '-r', '--cached', '--ignore-unmatch', '--', relative], gitCtx);
      if (result.success && !hasHead.success) await fs.promises.rm(abs, { recursive: true, force: true }).catch(() => {});
    } else {
      result = await git(payload.repoPath, ['clean', '-f', '-d', '--', relative], gitCtx);
    }
    if (!result.success) return { success: false, error: 'Some files could not be restored', details: result.stderr };
  }
  return { success: true };
}

async function executeCommitFilesTask(payload, runtime) {
  const message = String(payload.message || '').trim();
  if (!message) return { success: false, error: 'Commit message is required' };
  const safe = (payload.files || []).map((file) => safeRepoFile(payload.repoPath, file)).filter(Boolean);
  if (!safe.length) return { success: false, error: 'Select at least one file' };
  const gitCtx = runtime.gitCtx;
  const relative = safe.map((file) => path.relative(path.resolve(payload.repoPath), file));

  const hasHead = await git(payload.repoPath, 'rev-parse --verify HEAD', gitCtx);
  if (hasHead.success) await git(payload.repoPath, ['reset', 'HEAD', '--', '.'], gitCtx);
  else await git(payload.repoPath, ['rm', '-r', '--cached', '--ignore-unmatch', '--', '.'], gitCtx);

  const staged = await git(payload.repoPath, ['add', '-A', '--', ...relative], gitCtx);
  if (!staged.success) return { success: false, error: 'Staging failed', details: staged.stderr };
  const commit = await git(payload.repoPath, ['commit', '-m', message], gitCtx);
  if (!commit.success) return { success: false, error: 'Commit failed', details: commit.stderr };

  let pushed = false;
  if (payload.push) {
    const branch = await git(payload.repoPath, 'rev-parse --abbrev-ref HEAD', gitCtx);
    if (branch.success) {
      const push = await git(payload.repoPath, ['push', 'origin', branch.stdout], gitCtx, gitCtx.longTimeout);
      pushed = push.success;
      if (!push.success) return { success: false, error: 'Commit created, but push failed', details: push.stderr, committed: true };
    }
  }
  return { success: true, committed: true, pushed };
}

async function executeGetGitignoreTask(payload, runtime) {
  const target = path.join(path.resolve(payload.repoPath), '.gitignore');
  try { return { success: true, content: await fs.promises.readFile(target, 'utf8') }; }
  catch { return { success: true, content: '' }; }
}

async function executeSetGitignoreTask(payload, runtime) {
  const root = path.resolve(payload.repoPath);
  const target = path.join(root, '.gitignore');
  if (!target.startsWith(root + path.sep)) return { success: false, error: 'Invalid path' };
  const content = String(payload.content || '').replace(/\r\n/g, '\n');
  if (content.length > 64 * 1024) return { success: false, error: '.gitignore is too large (max 64 KB)' };
  try { await fs.promises.writeFile(target, content, 'utf8'); return { success: true }; }
  catch (error) { return { success: false, error: 'Writing .gitignore failed', details: error.message }; }
}

module.exports = {
  executeGetChangesTask,
  executeStageTask,
  executeUnstageTask,
  executeDiscardTask,
  executeCommitFilesTask,
  executeGetGitignoreTask,
  executeSetGitignoreTask,
};
