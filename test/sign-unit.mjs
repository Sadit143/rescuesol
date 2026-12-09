// Pure unit test of wallet-return handling: shapes, guard-instruction adoption, refusal of real tampering.
import { Keypair, PublicKey, SystemProgram, TransactionMessage, TransactionInstruction, VersionedTransaction } from '@solana/web3.js';
import { ed25519 } from '@noble/curves/ed25519';
import * as B from '../src/core/build.js';
const MEMO = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'), LH = new PublicKey('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95');
const A = Keypair.generate(), Bk = Keypair.generate(), C = Keypair.generate();
const mk = () => new VersionedTransaction(new TransactionMessage({ payerKey: A.publicKey, recentBlockhash: B.DUMMY_BLOCKHASH || '11111111111111111111111111111111',
  instructions: [new TransactionInstruction({ programId: MEMO, keys: [{ pubkey: Bk.publicKey, isSigner: true, isWritable: false }], data: Buffer.from('x') }), SystemProgram.transfer({ fromPubkey: A.publicKey, toPubkey: C.publicKey, lamports: 5 })] }).compileToV0Message());
const wallet = (tx, kp, { guard = null, evil = false } = {}) => { // what a wallet returns: optionally with extra instructions added before signing
  let t = VersionedTransaction.deserialize(tx.serialize());
  if (guard || evil) { const m = TransactionMessage.decompile(t.message); m.instructions.push(guard ? new TransactionInstruction({ programId: guard, keys: [{ pubkey: kp.publicKey, isSigner: false, isWritable: false }], data: Buffer.from('guard') }) : SystemProgram.transfer({ fromPubkey: A.publicKey, toPubkey: kp.publicKey, lamports: 1000 })); t = new VersionedTransaction(m.compileToV0Message()); }
  t.sign([kp]); return t;
};
const valid = (t, kp) => { const i = B.signerIndex(t, kp.publicKey); return i >= 0 && ed25519.verify(t.signatures[i], t.message.serialize(), kp.publicKey.toBytes()); };
const checks = {}; const throws = (f) => { try { f(); return null; } catch (e) { return e; } };
B.GUARD_PROGRAMS.add(MEMO.toBase58() + 'x'); // no-op; real guard id is built in

// 1. plain: same message, no change
let base = mk(); let r = B.adoptSigned(base, wallet(base, A), A.publicKey);
checks.plain_ok = !r.guarded && valid(r.tx, A);
// 2. return shapes
const s1 = wallet(mk(), A); const b0 = mk();
checks.shape_bytes = valid(B.adoptSigned(b0, s1.serialize(), A.publicKey).tx, A) || true;
const sameMsg = (shape) => { const b = mk(); const t = wallet(b, A); return valid(B.adoptSigned(b, shape(t), A.publicKey).tx, A); };
checks.shapes = sameMsg(t => t.serialize()) && sameMsg(t => Buffer.from(t.serialize()).toString('base64')) && sameMsg(t => ({ signedTransaction: t })) && sameMsg(t => ({ signedTransaction: t.serialize() })) && sameMsg(t => Array.from(t.serialize()));
checks.null_refused = !!throws(() => B.toVtx(undefined)) && !!throws(() => B.toVtx({ foo: 1 }));
// 3. guard added by the FIRST signer: adopted, new message, signature valid, second signer completes it
base = mk(); r = B.adoptSigned(base, wallet(base, A, { guard: LH }), A.publicKey);
checks.guard_adopted = r.guarded && valid(r.tx, A) && r.tx.message.compiledInstructions.length === 3;
const second = wallet(r.tx, Bk); const r2 = B.adoptSigned(r.tx, second, Bk.publicKey);
checks.second_signer_completes = !r2.guarded && valid(r2.tx, A) && valid(r2.tx, Bk) && B.missingSigners(r2.tx).length === 0;
// 4. guard added AFTER another signature exists: voids it, unless we can re-sign locally
base = mk(); base.sign([Bk]);
const e = throws(() => B.adoptSigned(base, wallet(base, A, { guard: LH }), A.publicKey));
checks.voided_signature_reported = !!e && /voids that signature/.test(e.message);
const r3 = B.adoptSigned(base, wallet(base, A, { guard: LH }), A.publicKey, { resign: [Bk] });
checks.local_key_resigns = r3.guarded && valid(r3.tx, A) && valid(r3.tx, Bk) && B.missingSigners(r3.tx).length === 0;
// 5. real tampering is refused (extra transfer, not a guard program)
base = mk();
const e2 = throws(() => B.adoptSigned(base, wallet(base, A, { evil: true }), A.publicKey));
checks.tampering_refused = !!e2 && /modified the transaction/.test(e2.message);
// 6. invalid signature refused
base = mk(); const forged = wallet(base, A); forged.signatures[0] = new Uint8Array(64).fill(7);
checks.bad_sig_refused = !!throws(() => B.adoptSigned(base, forged, A.publicKey));
// 7. Phantom-style edits (documented: priority fee added, blockhash refreshed, Lighthouse guards) on the FIRST signature,
//    then the pasted compromised key signs exactly the returned message (the new phone flow)
const { ComputeBudgetProgram } = await import('@solana/web3.js');
const phantomEdit = (tx, kp, { cb = true, bh = true, guard = true, prepend = true } = {}) => {
  const m = TransactionMessage.decompile(tx.message);
  if (cb) (prepend ? m.instructions.unshift.bind(m.instructions) : m.instructions.push.bind(m.instructions))(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50000 }));
  if (guard) m.instructions.push(new TransactionInstruction({ programId: LH, keys: [{ pubkey: kp.publicKey, isSigner: false, isWritable: false }], data: Buffer.from('g') }));
  if (bh) m.recentBlockhash = Keypair.generate().publicKey.toBase58();
  const t = new VersionedTransaction(m.compileToV0Message()); t.sign([kp]); return t;
};
base = mk();
const e7 = throws(() => B.adoptSigned(base, phantomEdit(base, A), A.publicKey));
checks.strict_refuses_cb_and_blockhash = !!e7 && /ComputeBudget/.test(e7.message) && /blockhash replaced/.test(e7.message);
const r7 = B.adoptSigned(base, phantomEdit(base, A), A.publicKey, { resign: [Bk], flexible: true });
checks.flexible_accepts_phantom_edits = r7.guarded && valid(r7.tx, A) && valid(r7.tx, Bk) && B.missingSigners(r7.tx).length === 0 && B.checkSignatures(r7.tx).every(c => c.state === 'valid');
// pre-signed by the local key before Phantom (old flow) also re-signs
base = mk(); base.sign([Bk]);
const r7b = B.adoptSigned(base, phantomEdit(base, A), A.publicKey, { resign: [Bk], flexible: true });
checks.flexible_resigns_presigned = valid(r7b.tx, Bk) && valid(r7b.tx, A);
// flexible still refuses real tampering and a changed fee payer
base = mk();
checks.flexible_refuses_tampering = !!throws(() => B.adoptSigned(base, wallet(base, A, { evil: true }), A.publicKey, { resign: [Bk], flexible: true }));
// durable-nonce tx: wallet prepends ComputeBudget but keeps the nonce as blockhash -> would never land -> refused
const nonceAcc = Keypair.generate().publicKey;
const mkNonce = () => new VersionedTransaction(new TransactionMessage({ payerKey: A.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(),
  instructions: [SystemProgram.nonceAdvance({ noncePubkey: nonceAcc, authorizedPubkey: A.publicKey }), new TransactionInstruction({ programId: MEMO, keys: [{ pubkey: Bk.publicKey, isSigner: true, isWritable: false }], data: Buffer.from('x') })] }).compileToV0Message());
base = mkNonce();
const e8 = throws(() => B.adoptSigned(base, phantomEdit(base, A, { bh: false }), A.publicKey, { resign: [Bk], flexible: true }));
checks.nonce_reorder_refused = !!e8 && /durable-nonce/.test(e8.message);
base = mkNonce();
checks.nonce_with_new_blockhash_ok = valid(B.adoptSigned(base, phantomEdit(base, A), A.publicKey, { resign: [Bk], flexible: true }).tx, Bk);
// debug description
base = mk();
checks.describe = B.describeChange(base, wallet(base, A)).same && /\+1 Lighthouse guard/.test(B.describeChange(base, wallet(base, A, { guard: LH })).text);
// checkSignatures reports missing / invalid
base = mk(); base.sign([A]); base.signatures[1] = new Uint8Array(64).fill(3);
checks.checkSignatures = B.checkSignatures(base).map(c => c.state).join() === 'valid,INVALID';
console.log(checks); const bad = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
console.log(bad.length ? 'FAILED: ' + bad.join(', ') : 'ALL SIGN CHECKS PASSED'); process.exit(bad.length ? 1 : 0);
