#!/usr/bin/env node
// Exposes VoipClient's private Baileys socket as `voip.sock`.
import fs from "fs";
import path from "path";

const file = path.join("node_modules", "baileys-caller", "dist", "index.mjs");

if (!fs.existsSync(file)) {
  console.log("[fix-caller] baileys-caller not installed yet, nothing to patch.");
  process.exit(0);
}

let src = fs.readFileSync(file, "utf8");
let changed = 0;

// 1) Expose the socket right after it is created (every occurrence)
const setFrom = "this.#sock = createSocket();";
const setTo = setFrom + "\n                this.sock = this.#sock;";

if (!src.includes("this.sock = this.#sock;")) {
  if (!src.includes(setFrom)) {
    console.log("[fix-caller] ERROR: pattern not found in", file);
    console.log("[fix-caller] Run: grep -n '#sock' " + file + "   and send the output.");
    process.exit(1);
  }
  src = src.split(setFrom).join(setTo);
  changed++;
}

// 2) Clear the public reference on disconnect (optional)
const nullFrom = "this.#sock = null;";
if (!src.includes("this.sock = null;") && src.includes(nullFrom)) {
  src = src.split(nullFrom).join(nullFrom + "\n        this.sock = null;");
  changed++;
}

if (changed) {
  fs.writeFileSync(file, src);
  console.log(`[fix-caller] patched ${file} (${changed} change(s))`);
} else {
  console.log("[fix-caller] already patched, nothing to do.");
}
