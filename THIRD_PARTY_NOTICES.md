# Third-party notices

| Component | Where | License |
| --- | --- | --- |
| Arc UI free components and foundation ([uiarc.dev](https://uiarc.dev/)) | `web/src/components/arc/` | MIT (Arc free tier). Vendored by `scripts/arc-add.mjs` from the public `https://uiarc.dev/r/{name}.json` registry; the list and tiers are in `web/arc.lock.json`. No Arc Pro items. The only local change is one reworded CSS comment in `usage-meter.module.css`. |
| React, Motion, Radix UI, Lucide, Geist and Inter fonts (Fontsource) | bundled into `web/dist` at build time | MIT / ISC / OFL-1.1, see each package in `node_modules` |
| Vite, TypeScript, Playwright | build and screenshot tooling only | MIT / Apache-2.0 |

The server and core logic (`server/`, `src/`) have no runtime dependencies beyond Node.js 22.
