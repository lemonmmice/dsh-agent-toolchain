#!/usr/bin/env node
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// SessionEnd only drains durable semantic vectors. It never reads the transcript
// or sends conversation content to another model.
const hookDir = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(hookDir, "..");
const worker = path.join(pluginRoot, "plugins", "dsh-memory", "lib", "semantic-embedding-worker.mjs");
const child = spawn(process.execPath, [worker], {
  cwd: pluginRoot,
  detached: true,
  stdio: "ignore",
  windowsHide: true,
});
child.unref();
