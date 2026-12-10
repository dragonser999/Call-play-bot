import fs from "fs";
import os from "os";
import path from "path";
import { VoipClient } from "baileys-caller";
import { DATA } from "./link.js";

const HELP_ON_ANY_MESSAGE = true; // reply with usage help to any private text message
const MAX_SONG_SECONDS = 600;     // cut songs longer than 10 minutes
const RING_TIMEOUT_MS = 45000;    // hang up if the user does not answer
const HELP_COOLDOWN_MS = 60000;
const VOIP_CONNECT_TIMEOUT_MS = 40000;

const voip = new VoipClient({ authDir: path.join(DATA, "voip_auth") });
let voipConnected = false;
let voipConnecting = null;
let callerLinked = false;

export function markCallerLinked() {
  callerLinked = true;
}

export function connectVoip() {
  if (voipConnected) return Promise.resolve();
  if (!callerLinked) return Promise.reject(new Error("Caller device is not linked yet."));

  if (!voipConnecting) {
    voipConnecting = Promise.race([
      voip.connect(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("VoIP connect timed out")), VOIP_CONNECT_TIMEOUT_MS)
      ),
    ])
      .then(() => {
        voipConnected = true;
        console.log("VoIP client connected");
      })
      .finally(() => {
        voipConnecting = null;
      });
  }
  return voipConnecting;
}

// Only one call at a time (one VoIP client)
let currentCall = null; // { endsAt: number }
const helpSeen = new Map();

function getText(m) {
  const msg = m.message || {};
  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    ""
  );
}

function getNumber(m) {
  const jid = m.key.remoteJid || "";
  const alt = m.key.remoteJidAlt || "";
  const pn = jid.endsWith("@s.whatsapp.net")
    ? jid
    : alt.endsWith("@s.whatsapp.net")
    ? alt
    : null;
  return pn ? pn.split("@")[0].split(":")[0] : null;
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
  const file = path.join(
    os.tmpdir(),
    `song_${Date.now()}_${Math.random().toString(36).slice(2)}.mp3`
  );
  fs.writeFileSync(file, buf);
  return file;
}

const HELP_TEXT =
  "Hi! I can call you on WhatsApp and play any song.\n\n" +
  "1. Type *.play* and then the song name\n" +
  "2. Send it here\n\n" +
  "Example: .play Varnajaalam\n\n" +
  "Then answer my call and enjoy the song.";

export async function handleMessage(sock, m) {
  const jid = m.key.remoteJid || "";
  if (!jid || jid === "status@broadcast" || jid.endsWith("@g.us") || jid.endsWith("@newsletter")) return;

  const text = getText(m).trim();
  if (!text) return;

  const lower = text.toLowerCase();
  const isPlay = lower === ".play" || lower.startsWith(".play ");

  // Any other message gets the usage help
  if (!isPlay) {
    if (!HELP_ON_ANY_MESSAGE) return;
    const last = helpSeen.get(jid) || 0;
    if (Date.now() - last < HELP_COOLDOWN_MS) return;
    helpSeen.set(jid, Date.now());
    await sock.sendMessage(jid, { text: HELP_TEXT }, { quoted: m });
    return;
  }

  const query = text.slice(5).trim();

  if (!query) {
    await sock.sendMessage(
      jid,
      { text: "Please type the song name after *.play* and send it here.\n\nExample: .play Varnajaalam" },
      { quoted: m }
    );
    return;
  }

  // Step 2 (caller link) not finished on the setup page
  if (!callerLinked) {
    await sock.sendMessage(
      jid,
      { text: "The bot is not ready for calls yet. The owner needs to finish the caller setup first." },
      { quoted: m }
    );
    return;
  }

  // Another user is already on a call
  if (currentCall) {
    const secs = Math.max(0, Math.ceil((currentCall.endsAt - Date.now()) / 1000));
    const mins = Math.max(1, Math.ceil(secs / 60));
    await sock.sendMessage(
      jid,
      { text: `Another user is on a call right now. Please wait about ${mins} minute(s) and try again.` },
      { quoted: m }
    );
    return;
  }

  const number = getNumber(m);
  if (!number) {
    await sock.sendMessage(jid, { text: "Sorry, I could not find your phone number to call you." }, { quoted: m });
    return;
  }

  // Lock immediately (before any await) so two users cannot start together
  currentCall = { endsAt: Date.now() + 120000 };
  let file = null;
  let ringTimer = null;
  let endTimer = null;
  let hardTimer = null;

  try {
    await sock.sendMessage(jid, { text: "Searching your song..." }, { quoted: m });

    await connectVoip();

    const song = await searchSong(query);
    if (!song) {
      await sock.sendMessage(jid, { text: "Song not found. Try a different name." }, { quoted: m });
      return;
    }

    const playSeconds = Math.min(song.duration > 0 ? song.duration : 300, MAX_SONG_SECONDS);
    currentCall.endsAt = Date.now() + (playSeconds + 60) * 1000;

    file = await downloadToTemp(song.download);
    await sock.sendMessage(
      jid,
      { text: `Calling you now to play:\n${song.title}\n\nPlease answer the call.` },
      { quoted: m }
    );

    console.log("Placing call to:", number, "file:", file);
    const call = await voip.call(number, { audioSource: file });
    console.log("voip.call returned, callId:", call.callId);
    let connected = false;

    ringTimer = setTimeout(() => {
      if (!connected) {
        console.log("Ring timeout, ending call");
        try { call.end(); } catch {}
      }
    }, RING_TIMEOUT_MS);

    call.on("ringing", () => console.log("EVENT ringing", number));
    call.on("connected", () => {
      connected = true;
      clearTimeout(ringTimer);
      currentCall.endsAt = Date.now() + (playSeconds + 3) * 1000;
      endTimer = setTimeout(() => {
        try { call.end(); } catch {}
      }, (playSeconds + 3) * 1000);
      console.log("EVENT connected", number);
    });
    call.on("ended", (r) => console.log("EVENT ended:", r));
    call.on("error", (e) => console.log("EVENT error:", e && e.message ? e.message : e));

    const hardLimit = new Promise((resolve) => {
      hardTimer = setTimeout(() => resolve("timeout"), (playSeconds + 90) * 1000);
    });

    const reason = await Promise.race([call.waitForEnd(), hardLimit]);
    try { call.end(); } catch {}
    console.log("call ended:", reason);

    if (!connected) {
      await sock.sendMessage(jid, { text: "The call was not answered. Send .play again to retry." });
    }
  } catch (e) {
    console.log("play error:", e);
    await sock
      .sendMessage(jid, { text: "Something went wrong: " + e.message }, { quoted: m })
      .catch(() => {});
  } finally {
    clearTimeout(ringTimer);
    clearTimeout(endTimer);
    clearTimeout(hardTimer);
    currentCall = null;
    if (file) fs.unlink(file, () => {});
  }
}
