#!/usr/bin/env node
// Patches baileys-caller after `npm install`:
//  1) exposes the private Baileys socket as `voip.sock`
//  2) removes the ffmpeg "-thread_queue_size" option that newer ffmpeg rejects
//  3) skips hosted devices (device 99) in group calls
//  4) temporary debug logs for group-call session setup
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

// 3) Group calls: skip hosted devices (device 99). The library rewrites them to an
//    invalid "@s.whatsapp.net" JID and Baileys throws "Unexpected non-hosted device JID".
const signalingFile = path.join(dist, "signaling.mjs");
if (fs.existsSync(signalingFile)) {
  let sig = fs.readFileSync(signalingFile, "utf8");
  const from = "return this.#normalizeStartCallPeerList(devices.map((d) => d.jid).filter(Boolean));";
  const to =
    "return this.#normalizeStartCallPeerList(devices" +
    ".filter((d) => d && d.device !== 99 && !/:99@|@hosted/.test(String(d.jid || \"\")))" +
    ".map((d) => d.jid).filter(Boolean));";

  if (sig.includes("d.device !== 99")) {
    console.log("[fix-caller] hosted-device patch already applied.");
  } else if (sig.includes(from)) {
    sig = sig.replace(from, to);
    fs.writeFileSync(signalingFile, sig);
    console.log("[fix-caller] hosted-device patch applied to signaling.mjs");
  } else {
    console.log("[fix-caller] ERROR: hosted-device pattern not found in", signalingFile);
    failed = true;
  }
}

// 4) Temporary debug logs for group-call session setup ("bad-request" investigation)
{
  let changed = 0;

  if (fs.existsSync(signalingFile)) {
    let sig = fs.readFileSync(signalingFile, "utf8");
    if (!sig.includes("[caller-debug] session fetch")) {
      const re = /(if \(!missing\.length\)\s*return;\s*)(const sessionNode = await this\.#sock\.query\()/;
      if (re.test(sig)) {
        sig = sig.replace(
          re,
          '$1console.log("[caller-debug] session fetch for:", JSON.stringify(missing));\n        $2'
        );
        fs.writeFileSync(signalingFile, sig);
        changed++;
      }
    }
  }

  let idx = fs.readFileSync(indexFile, "utf8");
  const ensureFrom = "await this.#signaling.ensureSessionsForPeers(deviceJids);";
  if (!idx.includes("[caller-debug] group peers") && idx.includes(ensureFrom)) {
    idx = idx.replace(
      ensureFrom,
      'console.log("[caller-debug] group peers:", JSON.stringify({ pnJids, lidJids, deviceJids }));\n        ' +
        ensureFrom
    );
    fs.writeFileSync(indexFile, idx);
    changed++;
  }

  console.log(changed ? `[fix-caller] debug logs added (${changed})` : "[fix-caller] debug logs already present.");
}

process.exit(failed ? 1 : 0);
