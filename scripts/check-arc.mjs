#!/usr/bin/env node
// Fails if any vendored Arc UI item is not on the free tier, or a Pro registry is referenced.
// Uses web/arc.lock.json (written by scripts/arc-add.mjs). `--live` re-checks tiers against uiarc.dev.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const lock = JSON.parse(readFileSync(join(root, "web/arc.lock.json"), "utf8"));
const problems = [];
for (const [name, item] of Object.entries(lock.items)) if (item.tier !== "free") problems.push(`${name} is ${item.tier}`);
const arcDir = join(root, "web/src/components/arc");
const support = new Set(["lib", "foundation.css", "motion-tokens.ts"]);
const lockedDirs = new Set(Object.values(lock.items).flatMap((i) => i.files.map((f) => f.match(/components\/arc\/([^/]+)\//)?.[1])).filter(Boolean));
for (const d of readdirSync(arcDir)) if (!support.has(d) && !lockedDirs.has(d)) problems.push(`${d} is vendored but not in arc.lock.json`);
const pro = ["@uiarc", "-pro"].join("");
const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? (e.name === "node_modules" || e.name === "dist" ? [] : walk(join(d, e.name))) : [join(d, e.name)]);
for (const f of walk(join(root, "web"))) if (/\.(tsx?|css|json)$/.test(f) && readFileSync(f, "utf8").includes(pro)) problems.push(`${f} references Arc Pro`);
if (process.argv.includes("--live")) {
  for (const name of Object.keys(lock.items)) {
    const r = await fetch(`https://uiarc.dev/r/${name}.json`).then((x) => x.json());
    if ((r.meta?.tier ?? "free") !== "free") problems.push(`${name} is now ${r.meta.tier} upstream`);
  }
}
if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
console.log(`check-arc: ${Object.keys(lock.items).length} Arc UI items, all free tier`);
