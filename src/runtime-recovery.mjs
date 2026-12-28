/**
 * Optional Node-only dispatch gate for a recovery step (subpath ./runtime/recovery).
 * ARC never opens a network connection: the host injects the transport and the
 * trusted current-authority callback. node:sqlite is imported lazily, so merely
 * importing this module works on every supported Node version.
 */
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { chmodSync, closeSync, constants as fsc, lstatSync, openSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { canonical } from './schema.mjs';
import { parseJsonRejectDuplicateKeys } from './strict-json.mjs';
import { validateTaskRecovery } from './task-recovery.mjs';
import { MAX_INPUT_BYTES } from './validation.mjs';

const PLAN = 'recovery-dispatch/0.2', EVIDENCE = 'recovery-evidence/0.2', BALLOT = 'arc-recovery-ballot/0.1';
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,127}$/, DIGEST = /^sha256:[a-f0-9]{64}$/, NONCE = /^[a-f0-9]{32,128}$/;
const PLAN_KEYS = ['schema','scope','operation_id','target','generation','subject_digest','payload_digest','owner',
  'nonce','authority_ref','prior_authority_ref','prior_digest','settlement_digest','anchor_digest'];
const digestOf = text => 'sha256:' + createHash('sha256').update(text).digest('hex');

const NEXT = {
  FROZEN: 'Plan frozen. It is data, not permission. Collect two SEND ballots for exactly this plan, then call sendOnce on the owner peer. Never edit the plan by hand.',
  NOT_EXECUTED: 'Old generation is closed and not executed. This is not permission and nothing continues automatically. Generation 2 is manual: record the abort with exactly this settlement_digest, obtain a fresh independent approval (new authority_ref), build the generation-2 plan from that history, the old plan and the same inquiry nonce, collect CLOSE ballots from two voters naming exactly that plan, then SEND ballots. Never resend generation 1.',
  OWNER_MISMATCH: 'Run the gate on the peer named as owner in the frozen plan.',
  PAYLOAD_MISMATCH: 'Do not send. Rebuild the plan from the approved payload.',
  PLAN_INVALID: 'Do not send. The plan is not canonical or not for this peer scope. Rebuild it with createDispatchPlan.',
  RECOVERY_STATE: 'Do not plan. The declared recovery state does not allow a dispatch. Resolve the recovery history first.',
  PLAN_LINK: 'Do not send. The successor is not a valid link of the old plan (see link_failures). This check changed no right. Rebuild generation 2 from the real G1 history, a fresh approval and the old plan.',
  PLAN_UNBOUND: 'Do not send. The plan is not the plan recomputed from the declared G1 history and approval. A hand-written plan is never accepted.',
  PIN_MISSING: 'Trust anchors are not pinned on this peer. Pin the three-key ring and the settlement key once, on a freshly initialised peer. A recreated store without its original pin cannot send or vote.',
  PIN_INVALID: 'Pin refused. The ring must hold three distinct Ed25519 keys including this peer\'s own key under its own id, plus a settlement key that is none of them.',
  PIN_CONFLICT: 'Pin refused. This peer was already pinned differently. Pins are fixed once and never overwritten.',
  HANDLER_INVALID: 'Pass authority and transport as functions. Nothing was consumed.',
  ARG_REJECTED: 'Remove the rejected argument. Trust anchors are pinned once per peer and cannot be passed per call. Pass time only as the host clock function.',
  GRANT_QUORUM: 'Collect two independent ballots for exactly this plan. Do not send meanwhile.',
  FENCE_QUORUM: 'Close the previous generation on two voters with fresh independent evidence first.',
  AUTHORITY: 'Obtain a current independent approval bound to this exact plan_digest. Do not send meanwhile.',
  CLOCK: 'Pass the host clock as a function that returns an integer below 2^53, for example Unix seconds or milliseconds. Nothing was consumed.',
  STORE_UNAVAILABLE: 'The peer store failed or is locked (see store_error). This call sent nothing and handed out no ballot. Repair the store, then repeat the same call: the stored right or vote decides.',
  RIGHT_UNAVAILABLE: 'The one send right is spent or closed. Inspect the receiver independently. Never resend.',
  SEND_IN_FLIGHT: 'The old owner\'s send is still in flight: the right is consumed and the transport has not finished. Do not close and do not reissue. Wait for an independent inspection to settle it.',
  SEND_UNKNOWN: 'Delivery is unknown. Do not resend. Collect sealed independent evidence, then reissue manually as a new generation.',
  OLD_PATH_OPEN: 'The right was used and nothing was found yet, so the old send may still arrive. Do not record an abort and do not reissue. The settlement witness must sign that the old sender is stopped and its path is fenced.',
  ABORT_UNBOUND: 'This is not the settlement evidence that the recorded abort and its approval cite. Do not send. Present that exact evidence, or start a new inquiry and obtain a new approval.',
  ALREADY_EFFECTIVE: 'The effect exists. Record it as observed, never as aborted. Do not resend.',
  WRONG_EFFECT: 'A different effect was found at the approved target. Route to compensation review. Do not resend.',
  WRONG_TARGET: 'An effect was found at a target that was not approved. Route to compensation review. Do not resend.',
  EVIDENCE_CONFLICT: 'Evidence conflicts. Do not resend and do not close. Investigate the receiver independently.',
  EVIDENCE: 'Obtain complete, fresh, matching evidence from the old owner and the independent settlement witness, with the old path drained. Do not resend meanwhile.',
  PREVIOUS_GENERATION_NOT_CLOSED: 'This voter has not closed the previous generation for exactly this plan. Do not vote SEND yet.',
  GENERATION_CLOSED: 'This generation is closed on this peer. It can never be sent or voted SEND again.',
  CONFLICTING_CHOICE: 'This voter already chose differently for this generation. A choice is never changed.',
  SEND_DIGEST_MISMATCH: 'This voter voted SEND for a different plan in this generation. It cannot close a plan it did not vote for.'
};
function decide(state, reason, extra = {}) {
  return Object.freeze({ state, reason,
    next_action: NEXT[reason] ?? 'Hold. Obtain current independent evidence. There is no forced release.',
    ...extra, resend_allowed: false, exactly_once_claimed: false, execution_authorized: false, payload_disclosed: false });
}
const hold = (reason, extra) => decide('HOLD', reason, extra);
const refuse = (reason, extra = {}) => Object.freeze({ ok: false, reason,
  next_action: NEXT[reason] ?? 'Do not proceed.', ...extra, resend_allowed: false });
const clockNow = clock => { try { const t = clock(); return Number.isSafeInteger(t) ? t : null; } catch { return null; } };

const PUBLIC_PEM = /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?$/;
/** Public-key PEM text only. Private keys, Buffers and key objects are never accepted as a pin or ring entry. */
function der(pem) {
  if (typeof pem !== 'string' || !PUBLIC_PEM.test(pem)) return null;
  try {
    const key = createPublicKey(pem);
    return key.asymmetricKeyType === 'ed25519' ? key.export({ type: 'spki', format: 'der' }).toString('base64') : null;
  } catch { return null; }
}
/** Exactly three distinct Ed25519 voters. */
function normalizeRing(ring) {
  if (!ring || typeof ring !== 'object' || Array.isArray(ring)) return null;
  const ids = Object.keys(ring), pems = ids.map(i => ring[i]); // each value is read once
  const keys = pems.map(der);
  if (ids.length !== 3 || ids.some(i => !ID.test(i)) || keys.includes(null) || new Set(keys).size !== 3) return null;
  return Object.fromEntries(ids.map((i, n) => [i, pems[n]]));
}
function ballotText(voter, plan, choice, digest, successor) {
  return canonical([BALLOT, voter, plan.scope, plan.operation_id, plan.generation, choice, digest, successor]);
}
function countQuorum(ballots, ring, plan, choice, digest, successor) {
  if (!ring || !Array.isArray(ballots)) return false;
  const seen = new Set();
  for (const b of ballots) {
    try {
      const { id, sig } = b; // each value is read once, so the counted voter is the verified voter
      if (typeof id !== 'string' || typeof sig !== 'string' || !Object.hasOwn(ring, id)) continue;
      if (verify(null, Buffer.from(ballotText(id, plan, choice, digest, successor)), ring[id], Buffer.from(sig, 'base64'))) seen.add(id);
    } catch { /* an unverifiable ballot is not a vote */ }
  }
  return seen.size >= 2;
}

export function parsePlan(planJson) {
  if (typeof planJson !== 'string' || planJson.length > MAX_INPUT_BYTES) return null;
  let p;
  try { p = parseJsonRejectDuplicateKeys(planJson); } catch { return null; }
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const keys = Object.keys(p);
  if (keys.length !== PLAN_KEYS.length || PLAN_KEYS.some(k => !Object.hasOwn(p, k)) || p.schema !== PLAN) return null;
  const g = p.generation;
  const ok = [p.scope, p.operation_id, p.target, p.owner, p.authority_ref].every(v => typeof v === 'string' && ID.test(v)) &&
    Number.isInteger(g) && g >= 1 && g <= 2 && typeof p.nonce === 'string' && NONCE.test(p.nonce) &&
    [p.subject_digest, p.payload_digest, p.anchor_digest].every(v => typeof v === 'string' && DIGEST.test(v)) &&
    (g === 1 ? p.prior_digest === null && p.prior_authority_ref === null && p.settlement_digest === null
      : [p.prior_digest, p.settlement_digest].every(v => typeof v === 'string' && DIGEST.test(v)) && typeof p.prior_authority_ref === 'string' &&
        ID.test(p.prior_authority_ref) && p.prior_authority_ref !== p.authority_ref);
  return ok && canonical(p) === planJson ? { plan: p, digest: digestOf(planJson) } : null;
}

/** Every way a generation-2 plan can fail to be a fresh successor of exactly the old generation-1 plan. */
function linkFailures(o, s, oldDigest) {
  const bad = [];
  if (o.generation !== 1 || s.generation !== 2) bad.push('generation');
  for (const k of ['operation_id', 'scope', 'target', 'payload_digest']) if (s[k] !== o[k]) bad.push(k);
  if (s.prior_digest !== oldDigest) bad.push('prior_digest');
  if (s.prior_authority_ref !== o.authority_ref) bad.push('prior_authority_ref');
  if (s.authority_ref === o.authority_ref) bad.push('authority_not_renewed');
  if (s.nonce === o.nonce) bad.push('nonce_reused');
  if (s.subject_digest === o.subject_digest) bad.push('subject_not_renewed');
  return bad;
}

/**
 * Freeze one dispatch plan from a declared recovery state (G1 + validateTaskRecovery).
 * APPLY_DECLARED gives generation 1. RETRY_DECLARED gives generation 2 and needs the
 * previous plan, its authority_ref and the inquiry nonce of the settlement evidence. The plan carries the
 * settlement digest that the retry history cites. The plan is data, never permission. The approved
 * action must carry parameters.payload_digest so the payload is bound to the G1 subject digest.
 */
export async function createDispatchPlan({ bundle, anchor, history, payload, scope, owner, nonce, authority_ref, prior = null, prior_authority_ref = null }) {
  let report;
  try { report = await validateTaskRecovery(bundle, anchor, history); } catch { return hold('RECOVERY_STATE', { recovery_state: 'INVALID' }); }
  if (!['APPLY_DECLARED', 'RETRY_DECLARED'].includes(report.state)) {
    return hold(report.state === 'REVIEW_COMPENSATION' ? 'WRONG_TARGET' : 'RECOVERY_STATE', { recovery_state: report.state });
  }
  if (typeof payload !== 'string') return hold('PAYLOAD_MISMATCH');
  const a = parseJsonRejectDuplicateKeys(anchor), h = parseJsonRejectDuplicateKeys(history);
  if (h.at(-1)?.action?.parameters?.payload_digest !== digestOf(payload)) return hold('PAYLOAD_MISMATCH');
  const generation = report.state === 'APPLY_DECLARED' ? 1 : 2;
  let link = { prior_authority_ref: null, prior_digest: null, settlement_digest: null }, old = null;
  if (generation === 1) {
    if (prior !== null || prior_authority_ref !== null) return hold('PLAN_INVALID');
  } else {
    old = typeof prior === 'string' && typeof prior_authority_ref === 'string' ? parsePlan(prior) : null;
    if (!old) return hold('PLAN_LINK', { link_failures: ['prior_plan'], send_right: 'UNCHANGED' });
    link = { prior_authority_ref, prior_digest: old.digest, settlement_digest: h.at(-2).observation.settlement_digest };
  }
  const plan = { schema: PLAN, scope, operation_id: a.operation_id, target: a.target, generation,
    subject_digest: a.grants.at(-1), payload_digest: digestOf(payload), owner, nonce, authority_ref, ...link,
    anchor_digest: digestOf(canonical(a)) };
  if (old) {
    const bad = linkFailures(old.plan, plan, old.digest);
    if (old.plan.subject_digest !== a.grants[0]) bad.push('head_grant');
    if (bad.length) return hold('PLAN_LINK', { link_failures: bad, send_right: 'UNCHANGED' });
  }
  const text = canonical(plan), parsed = parsePlan(text);
  if (!parsed) return hold('PLAN_INVALID');
  return decide('PLAN_READY', 'FROZEN', { plan: text, plan_digest: parsed.digest, generation });
}

export function generateWitness() {
  const k = generateKeyPairSync('ed25519');
  return { publicKey: k.publicKey.export({ type: 'spki', format: 'pem' }), privateKey: k.privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}
export function signEvidence(privateKey, body) {
  const payload = canonical({ schema: EVIDENCE, ...body });
  return { payload, sig: sign(null, Buffer.from(payload), privateKey).toString('base64') };
}
/** The signed text is read once: what was verified is what is parsed and what the digest covers. */
function openEvidence(att, pub, role) {
  try {
    const { payload, sig } = att;
    if (typeof payload !== 'string' || typeof sig !== 'string' ||
        !verify(null, Buffer.from(payload), pub, Buffer.from(sig, 'base64'))) return null;
    const body = parseJsonRejectDuplicateKeys(payload);
    return body.schema === EVIDENCE && body.role === role ? { body, digest: digestOf(payload) } : null;
  } catch { return null; }
}
const RIGHT_STATES = ['closed', 'attempting', 'unknown', 'delivered'];
/** One effect the settlement witness found: exactly { target, payload_digest }. */
const isEffect = x => !!x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).length === 2 &&
  typeof x.target === 'string' && ID.test(x.target) && typeof x.payload_digest === 'string' && DIGEST.test(x.payload_digest);

/**
 * Decide, from the pinned trust anchors, whether the old generation did or did not take effect.
 * pins = { ring, settlement }. The sender witness is the old owner's pinned ring key; the settlement
 * witness is a separate pinned key. Pure and read-only: it changes no right.
 *
 * First pass the inquiry `nonce` without a successor: the answer decides what the history may record, and
 * only a proven zero returns the settlement_digest an abort must cite. Later pass the `successor` plan,
 * which reuses that nonce; its settlement_digest must then be the digest of this very evidence.
 */
export function assessEvidence({ old, successor = null, nonce = null, sender, settlement, pins, now }) {
  const none = { send_right: 'UNCHANGED' };
  const ev = (missing, extra = {}) => hold('EVIDENCE', { missing, ...none, ...extra });
  const inquiry = successor === null && typeof nonce === 'string' && NONCE.test(nonce);
  const op = parsePlan(old), sp = inquiry ? null : parsePlan(successor);
  if (!op || (!inquiry && (!sp || nonce !== null))) return hold('PLAN_LINK', { link_failures: ['plan_parse'], ...none });
  const o = op.plan, asked = inquiry ? nonce : sp.plan.nonce;
  const bad = !inquiry ? linkFailures(o, sp.plan, op.digest)
    : [o.generation !== 1 && 'generation', nonce === o.nonce && 'nonce_reused'].filter(Boolean);
  if (bad.length) return hold('PLAN_LINK', { link_failures: bad, ...none });
  const witness = pins?.settlement, ring = normalizeRing(pins?.ring), sd = der(witness);
  if (!ring || !sd || !Object.hasOwn(ring, o.owner) || Object.keys(ring).some(i => der(ring[i]) === sd)) return ev(['pinned_witnesses']);
  if (!Number.isInteger(now)) return ev(['clock']);
  const bySender = openEvidence(sender, ring[o.owner], 'sender'), bySettlement = openEvidence(settlement, witness, 'settlement');
  const missing = [!bySender && 'sender_evidence', !bySettlement && 'settlement_evidence'].filter(Boolean);
  if (missing.length) return ev(missing);
  const a = bySender.body, b = bySettlement.body;
  for (const e of [a, b]) {
    if (e.scope !== o.scope || e.operation_id !== o.operation_id || e.generation !== o.generation || e.plan_digest !== op.digest ||
        e.target !== o.target || e.payload_digest !== o.payload_digest) return ev(['matching_evidence']);
    if (e.nonce !== asked) return ev(['fresh_inquiry_nonce']);
    if (!Number.isInteger(e.expires_at) || e.expires_at <= now) return ev(['unexpired_evidence']);
  }
  if (a.closed !== true || typeof a.consumed !== 'boolean' || !RIGHT_STATES.includes(a.right_state) ||
      a.consumed !== (a.right_state !== 'closed') || (!a.consumed && (a.consumed_at ?? null) !== null)) return ev(['sender_closed_and_consumption_known']);
  const open = [b.sender_stopped !== true && 'sender_stopped', b.fenced !== true && 'sender_path_fenced'].filter(Boolean);
  if (a.right_state === 'attempting') {
    // The right stays 'attempting' (it is never rewritten). The only way past it is the pinned settlement
    // witness's signed statement that the old send process is stopped AND the old send path is irreversibly
    // fenced, on top of sealed and drained. Whether that is really true is the independent witness's duty.
    const gap = [b.closed !== true && 'settlement_sealed', b.drained !== true && 'old_path_drained', ...open].filter(Boolean);
    if (gap.length) return hold('SEND_IN_FLIGHT', { missing: ['send_settled', ...gap], right_state: 'attempting', ...none });
  }
  if (b.closed !== true) return ev(['settlement_sealed']);
  if (b.drained !== true) return ev(['old_path_drained']);
  if (!Array.isArray(b.found) || !b.found.every(isEffect)) return ev(['settlement_found_list']);
  if (!Number.isInteger(b.queries) || b.queries < 1 || !Number.isInteger(b.cutoff) || b.cutoff > now) return ev(['settlement_query_record']);
  if (b.found.some(x => x.target !== o.target)) return decide('REVIEW_COMPENSATION', 'WRONG_TARGET', { assessed: 'CONFLICT', ...none });
  const same = b.found.filter(x => x.payload_digest === o.payload_digest).length;
  if (b.found.length !== same) return decide('REVIEW_COMPENSATION', 'WRONG_EFFECT', { assessed: 'CONFLICT', ...none });
  if (same > 1 || (same === 1 && !a.consumed)) return hold('EVIDENCE_CONFLICT', { assessed: 'CONFLICT', ...none });
  if (same === 1) return decide('NO_RESEND', 'ALREADY_EFFECTIVE', { assessed: 'FOUND', ...none });
  if (a.right_state === 'delivered') return hold('EVIDENCE_CONFLICT', { assessed: 'CONFLICT', missing: ['delivered_but_not_found'], ...none });
  // Zero found. One empty query is not proof, and a right that was used may still arrive late: absence counts
  // only after a repeated query and, unless the right was never used, a signed stop and fence of the old path.
  if (b.queries < 2) return ev(['settlement_requery']);
  if (a.right_state !== 'closed' && open.length) return hold('OLD_PATH_OPEN', { missing: open, right_state: a.right_state, ...none });
  // The old path can deliver until it is fenced, so only a search that ran past the fence covers the send, and a
  // fence that is not later than the moment the right was consumed is not a fence of this send. The witness signs
  // fenced_at and cutoff, the old owner signs consumed_at. A right consumed under 1.1.0-rc.0 has no such time, so
  // zero found stays on HOLD.
  if (a.right_state !== 'closed') {
    const untimed = [!Number.isInteger(a.consumed_at) && 'sender_consumed_at', !Number.isInteger(b.fenced_at) && 'settlement_fenced_at'].filter(Boolean);
    if (untimed.length) return ev(untimed);
    if (b.fenced_at <= a.consumed_at) return ev(['fence_after_send']);
    if (b.cutoff <= b.fenced_at) return ev(['search_after_fence']);
  }
  const settlement_digest = bySettlement.digest;
  if (!inquiry && sp.plan.settlement_digest !== settlement_digest) return hold('ABORT_UNBOUND', { missing: ['settlement_cited_by_history'], ...none });
  return decide('REISSUE_CONFIRMED', 'NOT_EXECUTED', { assessed: 'REISSUE', settlement_digest, ...none });
}

async function loadSqlite() {
  try { return (await import('node:sqlite')).DatabaseSync; } catch { return null; }
}
const OVERRIDES = ['ring', 'witnesses', 'pins', 'now'];

const POSIX = process.platform !== 'win32';
/**
 * The store directory must be a real directory (not a symlink) owned by this user that no other user can
 * write to, because SQLite also creates journal files beside the store. On Windows the host must set ACLs.
 */
function guardDirectory(path) {
  if (!POSIX) return;
  let st;
  try { st = lstatSync(dirname(path)); } catch { throw new Error('PEER_DIR_UNSAFE'); }
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o022) !== 0) throw new Error('PEER_DIR_UNSAFE');
}
/**
 * Note which file the path names before SQLite opens it. init creates the file exclusively (0600, never
 * following a symlink); an existing store must be a regular file, so a missing one is never created here.
 * No descriptor stays open on an existing store: POSIX drops every lock this process holds on a file as soon
 * as it closes any descriptor of that file, which would release a transaction running in another thread.
 */
function claimStore(path, init) {
  try {
    if (init) closeSync(openSync(path, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | (fsc.O_NOFOLLOW ?? 0), 0o600));
    const st = lstatSync(path, { bigint: true });
    if (st.isFile()) return st;
  } catch (e) {
    if (e?.code === 'EEXIST') throw new Error('PEER_EXISTS');
    if (e?.code === 'ENOENT' && !init) throw new Error('PEER_STORE_MISSING');
  }
  throw new Error('PEER_STORE_INVALID');
}
/** True only while the path still names the very file that was claimed (same device, file ID and creation time). */
function stillSame(path, st) {
  try {
    const now = lstatSync(path, { bigint: true });
    // Where the system has no creation time it reports the change time, which moves with every write: skip it then.
    const born = st.birthtimeNs === st.ctimeNs || now.birthtimeNs === st.birthtimeNs;
    return now.isFile() && now.dev === st.dev && now.ino === st.ino && born;
  } catch { return false; }
}

/**
 * One peer = one voter, one Ed25519 identity and one durable local store.
 * A missing store is never recreated on open (it would forget spent rights).
 * Use a local disk exclusive to this peer, in a directory only this user can write.
 * Network or synced folders are unsafe.
 *
 * Limits: SQLite is given a plain path, for which it creates a missing file. So if the file vanishes in the
 * instant between the claim and SQLite's open, an empty file appears. This function then fails closed
 * (PEER_STORE_CHANGED) and never uses it, but it does not delete or recreate anything; the host removes
 * that stray empty file. Identity is checked by device, file ID and creation time; a swap that is reverted
 * before the check cannot be excluded without a file-descriptor based SQLite API.
 * On Windows no POSIX mode or owner check is possible: restrict the directory with host ACLs.
 * A store holds a private key, so on POSIX an existing one is refused (PEER_PERMISSIONS) unless it belongs to
 * this user and no other user has access. An interrupted init leaves an empty store (PEER_STORE_INVALID).
 * After init the host calls pin() exactly once to fix the ring and the settlement key.
 * Restoring an older copy of the store is forbidden: it revives spent send rights and ballots, so a send that
 * already happened could be sent again (see docs/RECOVERY-RUNTIME.md).
 * Input: path, id and scope must be strings and init a boolean (default false); anything else, including values
 * that would only be implicitly converted, is rejected with PEER_INPUT before any file is touched.
 */
export async function openPeer({ path: given, id, scope, init = false, ...rest }) {
  if (typeof given !== 'string' || typeof id !== 'string' || typeof scope !== 'string' || typeof init !== 'boolean'
    || !ID.test(id) || !ID.test(scope) || Object.keys(rest).length) throw new Error('PEER_INPUT');
  const Database = await loadSqlite();
  if (!Database) throw new Error('SQLITE_UNAVAILABLE');
  const path = resolve(given); // absolute, so SQLite never reads it as a URI or as ':memory:'
  guardDirectory(path);
  const claim = claimStore(path, init);
  let db = null;
  try {
    db = new Database(path);
    if (!stillSame(path, claim)) throw new Error('PEER_STORE_CHANGED');
    const peer = buildPeer(db, { path, id, scope, init });
    if (!stillSame(path, claim)) { peer.close(); db = null; throw new Error('PEER_STORE_CHANGED'); }
    return peer;
  } catch (e) {
    // Any failure after the handle exists must release it, or the file stays locked (EBUSY on Windows).
    if (db) { try { db.close(); } catch { /* keep original error */ } }
    throw e;
  }
}

/** When each right was consumed, by the host clock. */
const SENDS = 'CREATE TABLE IF NOT EXISTS sends(op TEXT,gen INTEGER,at INTEGER NOT NULL,PRIMARY KEY(op,gen))';
function buildPeer(db, { path, id, scope, init }) {
  // Durability. In DELETE mode a commit is the removal of the journal file, and FULL does not sync that removal:
  // after a power loss the journal can come back and roll a spent right back. TRUNCATE syncs the emptied journal
  // before the commit returns. fullfsync makes macOS flush the drive cache too; other systems ignore it.
  db.exec('PRAGMA busy_timeout=5000;PRAGMA journal_mode=TRUNCATE;PRAGMA synchronous=EXTRA;PRAGMA fullfsync=ON');
  // Every transaction also counts itself, so every commit writes and syncs. Otherwise a repeated call that changes
  // nothing could sign a vote or an attestation whose first commit had failed before it reached the disk.
  const tx = fn => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn(), n = db.prepare('PRAGMA user_version').get().user_version;
      db.exec(`PRAGMA user_version=${(n + 1) % 0x7fffffff};COMMIT`);
      return r;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* SQLite already rolled back; keep the original error */ }
      throw e;
    }
  };
  if (POSIX) { // a failure to restrict the key store is fatal; Windows relies on host ACLs
    try {
      if (init) chmodSync(path, 0o600);
      const st = statSync(path);
      if ((st.mode & 0o077) !== 0 || st.uid !== process.getuid()) throw new Error('mode');
    } catch { throw new Error('PEER_PERMISSIONS'); }
  }
  if (init) {
    const k = generateWitness();
    tx(() => { // all or nothing: an interrupted init never leaves a half-built store
      db.exec(`CREATE TABLE peer(k INTEGER PRIMARY KEY CHECK(k=1),id TEXT,scope TEXT,pub TEXT,priv TEXT);
        CREATE TABLE pins(k INTEGER PRIMARY KEY CHECK(k=1),ring TEXT,settlement TEXT,fp TEXT);
        CREATE TABLE votes(op TEXT,gen INTEGER,choice TEXT,digest TEXT,successor TEXT,PRIMARY KEY(op,gen,choice));
        CREATE TABLE rights(op TEXT,gen INTEGER,state TEXT,digest TEXT,PRIMARY KEY(op,gen));${SENDS}`);
      db.prepare('INSERT INTO peer VALUES(1,?,?,?,?)').run(id, scope, k.publicKey, k.privateKey);
    });
  }
  const tables = db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name IN ('peer','pins','votes','rights')").get().n;
  if (tables !== 4) throw new Error('PEER_STORE_INVALID');
  const me = db.prepare('SELECT * FROM peer WHERE k=1').get();
  if (!me || me.id !== id || me.scope !== scope) throw new Error('PEER_IDENTITY');
  db.exec(SENDS); // a store made by 1.1.0-rc.0 gains the table once its identity is confirmed
  const myKey = der(me.pub);
  const rightRow = (op, gen) => db.prepare('SELECT r.*,s.at FROM rights r LEFT JOIN sends s ON s.op=r.op AND s.gen=r.gen WHERE r.op=? AND r.gen=?').get(op, gen);
  /** A time without a right: the right was used and its row is gone. It is never handed out or attested again. */
  const rightLost = (op, gen) => !rightRow(op, gen) && !!db.prepare('SELECT 1 FROM sends WHERE op=? AND gen=?').get(op, gen);
  /** A store failure is a refusal, never an exception that leaves the caller guessing. */
  const storeError = e => ({ store_error: String(e?.errstr ?? e?.message ?? 'unknown') });
  const vote = fn => { try { const reason = tx(fn); return reason ? refuse(reason) : null; } catch (e) { return refuse('STORE_UNAVAILABLE', storeError(e)); } };
  const fingerprint = (ring, settlement) => canonical({ ring: Object.fromEntries(Object.keys(ring).map(i => [i, der(ring[i])])), settlement: der(settlement) });
  const validPin = (ring, settlement) => {
    const r = normalizeRing(ring), sd = der(settlement);
    return r && sd && Object.hasOwn(r, id) && der(r[id]) === myKey && !Object.keys(r).some(i => der(r[i]) === sd) ? r : null;
  };
  let pins = null;
  const stored = db.prepare('SELECT * FROM pins WHERE k=1').get();
  if (stored) {
    let ring = null;
    try { ring = JSON.parse(stored.ring); } catch { /* handled below */ }
    const r = validPin(ring, stored.settlement);
    if (!r || fingerprint(r, stored.settlement) !== stored.fp) throw new Error('PEER_IDENTITY');
    pins = Object.freeze({ ring: r, settlement: stored.settlement });
  }
  const signBallot = (plan, choice, digest, successor) => ({ id, sig: sign(null,
    Buffer.from(ballotText(id, plan, choice, digest, successor)), me.priv).toString('base64') });
  const rejected = args => OVERRIDES.filter(k => args && typeof args === 'object' && Object.hasOwn(args, k));

  return Object.freeze({
    id, publicKey: me.pub,
    /**
     * Fix the three-key ring and the independent settlement key, once. The ring must contain this
     * peer's own key under its own id. A second call with different values is refused, never applied.
     */
    pin({ ring, settlement }) {
      const r = validPin(ring, settlement);
      if (!r) return refuse('PIN_INVALID');
      const fp = fingerprint(r, settlement);
      const row = tx(() => {
        db.prepare('INSERT OR IGNORE INTO pins VALUES(1,?,?,?)').run(JSON.stringify(r), settlement, fp);
        return db.prepare('SELECT * FROM pins WHERE k=1').get();
      });
      if (row.fp !== fp) return refuse('PIN_CONFLICT');
      pins = Object.freeze({ ring: r, settlement });
      return Object.freeze({ ok: true, pinned: true, next_action: 'Pinned. Pins are fixed for this peer and cannot be changed.', resend_allowed: false });
    },
    /**
     * Vote SEND for a frozen plan. A successor generation needs this voter's own earlier CLOSE for exactly
     * this plan. Every check and the write are one transaction, so SEND and CLOSE cannot interleave.
     */
    voteSend(planJson) {
      const p = parsePlan(planJson);
      if (!pins) return refuse('PIN_MISSING');
      if (!p || p.plan.scope !== scope) return refuse('PLAN_INVALID');
      const { operation_id: op, generation: gen } = p.plan;
      const refused = vote(() => {
        if (gen > 1) {
          const c = db.prepare("SELECT * FROM votes WHERE op=? AND gen=? AND choice='CLOSE'").get(op, gen - 1);
          if (!c || c.successor !== p.digest) return 'PREVIOUS_GENERATION_NOT_CLOSED';
        }
        if (db.prepare("SELECT 1 FROM votes WHERE op=? AND gen=? AND choice='CLOSE'").get(op, gen)) return 'GENERATION_CLOSED';
        db.prepare('INSERT OR IGNORE INTO votes VALUES(?,?,?,?,?)').run(op, gen, 'SEND', p.digest, null);
        const r = db.prepare("SELECT * FROM votes WHERE op=? AND gen=? AND choice='SEND'").get(op, gen);
        return r.digest === p.digest && r.successor === null ? null : 'CONFLICTING_CHOICE';
      });
      return refused ?? { ok: true, next_action: 'Hand the ballot to the owner. Two SEND ballots for exactly this plan are needed.', resend_allowed: false, ballot: signBallot(p.plan, 'SEND', p.digest, null) };
    },
    /**
     * Vote CLOSE on the old generation, for one named successor, only on REISSUE evidence that is still
     * unexpired by the host clock. A voter can only close the digest it voted SEND for in that generation.
     */
    voteClose({ old, successor, sender, settlement, clock, ...extra }) {
      if (rejected(extra).length || Object.keys(extra).length) return refuse('ARG_REJECTED', { rejected: Object.keys(extra) });
      if (!pins) return refuse('PIN_MISSING');
      const assess = () => assessEvidence({ old, successor, sender, settlement, pins, now: clockNow(clock) }); // never an inquiry
      let verdict = assess();
      if (verdict.assessed !== 'REISSUE') return { ...verdict, ok: false };
      const p = parsePlan(old), n = parsePlan(successor);
      if (p.plan.scope !== scope) return refuse('PLAN_INVALID');
      const { operation_id: op, generation: gen } = p.plan;
      const refused = vote(() => {
        const sent = db.prepare("SELECT * FROM votes WHERE op=? AND gen=? AND choice='SEND'").get(op, gen);
        if (sent && sent.digest !== p.digest) return 'SEND_DIGEST_MISMATCH';
        verdict = assess(); // again under the lock, which may have been waited for
        if (verdict.assessed !== 'REISSUE') return 'EVIDENCE';
        db.prepare('INSERT OR IGNORE INTO votes VALUES(?,?,?,?,?)').run(op, gen, 'CLOSE', p.digest, n.digest);
        const r = db.prepare("SELECT * FROM votes WHERE op=? AND gen=? AND choice='CLOSE'").get(op, gen);
        return r.digest === p.digest && r.successor === n.digest ? null : 'CONFLICTING_CHOICE';
      });
      if (verdict.assessed !== 'REISSUE') return { ...verdict, ok: false };
      return refused ?? { ok: true, next_action: 'Hand the ballot to the successor owner. Two CLOSE ballots naming exactly this successor are needed. Sending is still manual.', resend_allowed: false, ballot: signBallot(p.plan, 'CLOSE', p.digest, n.digest) };
    },
    /**
     * Tombstone a generation so this owner can never spend it later, then attest what it holds.
     * An unfinished send (right consumed, transport not returned) is reported as it is: right_state
     * 'attempting' is never rewritten as closed. consumed_at is the host clock value at which the right
     * was consumed (null for a right that was never used, or was used by 1.1.0-rc.0).
     * Returns null when this peer cannot attest. A store failure throws.
     */
    attestSender({ plan: planJson, nonce, expires_at }) {
      const p = parsePlan(planJson);
      if (!pins || !p || p.plan.owner !== id || p.plan.scope !== scope) return null;
      if (typeof nonce !== 'string' || !NONCE.test(nonce) || !Number.isInteger(expires_at)) return null;
      const row = tx(() => {
        if (rightLost(p.plan.operation_id, p.plan.generation)) return null;
        db.prepare("INSERT OR IGNORE INTO rights VALUES(?,?,'closed',?)").run(p.plan.operation_id, p.plan.generation, p.digest);
        return rightRow(p.plan.operation_id, p.plan.generation);
      });
      if (row?.digest !== p.digest) return null;
      return signEvidence(me.priv, { role: 'sender', scope, operation_id: p.plan.operation_id, generation: p.plan.generation,
        target: p.plan.target, plan_digest: p.digest, payload_digest: p.plan.payload_digest, nonce, expires_at, closed: true,
        consumed: row.state !== 'closed', right_state: row.state, consumed_at: row.at });
    },
    /**
     * Send at most once per generation. Transport, clock and authority are host-injected.
     * The plan is recomputed from `declared` ({bundle, anchor, history}) and must be identical.
     * The host callback gets {plan_digest, authority_ref, operation_id, generation, target} and must return
     * {current:true, authority_ref, plan_digest} for exactly this plan. The host must also bind the real
     * destination of `transport` to the plan target; ARC cannot see where the transport goes.
     * The durable right is consumed, with the clock value, before the transport is called (committed and synced
     * to disk). That row is the dispatch record: `submitted` in the result is the value for anchor.submitted, also when the same call
     * is repeated after a crash (it then reports the spent right and sends nothing). The transport gets the
     * operation ID as idempotency_key, the same for both generations, so a receiver can deduplicate.
     */
    async sendOnce(args) {
      const { plan: planJson, payload, grant, fence = [], old = null, evidence = null, declared: given, authority, transport, clock, ...extra } = args ?? {};
      const none = { send_right: 'NOT_CONSUMED' };
      const H = (reason, more = {}) => hold(reason, { ...none, ...more });
      const bad = [...rejected(args), ...Object.keys(extra)];
      if (bad.length) return H('ARG_REJECTED', { rejected: bad });
      if (typeof authority !== 'function' || typeof transport !== 'function') return H('HANDLER_INVALID');
      if (!pins) return H('PIN_MISSING');
      const p = parsePlan(planJson);
      if (!p || p.plan.scope !== scope) return H('PLAN_INVALID');
      const { plan, digest } = p;
      if (plan.owner !== id) return H('OWNER_MISMATCH');
      if (typeof payload !== 'string' || digestOf(payload) !== plan.payload_digest) return H('PAYLOAD_MISMATCH');
      if (!countQuorum(grant, pins.ring, plan, 'SEND', digest, null)) return H('GRANT_QUORUM');
      // The plan must be exactly what the declared G1 history and approval produce.
      const declared = { bundle: given?.bundle, anchor: given?.anchor, history: given?.history }; // later host changes do not count
      let again;
      try {
        again = await createDispatchPlan({ ...declared, payload, scope,
          owner: plan.owner, nonce: plan.nonce, authority_ref: plan.authority_ref,
          prior: plan.generation > 1 ? old : null, prior_authority_ref: plan.prior_authority_ref });
      } catch { again = null; }
      if (!again || again.state !== 'PLAN_READY' || again.plan !== planJson) {
        return H('PLAN_UNBOUND', again?.link_failures ? { link_failures: again.link_failures } : { declared_reason: again?.reason ?? 'UNREADABLE' });
      }
      let o = null, shown = {};
      try { shown = { sender: evidence?.sender, settlement: evidence?.settlement }; } catch { /* unreadable is missing */ }
      const checkEvidence = () => {
        const v = assessEvidence({ old, successor: planJson, ...shown, pins, now: clockNow(clock) });
        if (v.assessed === 'FOUND' || v.state === 'REVIEW_COMPENSATION') return { stop: decide(v.state, v.reason, none) };
        return v.assessed === 'REISSUE' ? {} : { stop: H(v.reason, { missing: v.missing, link_failures: v.link_failures }) };
      };
      if (plan.generation > 1) {
        o = parsePlan(old);
        const first = checkEvidence();
        if (first.stop) return first.stop;
        if (!countQuorum(fence, pins.ring, o.plan, 'CLOSE', o.digest, digest)) return H('FENCE_QUORUM');
      }
      let current;
      try {
        current = await authority({ plan_digest: digest, authority_ref: plan.authority_ref, operation_id: plan.operation_id,
          generation: plan.generation, target: plan.target });
      } catch { return H('AUTHORITY'); }
      if (current?.current !== true || current.authority_ref !== plan.authority_ref || current.plan_digest !== digest) return H('AUTHORITY');
      if (digestOf(payload) !== plan.payload_digest) return H('PAYLOAD_MISMATCH');
      if (plan.generation > 1) { // expiry is judged again right after the approval callback returned
        const second = checkEvidence();
        if (second.stop) return second.stop;
      }
      if (clockNow(clock) === null) return H('CLOCK');
      const { operation_id: op, generation: gen } = plan;
      const before = parseJsonRejectDuplicateKeys(declared.anchor).submitted; // already validated above
      let won, row, lost, stop;
      try {
        ({ won, row, lost, stop } = tx(() => {
          const lost = rightLost(op, gen);
          const closed = db.prepare("SELECT 1 FROM votes WHERE op=? AND gen=? AND choice='CLOSE'").get(op, gen);
          if (closed || lost || rightRow(op, gen)) return { won: false, lost, row: rightRow(op, gen) };
          // The lock may have been waited for. Only a time read while holding it is the time of this send, and
          // evidence that expired meanwhile no longer counts.
          const at = clockNow(clock);
          const stop = at === null ? H('CLOCK') : plan.generation > 1 ? checkEvidence().stop : undefined;
          if (stop) return { won: false, stop };
          db.prepare("INSERT INTO rights VALUES(?,?,'attempting',?)").run(op, gen, digest);
          db.prepare('INSERT INTO sends VALUES(?,?,?)').run(op, gen, at);
          return { won: true, lost };
        }));
      } catch (e) { return hold('STORE_UNAVAILABLE', { send_right: 'UNKNOWN', ...storeError(e) }); }
      if (stop) return stop;
      if (!won) {
        return hold('RIGHT_UNAVAILABLE', { operation_id: op, generation: gen, send_right: 'SPENT_OR_CLOSED',
          right_state: lost ? 'missing' : row?.state ?? 'closed',
          ...(row && row.digest !== digest ? { right_plan: 'OTHER' } : { submitted: before + (lost || (row && row.state !== 'closed') ? 1 : 0) }) });
      }
      const submitted = before + 1;
      const meta = { operation_id: plan.operation_id, generation: plan.generation, idempotency_key: plan.operation_id, target: plan.target };
      // Reports only what was confirmed: if the update fails the answer is 'attempting', the state that needs the
      // most proof, and a row that vanished meanwhile is 'missing' (treat the store as lost).
      const mark = state => {
        try {
          return tx(() => db.prepare("UPDATE rights SET state=? WHERE op=? AND gen=? AND digest=? AND state='attempting'").run(state, op, gen, digest).changes === 1
            ? state : rightRow(op, gen)?.state ?? 'missing');
        } catch { return 'attempting'; }
      };
      try { await transport(payload, meta); } catch {
        const right_state = mark('unknown');
        return decide('SEND_UNKNOWN', 'SEND_UNKNOWN', { operation_id: plan.operation_id, generation: plan.generation, send_right: 'CONSUMED', right_state, submitted });
      }
      const right_state = mark('delivered');
      return decide('SENT', 'TRANSPORT_RETURNED', { operation_id: plan.operation_id, generation: plan.generation, plan_digest: digest, send_right: 'CONSUMED', right_state, submitted,
        next_action: 'Confirm the effect from an independent read-back. Do not resend.' });
    },
    close() { db.close(); }
  });
}
export const newNonce = () => randomBytes(16).toString('hex');
