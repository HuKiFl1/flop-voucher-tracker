// A fake FLOP Testnet JSON-RPC backed by a real captured citation
// (test/fixtures/citation-finalized.json: finalized block #539549, its header,
// and the state_getReadProof nodes for Timestamp::Now, the public faucet
// signer's System::Account, and one key nobody holds). No network.
import { readFileSync } from "node:fs";

export const FX = JSON.parse(readFileSync(new URL("../fixtures/citation-finalized.json", import.meta.url), "utf8"));
export const FX_HASH = FX.block.hash;
export const FX_NUMBER = FX.block.number;
export const FX_TIME = FX.block.time;
export const FX_GENESIS = FX.chain.genesis_hash;
export const FX_PRESENT = FX.items[1].address; // public faucet signer (already in demo fixtures)
export const FX_ABSENT = FX.items[2].address;  // 32 bytes of 0xab: proven absent

export const rpcHeader = (b = FX.block) => ({
  parentHash: b.parent_hash, number: "0x" + b.number.toString(16), stateRoot: b.state_root,
  extrinsicsRoot: b.extrinsics_root, digest: { logs: b.digest_logs },
});

/**
 * Fake RPC. state.mode: "finalized" | "no-finalized" | "down" | "bad-header".
 * Optional overrides: state.finalizedNumber, state.canonical, state.genesis, state.headerFor.
 */
export function fakeChain(state, { url = "https://rpc.test" } = {}) {
  state.calls = 0;
  state.methods = [];
  const reply = (req) => {
    const { id, method, params } = req;
    state.methods.push(method);
    const ok = (result) => ({ jsonrpc: "2.0", id, result });
    if (method === "chain_getFinalizedHead") {
      if (state.mode === "no-finalized") return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
      return ok(state.finalizedHash ?? FX_HASH);
    }
    if (method === "chain_getHeader") {
      if (state.headerFor) return ok(state.headerFor(params?.[0]));
      const h = rpcHeader();
      if (state.mode === "bad-header") h.stateRoot = "0x" + "00".repeat(32);
      if (params?.[0] === FX_HASH) return ok(h);
      // A different finalized head (e.g. a node that is behind): only its number matters.
      if (state.finalizedHash && params?.[0] === state.finalizedHash) return ok({ ...h, number: "0x" + state.finalizedNumber.toString(16) });
      return ok(null);
    }
    if (method === "chain_getBlockHash") return ok(params?.[0] === 0 ? (state.genesis ?? FX_GENESIS) : (state.canonical === undefined ? FX_HASH : state.canonical));
    if (method === "state_getStorage") return ok(FX.items[0].value);
    if (method === "state_getReadProof") return ok({ at: params?.[1], proof: state.proof ?? FX.proof });
    if (method === "state_getRuntimeVersion") return ok({ specName: "flop-testnet", specVersion: 1014042, stateVersion: 1 });
    return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
  };
  return async (u, init = {}) => {
    if (!String(u).startsWith(url)) return null;
    state.calls++;
    if (state.mode === "down") return { ok: false, status: 429, text: async () => "Too many connections. Please try again later." };
    const body = JSON.parse(init.body);
    const out = Array.isArray(body) ? body.map(reply) : reply(body);
    return { ok: true, status: 200, text: async () => JSON.stringify(out) };
  };
}
