# Adversarial self-review, 0.12.0 (executing code per block)

Method: before committing, read the change as the reviewer who found a hole in each of 0.11.0 (per-version metadata), 0.11.0 to 0.11.1 (parent vs block state), 0.11.1 (`LastRuntimeUpgrade`) and 0.12.0 (`:code`) would, and try to break each rule with a synthetic chain and the live FLOP Testnet. Every "Fixed" item has a test in `test/code-hash.test.mjs` (or the live test). Every "Out of scope" item names its assumption and where it is stated.

Rules checked against the standing list: terminal states never downgrade, folds are order independent, finality and reorg assumptions are stated, chain reads are pinned to a state root or storage proof, historical replays are block-dated.

## Class: "which code and metadata decoded this block"

| # | Assumption a reviewer can attack | Verdict | Where |
| --- | --- | --- | --- |
| 1 | Metadata is keyed by spec_version | **Fixed.** Keyed by the proven `blake2_256(:code)`; spec is a label. | silent swap test |
| 2 | `LastRuntimeUpgrade` and `state_getRuntimeVersion` name the executing code | **Fixed** for unchanged-spec swaps, recorded as `silent_code_swap` (`set_code_without_checks`, `apply_authorized_upgrade` with `check_version` false): both stay equal across the swap, the `:code` hash does not. | silent swap test, live boundary |
| 3 | `state_getMetadata` at a block vs at its parent | **Fixed / tightened.** A pin's `at` header must hold, by proof, exactly the pinned code hash (the parent of the first block that code executes). A pin at the wrong state is `invalid`. A swap block's own events decode with the old code; N+1 on with the new. | tampering test, swap-and-event-in-one-block test |
| 4 | A `0x08` digest means the code changed | **Fixed.** Digest + same hash is `noop_code_write` (decodable); digest + new hash is a swap. 0.11.1 could not tell them apart and flagged the next block either way. | no-op test |
| 5 | Every `:code` write leaves a `0x08` digest | **Mode-dependent, stated.** `digest` mode assumes it (only `update_code_in_storage` writes `:code`); a `system.set_storage` on `:code` or a migration leaves none. `every_block` mode reads every state and records `undeclared_code_change`. The mode is in the result and `open`. In `digest` mode a stale decoder fails closed on a layout change (undecodable block named), but cannot be guaranteed to if layouts coincide. | undeclared-write test |
| 6 | A swap back to an earlier code (X to Y to X) | **Fixed.** Keyed by hash: two spans, two pins, both swaps recorded. | swap-back test |
| 7 | Swap in the last block of the window | **Fixed.** `code_swap_spec_unobserved`, counted as silent, no block decoded with the new code, no pin for it. | last-block test |
| 8 | Swap in the first block of the window | **Fails closed, stated.** The grandparent state is outside the window so block A+1 cannot be classified; it is `missing`. Start one block earlier (tested). | window-start test |
| 9 | A carry-forward hides an unread swap | **Fixed during review.** Carry across an unknown state, an unread digest block, or a header the citation does not have is refused (unknown stays unknown). The missing-header case was a real hole found by this review. | `codeByHeight` tests |
| 10 | Same metadata version, different code, or metadata changes with the same code | **No change needed, stated.** `Metadata_metadata` is a pure function of the code, so one pin per code hash; a metadata change needs a code change, which changes the hash. Pins are verified by hash against the node and other nodes, and `MD_CACHE` is content-addressed (metadata hash), never keyed by spec. | pin test, README |
| 11 | Unfinalized fork across an upgrade | **Covered.** Only finalized state is read (a window above the finalized head is refused). A `:code` proof binds to one header hash; headers must hash, link and conflict-check. A citation from the fork without the swap does not verify on a node whose chain has it (and the reverse), and spliced proofs or headers are `invalid`. Finality is still the node's answer, not a checked justification (unchanged, stated). | reorg tests, finalized-only test |
| 12 | Pruned state prevents the `:code` read | **Fail closed.** The failed read is recorded in `events.code.failed`; blocks that need it are `missing` with the reason; no swap is claimed or hidden. A pruned metadata read leaves the blocks missing and online verify returns `metadata_unavailable` (retry). An existing citation still verifies offline. Archive node needed to cite old windows (stated). | pruned tests |
| 13 | The `:code` value is megabytes and breaks proof limits | **Fixed.** Real finding on the live chain: the value node is 2.6 MB and `proofDb` refused the proof. The leaf already carries the hash, so the citer drops the value after checking it hashes to the leaf; inline (v0) is refused; skipped nodes still count toward the proof budget. | compact-proof tests, live fixture |
| 14 | The wasm is not what the metadata says | **Out of scope, stated.** The wasm is not executed here. Metadata-from-code is the node's word, pinned by hash and cross-checked on `--rpc2` nodes or supplied offline with `--metadata`. A node with `--wasm-runtime-overrides` or a code substitute can serve metadata that differs from on-chain `:code`; cross-check with a second operator. | README, `open` line |
| 15 | Authorized-upgrade route | **Covered, route not classified.** `apply_authorized_upgrade[_without_checks]` goes through `update_code_in_storage` (digest) so the detector is path-agnostic. `System::AuthorizedUpgrade` is not read, so a swap is not labelled by route. | README |
| 16 | Events / storage layout changes with no metadata bump | **Events: covered** (new code hash, new metadata, strict decode, `EventCount` check). **Storage decoders: partly.** In events mode `storage_layout` is `known_release` only for code hashes the Assets / Ledger / `System::Account` decoders were checked against; others are `unverified` with an `open` line, and the balance reconciliation must still hold. | `foldCode` |
| 17 | Non-events citations (`prove_balance`, `prove_vouchers`, `prove_claim_basis`, window without `events`) | **Out of scope, stated.** They decode fixed layouts and label the runtime by `LastRuntimeUpgrade` only, so a same-spec swap that changes those layouts is not detected there. Use events mode. | README |
| 18 | Spec upgrade inside a window | **Unchanged (0.10 rule).** A window crossing a spec bump fails closed; `spec_upgrade` is recorded at the boundary block. | upgrade test |
| 19 | Order and duplicates | **Covered.** Code reads and pins are keyed by height / hash; shuffled proofs, headers and pins verify to the same result; two proofs for one header or two headers at one height are `invalid`. | order test, tampering test |
| 20 | Terminal states | **Covered.** A recorded swap is never cleared by later missing evidence; a verified block is not unmade by a missing neighbour; `invalid` is terminal. | terminal test |
| 21 | Cost and abuse | **Bounded.** `digest` reads about 2.6 MB per window; `every_block` about 2.6 MB per block (hosted: capped by the events window cap and shared concurrency). At most 4 code pins per window. Caches are bounded and keyed by node and block hash (finalized state never changes). | hosting.md |

## Found and fixed during this review

- A `:code` proof for the live runtime failed in `proofDb` (value node 2.6 MB over the 1 MB node limit). Fixed with `skipOversize` and `compactCodeProof`.
- Digest-mode carry-forward would have crossed a header the citation does not have. Now unknown.
- An oversize-node exemption would have let a citation carry unbounded junk past the proof budget. Skipped nodes now count.
- 0.11.1 treated a no-op code write like a swap. Now separate.

## Residual risk, in one place

`digest` mode trusts that `:code` is written only with a digest item; `every_block` does not. The wasm is never executed. Non-events citations do not look at `:code`. Finality is the node's answer. None of these is hidden: each is in the README section, the `open` list of the result, or both.
