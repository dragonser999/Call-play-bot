import fs from "fs";
import QRCode from "qrcode";
import pino from "pino";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
} from "@whiskeysockets/baileys";

export const DATA = process.env.DATA_DIR || ".";
const logger = pino({ level: "silent" });

export function createLinker({ dir, keepAlive, onSocket, onLinked }) {
  const info = { linked: false, connected: false, qr: null, code: null };
  let sock = null;
  let ready = false;
  let done = false;

  async function start() {
    if (done) return;

    const { state, saveCreds } = await useMultiFileAuthState(dir);

    // The caller session only needs to be linked once, then VoipClient reuses the folder
    if (!keepAlive && state.creds.registered) {
      info.linked = true;
      done = true;
      onLinked?.();
      return;
    }

    if (state.creds.registered) info.linked = true;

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
        info.connected = true;
        info.linked = true;
        info.qr = null;
        info.code = null;
        console.log("Connected:", dir);

        if (keepAlive) {
          onSocket?.(sock);
        } else {
          // Give creds time to save, then release the session for VoipClient
          setTimeout(() => {
            done = true;
            try { sock.end(undefined); } catch {}
            onLinked?.();
          }, 4000);
        }
      }

      if (connection === "close") {
        info.connected = false;
        ready = false;
        if (done) return;

        const code = lastDisconnect?.error?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          info.linked = false;
          info.qr = null;
          fs.rmSync(dir, { recursive: true, force: true });
          console.log("Logged out, auth cleared:", dir);
        }
        setTimeout(() => start().catch((e) => console.log("Restart error:", e.message)), 2000);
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
