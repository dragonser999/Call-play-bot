import express from "express";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";
import { handlePlay } from "./callplay.js";

// Keep-alive web server for Render
const app = express();
app.get("/", (req, res) => res.send("Bot is running"));
app.listen(process.env.PORT || 3000, () => console.log("Web server started"));

// Set BOT_NUMBER in Render environment, example: 919876543210
const BOT_NUMBER = (process.env.BOT_NUMBER || "").replace(/[^0-9]/g, "");

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState("./auth");
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    browser: ["Ubuntu", "Chrome", "20.0.04"],
  });

  // Pairing code login (no QR needed for the main bot session)
  if (!sock.authState.creds.registered) {
    if (!BOT_NUMBER) {
      console.log("Set the BOT_NUMBER environment variable first.");
      return;
    }
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(BOT_NUMBER);
        console.log("PAIRING CODE:", code);
      } catch (e) {
        console.log("Pairing error:", e.message);
      }
    }, 3000);
  }

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", ({ connection, lastDisconnect }) => {
    if (connection === "open") {
      console.log("Bot connected");
    }
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code !== DisconnectReason.loggedOut) {
        console.log("Reconnecting...");
        startBot();
      } else {
        console.log("Logged out. Delete the auth folder and pair again.");
      }
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const m of messages) {
      try {
        if (!m.message || m.key.fromMe) continue;

        const body =
          m.message.conversation ||
          m.message.extendedTextMessage?.text ||
          m.message.imageMessage?.caption ||
          "";

        if (body.toLowerCase().startsWith(".play")) {
          const query = body.slice(5).trim();
          await handlePlay(sock, m, query);
        }
      } catch (e) {
        console.log("Handler error:", e);
      }
    }
  });
}

startBot();
