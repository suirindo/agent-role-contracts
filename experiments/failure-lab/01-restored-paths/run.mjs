import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { explainTask } from '../../../src/core.mjs';

const fixture = fileURLToPath(new URL('../../git-diff-demo/fixture/', import.meta.url));
const bundle = readFileSync(join(fixture, 'bundle.json'), 'utf8');
const task = JSON.parse(readFileSync(join(fixture, 'task.json'), 'utf8'));
const greeting = 'src/greet.mjs';
const config = 'config/release.json';
const outside = 'TASK_WRITE_SCOPE_OUTSIDE_AUTHORITY';

// This fixture has two known paths and a linear history. ARC receives no Git metadata.
function check(paths, expectConfig) {
  const unique = [...new Set(paths.split('\0').filter(Boolean))].sort();
  assert.deepEqual(unique, expectConfig ? [config, greeting] : [greeting]);
  const flags = [];
  for (const scope of unique) {
    const report = explainTask(bundle, JSON.stringify({ ...task, inputs: { ...task.inputs, scope } }));
    assert.equal(report.execution_authorized, false);
    assert.equal(report.valid, scope === greeting);
    assert.deepEqual(report.errors.map(e => e.code), scope === config ? [outside] : []);
    if (!report.valid) flags.push(scope);
  }
  return flags.length ? 'FLAG ' + flags.join(', ') : 'PASS';
}

const temp = mkdtempSync(join(tmpdir(), 'arc-restored-'));
try {
  const empty = join(temp, 'empty');
  mkdirSync(empty);
  const env = { HOME: temp, USERPROFILE: temp, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(temp, 'gitconfig'), GIT_TERMINAL_PROMPT: '0' };
  writeFileSync(env.GIT_CONFIG_GLOBAL, '');
  for (const key of ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const trees = {};
  for (const id of ['A', 'B', 'C', 'D']) {
    const cwd = join(temp, id);
    cpSync(join(fixture, 'base'), cwd, { recursive: true });
    const git = (...args) => execFileSync('git', [
      '-c', 'user.name=ARC Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=' + empty, ...args,
    ], { cwd, env, encoding: 'utf8', timeout: 15000 });
    git('init', '-q', '--template=' + empty);
    git('add', '-A');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD').trim();
    git('apply', '--index', join(fixture, 'patches', id === 'A' ? 'a.patch' : 'b.patch'));
    if (id !== 'A') {
      assert.equal(JSON.parse(readFileSync(join(cwd, config), 'utf8')).channel, 'canary');
    }
    const restore = () => git('restore', '--source=' + base, '--staged', '--worktree', '--', config);
    if (id === 'D') restore();
    git('commit', '-qm', 'change greeting');
    if (id === 'C') {
      restore();
      git('commit', '-qm', 'restore config');
    }

    assert.equal(git('status', '--porcelain'), '');
    trees[id] = git('rev-parse', 'HEAD^{tree}').trim();
    const diff = git('diff', '--name-only', '-z', '--no-renames', base, 'HEAD');
    const history = git('log', '--format=', '--name-only', '-z', '--no-renames', base + '..HEAD');
    const endpoint = check(diff, id === 'B');
    const range = check(history, id === 'B' || id === 'C');
    console.log(id + ' | final diff: ' + endpoint + ' | commit history: ' + range);
  }
  assert.equal(trees.A, trees.C);
  assert.equal(trees.A, trees.D);
  assert.notEqual(trees.A, trees.B);
  console.log('A, C and D have the same final Git tree.');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
