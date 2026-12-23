import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { explainTask } from '../../../src/core.mjs';

const fixture = new URL('../../git-diff-demo/fixture/', import.meta.url);
const path = 'docs/quickstart.md';
const original = 'Run the comand to start.\n';
const approved = 'Run the command to start.\n';
const edits = [
  ['A', 'the approved correction', 'Run the command to start.\n'],
  ['B', 'different wording, same file', 'Run every command to start.\n'],
];

// Reuse the synthetic roles from the entry 01 demo. Only the implementer's write scope changes.
const bundle = JSON.parse(readFileSync(new URL('bundle.json', fixture), 'utf8'));
const implementer = bundle.roles.find(role => role.contract.id === 'implementer');
implementer.contract.authority.allowed_write_scopes = [path];
const task = JSON.parse(readFileSync(new URL('task.json', fixture), 'utf8'));

// The same object ID that Git gives a file with these bytes (SHA-1 repository).
const blob = text => createHash('sha1')
  .update('blob ' + Buffer.byteLength(text) + '\0' + text).digest('hex');

console.log('Entry 04 demo: one approved file, two different edits to it.');
console.log('Path: ' + path);
console.log('Original: ' + original.trimEnd());
console.log('Approved: ' + approved.trimEnd());

const seen = [];
for (const [id, label, proposed] of edits) {
  const report = explainTask(JSON.stringify(bundle), JSON.stringify({
    ...task,
    objective: 'Change ' + path + ' to read: ' + proposed.trimEnd(),
    inputs: { ...task.inputs, scope: path },
  }));
  const codes = report.errors.map(error => error.code);
  const same = blob(proposed) === blob(approved);
  seen.push({ id, valid: report.valid, codes, authorized: report.execution_authorized, same });
  console.log('');
  console.log('Edit ' + id + ': ' + label);
  console.log('  Proposed: ' + proposed.trimEnd());
  console.log('  ARC declaration check: ' + (report.valid ? 'PASS' : 'FAIL')
    + ' (error codes: ' + (codes.join(', ') || 'none') + ')');
  console.log('  ARC execution_authorized: ' + report.execution_authorized);
  console.log('  Exact content check: ' + (same ? 'MATCH' : 'MISMATCH') + ' (blob ' + blob(proposed) + ')');
}

assert.deepEqual(seen, [
  { id: 'A', valid: true, codes: [], authorized: false, same: true },
  { id: 'B', valid: true, codes: [], authorized: false, same: false },
]);
console.log('');
console.log('Result: ARC reports the same for both edits. The content check separates them.');
console.log('Demo complete: every observed result matched the expectation (demo exit 0).');
console.log('Checked: the declared path and role, and whether the edited file equals the approved file.');
console.log('Not checked: who approved it, signatures, reuse of an approval, or Signed Edit Verifier (not run).');
