import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers
} from "@whiskeysockets/baileys";
import pino from "pino";
import http from "http";
import fs from "fs";

if (process.env.RESET_AUTH === "true") {
  try {
    fs.rmSync("auth", { recursive: true, force: true });
    console.log("🗑️ auth effacé");
  } catch {}
}

const AITHER_URL = process.env.AITHER_URL;
const BOT_SECRET = process.env.BOT_SECRET;
const PHONE = (process.env.PHONE || "").replace(/\D/g, "");
const PORT = process.env.PORT || 3000;

if (!AITHER_URL || !BOT_SECRET || !PHONE) {
  console.error("AITHER_URL, BOT_SECRET ou PHONE manquant");
  process.exit(1);
}

// ===== ON NE DEMANDE LE CODE QU'UNE SEULE FOIS, JAMAIS PLUS =====
let CODE_DEJA_DEMANDE = false;
let CODE_ACTUEL = null;

const histories = new Map();
let STATS = { whatsappToday: 0, appToday: 0, totalMessages: 0, suspects: 0, lastSuspect: null, lastSuspectText: null, days: {}, lastUpdate: null, whatsappStatus: "offline", lastMessageAt: null };

function getTodayKey() { return new Date().toISOString().split('T')[0]; }
function addStat(source, isSuspect, text) {
  const today = getTodayKey();
  if (!STATS.days[today]) STATS.days[today] = { wa: 0, app: 0, total: 0 };
  if (source === 'whatsapp') STATS.days[today].wa++; else STATS.days[today].app++;
  STATS.days[today].total++; STATS.totalMessages++;
  STATS.lastUpdate = new Date().toISOString(); STATS.lastMessageAt = new Date().toISOString();
  if (isSuspect) { STATS.suspects++; STATS.lastSuspect = new Date().toISOString(); STATS.lastSuspectText = text ? text.slice(0, 120) : null; }
  STATS.whatsappToday = STATS.days[today].wa; STATS.appToday = STATS.days[today].app;
}

const server = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Content-Type", "application/json");
  if (req.url === "/stats" || req.url === "/api/stats") {
    const total = STATS.whatsappToday + STATS.appToday;
    return res.end(JSON.stringify({ success: true, whatsappToday: STATS.whatsappToday, appToday: STATS.appToday, total, suspects: STATS.suspects, lastSuspect: STATS.lastSuspect, lastSuspectText: STATS.lastSuspectText, days: STATS.days, whatsappStatus: STATS.whatsappStatus, lastUpdate: STATS.lastUpdate, lastMessageAt: STATS.lastMessageAt }));
  }
  if (req.url === "/" || req.url === "/health") return res.end(JSON.stringify({ success: true, status: "AITHER BOT EN LIGNE", whatsapp: STATS.whatsappStatus }));
  res.statusCode = 404; res.end(JSON.stringify({ success: false }));
});
server.listen(PORT, () => console.log(`📊 Serveur Stats sur port ${PORT}`));

async function askAither(jid, text) {
  const recent = [...(histories.get(jid) || []), { role: "user", content: text }].slice(-10);
  const response = await fetch(AITHER_URL, { method: "POST", headers: { "Content-Type": "application/json", "x-bot-secret": BOT_SECRET }, body: JSON.stringify({ messages: recent }) });
  if (!response.ok) throw new Error("AITHER " + response.status);
  const data = await response.json();
  const reply = data?.reply?.trim();
  if (!reply) throw new Error("Réponse vide");
  histories.set(jid, [...recent, { role: "assistant", content: reply }]);
  return { reply, suspect: !!data?.suspect };
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState("auth");
  let version; try { ({ version } = await fetchLatestBaileysVersion()); } catch {}
  const sock = makeWASocket({ auth: state, ...(version ? { version } : {}), logger: pino({ level: "silent" }), browser: Browsers.ubuntu("Chrome") });
  sock.ev.on("creds.update", saveCreds);

  async function askPairingCode() {
    // SI ON A DÉJÀ DEMANDÉ, ON NE REDEMANDE JAMAIS
    if (CODE_DEJA_DEMANDE) {
      console.log("Code déjà demandé, j'attends que tu le tapes :", CODE_ACTUEL);
      return;
    }
    if (sock.authState.creds.registered) return;
    CODE_DEJA_DEMANDE = true;
    try {
      const code = await sock.requestPairingCode(PHONE);
      CODE_ACTUEL = code;
      console.log("========================================");
      console.log("CODE DE JUMELAGE :", code);
      console.log("NE FERME PAS CETTE PAGE, TAPE CE CODE");
      console.log("========================================");
    } catch (e) {
      console.error("Erreur code :", e.message);
      CODE_DEJA_DEMANDE = false;
    }
  }

  // On demande UNE FOIS après 3 secondes, et jamais plus
  setTimeout(askPairingCode, 3000);

  sock.ev.on("connection.update", async ({ connection, lastDisconnect }) => {
    if (connection === "open") {
      console.log("✅ Connecté à WhatsApp");
      STATS.whatsappStatus = "online";
    }
    if (connection === "close") {
      STATS.whatsappStatus = "offline";
      const status = lastDisconnect?.error?.output?.statusCode;
      console.log("Connexion fermée, code:", status);
      if (status === DisconnectReason.loggedOut) {
        console.log("Déconnecté, j'efface auth...");
        try { fs.rmSync("auth", { recursive: true, force: true }); } catch {}
        CODE_DEJA_DEMANDE = false;
        CODE_ACTUEL = null;
        setTimeout(start, 5000);
        return;
      }
      // Si on n'est PAS encore connecté, on NE relance PAS un nouveau bot
      // On garde le même socket, le même code
      if (!sock.authState.creds.registered) {
        console.log("Pas encore lié, je garde le même code :", CODE_ACTUEL, "- ne redemande pas");
        return;
      }
      console.log("Reconnexion dans 5s...");
      setTimeout(start, 5000);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      try {
        const jid = msg.key.remoteJid;
        if (!jid || msg.key.fromMe || jid.endsWith("@g.us") || jid.endsWith("@broadcast")) continue;
        const text = msg.message?.conversation || msg.message?.extendedTextMessage?.text;
        if (!text || text.length > 2000) continue;
        await sock.sendPresenceUpdate("composing", jid);
        const result = await askAither(jid, text.trim());
        addStat('whatsapp', result.suspect, text.trim());
        await sock.sendMessage(jid, { text: result.reply });
      } catch (e) { console.error("Erreur :", e.message); }
    }
  });
}

start();