import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { createLinker, DATA } from "./link.js";
import { handleMessage, connectVoip } from "./callplay.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Step 1: the bot itself (keeps its socket and handles messages)
let callerStarted = false;

const caller = createLinker({
  dir: path.join(DATA, "voip_auth"),
  keepAlive: false,
  onLinked: () => {
    connectVoip().catch((e) => console.log("VoIP connect error:", e.message));
  },
});

const bot = createLinker({
  dir: path.join(DATA, "auth"),
  keepAlive: true,
  onSocket: (sock) => {
    sock.ev.on("messages.upsert", ({ messages, type }) => {
      if (type !== "notify") return;
      for (const m of messages) {
        if (!m.message || m.key.fromMe) continue;
        // Not awaited on purpose, so other users still get the "please wait" reply during a call
        handleMessage(sock, m).catch((e) => console.log("Handler error:", e));
      }
    });

    // Step 2 starts after the bot is connected
    if (!callerStarted) {
      callerStarted = true;
      caller.start().catch((e) => console.log("Caller start error:", e.message));
    }
  },
});

bot.start().catch((e) => console.log("Bot start error:", e.message));

// Web server
const app = express();
app.use(express.json());

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/api/status", (req, res) => {
  let stage = "running";
  if (!bot.info.linked) stage = "bot";
  else if (!caller.info.linked) stage = "caller";

  const target = stage === "bot" ? bot.info : stage === "caller" ? caller.info : null;

  res.json({
    stage,
    qr: target ? target.qr : null,
    code: target ? target.code : null,
  });
});

app.post("/api/pair", async (req, res) => {
  try {
    const target = req.body?.target;
    const number = String(req.body?.number || "").replace(/[^0-9]/g, "");
    if (number.length < 8) return res.status(400).json({ error: "Enter a valid number with country code." });

    const linker = target === "caller" ? caller : bot;
    const code = await linker.requestCode(number);
    res.json({ code });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.listen(process.env.PORT || 3000, () => console.log("Web server started"));
