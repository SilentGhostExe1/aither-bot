import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers
} from "@whiskeysockets/baileys";
import pino from "pino";

const AITHER_URL = process.env.AITHER_URL;
const BOT_SECRET = process.env.BOT_SECRET;
const PHONE = (process.env.PHONE || "").replace(/\D/g, "");

if (!AITHER_URL || !BOT_SECRET || !PHONE) {
  console.error("AITHER_URL, BOT_SECRET ou PHONE manquant dans .env");
  process.exit(1);
}

const histories = new Map();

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
  return reply;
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

    if (connection === "open") console.log("✅ Connecté à WhatsApp");

    if (connection === "close") {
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
        const reply = await askAither(jid, text.trim());
        await sock.sendMessage(jid, { text: reply });
      } catch (e) {
        console.error("Erreur :", e.message);
      }
    }
  });
}

start();