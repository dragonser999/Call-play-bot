import fs from "fs";
import os from "os";
import { execFile } from "child_process";
import path from "path";
import { VoipClient } from "baileys-caller";
import { AUTH_DIR, DATA } from "./link.js";

const HELP_ON_ANY_MESSAGE = true; // reply with usage help to any private text message
const MAX_SONG_SECONDS = 600;     // cut songs longer than 10 minutes
const RING_TIMEOUT_MS = 45000;    // hang up if the user does not answer
const HELP_COOLDOWN_MS = 60000;
const END_DELAY_MS = 1500;        // hang up this long after the song ends
const ENABLE_GROUP_CALLS = true;  // .play inside a group starts a group voice call
const GROUP_ADMIN_ONLY = true;    // only group admins can start a group call
const GROUP_RING_TIMEOUT_MS = 90000;
const VOIP_CONNECT_TIMEOUT_MS = 60000;

// Private users must save the bot number first (they confirm by sending "done")
const REQUIRE_SAVE_CONTACT = true;
const BOT_CONTACT_NAME = "Song Call Bot";
const VERIFIED_FILE = path.join(DATA, "verified-users.json");

// Save every new person who messages the bot into the bot account's contacts
const AUTO_SAVE_CONTACTS = true;
const CONTACT_NAME_PREFIX = "Song Call Bot"; // saved as "Song Call Bot +919876543210"
const SAVED_FILE = path.join(DATA, "saved-contacts.json");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One linked device does everything: VoipClient owns the only WhatsApp connection
const voip = new VoipClient({ authDir: AUTH_DIR });
let voipConnected = false;
let voipConnecting = null;
let attachedSock = null;
let warnedNoSock = false;

export function isReady() {
  return voipConnected && attachedSock !== null;
}

function connectVoip() {
  if (voipConnected) return Promise.resolve();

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

// Finds the Baileys socket that VoipClient created internally
function findSock() {
  for (const key of Object.keys(voip)) {
    const v = voip[key];
    if (v && typeof v === "object" && v.ev && typeof v.sendMessage === "function") {
      return v;
    }
  }
  return null;
}

function checkAttach() {
  if (!voipConnected) return;

  const sock = findSock();
  if (!sock) {
    if (!warnedNoSock) {
      warnedNoSock = true;
      console.log("SOCKET NOT FOUND. VoipClient keys:", Object.keys(voip));
    }
    return;
  }

  // The socket can be replaced on reconnect, so re-attach when it changes
  if (sock === attachedSock) return;
  attachedSock = sock;
  console.log("Message listener attached");

  sock.ev.on("messages.upsert", ({ messages, type }) => {
    if (type !== "notify") return;
    for (const m of messages) {
      if (!m.message || m.key.fromMe) continue;
      // Not awaited on purpose, so other users still get the "please wait" reply during a call
      handleMessage(sock, m).catch((e) => console.log("Handler error:", e));
    }
  });
}

export async function startVoip() {
  while (!voipConnected) {
    try {
      await connectVoip();
    } catch (e) {
      console.log("VoIP connect failed, retrying in 15s:", e.message);
      await sleep(15000);
    }
  }
  checkAttach();
  setInterval(checkAttach, 5000);
}

// Only one call at a time
let currentCall = null; // { endsAt: number }
const helpSeen = new Map();

// Users who confirmed that they saved the bot number (kept across restarts)
const verified = new Set();
try {
  for (const j of JSON.parse(fs.readFileSync(VERIFIED_FILE, "utf8"))) verified.add(j);
} catch {}

function saveVerified() {
  try {
    fs.writeFileSync(VERIFIED_FILE, JSON.stringify([...verified]));
  } catch (e) {
    console.log("Could not save verified users:", e.message);
  }
}

// Contacts already saved by the bot (kept across restarts)
const savedContacts = new Set();
const savingNow = new Set();
let warnedNoContactApi = false;
try {
  for (const j of JSON.parse(fs.readFileSync(SAVED_FILE, "utf8"))) savedContacts.add(j);
} catch {}

async function saveSenderContact(sock, m) {
  const jid = m.key.remoteJid || "";
  if (savedContacts.has(jid) || savingNow.has(jid)) return;

  const number = getNumber(m);
  if (!number) return; // phone number unknown (LID only)

  if (typeof sock.addOrEditContact !== "function") {
    if (!warnedNoContactApi) {
      warnedNoContactApi = true;
      console.log("addOrEditContact is not available in this Baileys version.");
    }
    return;
  }

  savingNow.add(jid);
  try {
    await sock.addOrEditContact(`${number}@s.whatsapp.net`, {
      fullName: `${CONTACT_NAME_PREFIX} +${number}`,
      firstName: CONTACT_NAME_PREFIX,
      saveOnPrimaryAddressbook: true,
    });
    savedContacts.add(jid);
    try {
      fs.writeFileSync(SAVED_FILE, JSON.stringify([...savedContacts]));
    } catch {}
    console.log("Contact saved:", number);
  } catch (e) {
    console.log("Could not save contact:", e.message);
  } finally {
    savingNow.delete(jid);
  }
}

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

// Real length of the downloaded file in seconds (0 if ffprobe fails)
function getDuration(file) {
  return new Promise((resolve) => {
    execFile(
      "ffprobe",
      ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file],
      (err, out) => {
        const d = parseFloat(out);
        resolve(err || !isFinite(d) ? 0 : d);
      }
    );
  });
}

// True if the sender of this message is an admin of the group
async function isGroupAdmin(sock, groupJid, m) {
  try {
    const meta = await sock.groupMetadata(groupJid);
    const sender = m.key.participant || m.key.participantAlt || "";
    const senderDigits = sender.split("@")[0].split(":")[0];
    const alt = m.key.participantAlt || "";
    const altDigits = alt.split("@")[0].split(":")[0];

    return (meta.participants || []).some((p) => {
      if (!p.admin) return false;
      const ids = [p.id, p.lid, p.jid, p.phoneNumber]
        .filter(Boolean)
        .map((x) => String(x).split("@")[0].split(":")[0]);
      return ids.includes(senderDigits) || (altDigits && ids.includes(altDigits));
    });
  } catch (e) {
    console.log("Admin check failed:", e.message);
    return false;
  }
}

// Group members to call: everyone except the bot itself
async function getGroupTargets(sock, groupJid) {
  const meta = await sock.groupMetadata(groupJid);
  const base = (x) => String(x || "").split("@")[0].split(":")[0];
  const selfIds = [sock.user?.id, sock.user?.lid].filter(Boolean).map(base);

  const targets = [];
  for (const p of meta.participants || []) {
    const raw = p.phoneNumber ?? p.jid ?? p.id ?? "";
    const ids = [raw, p.id, p.lid, p.jid, p.phoneNumber].filter(Boolean).map(base);
    if (ids.some((id) => selfIds.includes(id))) continue;
    if (raw) targets.push(raw);
  }
  return targets;
}

const SAVE_TEXT =
  "Before I can call you, please save this number in your contacts.\n\n" +
  "Tap the contact card below and choose Save. WhatsApp often silences calls from unsaved numbers.\n\n" +
  "After saving, send *done* here.";

async function sendSavePrompt(sock, jid, m) {
  await sock.sendMessage(jid, { text: SAVE_TEXT }, { quoted: m });

  const botNumber = String(sock.user?.id || "").split("@")[0].split(":")[0];
  if (!botNumber) return;

  const vcard =
    "BEGIN:VCARD\nVERSION:3.0\n" +
    `FN:${BOT_CONTACT_NAME}\n` +
    `TEL;type=CELL;type=VOICE;waid=${botNumber}:+${botNumber}\n` +
    "END:VCARD";

  await sock.sendMessage(jid, {
    contacts: { displayName: BOT_CONTACT_NAME, contacts: [{ vcard }] },
  });
}

const HELP_TEXT =
  "Hi! I can call you on WhatsApp and play any song.\n\n" +
  "1. Type *.play* and then the song name\n" +
  "2. Send it here\n\n" +
  "Example: .play Varnajaalam\n\n" +
  "Then answer my call and enjoy the song.";

async function handleMessage(sock, m) {
  const jid = m.key.remoteJid || "";
  if (!jid || jid === "status@broadcast" || jid.endsWith("@newsletter")) return;

  const isGroup = jid.endsWith("@g.us");

  // Save the sender in the bot's contacts as soon as they message in private
  if (!isGroup && AUTO_SAVE_CONTACTS) {
    saveSenderContact(sock, m).catch((e) => console.log("Save contact error:", e.message));
  }

  if (isGroup && !ENABLE_GROUP_CALLS) return;

  const text = getText(m).trim();
  if (!text) return;

  const lower = text.toLowerCase();
  const isPlay = lower === ".play" || lower.startsWith(".play ");

  // Private chats: the user must confirm that the bot number is saved
  if (!isGroup && REQUIRE_SAVE_CONTACT && !verified.has(jid)) {
    if (/^(done|saved)\W*$/i.test(text)) {
      verified.add(jid);
      saveVerified();
      await sock.sendMessage(
        jid,
        { text: "Thanks! Now type *.play* and the song name.\n\nExample: .play Varnajaalam" },
        { quoted: m }
      );
      return;
    }
    const lastPrompt = helpSeen.get(jid) || 0;
    if (Date.now() - lastPrompt < HELP_COOLDOWN_MS) return;
    helpSeen.set(jid, Date.now());
    await sendSavePrompt(sock, jid, m);
    return;
  }

  // Any other message gets the usage help
  if (!isPlay) {
    if (isGroup || !HELP_ON_ANY_MESSAGE) return;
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

  let number = null;
  let groupTargets = [];
  if (isGroup) {
    if (GROUP_ADMIN_ONLY && !(await isGroupAdmin(sock, jid, m))) {
      await sock.sendMessage(jid, { text: "Only group admins can start a group call." }, { quoted: m });
      return;
    }
    try {
      groupTargets = await getGroupTargets(sock, jid);
    } catch (e) {
      console.log("Group members error:", e.message);
    }
    if (!groupTargets.length) {
      await sock.sendMessage(jid, { text: "There is nobody else in this group to call." }, { quoted: m });
      return;
    }
  } else {
    number = getNumber(m);
    if (!number) {
      await sock.sendMessage(jid, { text: "Sorry, I could not find your phone number to call you." }, { quoted: m });
      return;
    }
  }

  // Lock immediately (before any await) so two users cannot start together
  currentCall = { endsAt: Date.now() + 120000 };
  let file = null;
  let ringTimer = null;
  let endTimer = null;
  let hardTimer = null;

  try {
    await sock.sendMessage(jid, { text: "Searching your song..." }, { quoted: m });

    const song = await searchSong(query);
    if (!song) {
      await sock.sendMessage(jid, { text: "Song not found. Try a different name." }, { quoted: m });
      return;
    }

    let playSeconds = Math.min(song.duration > 0 ? song.duration : 300, MAX_SONG_SECONDS);
    currentCall.endsAt = Date.now() + (playSeconds + 60) * 1000;

    file = await downloadToTemp(song.download);

    // Use the real file length so the call ends right when the song ends
    const realSeconds = await getDuration(file);
    if (realSeconds > 0) playSeconds = Math.min(realSeconds, MAX_SONG_SECONDS);
    console.log("Song length (s):", playSeconds);
    await sock.sendMessage(
      jid,
      {
        text: isGroup
          ? `Starting a group call to play:\n${song.title}\n\nEveryone, please join the call.`
          : `Calling you now to play:\n${song.title}\n\nPlease answer the call.`,
      },
      { quoted: m }
    );

    console.log("Placing call to:", isGroup ? jid : number, "file:", file);

    // durationMs is large on purpose: the library default is 2 minutes, which would cut the song
    const callOpts = {
      audioSource: file,
      durationMs: Math.round(playSeconds * 1000) + 120000,
      useVideo: false, // voice call only
    };
    const call = isGroup
      ? await voip.startGroupCall(jid, groupTargets, callOpts)
      : await voip.call(number, callOpts);
    console.log("voip.call returned, callId:", call.callId);
    let connected = false;

    ringTimer = setTimeout(() => {
      if (!connected) {
        console.log("Ring timeout, ending call");
        try { call.end(); } catch {}
      }
    }, isGroup ? GROUP_RING_TIMEOUT_MS : RING_TIMEOUT_MS);

    call.on("ringing", () => console.log("EVENT ringing", isGroup ? jid : number));
    call.on("connected", () => {
      connected = true;
      clearTimeout(ringTimer);
      currentCall.endsAt = Date.now() + Math.round(playSeconds * 1000) + END_DELAY_MS;
      endTimer = setTimeout(() => {
        console.log("Song finished, ending call");
        try { call.end(); } catch {}
      }, Math.round(playSeconds * 1000) + END_DELAY_MS);
      console.log("EVENT connected", isGroup ? jid : number);
    });
    call.on("ended", (r) => console.log("EVENT ended:", r));
    call.on("error", (e) => console.log("EVENT error:", e && e.message ? e.message : e));

    const hardLimit = new Promise((resolve) => {
      hardTimer = setTimeout(() => resolve("timeout"), Math.round(playSeconds * 1000) + 150000);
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
