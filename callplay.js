import fs from "fs";
import os from "os";
import path from "path";
import { VoipClient } from "baileys-caller";

const voip = new VoipClient({ authDir: "./voip_auth" });
let voipReady = false;
const busy = new Set();

export async function initVoip() {
  if (voipReady) return;
  await voip.connect(); // first run prints a QR code, scan via Linked Devices
  voipReady = true;
  console.log("VoIP client connected");
}

async function searchSong(query) {
  const urls = [
    `https://zellrayy.com/download/ytplaymusic?q=${encodeURIComponent(query)}`,
    `https://api.nexray.eu.cc/downloader/ytplay?q=${encodeURIComponent(query)}`,
  ];

  for (const url of urls) {
    try {
      const res = await fetch(url);
      const data = await res.json();
      if (!data.status || !data.result) continue;

      const r = data.result;
      const download = r.download || r.download_url;
      if (!download) continue;

      return {
        title: r.title,
        duration: Number(r.duration || r.seconds || 0),
        download,
      };
    } catch (e) {
      console.log("API failed:", url, e.message);
    }
  }
  return null;
}

async function downloadToTemp(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error("Download failed: " + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  const file = path.join(os.tmpdir(), `song_${Date.now()}.mp3`);
  fs.writeFileSync(file, buf);
  return file;
}

export async function handlePlay(sock, m, query) {
  const jid = m.key.remoteJid;
  const sender = (m.key.participant || m.key.remoteJid).split("@")[0];

  if (jid.endsWith("@g.us")) {
    return sock.sendMessage(jid, { text: "Use this command in private chat." }, { quoted: m });
  }
  if (!query) {
    return sock.sendMessage(jid, { text: "Usage: .play <song name>" }, { quoted: m });
  }
  if (busy.has(sender)) {
    return sock.sendMessage(jid, { text: "A call is already in progress." }, { quoted: m });
  }

  busy.add(sender);
  let file = null;

  try {
    await initVoip();
    await sock.sendMessage(jid, { text: "Searching..." }, { quoted: m });

    const song = await searchSong(query);
    if (!song) {
      return sock.sendMessage(jid, { text: "Song not found." }, { quoted: m });
    }

    file = await downloadToTemp(song.download);
    await sock.sendMessage(jid, { text: `Calling you to play:\n${song.title}` }, { quoted: m });

    const call = await voip.call(sender, { audioSource: file });

    call.on("ringing", () => console.log("ringing", sender));
    call.on("connected", () => console.log("connected", sender));
    call.on("error", (e) => console.log("call error:", e.message));

    // Safety: hang up after song duration + 5 seconds
    const limit = (song.duration > 0 ? song.duration : 300) + 5;
    const timer = setTimeout(() => {
      try { call.end(); } catch {}
    }, limit * 1000);

    const reason = await call.waitForEnd();
    clearTimeout(timer);
    console.log("call ended:", reason);
  } catch (e) {
    console.log("play error:", e);
    await sock.sendMessage(jid, { text: "Error: " + e.message }, { quoted: m });
  } finally {
    busy.delete(sender);
    if (file) fs.unlink(file, () => {});
  }
}
