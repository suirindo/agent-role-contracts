import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const labDir = join(root, 'experiments', 'failure-lab');
const read = (...parts) => readFileSync(join(...parts), 'utf8').replace(/\r\n/g, '\n');
const en = read(labDir, '01-green-tests-out-of-scope-file.md');
const ja = read(labDir, '01-green-tests-out-of-scope-file.ja.md');
const lab = read(labDir, 'README.md');
const prose = text => text.replace(/```[\s\S]*?```/g, '');
const sectionBullets = (text, heading) => {
  const section = text.split(/^## /m).find(s => s.startsWith(heading));
  assert.ok(section, `missing section: ${heading}`);
  return section.split('\n').filter(l => l.startsWith('- '));
};

test('entry 01 prints the real demo output byte for byte', () => {
  const result = spawnSync(process.execPath, [join(root, 'experiments', 'git-diff-demo', 'run.mjs')], {
    cwd: tmpdir(), encoding: 'utf8', timeout: 60000,
  });
  assert.equal(result.status, 0, result.stderr);
  const block = en.match(/## Full output\n[\s\S]*?```text\n([\s\S]*?)\n```/);
  assert.ok(block, 'the article must contain the full output');
  assert.equal(block[1] + '\n', result.stdout);
});

test('entry 01 compares endpoint and history evidence for the same declared scope', () => {
  const example = '01-restored-paths';
  const entry = join(labDir, example, 'run.mjs');
  const result = spawnSync(process.execPath, [entry], {
    cwd: tmpdir(), encoding: 'utf8', timeout: 60000,
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    'A | final diff: PASS | commit history: PASS',
    'B | final diff: FLAG config/release.json | commit history: FLAG config/release.json',
    'C | final diff: PASS | commit history: FLAG config/release.json',
    'D | final diff: PASS | commit history: PASS',
    'A, C and D have the same final Git tree.',
  ]);
  for (const page of [en, ja, read(root, 'docs', 'FAILURE-CASES.md')]) {
    assert.ok(page.includes('/experiments/failure-lab/' + example + ')'));
  }
  const guide = read(labDir, example, 'README.md');
  assert.ok(guide.includes('node experiments/failure-lab/' + example + '/run.mjs'));
  for (const comment of ['7847109453', '7857452371', '7857712201']) {
    assert.ok(guide.includes('#issuecomment-' + comment));
  }
});

test('entry 01 and its Japanese summary give the same commands and pin one commit', () => {
  const commands = text => [...text.matchAll(/```sh\n([\s\S]*?)\n```/g)].map(m => m[1]);
  assert.equal(commands(en).length, 1);
  assert.deepEqual(commands(ja), commands(en));
  const shas = new Set([...(en + ja).matchAll(/\b[0-9a-f]{40}\b/g)].map(m => m[0]));
  assert.equal(shas.size, 1, 'one pinned commit across both files');
  for (const text of [en, ja]) {
    assert.match(text, /issues\/134\)/);
    assert.ok(text.includes('`TASK_WRITE_SCOPE_OUTSIDE_AUTHORITY`'));
  }
});

test('the five limits follow the result table in both languages and come before the first later section', () => {
  for (const [text, heading] of [[en, 'What ARC does not do here'], [ja, 'ARCがここでしないこと']]) {
    assert.equal(sectionBullets(text, heading).length, 5, heading);
    const sections = text.split(/^## /m);
    assert.ok(sections[0].includes('| --- | --- | --- |'), 'the result table is in the opening');
    assert.ok(sections[1].startsWith(heading), 'limits are the first section after the table');
  }
  assert.match(en.split(/^## /m)[0], /It does not stop the write/);
  assert.match(ja.split(/^## /m)[0], /書込みは止めません/);
});

test('entry 01 uses only Markdown that renders the same on GitHub and on a republished copy', () => {
  for (const text of [en, ja]) {
    assert.doesNotMatch(text, /^---\n/, 'no front matter');
    assert.doesNotMatch(text, /\[!(NOTE|TIP|WARNING|IMPORTANT|CAUTION)\]|```mermaid|<details|<br|<wbr|\[\^/i);
    assert.doesNotMatch(text, /[​­]|\p{Extended_Pictographic}/u);
    for (const fence of text.matchAll(/^```(.*)$/gm)) {
      if (fence[1] !== '') assert.match(fence[1], /^(sh|text)$/);
    }
    assert.equal([...text.matchAll(/^```/gm)].length % 2, 0);
    assert.equal([...text.matchAll(/^```$/gm)].length, [...text.matchAll(/^```(sh|text)$/gm)].length, 'every fence names a language');
    for (const row of text.split('\n').filter(l => l.startsWith('| '))) {
      assert.equal(row.split('|').length - 2, 3, `three columns: ${row}`);
      assert.doesNotMatch(row, /`/, `no unbreakable inline code in a table cell (narrow screens): ${row}`);
    }
    const resultRows = text.split(/^## /m)[0].split('\n').filter(l => l.startsWith('| ')).slice(2);
    assert.deepEqual(resultRows, ['| A | PASS | PASS |', '| B | PASS | FAIL (exit 1) |'], 'result rows stay short and identical in both languages');
    for (const link of prose(text).matchAll(/\]\(([^)]+)\)/g)) assert.match(link[1], /^https:\/\//, `absolute link: ${link[1]}`);
    for (const command of text.matchAll(/```sh\n([\s\S]*?)\n```/g)) assert.doesNotMatch(command[1], /^\$ |\\$/m);
  }
});

test('no sentence presents ARC as stopping, enforcing or guaranteeing anything', () => {
  for (const line of prose(en + '\n' + lab).split('\n')) {
    assert.doesNotMatch(line, /\b(blocks|prevents|enforces|guarantees|secures|protects)\b/i, line);
    if (/\b(stops?|guaranteed|blocked)\b/i.test(line)) assert.match(line, /\b(not|no|cannot)\b/i, `unqualified claim: ${line}`);
  }
  for (const line of prose(ja).split('\n')) {
    if (/ブロック|強制|防止|防ぎ|保証|止め/.test(line)) assert.match(line, /ない|せん|ず/, `unqualified claim: ${line}`);
  }
  assert.doesNotMatch(en + ja + lab, /three minutes|3分/i, 'no unmeasured duration claim');
});

test('root READMEs point to the intake issue once, after the limits sentence', () => {
  for (const [name, limits] of [['README.md', 'ARC does not read Git or block writes'], ['README.ja.md', '書込みも止めません']]) {
    const text = read(root, name);
    assert.equal(text.split('issues/134)').length - 1, 1, name);
    assert.ok(text.indexOf(limits) > 0 && text.indexOf(limits) < text.indexOf('issues/134)'), name);
  }
});

test('the binding demo that entry 02 cites still reproduces, and follow-on candidates stay NOT_RUN and unscheduled', () => {
  const result = spawnSync(process.execPath, [join(root, 'examples', 'action-binding', 'demo.mjs')], {
    cwd: root, encoding: 'utf8', timeout: 60000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Six expected binding outcomes verified\./);
  assert.equal([...result.stdout.matchAll(/G1_SUBJECT_MISMATCH/g)].length, 3);
  assert.equal([...lab.matchAll(/`NOT_RUN`/g)].length, 3);
  assert.match(lab, /none has a publication date/);
  assert.doesNotMatch(lab, /Next experiment/);
});

const entries = [
  ['02-signed-pass-wrong-commit', '02-signed-pass-wrong-commit/review-receipt-fixture.mjs', /5\/5 fixture assertions passed/],
  ['03-candidate-controls-own-check', '03-candidate-controls-own-check/run.mjs', /Demo complete: every observed result matched the expectation \(demo exit 0\)\./],
  ['04-right-file-different-edit', '04-right-file-different-edit/run.mjs', /ARC reports the same for both edits\. The content check separates them\./],
];
for (const [name, script, done] of entries) {
  test(`entry ${name.slice(0, 2)} fixture runs offline, and the index and both languages link it`, () => {
    const result = spawnSync(process.execPath, [join(labDir, script)], { cwd: tmpdir(), encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, done);
    const enText = read(labDir, `${name}.md`);
    const jaText = read(labDir, `${name}.ja.md`);
    for (const file of [`${name}.md`, `${name}.ja.md`]) assert.ok(lab.includes(`](${file})`), file);
    const block = enText.match(/## Full output\n[\s\S]*?```text\n([\s\S]*?)\n```/);
    assert.ok(block, 'full output is in the English entry');
    assert.equal(block[1] + '\n', result.stdout.replace(/^/, ''), 'printed output matches a real run');
    for (const text of [enText, jaText]) {
      assert.match(text, /issues\/134\)/);
      assert.match(text, /security\/advisories\/new/);
      assert.doesNotMatch(text, /^---\n/);
      assert.equal([...text.matchAll(/^```/gm)].length % 2, 0);
      for (const row of text.split('\n').filter(l => l.startsWith('| '))) {
        assert.equal(row.split('|').length - 2, 3, `three columns: ${row}`);
        assert.doesNotMatch(row, /`/, `no inline code in a table cell: ${row}`);
      }
      for (const link of prose(text).matchAll(/\]\(([^)]+)\)/g)) assert.match(link[1], /^https:\/\//, `absolute link: ${link[1]}`);
      assert.doesNotMatch(text, /\]\(\)/, 'no empty link');
    }
    assert.ok(jaText.includes('英語版が正本'));
  });
}

test('entry 03 credits Iliya Oblakov in both languages, keeps his results separate, and does not claim the cache case', () => {
  const [enText, jaText] = ['03-candidate-controls-own-check.md', '03-candidate-controls-own-check.ja.md'].map(f => read(labDir, f));
  for (const text of [enText, jaText]) {
    assert.ok(text.includes('Iliya Oblakov'));
    assert.ok(text.includes('https://dev.to/iliyaoblakov/i-forged-a-codex-accept-with-four-lines-of-text-and-my-merge-check-passed-it-4odk'));
    assert.ok(text.includes('#comment-3m9mf'));
    assert.ok(text.includes('`NOT_RUN`'));
    assert.ok(text.indexOf('Iliya Oblakov') < text.indexOf('## '), 'credit comes before the first section');
  }
  assert.match(enText, /A fresh checkout is not execution identity/);
  assert.match(enText, /What ARC checked and did not/);
  assert.match(enText, /we did not re-run them/);
});

test('entry 04 credits Signed Edit Verifier, pins its receipts and keeps our run of it apart from the demo', () => {
  const [enText, jaText] = ['04-right-file-different-edit.md', '04-right-file-different-edit.ja.md'].map(f => read(labDir, f));
  for (const text of [enText, jaText]) {
    const opening = text.split(/^## /m)[0];
    assert.match(opening, /Signed Edit Verifier.{1,2}\[@agent-handoff-contract\]/);
    assert.ok(opening.includes('/signed-edit-verifier/blob/2ace8561a7261ab2756565929c23fda1ec6844ff/examples/typo-fix/receipts.json'));
    const rows = opening.split('\n').filter(l => l.startsWith('| ')).slice(2);
    assert.deepEqual(rows.map(row => row.split('|').slice(2, 4).map(cell => cell.trim())), [['PASS', 'MATCH'], ['PASS', 'MISMATCH']]);
    assert.ok(text.includes('`execution_authorized`'));
  }
  assert.match(enText, /On 2026-12-23 we ran the author's `demo\.py` once at that commit/);
  assert.match(enText, /does not run Signed Edit Verifier/);
  assert.match(enText, /not third-party validation/);
  assert.match(jaText, /2026-12-23に、同じコミットの`demo\.py`を/);
  assert.match(jaText, /Signed Edit Verifierを実行しません/);
});
