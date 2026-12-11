#!/usr/bin/env node
// Patches baileys-caller after `npm install`:
//  1) exposes the private Baileys socket as `voip.sock`
//  2) removes the ffmpeg "-thread_queue_size" option that newer ffmpeg rejects
import fs from "fs";
import path from "path";

const dist = path.join("node_modules", "baileys-caller", "dist");
const indexFile = path.join(dist, "index.mjs");
const feederFile = path.join(dist, "audio-feeder.mjs");

if (!fs.existsSync(indexFile)) {
  console.log("[fix-caller] baileys-caller not installed yet, nothing to patch.");
  process.exit(0);
}

let failed = false;

// 1) Expose the socket
{
  let src = fs.readFileSync(indexFile, "utf8");
  let changed = 0;

  const setFrom = "this.#sock = createSocket();";
  const setTo = setFrom + "\n                this.sock = this.#sock;";

  if (!src.includes("this.sock = this.#sock;")) {
    if (!src.includes(setFrom)) {
      console.log("[fix-caller] ERROR: socket pattern not found in", indexFile);
      console.log("[fix-caller] Run: grep -n '#sock' " + indexFile + "   and send the output.");
      failed = true;
    } else {
      src = src.split(setFrom).join(setTo);
      changed++;
    }
  }

  const nullFrom = "this.#sock = null;";
  if (!src.includes("this.sock = null;") && src.includes(nullFrom)) {
    src = src.split(nullFrom).join(nullFrom + "\n        this.sock = null;");
    changed++;
  }

  if (changed) {
    fs.writeFileSync(indexFile, src);
    console.log(`[fix-caller] socket patch applied (${changed} change(s))`);
  } else if (!failed) {
    console.log("[fix-caller] socket patch already applied.");
  }
}

// 2) ffmpeg compatibility
if (fs.existsSync(feederFile)) {
  const feeder = fs.readFileSync(feederFile, "utf8");
  if (/"-thread_queue_size"\s*,\s*"\d+"\s*,?/.test(feeder)) {
    const fixed = feeder.replace(/"-thread_queue_size"\s*,\s*"\d+"\s*,?/g, "");
    fs.writeFileSync(feederFile, fixed);
    console.log("[fix-caller] removed -thread_queue_size from audio-feeder.mjs");
  } else {
    console.log("[fix-caller] ffmpeg patch already applied.");
  }
} else {
  console.log("[fix-caller] audio-feeder.mjs not found, skipping ffmpeg patch.");
}

process.exit(failed ? 1 : 0);
