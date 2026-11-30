#!/usr/bin/env node
// Vendors Arc UI free components (MIT, https://uiarc.dev) into web/src/components/arc.
// Same files the shadcn CLI writes for `npx shadcn@latest add @uiarc/<name>`, resolved
// recursively, but non-interactive. Refuses any item whose registry tier is not "free".
//   node scripts/arc-add.mjs arc-foundation badge metric-card ...
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const outBase = join(root, "web/src");
const lockPath = join(root, "web/arc.lock.json");
const seen = new Set();
const lock = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, "utf8")) : { source: "https://uiarc.dev/r/{name}.json", license: "MIT (Arc UI free tier)", items: {} };
const npmDeps = new Set();

async function add(ref) {
  const url = ref.startsWith("http") ? ref : `https://uiarc.dev/r/${ref}.json`;
  if (seen.has(url)) return;
  seen.add(url);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const item = await res.json();
  const tier = item.meta?.tier ?? "free";
  if (tier !== "free") throw new Error(`${item.name} is tier "${tier}"; only Arc free items are allowed`);
  for (const dep of item.registryDependencies ?? []) await add(dep);
  for (const d of item.dependencies ?? []) npmDeps.add(d);
  const files = [];
  for (const f of item.files ?? []) {
    if (!f.target?.startsWith("@components/")) continue;
    const target = join(outBase, "components", f.target.slice("@components/".length));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, f.content);
    files.push(target.slice(root.length));
  }
  lock.items[item.name] = { tier, files };
  console.log(`added ${item.name} (${tier})`);
}

for (const name of process.argv.slice(2)) await add(name);
lock.items = Object.fromEntries(Object.entries(lock.items).sort());
writeFileSync(lockPath, JSON.stringify(lock, null, 2) + "\n");
if (npmDeps.size) console.log(`npm deps: ${[...npmDeps].join(" ")}`);
