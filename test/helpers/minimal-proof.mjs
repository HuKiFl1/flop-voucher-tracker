// What state_getReadProof returns, reproduced for tests: only the trie nodes
// (and hashed values) that point lookups of `keys` under `root` touch, taken
// from a full synthetic node set. Test-only.
import { proofDb, lookup, ProofError } from "../../src/trie.mjs";

export function minimalProof(root, keys, allNodes) {
  const full = proofDb(allNodes);
  const used = new Map();
  const rec = { get: (h) => { const n = full.get(h); if (n) used.set(h, n); return n; } };
  for (const k of keys) {
    try { lookup(root, k, rec); } catch (e) { if (!(e instanceof ProofError)) throw e; }
  }
  return [...used.values()].map((b) => "0x" + Buffer.from(b).toString("hex")).sort();
}
