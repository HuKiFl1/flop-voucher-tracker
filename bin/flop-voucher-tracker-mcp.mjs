#!/usr/bin/env node
// Stdio MCP entry. Read-only and keyless.
import { startMcp } from "../src/mcp.mjs";

await startMcp();
