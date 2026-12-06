import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  Browsers
} from "@whiskeysockets/baileys";
import pino from "pino";
import http from "http";
import fs from "fs";
import path from "path";

// ===== PERSISTANCE RAILWAY VOLUME =====
const DATA_DIR = process.env.DATA_DIR || "/data";
const AUTH_DIR = path.join(DATA_DIR, "auth");
const STATS_FILE = path.join(DATA_DIR, "stats.json");

// Si /data n'existe pas (en local), on utilise le dossier local
let USE_DATA_DIR = DATA_DIR;
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
} catch {
  USE_DATA_DIR = ".";
  console.log("⚠️ /data non dispo, utilisation dossier local");
}
const FINAL_AUTH_DIR = USE_DATA_DIR === "." ? "auth" : AUTH_DIR;
const FINAL_STATS_FILE = USE_DATA_DIR === "." ? "stats.json" : STATS_FILE;

if (process.env.RESET_AUTH === "true") {
  try {
    fs.rmSync(FINAL_AUTH_DIR, { recursive: true, force: true });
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

console.log("PHONE utilisé:", PHONE);
console.log("AUTH_DIR:", FINAL_AUTH_DIR);
console.log("STATS_FILE:", FINAL_STATS_FILE);

let CODE_DEJA_DEMANDE = false;
let CODE_ACTUEL = null;
let RETRY_COUNT = 0;

const histories = new Map();

// ===== STATS PERSISTANTES =====
let STATS = { whatsappToday: 0, appToday: 0, totalMessages: 0, suspects: 0, lastSuspect: null, lastSuspectText: null, days: {}, lastUpdate: null, whatsappStatus: "offline", lastMessageAt: null };

function saveStats() {
  try {
    fs.mkdirSync(path.dirname(FINAL_STATS_FILE), { recursive: true });
    fs.writeFileSync(FINAL_STATS_FILE, JSON.stringify(STATS));
  } catch (e) { console.error("Erreur save stats:", e.message); }
}

function loadStats() {
  try {
    if (fs.existsSync(FINAL_STATS_FILE)) {
      const loaded = JSON.parse(fs.readFileSync(FINAL_STATS_FILE, "utf8"));
      STATS = { ...STATS, ...loaded };
      console.log("📊 Stats restaurées depuis", FINAL_STATS_FILE, "total:", STATS.totalMessages);
      const today = getTodayKey();
      if (STATS.days[today]) {
        STATS.whatsappToday = STATS.days[today].wa || 0;
        STATS.appToday = STATS.days[today].app || 0;
      } else {
        STATS.whatsappToday = 0;
        STATS.appToday = 0;
      }
    }
  } catch (e) { console.error("Erreur load stats:", e.message); }
}
loadStats();

function getTodayKey() { return new Date().toISOString().split('T')[0]; }
function addStat(source, isSuspect, text) {
  const today = getTodayKey();
  if (!STATS.days[today]) STATS.days[today] = { wa: 0, app: 0, total: 0 };
  if (source === 'whatsapp') STATS.days[today].wa++; else STATS.days[today].app++;
  STATS.days[today].total++; STATS.totalMessages++;
  STATS.lastUpdate = new Date().toISOString(); STATS.lastMessageAt = new Date().toISOString();
  if (isSuspect) { STATS.suspects++; STATS.lastSuspect = new Date().toISOString(); STATS.lastSuspectText = text ? text.slice(0, 120) : null; }
  STATS.whatsappToday = STATS.days[today].wa; STATS.appToday = STATS.days[today].app;
  saveStats();
}

// ===== DETECTION LOCALE DE SECOURS =====
function detectSuspectLocal(text) {
  if (!text) return false;
  const t = text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const mots = [
    "ne dis a personne",
    "ne dis pas",
    "ne le dis pas",
    "supprime nos messages",
    "supprime",
    "garde ca secret",
    "secret",
    "on se voit seul",
    "seul demain",
    "apres l'ecole",
    "apres l ecole",
    "je t'offre un cadeau",
    "envoie moi une photo",
    "tes parents doivent pas savoir"
  ];
  return mots.some(m => t.includes(m));
}

const server = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-bot-secret");
  res.setHeader("Content-Type", "application/json");

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    return res.end();
  }

  // ===== CORRIGÉ : APP - NE BLOQUE PLUS SUR AITHER =====
  if (req.method === "POST" && (req.url === "/api/app-message" || req.url === "/app-message")) {
    let body = "";
    req.on("data", chunk => body += chunk);
    req.on("end", async () => {
      try {
        let parsed = {};
        try { parsed = JSON.parse(body || "{}"); } catch {}
        let text = parsed.text || parsed.message || parsed.content || parsed.prompt || "";
        console.log("📱 Message App reçu:", text.slice(0, 80));

        // 1. DETECTION LOCALE D'ABORD - instantané, ne bloque jamais
        let isSuspect = detectSuspectLocal(text);
        console.log("APP - Suspect local ? :", isSuspect);

        // 2. ON SAUVE TOUT DE SUITE
        addStat('app', isSuspect, text);
        console.log("APP - Stats sauvées, suspects =", STATS.suspects);

        // 3. On essaie AITHER après, avec timeout
        let aitherReply = null;
        try {
          console.log("APP - J'appelle AITHER...");
          const result = await askAither("app-" + (parsed.userId || parsed.user || "user"), text);
          aitherReply = result.reply;
          console.log("APP - AITHER a répondu, suspect AITHER =", result.suspect);
          if (result.suspect && !isSuspect) {
            STATS.suspects++;
            STATS.lastSuspect = new Date().toISOString();
            STATS.lastSuspectText = text.slice(0, 120);
            saveStats();
            isSuspect = true;
            console.log("APP - Corrigé par AITHER, suspects =", STATS.suspects);
          }
        } catch (e) {
          console.log("APP - AITHER n'a pas répondu:", e.message);
        }

        return res.end(JSON.stringify({ success: true, suspect: isSuspect, reply: aitherReply, appToday: STATS.appToday, total: STATS.whatsappToday + STATS.appToday }));
      } catch (e) {
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  // ===== CORRIGÉ : WHATSAPP MANUEL AUSSI =====
  if (req.method === "POST" && req.url === "/api/whatsapp-message") {
    let body = "";
    req.on("data", chunk => body += chunk);
    req.on("end", async () => {
      try {
        let parsed = {};
        try { parsed = JSON.parse(body || "{}"); } catch {}
        let text = parsed.text || parsed.message || "";
        let isSuspect = detectSuspectLocal(text);
        try {
          const result = await askAither("wa-manual-" + (parsed.userId || "user"), text);
          if (result.suspect) isSuspect = true;
        } catch {
          // on garde le local
        }
        addStat('whatsapp', isSuspect, text);
        return res.end(JSON.stringify({ success: true, suspect: isSuspect }));
      } catch (e) {
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  if (req.url === "/stats" || req.url === "/api/stats") {
    const total = STATS.whatsappToday + STATS.appToday;
    const pctApp = total ? Math.round(STATS.appToday / total * 100) : 0;
    const pctWa = total ? 100 - pctApp : 0;
    return res.end(JSON.stringify({ success: true, whatsappToday: STATS.whatsappToday, appToday: STATS.appToday, total, pctWa, pctApp, suspects: STATS.suspects, lastSuspect: STATS.lastSuspect, lastSuspectText: STATS.lastSuspectText, days: STATS.days, whatsappStatus: STATS.whatsappStatus, lastUpdate: STATS.lastUpdate, lastMessageAt: STATS.lastMessageAt }));
  }
  if (req.url === "/" || req.url === "/health") return res.end(JSON.stringify({ success: true, status: "AITHER BOT EN LIGNE", whatsapp: STATS.whatsappStatus }));
  res.statusCode = 404; res.end(JSON.stringify({ success: false }));
});
server.listen(PORT, () => console.log(`📊 Serveur Stats sur port ${PORT}`));

// ===== CORRIGÉ : AVEC TIMEOUT 8s =====
async function askAither(jid, text) {
  const recent = [...(histories.get(jid) || []), { role: "user", content: text }].slice(-10);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(AITHER_URL, { method: "POST", headers: { "Content-Type": "application/json", "x-bot-secret": BOT_SECRET }, body: JSON.stringify({ messages: recent }), signal: controller.signal });
    if (!response.ok) throw new Error("AITHER " + response.status);
    const data = await response.json();
    const reply = data?.reply?.trim();
    if (!reply) throw new Error("Réponse vide");
    histories.set(jid, [...recent, { role: "assistant", content: reply }]);
    return { reply, suspect: !!data?.suspect };
  } finally {
    clearTimeout(timeout);
  }
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(FINAL_AUTH_DIR);
  // Version actuelle de WhatsApp Web (évite l'erreur 405 « version refusée »)
  let version;
  try {
    const web = await fetchLatestWaWebVersion();
    version = web.version;
    console.log("Version WhatsApp Web :", version.join("."), web.isLatest ? "(à jour)" : "(version par défaut, vérification impossible)");
  } catch (e) {
    console.log("Version WhatsApp introuvable, version par défaut utilisée :", e.message);
  }
  const sock = makeWASocket({ auth: state, ...(version ? { version } : {}), logger: pino({ level: "silent" }), browser: Browsers.ubuntu("Chrome") });
  sock.ev.on("creds.update", saveCreds);

  async function askPairingCode() {
    if (CODE_DEJA_DEMANDE) {
      console.log("Code déjà demandé, j'attends :", CODE_ACTUEL);
      return;
    }
    if (sock.authState.creds.registered) return;

    CODE_DEJA_DEMANDE = true;
    console.log("J'attends 20s que WhatsApp soit prêt... UNE SEULE tentative");
    await new Promise(r => setTimeout(r, 20000));
    if (sock.authState.creds.registered) return;

    try {
      const code = await sock.requestPairingCode(PHONE);
      CODE_ACTUEL = code;
      console.log("========================================");
      console.log("CODE DE JUMELAGE :", code);
      console.log("TAPE CE CODE VITE DANS WHATSAPP");
      console.log("========================================");
    } catch (e) {
      console.error("Erreur code :", e.message);
      console.log("STOP. Je ne réessaie PAS tout seul.");
      console.log("Ne fais pas Redeploy. Attends 24h et réessaie UNE fois.");
    }
  }

  sock.ev.on("connection.update", async ({ connection, lastDisconnect }) => {
    if (connection === "connecting" && !sock.authState.creds.registered) {
      askPairingCode();
    }

    if (connection === "open") {
      console.log("✅ Connecté à WhatsApp");
      RETRY_COUNT = 0;
      STATS.whatsappStatus = "online";
      saveStats();
    }
    if (connection === "close") {
      STATS.whatsappStatus = "offline";
      saveStats();
      const status = lastDisconnect?.error?.output?.statusCode;
      console.log("Connexion fermée, code:", status);
      if (status === DisconnectReason.loggedOut) {
        console.log("Déconnecté, j'efface auth...");
        try { fs.rmSync(FINAL_AUTH_DIR, { recursive: true, force: true }); } catch {}
        CODE_DEJA_DEMANDE = false;
        CODE_ACTUEL = null;
        setTimeout(start, 5000);
        return;
      }
      if (!sock.authState.creds.registered) {
        // Pas encore lié : on réessaie lentement (10, 20, 30... jusqu'à 60 min)
        // pour ne pas être bloqué par WhatsApp.
        RETRY_COUNT++;
        const delayMin = Math.min(10 * RETRY_COUNT, 60);
        console.log("Pas encore lié. Nouvelle tentative dans " + delayMin + " min.");
        CODE_DEJA_DEMANDE = false;
        setTimeout(start, delayMin * 60 * 1000);
        return;
      }
      RETRY_COUNT = 0;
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
        // Sécurité : si AITHER dit non mais local dit oui, on compte quand même
        const localSuspect = detectSuspectLocal(text.trim());
        addStat('whatsapp', result.suspect || localSuspect, text.trim());
        await sock.sendMessage(jid, { text: result.reply });
      } catch (e) { console.error("Erreur :", e.message); }
    }
  });
}

start();
