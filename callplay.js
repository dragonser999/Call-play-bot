import fs from "fs";
import os from "os";
import { execFile } from "child_process";
import path from "path";
import { VoipClient } from "baileys-caller";
import { AUTH_DIR, DATA } from "./link.js";

const HELP_ON_ANY_MESSAGE = true; // send the usage help ONCE, on a person's first message (only when REQUIRE_SAVE_CONTACT is off)
const MAX_SONG_SECONDS = 600;     // cut songs longer than 10 minutes
const RING_TIMEOUT_MS = 45000;    // hang up if the user does not answer
const HELP_COOLDOWN_MS = 60000;
const END_DELAY_MS = 1500;        // hang up this long after the song ends
const ENABLE_GROUP_CALLS = true;  // .play inside a group starts a group voice call
const GROUP_ADMIN_ONLY = true;    // only group admins can start a group call
const GROUP_RING_TIMEOUT_MS = 90000;
const GROUP_MAX_MEMBERS = 31;     // WhatsApp group calls allow 32 people including the bot
const VOIP_CONNECT_TIMEOUT_MS = 60000;

// Private users must save the bot number first (they confirm by sending "done")
const REQUIRE_SAVE_CONTACT = true;
const BOT_CONTACT_NAME = "Sot";
const VERIFIED_FILE = path.join(DATA, "verified-users.json");

// Save every new person who messages the bot into the bot account's contacts
const AUTO_SAVE_CONTACTS = true;
const SAVED_FILE = path.join(DATA, "saved-contacts.json");
const WELCOMED_FILE = path.join(DATA, "welcomed-users.json");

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

// People who already got the one-time welcome message (kept across restarts).
// Everyone the bot has already saved has messaged before, so they count as welcomed.
const welcomed = new Set(savedContacts);
try {
  for (const j of JSON.parse(fs.readFileSync(WELCOMED_FILE, "utf8"))) welcomed.add(j);
} catch {}

function markWelcomed(jid) {
  welcomed.add(jid);
  try {
    fs.writeFileSync(WELCOMED_FILE, JSON.stringify([...welcomed]));
  } catch (e) {
    console.log("Could not save welcomed users:", e.message);
  }
}

// Random human-looking names for the contacts the bot saves (e.g. "Noah Carter")
const FIRST_NAMES = [
  "Noah", "Liam", "Ethan", "Lucas", "Mason", "Logan", "Jacob", "Aiden", "Caleb", "Owen",
  "Ryan", "Dylan", "Nathan", "Isaac", "Julian", "Leo", "Adrian", "Elias", "Felix", "Hugo",
  "Emma", "Olivia", "Sophia", "Mia", "Ava", "Isla", "Zoe", "Nora", "Lily", "Ella",
  "Aria", "Chloe", "Layla", "Maya", "Ruby", "Grace", "Hazel", "Ivy", "Luna", "Stella",
];
const LAST_NAMES = [
  "Carter", "Hayes", "Brooks", "Foster", "Reed", "Parker", "Bennett", "Cooper", "Ward", "Hughes",
  "Morgan", "Bell", "Murphy", "Rivera", "Cook", "Rogers", "Gray", "Price", "Jenkins", "Perry",
  "Powell", "Long", "Patterson", "Ross", "Henry", "Coleman", "Sanders", "Webb", "Fisher", "Ellis",
];

function randomContactName() {
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  return `${pick(FIRST_NAMES)} ${pick(LAST_NAMES)}`;
}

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
    const fullName = randomContactName();
    await sock.addOrEditContact(`${number}@s.whatsapp.net`, {
      fullName,
      firstName: fullName.split(" ")[0],
      saveOnPrimaryAddressbook: true,
    });
    savedContacts.add(jid);
    try {
      fs.writeFileSync(SAVED_FILE, JSON.stringify([...savedContacts]));
    } catch {}
    console.log("Contact saved:", number, "as", fullName);
  } catch (e) {
    console.log("Could not save contact:", e.message);
  } finally {
    savingNow.delete(jid);
  }
}

// Ids that identify the person who sent a message (phone number and LID forms)
function senderIds(m) {
  const base = (x) => String(x || "").split("@")[0].split(":")[0];
  return [m.key.participant, m.key.participantAlt, m.key.remoteJid, m.key.remoteJidAlt]
    .filter((x) => x && !String(x).endsWith("@g.us"))
    .map(base);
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

// Each song API returns a different JSON shape, so every one has its own parser.
// APIs are tried in this order until one gives a working audio file.
const API_TIMEOUT_MS = 25000;
const DOWNLOAD_TIMEOUT_MS = 90000;

const toNum = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const SONG_APIS = [
  {
    name: "zellrayy",
    url: (q) => `https://zellrayy.com/download/ytplaymusic?q=${q}`,
    parse: (d) =>
      d?.status && d.result
        ? {
            title: d.result.title,
            duration: toNum(d.result.duration),
            downloads: [d.result.download, d.result.stream].filter(Boolean),
          }
        : null,
  },
  {
    name: "zellrayy-v2",
    url: (q) => `https://zellrayy.com/download/ytplaymusic/v2?q=${q}`,
    parse: (d) =>
      d?.status && d.result
        ? {
            title: d.result.title,
            duration: toNum(d.result.duration),
            downloads: [d.result.download, d.result.stream].filter(Boolean),
          }
        : null,
  },
  {
    name: "nexadev",
    url: (q) => `https://api.nexadev.my.id/api/ytplay?q=${q}`,
    parse: (d) =>
      d?.status && d.data?.url
        ? {
            title: d.title,
            duration: toNum(d.duration_seconds),
            downloads: [d.data.url],
          }
        : null,
  },
  {
    name: "nexray",
    url: (q) => `https://api.nexray.eu.cc/downloader/ytplay?q=${q}`,
    parse: (d) =>
      d?.status && d.result?.download_url
        ? {
            title: d.result.title,
            duration: toNum(d.result.seconds),
            downloads: [d.result.download_url],
          }
        : null,
  },
];

async function downloadToTemp(url) {
  const res = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error("HTTP " + res.status);

  const type = String(res.headers.get("content-type") || "");
  if (/text\/html|application\/json/i.test(type)) throw new Error("not audio (" + type + ")");

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 50000) throw new Error("file too small (" + buf.length + " bytes)");

  const file = path.join(
    os.tmpdir(),
    `song_${Date.now()}_${Math.random().toString(36).slice(2)}.mp3`
  );
  fs.writeFileSync(file, buf);
  return file;
}

// Searches the APIs one by one and downloads the audio. Returns { title, duration, file } or null.
async function fetchSong(query) {
  const q = encodeURIComponent(query);

  for (const api of SONG_APIS) {
    try {
      const res = await fetch(api.url(q), { signal: AbortSignal.timeout(API_TIMEOUT_MS) });
      if (!res.ok) {
        console.log(`[${api.name}] search HTTP ${res.status}`);
        continue;
      }

      const info = api.parse(await res.json());
      if (!info || !info.downloads.length) {
        console.log(`[${api.name}] no result`);
        continue;
      }

      for (const url of info.downloads) {
        try {
          const file = await downloadToTemp(url);
          console.log(`[${api.name}] audio downloaded`);
          return { title: info.title || query, duration: info.duration, file };
        } catch (e) {
          console.log(`[${api.name}] download failed:`, e.message);
        }
      }
    } catch (e) {
      console.log(`[${api.name}] failed:`, e.message);
    }
  }
  return null;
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

// Group members to call: everyone except the bot itself.
// LID ids are preferred because WhatsApp rejects key requests for phone-number ids ("bad-request").
async function getGroupTargets(sock, groupJid) {
  const meta = await sock.groupMetadata(groupJid);
  const base = (x) => String(x || "").split("@")[0].split(":")[0];
  const selfIds = [sock.user?.id, sock.user?.lid].filter(Boolean).map(base);

  const targets = [];
  for (const p of meta.participants || []) {
    const id = String(p.id || "");
    const lid = p.lid || (id.endsWith("@lid") ? id : "");
    const pn = p.phoneNumber || p.jid || (id.endsWith("@s.whatsapp.net") ? id : "");

    const ids = [lid, pn, id].filter(Boolean).map(base);
    if (ids.some((x) => selfIds.includes(x))) continue;

    const pick = lid || pn || id;
    if (pick) targets.push(pick);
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
  "Then answer my call and enjoy the song. Send *.endcall* any time to stop it.";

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

  // Commands work with or without a space after the dot: ".play song" and ". play song"
  const cmd = /^\.\s*(play|endcall)(?:\s+([\s\S]*))?$/i.exec(text);
  const command = cmd ? cmd[1].toLowerCase() : "";
  const isPlay = command === "play";
  const isEnd = command === "endcall";
  const playQuery = isPlay ? (cmd[2] || "").trim() : "";

  // .endcall: only the person who started the current call can end it
  if (isEnd) {
    if (!currentCall) {
      await sock.sendMessage(jid, { text: "There is no active call right now." }, { quoted: m });
      return;
    }
    if (!senderIds(m).some((x) => currentCall.starterIds.includes(x))) {
      await sock.sendMessage(jid, { text: "Only the person who started the call can end it." }, { quoted: m });
      return;
    }
    currentCall.cancelRequested = true;
    if (currentCall.call) {
      try { currentCall.call.end(); } catch {}
    }
    return;
  }

  if (!isGroup) {
    // The user confirms that the bot number is saved
    if (REQUIRE_SAVE_CONTACT && !verified.has(jid) && /^(done|saved)\W*$/i.test(text)) {
      verified.add(jid);
      saveVerified();
      markWelcomed(jid);
      await sock.sendMessage(
        jid,
        { text: "Thanks! Now type *.play* and the song name.\n\nExample: .play Varnajaalam" },
        { quoted: m }
      );
      return;
    }

    // First message ever from this person: one welcome message, never repeated
    if (!welcomed.has(jid)) {
      markWelcomed(jid);
      if (REQUIRE_SAVE_CONTACT && !verified.has(jid)) {
        await sendSavePrompt(sock, jid, m);
        return;
      }
      if (HELP_ON_ANY_MESSAGE && !isPlay) {
        await sock.sendMessage(jid, { text: HELP_TEXT }, { quoted: m });
        return;
      }
    }

    // Not confirmed yet: stay quiet, except for a short answer to .play
    if (REQUIRE_SAVE_CONTACT && !verified.has(jid)) {
      if (isPlay) {
        await sock.sendMessage(
          jid,
          { text: "Please save this number in your contacts and send *done* here first. Then type *.play* and the song name." },
          { quoted: m }
        );
      }
      return;
    }
  }

  // Everything below needs a command
  if (!isPlay) return;

  const query = playQuery;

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
    if (groupTargets.length > GROUP_MAX_MEMBERS) {
      await sock.sendMessage(
        jid,
        { text: `This group is too large for a group call (maximum ${GROUP_MAX_MEMBERS + 1} members including me).` },
        { quoted: m }
      );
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
  const session = {
    endsAt: Date.now() + 120000,
    starterIds: senderIds(m),
    call: null,
    cancelRequested: false,
  };
  currentCall = session;
  let file = null;
  let ringTimer = null;
  let endTimer = null;
  let hardTimer = null;

  try {
    await sock.sendMessage(jid, { text: "Searching your song..." }, { quoted: m });

    const song = await fetchSong(query);
    if (!song) {
      await sock.sendMessage(jid, { text: "Song not found. Try a different name." }, { quoted: m });
      return;
    }
    file = song.file;

    if (session.cancelRequested) {
      await sock.sendMessage(jid, { text: "Call cancelled." }, { quoted: m });
      return;
    }

    let playSeconds = Math.min(song.duration > 0 ? song.duration : 300, MAX_SONG_SECONDS);
    session.endsAt = Date.now() + (playSeconds + 60) * 1000;

    // Use the real file length so the call ends right when the song ends
    const realSeconds = await getDuration(file);
    if (realSeconds > 0) playSeconds = Math.min(realSeconds, MAX_SONG_SECONDS);
    console.log("Song length (s):", playSeconds);
    await sock.sendMessage(
      jid,
      {
        text: isGroup
          ? `Starting a group call to play:\n${song.title}\n\nEveryone, please join the call.\n\nSend *.endcall* to stop it.`
          : `Calling you now to play:\n${song.title}\n\nPlease answer the call.\n\nSend *.endcall* to stop it.`,
      },
      { quoted: m }
    );

    if (session.cancelRequested) {
      await sock.sendMessage(jid, { text: "Call cancelled." }, { quoted: m });
      return;
    }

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
    session.call = call;
    if (session.cancelRequested) {
      try { call.end(); } catch {}
    }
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
      session.endsAt = Date.now() + Math.round(playSeconds * 1000) + END_DELAY_MS;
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

    if (session.cancelRequested) {
      await sock.sendMessage(jid, { text: "The call was ended." });
    } else if (!connected) {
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
    if (currentCall === session) currentCall = null;
    if (file) fs.unlink(file, () => {});
  }
}
