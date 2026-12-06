# Adversarial self-review, 0.13.0 (executed runtime and chain spec)

Method: the 0.12.0 review left one stated hole, "the metadata is the node's word, pinned by hash" (row 14), and builders 42226 showed it closes cheaply. This release does not patch that one spot. It treats the root assumption, "runtime behaviour or metadata taken on trust", as the class, lists every place it shows up, and fixes or states each one.

Rules checked against the standing list: terminal states never downgrade, folds are order independent, finality and reorg assumptions are stated, chain reads are pinned to a state root or storage proof, and historical replays are block-dated.

## Class: "runtime behaviour or metadata taken on trust"

| # | Where trust lived | Verdict | Test |
| --- | --- | --- | --- |
| 1 | Event decoding used the node's `state_getMetadata` (pinned by hash) | **Fixed.** Metadata comes from running `Metadata_metadata` on the `:code` blob whose `blake2_256` equals the proven leaf. The node's metadata is a cross-check; a mismatch refuses the cite and is `invalid` at verify. | node-metadata mismatch, code swap mid-range |
| 2 | Storage hashers, key types and value layouts were assumed from `KNOWN_CODE_HASHES` or from a decode that happened to succeed | **Fixed.** The executed metadata must declare the prefix, hashers, key types and a structural value fingerprint for every item the citation reads (`layout_changed` otherwise). `storage_layout` is `verified_by_execution`. Every hard-coded storage prefix is pinned to the schema by a test. | layout change (field width, hasher), prefix test |
| 3 | Type registry | **Fixed.** Fingerprints walk the executed type registry (field and variant names, primitive widths, compact flags, sequences); Rust type paths are ignored so a rename alone does not refuse. | schema unit tests |
| 4 | `spec_version` / `transaction_version` came from `state_getRuntimeVersion` | **Fixed.** The chain label is the executed `Core_version` of the code that executed the cited state; `transaction_version` is now recorded and checked. The node's version is a cross-check. A `set_code` block was labelled with the new code's spec (the node runs the new code in that block's state): **real bug, fixed.** | set_code label test |
| 5 | Remark decoding hard-coded the extrinsic format and `System` call 7, and the remark block's code was not pinned | **Fixed.** Each remark block pins and executes its executing `:code`; the extrinsic version, address, signature and extensions types and call 7 = `remark_with_event(Vec<u8>)` are checked in its metadata. A moved call rejects the remark. | remarkIndex test |
| 6 | Runtime API calls | **Covered.** Only `Core_version` and `Metadata_metadata` are called, both pure. The host links allocator and logging; every other import throws `missing_host_function` with its name. Traps, timeouts, oversized allocations, a huge declared memory, a missing `__heap_base`, trailing output bytes and non-V14 metadata all fail closed. | executor tests |
| 7 | Allocator semantics | **Fixed during build.** A plain bump allocator would not reuse freed blocks the way Substrate does, so a runtime could exhaust memory where the node does not. The worker carries a faithful `FreeingBumpHeapAllocator` (power-of-two size classes, 8-byte headers, double-free and corruption checks). | executor tests, live run |
| 8 | Caching across code swaps | **Fixed.** Executions are cached by code hash only (content-addressed; a swap is a different key). The node cross-check cache is per RPC object and per code hash, so one node's answer is never reused for another. `clearMetadataCache` also clears executions. | cache test, swap test |
| 9 | `every_block` vs `digest` | **Unchanged, stated.** Both modes now execute every distinct hash they read. `digest` still assumes every `:code` write deposits `RuntimeEnvironmentUpdated`; `every_block` removes the assumption. | 0.12 tests |
| 10 | `codeSubstitutes` | **Fixed.** A substitute runs wasm not in state while `:code` and `spec_version` still match. The FLOP Testnet release spec is pinned by sha256 and its genesis recomputed from `raw.top` (equals the chain's genesis); `codeSubstitutes` is `{}`. Any spec with substitutes, from the release, `--chain-spec` / `FVT_CHAIN_SPEC` or the node's `sync_state_genSyncSpec`, fails hard. | substitute tests, CLI exit 1, live spec test |
| 11 | A node serving wrong `:code` bytes | **Fixed.** The blob is accepted only if it hashes to the proven leaf; the node is named and the next source tried. A corrupted blob in state (hash matches, bytes do not decompress) is `bad_blob`. A zstd bomb is capped at 50 MiB. | hash mismatch, corrupted blob, bomb |
| 12 | Offline verify | **Stated.** Without `--code` the runtime record is checked for shape and consistency only ("not re-executed offline"); with `--code` it is re-executed. | CLI `--code` test |
| 13 | `:code` value kept in proofs | **Fixed.** `compactCodeProof` always drops the value node; the leaf carries the hash. | code-hash tests |

## Rules

- **Terminal states never downgrade.** **Real finding in review:** `chain_spec_unavailable` and `runtime_unavailable` were returned early, so a citation that was also broken got a retry verdict instead of `invalid`. Both are now returned only after every other check; `invalid` wins. Tested.
- **Folds are order independent.** **Real finding in review:** window verify required `code.runtimes` sorted by hash. Records are now matched by code hash as a set (exactly one per hash, duplicates `invalid`). Shuffled records and pins verify to the same result. Tested.
- **Finality and reorgs.** Unchanged: only AlephBFT-finalized state is read (reorg depth 0); the node's finality answer is not a checked justification.
- **Reads pinned.** The `:code` leaf is proven against the cited `state_root`; the blob is bound to it by hash; the metadata is a function of the blob. The chain spec is bound to the genesis hash by recomputing it (except `codeSubstitutes`, which the genesis does not cover; see below).
- **Block-dated.** Every runtime record is tied to a proven executing hash at a cited block.

## Found and fixed during this review

- `set_code` block labelled with the new runtime's spec (row 4).
- Retry verdicts could mask `invalid` (rules).
- Sorted-order requirement on `code.runtimes` (rules).
- A runtime declaring a huge minimum memory would have been allocated before failing; now refused above 1 GiB.
- The node cross-check cache was keyed by URL and shared across RPC objects; now per object.

## Out of scope, each with its assumption

- **Executor determinism.** We trust V8's wasm semantics and our allocator copy to produce the same `Core_version` / `Metadata_metadata` bytes as the node's executor. Both calls are pure and any extra host call fails closed, so a difference would surface as a refusal or as a mismatch with the node, not as a silent wrong decode.
- **`:heappages`.** Not read. Memory is the declared minimum plus 2048 pages (the default). More is `allocator` (fail closed); less cannot change a pure output.
- **Chain-spec source.** We trust that the FLOP Labs release file (`flop-labs/network` `testnet/v0.1.0-early.1`, sha256-pinned) is the spec nodes run. `codeSubstitutes` is not covered by the genesis hash. A node's local `--wasm-runtime-overrides` is invisible over RPC; the executed metadata no longer depends on it.
- **Finality** is the node's word.
- **Signatures** are trusted to finalized inclusion (not re-checked).
- **`digest` mode** assumes a digest per `:code` write.
- **Windows without `events`** execute at their snapshots; intermediate blocks rely on the uniform-runtime rule.
- **Per-block `state_getRuntimeVersion`** reads in events windows flag a block; they are never a decoder input.
- **MCP / HTTP verify** re-execute from the node; offline re-execution is CLI `--code` only.
- **Legacy citations** (0.11 / 0.12) verify on the legacy path with their old `open` lines.
- **Runtime:** Node.js 22.15+ (`zlib.zstdDecompressSync`).
