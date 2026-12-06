// Test re-export: the trie builder lives in src/trie-build.mjs since 0.13.0
// (the chain-spec check recomputes the genesis state root with it).
export { buildTrie, EMPTY_TRIE_ROOT } from "../../src/trie-build.mjs";
