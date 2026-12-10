import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { createLinker, AUTH_DIR } from "./link.js";
import { startVoip, isReady } from "./callplay.js";

process.on("unhandledRejection", (e) => console.log("UNHANDLED REJECTION:", e));
process.on("uncaughtException", (e) => console.log("UNCAUGHT EXCEPTION:", e));

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Link once (QR or pair code). After that, VoipClient runs the bot and the calls on the same device.
const linker = createLinker({
  dir: AUTH_DIR,
  onLinked: () => {
    startVoip().catch((e) => console.log("startVoip error:", e.message));
  },
});

linker.start().catch((e) => console.log("Link start error:", e.message));

// Web server
const app = express();
app.use(express.json());

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/api/status", (req, res) => {
  let stage = "running";
  if (!linker.info.linked) stage = "bot";
  else if (!isReady()) stage = "starting";

  res.json({
    stage,
    qr: stage === "bot" ? linker.info.qr : null,
    code: stage === "bot" ? linker.info.code : null,
  });
});

app.post("/api/pair", async (req, res) => {
  try {
    const number = String(req.body?.number || "").replace(/[^0-9]/g, "");
    if (number.length < 8) return res.status(400).json({ error: "Enter a valid number with country code." });

    const code = await linker.requestCode(number);
    res.json({ code });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.listen(process.env.PORT || 3000, () => console.log("Web server started"));
