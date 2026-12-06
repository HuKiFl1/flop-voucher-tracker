// Executed runtimes for citations (0.13.0): from a proven executing :code hash to
// the metadata the tracker decodes with.
//
//   pinRuntime({ rpc, others, at, codeHash, blobs, uses })
//     fetches the :code blob (supplied blobs, then state_getStorage(:code, at)
//     on each node), checks blake2_256 against the proven hash, executes
//     Core_version and Metadata_metadata locally, checks the executed metadata
//     against what the citation kind decodes (runtime-schema.mjs SCHEMA_USES),
//     then cross-checks every node's state_getMetadata / state_getRuntimeVersion
//     at `at` against the execution. A disagreement throws (refusing); so does
//     a layout the decoders do not match or a runtime that cannot be executed.
//     `at` must be a block whose state holds that :code (the parent of a block
//     whose header signals a runtime environment update; the block itself
//     otherwise).
//
//   checkRuntimeRecord(record, { rpcs, at, blobs, uses, offline })
//     the verifier's side: re-executes the cited :code and compares.
//     -> { status: "ok" | "mismatch" | "unavailable" | "not_reexecuted", detail, rt? }
import { resolveRuntime, crossCheckNode, runtimeRecord, RuntimeError } from "./runtime-exec.mjs";
import { checkRuntimeSchema, SCHEMA_USES } from "./runtime-schema.mjs";

const HASH_RE = /^0x[0-9a-f]{64}$/;
const uniq = (xs) => [...new Set(xs.filter(Boolean))];

export async function pinRuntime({ rpc = null, others = [], at, codeHash, blobs = [], uses }) {
  const nodes = uniq([rpc, ...others]);
  const rt = await resolveRuntime({ rpcs: nodes, at, codeHash, blobs });
  const use = SCHEMA_USES[uses];
  if (!use) throw new TypeError(`unknown schema use ${uses}`);
  const sc = checkRuntimeSchema(rt.md, use);
  if (!sc.ok) throw new RuntimeError(`the runtime at :code ${codeHash} no longer has the layout this tracker decodes (${sc.mismatches.slice(0, 4).join("; ")}); refusing`, "layout_changed");
  const cross = [];
  for (const [i, node] of nodes.entries()) {
    let r;
    try { r = await crossCheckNode(node, at, rt); }
    catch (e) {
      if (i === 0) throw new RuntimeError(`the primary node did not answer state_getMetadata / state_getRuntimeVersion at ${at} for the metadata cross-check (${e.message}); a cite needs the primary node's answer, retry or use another node`, "code_unavailable");
      cross.push({ rpc: node.rpcUrl ?? null, result: "unanswered" });
      continue;
    }
    if (!r.ok) throw new RuntimeError(`${node.rpcUrl ?? "the node"} disagrees with the executed runtime: ${r.detail}; refusing`, "node_disagrees");
    cross.push({ rpc: node.rpcUrl ?? null, result: "agrees" });
  }
  return { rt, record: { ...runtimeRecord(rt), schema: uses }, cross };
}

export function runtimeRecordShapeError(r) {
  if (!r || typeof r !== "object") return "runtime must be an object";
  for (const k of ["code_hash", "wasm_hash", "metadata_hash"]) if (!HASH_RE.test(String(r[k]))) return `runtime.${k} must be a lowercase 0x hash`;
  if (typeof r.spec_name !== "string" || !Number.isSafeInteger(r.spec_version)) return "runtime.spec_name / spec_version missing";
  if (r.transaction_version !== null && !Number.isSafeInteger(r.transaction_version)) return "runtime.transaction_version must be an integer or null";
  if (r.metadata_source !== "local_execution") return "runtime.metadata_source must be local_execution";
  if (!SCHEMA_USES[r.schema]) return "runtime.schema names no known use";
  return null;
}

/**
 * Re-executes the cited runtime and compares it with the record. Offline (or
 * no node), only supplied blobs are used; with none matching, the status is
 * "not_reexecuted" (an informational pass: nothing contradicts the record, but
 * nothing re-derived it either). A node that cannot serve the code is
 * "unavailable" (retry, or pass --code). A different execution result, a
 * layout mismatch, a runtime that no longer executes, or a node whose own
 * metadata disagrees with the execution is "mismatch".
 */
export async function checkRuntimeRecord(record, { rpcs = [], at = null, blobs = [], uses = null, offline = false, expectCodeHash = null } = {}) {
  const shape = runtimeRecordShapeError(record);
  if (shape) return { status: "mismatch", detail: shape };
  if (uses && record.schema !== uses) return { status: "mismatch", detail: `runtime.schema is ${record.schema}, expected ${uses}` };
  if (expectCodeHash && record.code_hash !== expectCodeHash) return { status: "mismatch", detail: `runtime.code_hash ${record.code_hash} is not the proven executing :code ${expectCodeHash}` };
  const nodes = offline ? [] : uniq(rpcs);
  let rt;
  try { rt = await resolveRuntime({ rpcs: nodes, at, codeHash: record.code_hash, blobs }); }
  catch (e) {
    if (e.code === "code_unavailable" || e.code === "code_hash_mismatch") {
      if (!nodes.length) return { status: "not_reexecuted", detail: "not re-executed offline (pass the :code blob with --code to re-derive the metadata)" };
      return { status: "unavailable", detail: e.message };
    }
    return { status: "mismatch", detail: `the proven :code does not execute here: ${e.message}` };
  }
  const got = { ...runtimeRecord(rt), schema: record.schema };
  const diff = Object.keys(got).filter((k) => got[k] !== record[k]);
  if (diff.length) return { status: "mismatch", detail: `re-executing :code ${record.code_hash} gives a different ${diff.join(", ")} (${diff.map((k) => `${got[k]} vs cited ${record[k]}`).join("; ")})`, rt };
  const sc = checkRuntimeSchema(rt.md, SCHEMA_USES[record.schema]);
  if (!sc.ok) return { status: "mismatch", detail: `executed metadata does not match the tracker's decoders: ${sc.mismatches.slice(0, 4).join("; ")}`, rt };
  const unanswered = [];
  for (const node of nodes) {
    let r;
    try { r = await crossCheckNode(node, at, rt); } catch { unanswered.push(node.rpcUrl ?? "node"); continue; }
    if (!r.ok) return { status: "mismatch", detail: `${node.rpcUrl ?? "node"}: ${r.detail}`, rt };
  }
  const cross = !nodes.length ? "no node asked" : unanswered.length ? `node cross-check unanswered by ${unanswered.join(", ")} (not a mismatch)` : "node metadata and runtime version agree";
  return { status: "ok", detail: `re-executed ${rt.version.spec_name}/${rt.version.spec_version} from :code ${record.code_hash} (${rt.source}); metadata ${rt.metadata_hash}; ${cross}`, rt };
}
