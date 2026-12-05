import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers
} from "@whiskeysockets/baileys";
import pino from "pino";
import http from "http";

const AITHER_URL = process.env.AITHER_URL;
const BOT_SECRET = process.env.BOT_SECRET;
const PHONE = (process.env.PHONE || "").replace(/\D/g, "");
const PORT = process.env.PORT || 3000;

if (!AITHER_URL || !BOT_SECRET || !PHONE) {
  console.error("AITHER_URL, BOT_SECRET ou PHONE manquant dans .env");
  process.exit(1);
}

const histories = new Map();

// ===== ===== ===== AITHER STATS - RAILWAY GARDE TOUT ===== ===== =====
// Railway reste toujours en ligne, donc c'est lui le carnet de stats
let STATS = {
  whatsappToday: 0,
  appToday: 0,
  totalMessages: 0,
  suspects: 0,
  lastSuspect: null,
  lastSuspectText: null,
  days: {},
  lastUpdate: null,
  whatsappStatus: "offline",
  lastMessageAt: null
};

function getTodayKey() {
  return new Date().toISOString().split('T')[0];
}

function addStat(source, isSuspect, text) {
  const today = getTodayKey();
  if (!STATS.days[today]) STATS.days[today] = { wa: 0, app: 0, total: 0 };
  if (source === 'whatsapp') {
    STATS.whatsappToday = STATS.days[today].wa + 1;
    STATS.days[today].wa++;
  } else {
    STATS.appToday = STATS.days[today].app + 1;
    STATS.days[today].app++;
  }
  STATS.days[today].total++;
  STATS.totalMessages++;
  STATS.lastUpdate = new Date().toISOString();
  STATS.lastMessageAt = new Date().toISOString();

  if (isSuspect) {
    STATS.suspects++;
    STATS.lastSuspect = new Date().toISOString();
    STATS.lastSuspectText = text ? text.slice(0, 120) : null;
    console.log("🚨 SUSPECT DÉTECTÉ:", STATS.lastSuspectText);
  }
  // Recalcule pour être sûr que whatsappToday = aujourd'hui
  STATS.whatsappToday = STATS.days[today].wa;
  STATS.appToday = STATS.days[today].app;
}

// ===== Serveur HTTP pour la page Stats =====
const server = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Content-Type", "application/json");

  if (req.url === "/stats" || req.url === "/api/stats") {
    const total = STATS.whatsappToday + STATS.appToday;
    return res.end(JSON.stringify({
      success: true,
      whatsappToday: STATS.whatsappToday,
      appToday: STATS.appToday,
      total: total,
      pctWa: total ? Math.round(STATS.whatsappToday / total * 100) : 0,
      pctApp: total ? Math.round(STATS.appToday / total * 100) : 0,
      suspects: STATS.suspects,
      lastSuspect: STATS.lastSuspect,
      lastSuspectText: STATS.lastSuspectText,
      days: STATS.days,
      whatsappStatus: STATS.whatsappStatus,
      lastUpdate: STATS.lastUpdate,
      lastMessageAt: STATS.lastMessageAt
    }));
  }

  if (req.url === "/" || req.url === "/health") {
    return res.end(JSON.stringify({ success: true, status: "AITHER BOT EN LIGNE", whatsapp: STATS.whatsappStatus }));
  }

  res.statusCode = 404;
  res.end(JSON.stringify({ success: false, error: "Not found" }));
});

server.listen(PORT, () => console.log(`📊 Serveur Stats sur port ${PORT} - /stats`));
// ===== ===== ===== FIN STATS ===== ===== =====

async function askAither(jid, text) {
  const recent = [
    ...(histories.get(jid) || []),
    { role: "user", content: text }
  ].slice(-10);

  const response = await fetch(AITHER_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-bot-secret": BOT_SECRET
    },
    body: JSON.stringify({ messages: recent })
  });

  if (!response.ok) throw new Error("AITHER " + response.status);

  const data = await response.json();
  const reply = data?.reply?.trim();
  if (!reply) throw new Error("Réponse vide");

  histories.set(jid, [...recent, { role: "assistant", content: reply }]);
  // On renvoie aussi si c'est suspect (le cerveau Vercel l'a décidé)
  return { reply, suspect: !!data?.suspect, statsFromVercel: data?.stats };
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState("auth");

  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {}

  const sock = makeWASocket({
    auth: state,
    ...(version ? { version } : {}),
    logger: pino({ level: "silent" }),
    browser: Browsers.ubuntu("Chrome")
  });

  sock.ev.on("creds.update", saveCreds);

  let pairingAsked = false;

  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr && !sock.authState.creds.registered && !pairingAsked) {
      pairingAsked = true;
      try {
        const code = await sock.requestPairingCode(PHONE);
        console.log("CODE DE JUMELAGE :", code);
      } catch (e) {
        console.error("Impossible d'obtenir le code :", e.message);
      }
    }

    if (connection === "open") {
      console.log("✅ Connecté à WhatsApp");
      STATS.whatsappStatus = "online";
    }

    if (connection === "close") {
      STATS.whatsappStatus = "offline";
      const status = lastDisconnect?.error?.output?.statusCode;
      if (status === DisconnectReason.loggedOut) {
        console.log("Déconnecté. Supprime le dossier auth puis relance.");
        process.exit(1);
      }
      console.log("Connexion fermée, reconnexion...");
      setTimeout(start, 3000);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const msg of messages) {
      try {
        const jid = msg.key.remoteJid;
        if (
          !jid ||
          msg.key.fromMe ||
          jid.endsWith("@g.us") ||
          jid.endsWith("@broadcast")
        ) continue;

        const text =
          msg.message?.conversation ||
          msg.message?.extendedTextMessage?.text;
        if (!text || text.length > 2000) continue;

        await sock.sendPresenceUpdate("composing", jid);
        const result = await askAither(jid, text.trim());
        
        // ===== STATS : On compte le message + suspect =====
        addStat('whatsapp', result.suspect, text.trim());

        await sock.sendMessage(jid, { text: result.reply });
      } catch (e) {
        console.error("Erreur :", e.message);
      }
    }
  });
}

start();