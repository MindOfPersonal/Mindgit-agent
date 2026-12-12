'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const files = require('../src/tasks/files');

test('agent file tasks provide guarded listing, reading and editing', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mindgit-agent-files-'));
  const repo = path.join(temp, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src', 'index.js'), 'const value = 1;\n');

  try {
    const listed = await files.executeListFilesTask({ repoPath: repo, path: 'src' });
    assert.equal(listed.success, true);
    assert.deepEqual(listed.entries.map((entry) => entry.name), ['index.js']);

    const original = await files.executeReadFileTask({ repoPath: repo, path: 'src/index.js' });
    assert.equal(original.file.content, 'const value = 1;\n');
    const saved = await files.executeWriteFileTask({
      repoPath: repo,
      path: 'src/index.js',
      content: 'const value = 2;\n',
      expectedHash: original.file.hash,
    });
    assert.equal(saved.file.content, 'const value = 2;\n');

    const created = await files.executeCreateFileTask({ repoPath: repo, path: 'src/new.js', content: '' });
    assert.equal(created.file.path, 'src/new.js');
    await files.executeRenameFileTask({ repoPath: repo, path: 'src/new.js', newPath: 'src/renamed.js' });
    const renamed = await files.executeReadFileTask({ repoPath: repo, path: 'src/renamed.js' });
    await files.executeDeleteFileTask({ repoPath: repo, path: 'src/renamed.js', expectedHash: renamed.file.hash });

    await assert.rejects(
      () => files.executeReadFileTask({ repoPath: repo, path: '../outside' }),
      (error) => error.code === 'INVALID_PATH'
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('agent file tasks reject symlinks and stale file versions', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mindgit-agent-files-safe-'));
  const repo = path.join(temp, 'repo');
  const outside = path.join(temp, 'outside.txt');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'file.txt'), 'original');
  fs.writeFileSync(outside, 'outside');

  try {
    fs.symlinkSync(outside, path.join(repo, 'linked.txt'));
    await assert.rejects(
      () => files.executeReadFileTask({ repoPath: repo, path: 'linked.txt' }),
      (error) => error.code === 'SYMLINK_NOT_ALLOWED'
    );
    const original = await files.executeReadFileTask({ repoPath: repo, path: 'file.txt' });
    await assert.rejects(
      () => files.executeWriteFileTask({ repoPath: repo, path: 'file.txt', content: 'stale', expectedHash: '0'.repeat(64) }),
      (error) => error.code === 'FILE_CHANGED'
    );
    assert.equal(original.file.content, 'original');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
