/**
 * Optional Node-only dispatch gate for a recovery step (subpath ./runtime/recovery).
 * ARC never opens a network connection: the host injects the transport and the
 * trusted current-authority callback. node:sqlite is imported lazily, so merely
 * importing this module works on every supported Node version.
 */
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { chmodSync, existsSync } from 'node:fs';
import { canonical } from './schema.mjs';
import { parseJsonRejectDuplicateKeys } from './strict-json.mjs';
import { validateTaskRecovery } from './task-recovery.mjs';

const PLAN = 'recovery-dispatch/0.1', EVIDENCE = 'recovery-evidence/0.1', BALLOT = 'arc-recovery-ballot/0.1';
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,127}$/, DIGEST = /^sha256:[a-f0-9]{64}$/, NONCE = /^[a-f0-9]{32,128}$/;
const PLAN_KEYS = ['schema','scope','operation_id','target','generation','subject_digest','payload_digest','owner',
  'nonce','authority_ref','prior_authority_ref','prior_digest','anchor_digest'];
const digestOf = text => 'sha256:' + createHash('sha256').update(text).digest('hex');

const NEXT = {
  OWNER_MISMATCH: 'Run the gate on the peer named as owner in the frozen plan.',
  PAYLOAD_MISMATCH: 'Do not send. Rebuild the plan from the approved payload.',
  GRANT_QUORUM: 'Collect two independent ballots for exactly this plan. Do not send meanwhile.',
  FENCE_QUORUM: 'Close the previous generation on two voters with fresh independent evidence first.',
  AUTHORITY: 'Obtain a current independent approval. Do not send meanwhile.',
  RIGHT_UNAVAILABLE: 'The one send right is spent or closed. Inspect the receiver independently. Never resend.',
  SEND_UNKNOWN: 'Delivery is unknown. Do not resend. Collect sealed independent evidence, then open a new generation.',
  ALREADY_EFFECTIVE: 'The effect exists. Do not resend.',
  WRONG_EFFECT: 'Route to compensation review. Do not resend.',
  EVIDENCE: 'Obtain complete, fresh, matching evidence from both pinned witnesses. Do not resend meanwhile.'
};
function decide(state, reason, extra = {}) {
  return Object.freeze({ state, reason, resend_allowed: false,
    next_action: NEXT[reason] ?? 'Hold. Obtain current independent evidence. There is no forced release.',
    ...extra, exactly_once_claimed: false, execution_authorized: false, payload_disclosed: false });
}
const hold = (reason, extra) => decide('HOLD', reason, extra);

function der(pem) {
  try {
    const key = createPublicKey(pem);
    return key.asymmetricKeyType === 'ed25519' ? key.export({ type: 'spki', format: 'der' }).toString('base64') : null;
  } catch { return null; }
}
/** Exactly three distinct Ed25519 voters, pinned by the host. */
function normalizeRing(ring) {
  if (!ring || typeof ring !== 'object') return null;
  const ids = Object.keys(ring);
  const keys = ids.map(i => der(ring[i]));
  if (ids.length !== 3 || ids.some(i => !ID.test(i)) || keys.includes(null) || new Set(keys).size !== 3) return null;
  return Object.fromEntries(ids.map((i, n) => [i, ring[i]]));
}
function ballotText(voter, plan, choice, digest, successor) {
  return canonical([BALLOT, voter, plan.scope, plan.operation_id, plan.generation, choice, digest, successor]);
}
function countQuorum(ballots, ring, plan, choice, digest, successor) {
  const pinned = normalizeRing(ring);
  if (!pinned || !Array.isArray(ballots)) return false;
  const seen = new Set();
  for (const b of ballots) {
    try {
      if (!b || !Object.hasOwn(pinned, b.id)) continue;
      const msg = Buffer.from(ballotText(b.id, plan, choice, digest, successor));
      if (verify(null, msg, pinned[b.id], Buffer.from(String(b.sig), 'base64'))) seen.add(b.id);
    } catch { /* an unverifiable ballot is not a vote */ }
  }
  return seen.size >= 2;
}

export function parsePlan(planJson) {
  let p;
  try { p = parseJsonRejectDuplicateKeys(planJson); } catch { return null; }
  if (typeof planJson !== 'string' || !p || typeof p !== 'object' || Array.isArray(p)) return null;
  const keys = Object.keys(p);
  if (keys.length !== PLAN_KEYS.length || PLAN_KEYS.some(k => !Object.hasOwn(p, k)) || p.schema !== PLAN) return null;
  const g = p.generation;
  const ok = [p.scope, p.operation_id, p.target, p.owner, p.authority_ref].every(v => typeof v === 'string' && ID.test(v)) &&
    Number.isInteger(g) && g >= 1 && g <= 2 && NONCE.test(p.nonce) &&
    [p.subject_digest, p.payload_digest, p.anchor_digest].every(v => DIGEST.test(v)) &&
    (g === 1 ? p.prior_digest === null && p.prior_authority_ref === null
      : DIGEST.test(p.prior_digest) && typeof p.prior_authority_ref === 'string' && ID.test(p.prior_authority_ref) &&
        p.prior_authority_ref !== p.authority_ref);
  return ok && canonical(p) === planJson ? { plan: p, digest: digestOf(planJson) } : null;
}

/**
 * Freeze one dispatch plan from a declared recovery state (G1 + validateTaskRecovery).
 * APPLY_DECLARED gives generation 1. RETRY_DECLARED gives generation 2 and needs the
 * previous plan. The plan is data, never permission. The approved action must carry
 * parameters.payload_digest so the payload is bound to the G1 subject digest.
 */
export async function createDispatchPlan({ bundle, anchor, history, payload, scope, owner, nonce, authority_ref, prior = null, prior_authority_ref = null }) {
  const report = await validateTaskRecovery(bundle, anchor, history);
  if (!['APPLY_DECLARED', 'RETRY_DECLARED'].includes(report.state)) {
    return hold(report.state === 'REVIEW_COMPENSATION' ? 'WRONG_EFFECT' : 'RECOVERY_STATE', { recovery_state: report.state });
  }
  if (typeof payload !== 'string') return hold('PAYLOAD_MISMATCH');
  const a = parseJsonRejectDuplicateKeys(anchor), h = parseJsonRejectDuplicateKeys(history);
  if (h.at(-1)?.action?.parameters?.payload_digest !== digestOf(payload)) return hold('PAYLOAD_MISMATCH');
  const generation = report.state === 'APPLY_DECLARED' ? 1 : 2;
  let link = { prior_authority_ref: null, prior_digest: null };
  if (generation === 2) {
    const old = parsePlan(prior);
    if (!old || old.plan.operation_id !== a.operation_id || old.plan.generation !== 1) return hold('PLAN_INVALID');
    link = { prior_authority_ref, prior_digest: old.digest };
  }
  const plan = { schema: PLAN, scope, operation_id: a.operation_id, target: a.target, generation,
    subject_digest: a.grants.at(-1), payload_digest: digestOf(payload), owner, nonce, authority_ref, ...link,
    anchor_digest: digestOf(canonical(a)) };
  const text = canonical(plan), parsed = parsePlan(text);
  return parsed ? decide('PLAN_READY', 'FROZEN', { plan: text, plan_digest: parsed.digest, generation }) : hold('PLAN_INVALID');
}

export function generateWitness() {
  const k = generateKeyPairSync('ed25519');
  return { publicKey: k.publicKey.export({ type: 'spki', format: 'pem' }), privateKey: k.privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}
export function signEvidence(privateKey, body) {
  const payload = canonical({ schema: EVIDENCE, ...body });
  return { payload, sig: sign(null, Buffer.from(payload), privateKey).toString('base64') };
}
function openEvidence(att, pub, role) {
  try {
    if (!att || typeof att.payload !== 'string' || !verify(null, Buffer.from(att.payload), pub, Buffer.from(att.sig, 'base64'))) return null;
    const o = parseJsonRejectDuplicateKeys(att.payload);
    return o.schema === EVIDENCE && o.role === role ? o : null;
  } catch { return null; }
}

/** Decide, from two pinned witnesses, whether the old generation did or did not take effect. */
export function assessEvidence({ old, successor, sender, settlement, witnesses, now }) {
  const o = parsePlan(old)?.plan, s = parsePlan(successor)?.plan, oldDigest = digestOf(old ?? '');
  if (!o || !s || s.generation !== o.generation + 1 || s.operation_id !== o.operation_id || s.scope !== o.scope ||
      s.payload_digest !== o.payload_digest || s.prior_digest !== oldDigest) return hold('EVIDENCE', { missing: ['plan_link'] });
  const w = witnesses && der(witnesses.sender) && der(witnesses.settlement) && der(witnesses.sender) !== der(witnesses.settlement) ? witnesses : null;
  if (!w || !Number.isInteger(now)) return hold('EVIDENCE', { missing: ['pinned_witnesses'] });
  const a = openEvidence(sender, w.sender, 'sender'), b = openEvidence(settlement, w.settlement, 'settlement');
  const missing = [!a && 'sender_evidence', !b && 'settlement_evidence'].filter(Boolean);
  if (missing.length) return hold('EVIDENCE', { missing });
  for (const e of [a, b]) {
    if (e.scope !== o.scope || e.operation_id !== o.operation_id || e.generation !== o.generation || e.plan_digest !== oldDigest ||
        e.payload_digest !== o.payload_digest) return hold('EVIDENCE', { missing: ['matching_evidence'] });
    if (e.nonce !== s.nonce) return hold('EVIDENCE', { missing: ['fresh_inquiry_nonce'] });
    if (!Number.isInteger(e.expires_at) || e.expires_at <= now) return hold('EVIDENCE', { missing: ['unexpired_evidence'] });
  }
  if (a.closed !== true || typeof a.consumed !== 'boolean') return hold('EVIDENCE', { missing: ['sender_closed_and_consumption_known'] });
  if (b.closed !== true || !Array.isArray(b.found) || b.found.some(x => typeof x !== 'string')) return hold('EVIDENCE', { missing: ['settlement_sealed'] });
  const same = b.found.filter(x => x === o.payload_digest).length;
  if (b.found.length !== same) return decide('REVIEW_COMPENSATION', 'WRONG_EFFECT', { assessed: 'CONFLICT' });
  if (same > 1 || (same === 1 && !a.consumed)) return hold('EVIDENCE_CONFLICT', { assessed: 'CONFLICT' });
  if (same === 1) return decide('NO_RESEND', 'ALREADY_EFFECTIVE', { assessed: 'FOUND' });
  return decide('REISSUE_CONFIRMED', 'NOT_EXECUTED', { assessed: 'REISSUE' });
}

async function loadSqlite() {
  try { return (await import('node:sqlite')).DatabaseSync; } catch { return null; }
}

/**
 * One peer = one voter, one Ed25519 identity and one durable local store.
 * A missing store is never recreated on open (it would forget spent rights).
 * Use a local disk exclusive to this peer. Network or synced folders are unsafe.
 */
export async function openPeer({ path, id, scope, init = false, witnesses = null }) {
  if (typeof path !== 'string' || !ID.test(id) || !ID.test(scope)) throw new Error('PEER_INPUT');
  if (existsSync(path) === init) throw new Error(init ? 'PEER_EXISTS' : 'PEER_STORE_MISSING');
  const Database = await loadSqlite();
  if (!Database) throw new Error('SQLITE_UNAVAILABLE');
  const db = new Database(path);
  db.exec('PRAGMA busy_timeout=5000;PRAGMA journal_mode=DELETE;PRAGMA synchronous=FULL');
  if (init) {
    try { chmodSync(path, 0o600); } catch { /* best effort on non-POSIX */ }
    const k = generateWitness();
    db.exec(`CREATE TABLE peer(k INTEGER PRIMARY KEY CHECK(k=1),id TEXT,scope TEXT,pub TEXT,priv TEXT);
      CREATE TABLE votes(op TEXT,gen INTEGER,choice TEXT,digest TEXT,successor TEXT,PRIMARY KEY(op,gen,choice));
      CREATE TABLE rights(op TEXT,gen INTEGER,state TEXT,digest TEXT,PRIMARY KEY(op,gen))`);
    db.prepare('INSERT INTO peer VALUES(1,?,?,?,?)').run(id, scope, k.publicKey, k.privateKey);
  }
  const me = db.prepare('SELECT * FROM peer WHERE k=1').get();
  if (!me || me.id !== id || me.scope !== scope) throw new Error('PEER_IDENTITY');
  const tx = fn => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
  const signBallot = (plan, choice, digest, successor) => ({ id, sig: sign(null,
    Buffer.from(ballotText(id, plan, choice, digest, successor)), me.priv).toString('base64') });
  const refuse = reason => ({ ok: false, reason });

  function remember(plan, choice, digest, successor) {
    return tx(() => {
      db.prepare('INSERT OR IGNORE INTO votes VALUES(?,?,?,?,?)').run(plan.operation_id, plan.generation, choice, digest, successor);
      const r = db.prepare('SELECT * FROM votes WHERE op=? AND gen=? AND choice=?').get(plan.operation_id, plan.generation, choice);
      return r.choice === choice && r.digest === digest && r.successor === successor;
    });
  }
  return Object.freeze({
    id, publicKey: me.pub,
    /** Vote SEND for a frozen plan. A successor generation needs this voter's own earlier CLOSE for exactly this plan. */
    voteSend(planJson) {
      const p = parsePlan(planJson);
      if (!p || p.plan.scope !== scope) return refuse('PLAN_INVALID');
      if (p.plan.generation > 1) {
        const c = db.prepare("SELECT * FROM votes WHERE op=? AND gen=? AND choice='CLOSE'").get(p.plan.operation_id, p.plan.generation - 1);
        if (!c || c.successor !== p.digest) return refuse('PREVIOUS_GENERATION_NOT_CLOSED');
      }
      if (db.prepare("SELECT 1 FROM votes WHERE op=? AND gen=? AND choice='CLOSE'").get(p.plan.operation_id, p.plan.generation)) return refuse('GENERATION_CLOSED');
      return remember(p.plan, 'SEND', p.digest, null) ? { ok: true, ballot: signBallot(p.plan, 'SEND', p.digest, null) } : refuse('CONFLICTING_CHOICE');
    },
    /** Vote CLOSE on the old generation, for one named successor, only on REISSUE evidence. */
    voteClose({ old, successor, sender, settlement, now, witnesses: pinned = witnesses }) {
      const verdict = assessEvidence({ old, successor, sender, settlement, witnesses: pinned, now });
      if (verdict.assessed !== 'REISSUE') return { ok: false, reason: verdict.reason, state: verdict.state };
      const p = parsePlan(old), n = parsePlan(successor);
      if (p.plan.scope !== scope) return refuse('PLAN_INVALID');
      return remember(p.plan, 'CLOSE', p.digest, n.digest) ? { ok: true, ballot: signBallot(p.plan, 'CLOSE', p.digest, n.digest) } : refuse('CONFLICTING_CHOICE');
    },
    /** Tombstone a generation so this owner can never spend it later, then attest what it holds. */
    attestSender({ plan: planJson, nonce, expires_at }) {
      const p = parsePlan(planJson);
      if (!p || p.plan.owner !== id || p.plan.scope !== scope) return null;
      const row = tx(() => {
        db.prepare("INSERT OR IGNORE INTO rights VALUES(?,?,'closed',?)").run(p.plan.operation_id, p.plan.generation, p.digest);
        return db.prepare('SELECT * FROM rights WHERE op=? AND gen=?').get(p.plan.operation_id, p.plan.generation);
      });
      if (row.digest !== p.digest) return null;
      return signEvidence(me.priv, { role: 'sender', scope, operation_id: p.plan.operation_id, generation: p.plan.generation,
        plan_digest: p.digest, payload_digest: p.plan.payload_digest, nonce, expires_at, closed: true, consumed: row.state !== 'closed' });
    },
    /**
     * Send at most once per generation. Transport and authority are host-injected.
     * The durable right is consumed (committed, fsynced) before the transport is called.
     */
    async sendOnce({ plan: planJson, payload, ring, grant, fence = [], old = null, evidence = null, witnesses: pinned = witnesses, authority, transport, now }) {
      const p = parsePlan(planJson);
      if (!p || p.plan.scope !== scope) return hold('PLAN_INVALID');
      const { plan, digest } = p;
      if (plan.owner !== id) return hold('OWNER_MISMATCH');
      if (typeof payload !== 'string' || digestOf(payload) !== plan.payload_digest) return hold('PAYLOAD_MISMATCH');
      if (!countQuorum(grant, ring, plan, 'SEND', digest, null)) return hold('GRANT_QUORUM');
      if (plan.generation > 1) {
        const o = parsePlan(old);
        const verdict = assessEvidence({ old, successor: planJson, sender: evidence?.sender, settlement: evidence?.settlement, witnesses: pinned, now });
        if (verdict.assessed === 'FOUND' || verdict.state === 'REVIEW_COMPENSATION') return decide(verdict.state, verdict.reason);
        if (verdict.assessed !== 'REISSUE' || !o) return hold('EVIDENCE', { missing: verdict.missing });
        if (!countQuorum(fence, ring, o.plan, 'CLOSE', o.digest, digest)) return hold('FENCE_QUORUM');
      }
      let current;
      try { current = await authority(); } catch { return hold('AUTHORITY'); }
      if (current?.current !== true || current.authority_ref !== plan.authority_ref) return hold('AUTHORITY');
      if (digestOf(payload) !== plan.payload_digest) return hold('PAYLOAD_MISMATCH');
      const won = tx(() => db.prepare("INSERT OR IGNORE INTO rights VALUES(?,?,'attempting',?)").run(plan.operation_id, plan.generation, digest).changes === 1);
      if (!won) return hold('RIGHT_UNAVAILABLE', { operation_id: plan.operation_id, generation: plan.generation });
      const meta = { operation_id: plan.operation_id, generation: plan.generation, idempotency_key: digest };
      const mark = state => { try { tx(() => db.prepare('UPDATE rights SET state=? WHERE op=? AND gen=? AND state=\'attempting\'').run(state, plan.operation_id, plan.generation)); } catch { /* stays attempting = unknown */ } };
      try { await transport(payload, meta); } catch { mark('unknown'); return decide('SEND_UNKNOWN', 'SEND_UNKNOWN', { operation_id: plan.operation_id, generation: plan.generation }); }
      mark('delivered');
      return decide('SENT', 'TRANSPORT_RETURNED', { operation_id: plan.operation_id, generation: plan.generation, plan_digest: digest,
        next_action: 'Confirm the effect from an independent read-back. Do not resend.' });
    },
    close() { db.close(); }
  });
}
export const newNonce = () => randomBytes(16).toString('hex');
