// A tiny raw chain spec for the synthetic test chains. Its genesis hash is
// recomputed from its storage (as chain-spec.mjs does for FLOP Testnet's
// published spec), and it is registered on import so the synthetic chains pass
// the codeSubstitutes check. Test only.
import { Buffer } from "node:buffer";
import { verifyChainSpec, registerChainSpec } from "../../src/chain-spec.mjs";

const hex = (s) => "0x" + Buffer.from(s, "utf8").toString("hex");
export function syntheticChainSpec({ codeSubstitutes = {}, extraTop = {}, childrenDefault = {} } = {}) {
  return {
    name: "Synthetic", id: "synthetic", chainType: "Development",
    genesis: { raw: { top: { "0x3a636f6465": hex("synthetic genesis runtime"), [hex("synthetic::marker")]: hex("v1"), ...extraTop }, childrenDefault } },
    codeSubstitutes,
  };
}
export const SYN_SPEC = syntheticChainSpec();
/** The same spec as a file (CLI subprocesses take it with --chain-spec or FVT_CHAIN_SPEC). */
export const SYN_SPEC_FILE = new URL("../fixtures/synthetic-chain-spec.json", import.meta.url).pathname;
/** Env for a CLI subprocess over a synthetic chain. */
export const synEnv = (extra = {}) => ({ ...process.env, FVT_CHAIN_SPEC: SYN_SPEC_FILE, ...extra });
export const SYN_SPEC_GENESIS = verifyChainSpec(SYN_SPEC).genesis;
registerChainSpec(SYN_SPEC, { source: "test/helpers/synthetic-chain-spec.mjs" });
