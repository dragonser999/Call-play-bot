import fs from "fs";
import path from "path";
import QRCode from "qrcode";
import pino from "pino";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
} from "@whiskeysockets/baileys";

export const DATA = process.env.DATA_DIR || ".";
export const AUTH_DIR = path.join(DATA, "auth");
const logger = pino({ level: "silent" });

// Pairs the number once (QR or pair code), then releases the session
// so that VoipClient can use the same auth folder.
export function createLinker({ dir, onLinked }) {
  const info = { linked: false, qr: null, code: null };
  let sock = null;
  let ready = false;
  let done = false;
  let fired = false;

  function fireLinked() {
    if (fired) return;
    fired = true;
    done = true;
    info.linked = true;
    info.qr = null;
    info.code = null;
    onLinked?.();
  }

  async function start() {
    if (done) return;

    const { state, saveCreds } = await useMultiFileAuthState(dir);

    // Already paired (saved session, or just paired and restarted)
    if (state.creds.registered) {
      fireLinked();
      return;
    }

    let version;
    try {
      version = (await fetchLatestBaileysVersion()).version;
    } catch {}

    ready = false;
    sock = makeWASocket({
      version,
      auth: state,
      logger,
      browser: Browsers.ubuntu("Chrome"),
      markOnlineOnConnect: false,
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (u) => {
      const { connection, lastDisconnect, qr } = u;

      if (qr) {
        info.qr = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
        ready = true;
      }

      if (connection === "open") {
        console.log("Paired successfully");
        const s = sock;
        setTimeout(() => {
          if (fired) return;
          done = true;
          try { s.end(undefined); } catch {}
          fireLinked();
        }, 4000);
      }

      if (connection === "close") {
        ready = false;
        if (done) return;

        const code = lastDisconnect?.error?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          info.qr = null;
          fs.rmSync(dir, { recursive: true, force: true });
        }
        setTimeout(() => start().catch((e) => console.log("Link restart error:", e.message)), 2000);
      }
    });
  }

  async function requestCode(number) {
    if (!sock || !ready) throw new Error("Not ready yet. Wait a few seconds and try again.");
    if (sock.authState.creds.registered) throw new Error("Already linked.");
    const raw = await sock.requestPairingCode(number);
    info.code = raw.match(/.{1,4}/g).join("-");
    return info.code;
  }

  return { info, start, requestCode };
}
