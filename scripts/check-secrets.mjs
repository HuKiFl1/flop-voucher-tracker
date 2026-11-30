#!/usr/bin/env node
// Fails if the repo holds anything that looks like a secret or personal data.
// Scans tracked text files (git ls-files, or a walk when git is absent). Patterns are built
// from parts so this file does not match itself.
import { execSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const j = (...p) => new RegExp(p.join(""), "i");
const RULES = [
  ["private key block", j("-----BEGIN ", "(RSA |EC |OPENSSH |ED25519 )?PRIVATE KEY-----")],
  ["mnemonic/seed assignment", j("(mnemonic|seed[_ ]?phrase|secret[_ ]?seed)\\s*[:=]\\s*['\"][a-z]+( [a-z]+){11,}")],
  ["32-byte hex secret assignment", j("(secret|private|seed|priv)[a-z_]*\\s*[:=]\\s*['\"]?(0x)?[0-9a-f]{64}\\b")],
  ["did:key", j("did:key:z6Mk", "[1-9A-HJ-NP-Za-km-z]{20,}")],
  ["GitHub token", j("\\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})")],
  ["Slack/OpenAI/AWS-style key", j("\\b(xox[abprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9]{32,}|AKIA[0-9A-Z]{16})")],
  ["Telegram bot token", j("\\b[0-9]{8,10}:AA[A-Za-z0-9_-]{30,}")],
  ["home/workspace path", j("/(home|Users)/[a-z0-9_.-]+/|/work", "space/")],
  ["seed/key file reference", j("agent\\.", "seed|agentwork-", "identity|\\.se", "ed\\b")],
  ["email address", j("[A-Za-z0-9._%+-]+@(?!users\\.noreply\\.github\\.com)[A-Za-z0-9.-]+\\.(com|net|org|xyz|io|ai|dev)\\b")],
];
// Personal words, base64 so the plain words never appear in the repo.
for (const w of ["aHVnaA==", "Zmxvb2Q=", "bjRl", "Z21haWw="]) RULES.push([`personal word #${w.slice(0, 3)}`, new RegExp(Buffer.from(w, "base64").toString(), "i")]);
// Agent addresses the maintainers use must not ship either (add more via env, comma separated).
for (const a of (process.env.FORBIDDEN_STRINGS ?? "").split(",").filter(Boolean)) RULES.push(["forbidden string", new RegExp(a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))]);

const SKIP = /(^|\/)(node_modules|dist|data|screenshots-raw|\.git)\//;
const TEXT = /\.(m?[jt]sx?|json|md|css|html|txt|ya?ml|sh|svg|lock)$|(^|\/)(LICENSE|\.gitignore|\.npmrc|\.env[^/]*)$/i;

function files() {
  try {
    return execSync("git ls-files -co --exclude-standard", { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean);
  } catch {
    const out = [];
    const walk = (d) => { for (const e of readdirSync(d)) { const f = join(d, e); if (SKIP.test(relative(root, f) + "/")) continue; statSync(f).isDirectory() ? walk(f) : out.push(relative(root, f)); } };
    walk(root);
    return out;
  }
}

const hits = [];
for (const f of files()) {
  if (SKIP.test(f) || !TEXT.test(f) || f === "package-lock.json") continue;
  if (f.startsWith(".env")) { hits.push([f, 0, ".env file present"]); continue; }
  const lines = readFileSync(join(root, f), "utf8").split("\n");
  lines.forEach((line, i) => { for (const [name, re] of RULES) if (re.test(line)) hits.push([f, i + 1, name]); });
}
if (hits.length) {
  for (const [f, l, n] of hits) console.error(`${f}:${l}: ${n}`);
  console.error(`\n${hits.length} possible secret(s) or personal data. Fix before publishing.`);
  process.exit(1);
}
console.log(`check-secrets: clean (${files().length} files scanned)`);
