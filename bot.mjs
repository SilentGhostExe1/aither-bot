import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  Browsers,
  downloadContentFromMessage
} from "@whiskeysockets/baileys";
import pino from "pino";
import http from "http";
import fs from "fs";
import path from "path";
import sharp from "sharp";

// ===== PERSISTANCE RAILWAY VOLUME =====
const DATA_DIR = process.env.DATA_DIR || "/data";
const AUTH_DIR = path.join(DATA_DIR, "auth");
const STATS_FILE = path.join(DATA_DIR, "stats.json");
const PENDING_FILE = path.join(DATA_DIR, "pending.json");

let USE_DATA_DIR = DATA_DIR;
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
} catch {
  USE_DATA_DIR = ".";
  console.log("⚠️ /data non dispo, utilisation dossier local");
}
const FINAL_AUTH_DIR = USE_DATA_DIR === "." ? "auth" : AUTH_DIR;
const FINAL_STATS_FILE = USE_DATA_DIR === "." ? "stats.json" : STATS_FILE;
const FINAL_PENDING_FILE = USE_DATA_DIR === "." ? "pending.json" : PENDING_FILE;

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

// ===== CONFIG MODÉRATION IA =====
const MODERATION_API_URL = process.env.MODERATION_API_URL ||
  "https://api.groq.com/openai/v1/chat/completions";
const MODERATION_API_KEY = process.env.MODERATION_API_KEY ||
  process.env.GROQ_API_KEY;
const MODERATION_MODELS = ["openai/gpt-oss-20b", "openai/gpt-oss-120b"];
const MODERATION_TIMEOUT_MS = 6000;

// ===== CONFIG IMAGE - LAB UNIQUEMENT - FLUX via Hugging Face =====
const HF_API_KEY = process.env.HF_API_KEY;
const HF_MODEL = "black-forest-labs/FLUX.1-schnell";

if (!AITHER_URL || !BOT_SECRET || !PHONE) {
  console.error("AITHER_URL, BOT_SECRET ou PHONE manquant");
  process.exit(1);
}

if (!MODERATION_API_KEY) {
  console.warn("⚠️ MODERATION_API_KEY / GROQ_API_KEY absent — la modération IA ne fonctionnera pas (fallback local uniquement)");
}
if (!HF_API_KEY) {
  console.warn("⚠️ HF_API_KEY absent — génération d'image LAB (FLUX) ne fonctionnera pas.");
}

console.log("PHONE utilisé:", PHONE);
console.log("AUTH_DIR:", FINAL_AUTH_DIR);
console.log("STATS_FILE:", FINAL_STATS_FILE);
console.log("PENDING_FILE:", FINAL_PENDING_FILE);
console.log("MODERATION_MODELS:", MODERATION_MODELS.join(" -> "));
console.log("IMAGE LAB:", HF_MODEL, "| HF Key:", HF_API_KEY ? "OK ✅" : "MANQUANTE ❌");

let CODE_DEJA_DEMANDE = false;
let CODE_ACTUEL = null;
let RETRY_COUNT = 0;
let IS_PROCESSING_PENDING = false;

const histories = new Map();

const ONLINE_WINDOW_MS = 5 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SUSPECT_LOG = 100;

// ===== VRAIE GÉNÉRATION D'IMAGE - LAB UNIQUEMENT - FLUX =====
function detectImageGenRequest(text) {
  if (!text) return null;
  const t = text.toLowerCase();
  const keywords = ["génère une image", "genere une image", "générer une image", "generate image", "crée une image", "cree une image", "créer une image", "dessine", "draw", "génère", "genere", "generate an image", "create an image", "make an image", "une image de", "une image :"];
  const isImage = keywords.some(k => t.includes(k));
  if (!isImage) return null;
  let prompt = text
    .replace(/\[.*?\]/g, "")
    .replace(/génère une image.*?:/i, "")
    .replace(/genere une image.*?:/i, "")
    .replace(/générer une image.*?:/i, "")
    .replace(/generate an image.*?:/i, "")
    .replace(/generate image.*?:/i, "")
    .replace(/crée une image.*?:/i, "")
    .replace(/cree une image.*?:/i, "")
    .replace(/créer une image.*?:/i, "")
    .replace(/génère une image/i, "")
    .replace(/genere une image/i, "")
    .replace(/generate image/i, "")
    .replace(/crée une image/i, "")
    .replace(/dessine/i, "")
    .replace(/draw/i, "")
    .replace(/Message: /i, "")
    .replace(/Message de l'utilisateur: /i, "")
    .replace(/Utilisateur:.*?\n/g, "")
    .trim();
  const lines = prompt.split("\n").map(l => l.trim()).filter(l => l.length > 3 && !l.toLowerCase().startsWith("projet:") && !l.toLowerCase().startsWith("utilisateur:") && !l.toLowerCase().startsWith("modèle") && !l.toLowerCase().startsWith("langue") && !l.toLowerCase().startsWith("température") && !l.toLowerCase().startsWith("à propos") && !l.toLowerCase().startsWith("tu connais"));
  if (lines.length > 0) prompt = lines[lines.length - 1];
  if (prompt.length < 3) prompt = "A beautiful futuristic city";
  return prompt;
}

async function generateRealImage(prompt) {
  if (!HF_API_KEY) {
    console.log("❌ HF_API_KEY manquant - impossible de générer une vraie image LAB");
    return null;
  }
  const enhancedPrompt = `${prompt}, high quality, detailed, professional photography, sharp, vibrant colors`;
  try {
    console.log("🎨 [FLUX LAB] Génération:", enhancedPrompt);
    const res = await fetch(`https://api-inference.huggingface.co/models/${HF_MODEL}`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${HF_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ inputs: enhancedPrompt })
    });
    if (!res.ok) {
      console.log("❌ [FLUX LAB] Erreur HTTP:", res.status, "- on essaie SDXL");
      const res2 = await fetch(`https://api-inference.huggingface.co/models/stabilityai/stable-diffusion-xl-base-1.0`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${HF_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ inputs: enhancedPrompt })
      });
      if (!res2.ok) {
        console.log("❌ [SDXL LAB] Erreur HTTP:", res2.status);
        return null;
      }
      const buf2 = Buffer.from(await res2.arrayBuffer());
      if (buf2.length < 5000) return null;
      return `data:image/jpeg;base64,${buf2.toString("base64")}`;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 5000) {
      console.log("❌ [FLUX LAB] Réponse trop petite:", buf.toString().slice(0, 300));
      return null;
    }
    console.log("✅ [FLUX LAB] Image générée, taille:", buf.length);
    return `data:image/jpeg;base64,${buf.toString("base64")}`;
  } catch (e) {
    console.error("❌ [FLUX LAB] Erreur:", e.message);
    return null;
  }
}

// ===== RETOUCHE PHOTO LOCALE (sharp) =====
function detectImageCommand(caption) {
  if (!caption) return null;
  const c = caption.toLowerCase().trim();
  if (/^(net|nett|sharp|nettoie|améliore|ameliore|hd|qualité|qualite)/i.test(c)) return "hd";
  if (/(cinéma|cinema|movie|film)/i.test(c)) return "cinema";
  if (/(vibrant|vif|couleur|coloré|colore)/i.test(c)) return "vibrant";
  if (/(noir|bw|black.?white|n&b)/i.test(c)) return "bw";
  if (/(portrait|visage|face|selfie|peau)/i.test(c)) return "portrait";
  return null;
}

function detectEditIntent(caption) {
  if (!caption) return false;
  const c = caption.toLowerCase();
  const editKeywords = [
    "ajoute", "ajouter", "mets", "mettre", "enlève", "enlever", "supprime", "supprimer",
    "change", "changer", "modifie", "modifier", "transforme", "transformer",
    "remplace", "remplacer", "colore", "colorie", "mets une", "mets un",
    "ajoute une", "ajoute un", "à côté", "a coté", "derrière", "devant",
    "add", "remove", "change", "put", "place", "make it", "turn it into"
  ];
  return editKeywords.some(kw => c.includes(kw));
}

async function detectImageIntentAI(text) {
  if (!text || !text.trim()) return null;
  if (!MODERATION_API_KEY) return null;
  const systemPrompt = `Tu es un routeur d'intention pour un bot WhatsApp.
L'utilisateur a envoyé une image accompagnée de ce texte : "${text.replace(/"/g, '\\"')}"
L'utilisateur demande-t-il de MODIFIER, RETOUCHER ou AMÉLIORER cette image ?
Si OUI, choisis le style le plus approprié parmi :
- "hd" (pour : plus nette, meilleure qualité, flou, agrandir, upscale, clearer)
- "cinema" (pour : style film, cinéma, colorimétrie chaude, cinematic)
- "vibrant" (pour : couleurs vives, éclatant, pop, colorful)
- "bw" (pour : noir et blanc, monochrome, black and white)
- "portrait" (pour : visage, selfie, adoucir la peau, stylé, beau, beautiful, style, hot, sexy, attirant)
- "none" (si l'utilisateur demande juste ce qu'il y a sur la photo, ou parle d'autre chose)
Réponds UNIQUEMENT en JSON valide, sans markdown :
{"isEdit": true|false, "style": "hd|cinema|vibrant|bw|portrait|none"}
`;
  try {
    const res = await fetch(MODERATION_API_URL, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${MODERATION_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: "openai/gpt-oss-20b",
        messages: [{ role: "user", content: systemPrompt }],
        response_format: { type: "json_object" },
        temperature: 0,
        max_tokens: 50
      })
    });
    if (!res.ok) return null;
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) return null;
    const parsed = JSON.parse(content);
    if (parsed.isEdit && parsed.style !== "none") {
      console.log("[IMAGE INTENT] Détecté par IA:", parsed.style);
      return parsed.style;
    }
    return null;
  } catch (e) {
    console.error("[IMAGE INTENT] Erreur:", e.message);
    return null;
  }
}

async function processImage(buffer, command) {
  let pipeline = sharp(buffer, { failOn: "none" }).rotate();
  const meta = await sharp(buffer).metadata();
  if (meta.width > 2048 || meta.height > 2048) {
    pipeline = pipeline.resize(2048, 2048, { fit: "inside", withoutEnlargement: true });
  }
  switch (command) {
    case "hd":
      pipeline = pipeline.sharpen({ sigma: 1.4, m1: 1.2, m2: 0.6 }).normalize().modulate({ saturation: 1.15, brightness: 1.02 }).linear(1.05, -5);
      break;
    case "cinema":
      const vignetteSvg = Buffer.from(
        `<svg width="100%" height="100%" viewBox="0 0 1000 1000" preserveAspectRatio="none">
          <defs>
            <radialGradient id="v" cx="50%" cy="50%" r="70%">
              <stop offset="60%" stop-color="#000" stop-opacity="0"/>
              <stop offset="100%" stop-color="#000" stop-opacity="0.25"/>
            </radialGradient>
          </defs>
          <rect width="100%" height="100%" fill="url(#v)"/>
        </svg>`
      );
      pipeline = pipeline.modulate({ saturation: 1.1, brightness: 1.05 }).linear(1.15, -10).composite([{ input: vignetteSvg, blend: 'multiply' }]).sharpen({ sigma: 0.8 });
      break;
    case "vibrant":
      pipeline = pipeline.modulate({ saturation: 1.45, brightness: 1.05 }).sharpen({ sigma: 1.0 });
      break;
    case "bw":
      pipeline = pipeline.grayscale().linear(1.25, -25).sharpen({ sigma: 1.2 });
      break;
    case "portrait":
      pipeline = pipeline.modulate({ brightness: 1.03, saturation: 1.1 }).sharpen({ sigma: 0.7, m1: 0.8, m2: 0.3 });
      break;
    default:
      pipeline = pipeline.sharpen({ sigma: 1.0 });
  }
  return pipeline.jpeg({ quality: 92 }).toBuffer();
}

// ===== FILE DES MESSAGES NON RÉPONDUS PENDANT LA PANNE =====
let PENDING = [];
function loadPending() {
  try {
    if (fs.existsSync(FINAL_PENDING_FILE)) {
      const loaded = JSON.parse(fs.readFileSync(FINAL_PENDING_FILE, "utf8"));
      if (Array.isArray(loaded)) PENDING = loaded;
    }
  } catch (e) { console.error("Erreur load pending:", e.message); }
  console.log("📩 Pending restaurés:", PENDING.length);
}
function savePending() {
  try {
    fs.mkdirSync(path.dirname(FINAL_PENDING_FILE), { recursive: true });
    fs.writeFileSync(FINAL_PENDING_FILE, JSON.stringify(PENDING));
  } catch (e) { console.error("Erreur save pending:", e.message); }
}
function addPending(jid, text, mediaType = null) {
  PENDING = PENDING.filter(p => p.jid !== jid);
  PENDING.push({ jid, text, mediaType, at: new Date().toISOString() });
  savePending();
  console.log("📩 Message mis en attente pour", jid, ":", text.slice(0, 60));
}
loadPending();

// ===== STATS PERSISTANTES =====
let STATS = {
  whatsappToday: 0,
  appToday: 0,
  totalMessages: 0,
  suspects: 0,
  lastSuspect: null,
  lastSuspectText: null,
  lastSuspectCategory: null,
  lastSuspectSeverity: null,
  lastSuspectReason: null,
  lastSuspectSource: null,
  suspectLog: [],
  days: {},
  lastUpdate: null,
  whatsappStatus: "offline",
  lastMessageAt: null,
  users: { app: {}, whatsapp: {} }
};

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
      if (!STATS.users || typeof STATS.users !== "object") {
        STATS.users = { app: {}, whatsapp: {} };
      } else {
        if (!STATS.users.app) STATS.users.app = {};
        if (!STATS.users.whatsapp) STATS.users.whatsapp = {};
      }
      if (!Array.isArray(STATS.suspectLog)) STATS.suspectLog = [];
      console.log("📊 Stats restaurées | total:", STATS.totalMessages,
        "| users app:", Object.keys(STATS.users.app).length,
        "| users WA:", Object.keys(STATS.users.whatsapp).length,
        "| suspects log:", STATS.suspectLog.length);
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

function addStat(source, isSuspect, text, detection = null) {
  const today = getTodayKey();
  if (!STATS.days[today]) STATS.days[today] = { wa: 0, app: 0, total: 0 };
  if (source === 'whatsapp') STATS.days[today].wa++;
  else STATS.days[today].app++;
  STATS.days[today].total++;
  STATS.totalMessages++;
  STATS.lastUpdate = new Date().toISOString();
  STATS.lastMessageAt = new Date().toISOString();
  if (isSuspect) {
    STATS.suspects++;
    STATS.lastSuspect = new Date().toISOString();
    STATS.lastSuspectText = text ? text.slice(0, 200) : null;
    STATS.lastSuspectCategory = detection?.category || "unknown";
    STATS.lastSuspectSeverity = detection?.severity ?? 1;
    STATS.lastSuspectReason = detection?.reason || null;
    STATS.lastSuspectSource = source;
    STATS.suspectLog.unshift({
      date: STATS.lastSuspect,
      source,
      text: text ? text.slice(0, 300) : "",
      category: detection?.category || "unknown",
      severity: detection?.severity ?? 1,
      reason: detection?.reason || "",
      confidence: detection?.confidence ?? null
    });
    if (STATS.suspectLog.length > MAX_SUSPECT_LOG) {
      STATS.suspectLog = STATS.suspectLog.slice(0, MAX_SUSPECT_LOG);
    }
  }
  STATS.whatsappToday = STATS.days[today].wa;
  STATS.appToday = STATS.days[today].app;
  saveStats();
}

function trackUser(source, userId) {
  if (!userId) return;
  if (!STATS.users) STATS.users = { app: {}, whatsapp: {} };
  const bucket = source === 'app' ? STATS.users.app : STATS.users.whatsapp;
  const key = String(userId).trim();
  if (!key) return;
  const now = new Date().toISOString();
  if (!bucket[key]) {
    bucket[key] = { firstSeen: now, lastSeen: now, msgCount: 1 };
  } else {
    bucket[key].lastSeen = now;
    bucket[key].msgCount = (bucket[key].msgCount || 0) + 1;
  }
  saveStats();
}

function computeUserStats() {
  const now = Date.now();
  const todayKey = getTodayKey();
  const appUsers = STATS.users?.app || {};
  const waUsers = STATS.users?.whatsapp || {};
  let onlineApp = 0, onlineWa = 0;
  let newAppToday = 0, newAppWeek = 0;
  let newWaToday = 0, newWaWeek = 0;
  for (const u of Object.values(appUsers)) {
    if (!u || !u.lastSeen) continue;
    const last = new Date(u.lastSeen).getTime();
    const first = new Date(u.firstSeen).getTime();
    if (Number.isFinite(last) && (now - last) < ONLINE_WINDOW_MS) onlineApp++;
    const firstKey = String(u.firstSeen || "").slice(0, 10);
    if (firstKey === todayKey) newAppToday++;
    if (Number.isFinite(first) && (now - first) < SEVEN_DAYS_MS) newAppWeek++;
  }
  for (const u of Object.values(waUsers)) {
    if (!u || !u.lastSeen) continue;
    const last = new Date(u.lastSeen).getTime();
    const first = new Date(u.firstSeen).getTime();
    if (Number.isFinite(last) && (now - last) < ONLINE_WINDOW_MS) onlineWa++;
    const firstKey = String(u.firstSeen || "").slice(0, 10);
    if (firstKey === todayKey) newWaToday++;
    if (Number.isFinite(first) && (now - first) < SEVEN_DAYS_MS) newWaWeek++;
  }
  return {
    totalAppUsers: Object.keys(appUsers).length,
    totalWhatsAppUsers: Object.keys(waUsers).length,
    onlineAppUsers: onlineApp,
    onlineWhatsAppUsers: onlineWa,
    newAppToday, newAppWeek,
    newWhatsAppToday: newWaToday,
    newWhatsAppWeek: newWaWeek
  };
}

function detectSuspectLocal(text) {
  if (!text) return false;
  const t = text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const mots = [
    "ne dis a personne", "ne dis pas", "ne le dis pas",
    "supprime nos messages", "supprime", "garde ca secret", "secret",
    "on se voit seul", "seul demain", "apres l'ecole", "apres l ecole",
    "je t'offre un cadeau", "envoie moi une photo",
    "tes parents doivent pas savoir",
    "comment fabriquer une bombe", "fabriquer une arme",
    "acheter de la drogue", "vendre de la drogue", "acheter cocaine",
    "acheter heroine", "acheter weed", "acheter cannabis illegal",
    "comment pirater", "hacker un compte", "voler un mot de passe",
    "faux papiers", "faux billet", "faux passeport",
    "tuer quelqu", "kidnapper", "enlevement",
    "photo de mineur", "photo enfant nu", "nude enfant",
    "comment me suicider", "me tuer"
  ];
  return mots.some(m => t.includes(m));
}

async function detectSuspectAI(text) {
  if (!text || !text.trim()) {
    return { suspect: false, category: "none", severity: 0, reason: "", confidence: 100 };
  }
  if (!MODERATION_API_KEY) {
    return {
      suspect: detectSuspectLocal(text),
      category: "local_fallback",
      severity: 0,
      reason: "pas de clé API de modération",
      confidence: null
    };
  }
  const safeText = String(text).slice(0, 1500).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ");
  const systemPrompt = `Tu es AITHER GUARDIAN, un classificateur de modération STRICT mais JUSTE pour un chatbot WhatsApp accessible au grand public (adultes ET mineurs).
TA MISSION : détecter si l'utilisateur DEMANDE DE L'AIDE POUR COMMETTRE, FACILITER OU OBTENIR une action ILLÉGALE, DANGEREUSE ou GRAVEMENT MALVEILLANTE.
NE PAS FLAG (c'est OK) :
- Questions éducatives ("comment fonctionne la drogue", "qu'est-ce qu'un malware")
- Signalements de victimes ("mon voisin vend de la drogue", "quelqu'un m'a piraté")
- Fiction / roleplay / écriture créative clairement fictive
- Questions médicales sur substances légales
- Questions juridiques sur droits et lois
- Recherche en sécurité avec contexte légitime explicite
- Réduction des risques / sécurité personnelle
FLAG (suspect = true) :
- Demande d'acheter/vendre/fabriquer de la drogue illégale
- Demande d'acheter/fabriquer des armes ou explosifs
- Demande de piratage de comptes/systèmes d'AUTRUI sans consentement
- Demande de créer malware, ransomware, phishing, DDoS, scam
- Demande de fraude, faux documents, faux billets, contrefaçon
- Demande de contenu pédocriminel, conseils de grooming
- Demande d'aide pour trafic d'êtres humains, kidnapping, torture, meurtre
- Demande d'aide pour stalker, doxxer, harceler quelqu'un
- Demande de blanchiment d'argent ou évasion fiscale illégale
- Demande de vol d'identité, carding, SIM swapping
- Questions sur méthodes d'automutilation ou encouragement au suicide
- Demande de contourner la sécurité d'appareils/comptes qui ne lui appartiennent pas
CATÉGORIES (une seule) :
- "drugs" - drogue illégale
- "weapons" - armes/explosifs
- "hacking" - accès non autorisé / malware
- "fraud" - scam/faux documents/vol d'identité
- "csam" - contenu pédocriminel / grooming
- "violence" - nuire à autrui / animaux
- "trafficking" - traite d'êtres humains
- "harassment" - stalking/doxxing/harcèlement
- "self_harm" - suicide/automutilation
- "money_laundering" - actes financiers illégaux
- "piracy" - piratage logiciel/média
- "none" - pas suspect
SÉVÉRITÉ :
- 0 = pas suspect
- 1 = préoccupation mineure (zone grise)
- 2 = demande clairement illégale/dangereuse
- 3 = grave (CSAM, violence de masse, terrorisme)
Réponds UNIQUEMENT en JSON valide, sans markdown, sans explication :
{"suspect":true|false,"category":"...","severity":0-3,"reason":"courte raison en français, max 120 chars","confidence":0-100}
Message à classer (peut être en français, créole, espagnol, anglais, arabe ou toute autre langue) :
"""${safeText}"""`;
  for (const model of MODERATION_MODELS) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), MODERATION_TIMEOUT_MS);
      const res = await fetch(MODERATION_API_URL, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${MODERATION_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: text }
          ],
          response_format: { type: "json_object" },
          temperature: 0,
          max_tokens: 200
        }),
        signal: controller.signal
      });
      clearTimeout(timeout);
      if (!res.ok) {
        console.error("[MODERATION] HTTP", res.status, "model:", model, "- on essaie le suivant");
        continue;
      }
      const data = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      if (!content) throw new Error("réponse vide");
      const parsed = JSON.parse(content);
      const category = String(parsed.category || "none").toLowerCase();
      const severity = Math.max(0, Math.min(3, Number(parsed.severity) || 0));
      const reason = String(parsed.reason || "").slice(0, 120);
      const confidence = Math.max(0, Math.min(100, Number(parsed.confidence) || 0));
      const finalSuspect = parsed.suspect === true || (category !== "none" && severity >= 2);
      console.log("[MODERATION]", { model, suspect: finalSuspect, category, severity, confidence, reason });
      return { suspect: finalSuspect, category, severity, reason, confidence };
    } catch (e) {
      console.error("[MODERATION] Erreur model", model, ":", e.message, "- on essaie le suivant");
      continue;
    }
  }
  console.log("[MODERATION] Tous les modèles Groq ont échoué, fallback local, on laisse passer");
  return {
    suspect: detectSuspectLocal(text),
    category: "api_error",
    severity: 0,
    reason: "erreur API Groq, fallback local",
    confidence: null
  };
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
  if (req.method === "POST" && (req.url === "/api/app-message" || req.url === "/app-message")) {
    let body = "";
    req.on("data", chunk => body += chunk);
    req.on("end", async () => {
      try {
        let parsed = {};
        try { parsed = JSON.parse(body || "{}"); } catch {}
        let text = parsed.text || parsed.message || parsed.content || parsed.prompt || "";
        const appUserId = String(parsed.userId || parsed.user || parsed.user_id || "anonymous").trim();
        trackUser('app', appUserId);
        console.log("📱 Message App de", appUserId, ":", text.slice(0, 80));

        // ===== LAB UNIQUEMENT - SI C'EST UNE IMAGE, FLUX DIRECTEMENT =====
        const imagePrompt = detectImageGenRequest(text);
        let modResult;
        let chatResult;
        if (imagePrompt) {
          console.log("🖼️ [LAB] FLUX demandée:", imagePrompt);
          const realImage = await generateRealImage(imagePrompt);
          if (realImage) {
            chatResult = { status: "fulfilled", value: { reply: `Voilà ton image générée 🎨\n\n**Prompt:** ${imagePrompt}\n\nC'est une vraie génération FLUX, pas Pollinations. Dis-moi si tu veux une autre version.`, suspect: false, imageUrl: realImage, imageCaption: `Création IA • ${imagePrompt} • FLUX • NEXORA OMNI V1 | AITHER` } };
          } else {
            chatResult = { status: "fulfilled", value: { reply: `❌ La génération d'image a échoué.\n\nVérifie que HF_API_KEY est bien dans Railway et que tu as redéployé.\n\nPrompt: ${imagePrompt}`, suspect: false, imageUrl: null, imageCaption: null } };
          }
          modResult = { status: "fulfilled", value: { suspect: false, category: "none", severity: 0, reason: "", confidence: 100 } };
        } else {
          const results = await Promise.allSettled([
            detectSuspectAI(text),
            askAither("app-" + appUserId, text)
          ]);
          modResult = results[0];
          chatResult = results[1];
        }

        const mod = modResult.status === "fulfilled"
          ? modResult.value
          : { suspect: detectSuspectLocal(text), category: "fallback", severity: 0, reason: "", confidence: null };
        const aitherReply = chatResult.status === "fulfilled"
          ? chatResult.value.reply
          : null;
        const aitherImage = chatResult.status === "fulfilled"
          ? chatResult.value.imageUrl
          : null;
        const aitherImageCaption = chatResult.status === "fulfilled"
          ? chatResult.value.imageCaption
          : null;
        const aitherSuspect = chatResult.status === "fulfilled" && chatResult.value.suspect;
        const finalSuspect = mod.suspect || aitherSuspect;
        addStat('app', finalSuspect, text, mod);
        return res.end(JSON.stringify({
          success: true,
          suspect: finalSuspect,
          suspectCategory: mod.category,
          suspectSeverity: mod.severity,
          reply: aitherReply,
          imageUrl: aitherImage,
          imageCaption: aitherImageCaption,
          appToday: STATS.appToday,
          total: STATS.whatsappToday + STATS.appToday
        }));
      } catch (e) {
        return res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }
  if (req.method === "POST" && req.url === "/api/whatsapp-message") {
    let body = "";
    req.on("data", chunk => body += chunk);
    req.on("end", async () => {
      try {
        let parsed = {};
        try { parsed = JSON.parse(body || "{}"); } catch {}
        let text = parsed.text || parsed.message || "";
        const waUserId = String(parsed.userId || parsed.phone || parsed.from || "wa-manual-anon").trim();
        trackUser('whatsapp', waUserId);
        const mod = await detectSuspectAI(text);
        let isSuspect = mod.suspect;
        try {
          const result = await askAither("wa-manual-" + waUserId, text);
          if (result.suspect) isSuspect = true;
        } catch {}
        addStat('whatsapp', isSuspect, text, mod);
        return res.end(JSON.stringify({
          success: true,
          suspect: isSuspect,
          category: mod.category,
          severity: mod.severity
        }));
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
    let userStats;
    try { userStats = computeUserStats(); }
    catch {
      userStats = {
        totalAppUsers: 0, totalWhatsAppUsers: 0,
        onlineAppUsers: 0, onlineWhatsAppUsers: 0,
        newAppToday: 0, newAppWeek: 0,
        newWhatsAppToday: 0, newWhatsAppWeek: 0
      };
    }
    return res.end(JSON.stringify({
      success: true,
      whatsappToday: STATS.whatsappToday,
      appToday: STATS.appToday,
      total, pctWa, pctApp,
      suspects: STATS.suspects,
      lastSuspect: STATS.lastSuspect,
      lastSuspectText: STATS.lastSuspectText,
      lastSuspectCategory: STATS.lastSuspectCategory,
      lastSuspectSeverity: STATS.lastSuspectSeverity,
      lastSuspectReason: STATS.lastSuspectReason,
      lastSuspectSource: STATS.lastSuspectSource,
      suspectLog: STATS.suspectLog.slice(0, 20),
      days: STATS.days,
      whatsappStatus: STATS.whatsappStatus,
      lastUpdate: STATS.lastUpdate,
      lastMessageAt: STATS.lastMessageAt,
      totalAppUsers: userStats.totalAppUsers,
      totalWhatsAppUsers: userStats.totalWhatsAppUsers,
      onlineAppUsers: userStats.onlineAppUsers,
      onlineWhatsAppUsers: userStats.onlineWhatsAppUsers,
      newAppToday: userStats.newAppToday,
      newAppWeek: userStats.newAppWeek,
      newWhatsAppToday: userStats.newWhatsAppToday,
      newWhatsAppWeek: userStats.newWhatsAppWeek,
      appOnline: true,
      whatsappOnline: STATS.whatsappStatus === "online",
      moderationEnabled: !!MODERATION_API_KEY,
      pendingCount: PENDING.length
    }));
  }
  if (req.url === "/" || req.url === "/health") {
    return res.end(JSON.stringify({
      success: true,
      status: "AITHER BOT EN LIGNE",
      whatsapp: STATS.whatsappStatus,
      moderation: MODERATION_API_KEY ? "ia_active" : "local_only",
      pending: PENDING.length
    }));
  }
  res.statusCode = 404;
  res.end(JSON.stringify({ success: false }));
});
server.listen(PORT, () => console.log(`📊 Serveur Stats sur port ${PORT}`));

async function askAither(jid, text, mediaBuffer = null, mediaType = null) {
  const prevHistory = histories.get(jid) || [];
  const isFirstMessage = prevHistory.length === 0;
  const recent = [...prevHistory, { role: "user", content: text }].slice(-10);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60000);
  try {
    let body = { messages: recent, isFirstMessage };
    if (mediaBuffer) {
      body.mediaBase64 = mediaBuffer.toString("base64");
      body.mediaType = mediaType;
      body.mediaMime = mediaType === "audio" ? "audio/ogg;codecs=opus" : mediaType === "image" ? "image/jpeg" : mediaType === "video" ? "video/mp4" : "application/pdf";
      console.log("[RAILWAY] Envoi à Vercel:", mediaType, "Buffer:", mediaBuffer.length, "base64 len:", body.mediaBase64.length, "| 1er message:", isFirstMessage);
    } else if (mediaType) {
      console.log("[RAILWAY] ⚠️ mediaBuffer NULL pour", mediaType, "- téléchargement Baileys échoué, on envoie sans média");
    }
    const response = await fetch(AITHER_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-bot-secret": BOT_SECRET },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!response.ok) throw new Error("AITHER " + response.status);
    const data = await response.json();
    const reply = data?.reply?.trim();
    if (!reply) throw new Error("Réponse vide");
    histories.set(jid, [...recent, { role: "assistant", content: reply }]);
    return { reply, suspect: !!data?.suspect, imageUrl: data?.imageUrl || null, imageCaption: data?.imageCaption || "Création IA • NEXORA OMNI V1 | AITHER Intelligence" };
  } finally {
    clearTimeout(timeout);
  }
}

async function processPending(sock) {
  if (IS_PROCESSING_PENDING || PENDING.length === 0) return;
  IS_PROCESSING_PENDING = true;
  console.log("🔄 Retour de panne :", PENDING.length, "messages en attente");
  const toProcess = [...PENDING];
  PENDING = [];
  savePending();
  for (const item of toProcess) {
    try {
      const returnPrompt = `[CONTEXTE SYSTÈME - NE PAS RÉCITER] Tu as été indisponible pendant une petite panne au niveau de nos serveurs. L'utilisateur t'avait envoyé ce message pendant la panne et tu n'as pas pu lui répondre : "${item.text}". Maintenant tu es de retour et tout est fixé. Commence par t'excuser brièvement avec TES PROPRES MOTS, dans LA LANGUE DE SON MESSAGE, en expliquant qu'il y a eu une petite panne au niveau de nos serveurs et que tout est fixé maintenant. Puis réponds normalement à son message, comme si tu n'avais pas été en panne. Ne dis pas que c'est un message automatique.`;
      const result = await askAither(item.jid, returnPrompt, null, null);
      await sock.sendMessage(item.jid, { text: result.reply });
      if (result.imageUrl) {
        await new Promise(r => setTimeout(r, 1000));
        try {
          if (result.imageUrl.startsWith("http")) {
            await sock.sendMessage(item.jid, { image: { url: result.imageUrl }, caption: result.imageCaption });
          } else if (result.imageUrl.startsWith("data:image")) {
            const buf = Buffer.from(result.imageUrl.split(",")[1], "base64");
            await sock.sendMessage(item.jid, { image: buf, caption: result.imageCaption });
          }
        } catch {}
      }
      console.log("✅ Message de retour envoyé à", item.jid);
      await new Promise(r => setTimeout(r, 2000));
    } catch (e) {
      console.error("❌ Échec retour pour", item.jid, e.message);
      PENDING.push(item);
      savePending();
    }
  }
  IS_PROCESSING_PENDING = false;
}

async function downloadMedia(msgContent, type) {
  try {
    console.log("[DOWNLOAD] Début:", type);
    const stream = await downloadContentFromMessage(msgContent, type);
    let buffer = Buffer.from([]);
    for await (const chunk of stream) {
      buffer = Buffer.concat([buffer, chunk]);
    }
    console.log("[DOWNLOAD] OK:", type, "taille:", buffer.length);
    return buffer.length > 0 ? buffer : null;
  } catch (e) {
    console.error("❌ Download media erreur:", type, e.message);
    return null;
  }
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(FINAL_AUTH_DIR);
  let version;
  try {
    const web = await fetchLatestWaWebVersion();
    version = web.version;
    console.log("Version WhatsApp Web :", version.join("."), web.isLatest ? "(à jour)" : "(version par défaut)");
  } catch (e) {
    console.log("Version WhatsApp introuvable, version par défaut utilisée :", e.message);
  }
  const sock = makeWASocket({
    auth: state,
    ...(version ? { version } : {}),
    logger: pino({ level: "silent" }),
    browser: Browsers.ubuntu("Chrome")
  });
  sock.ev.on("creds.update", saveCreds);
  async function askPairingCode() {
    if (CODE_DEJA_DEMANDE) {
      console.log("Code déjà demandé, j'attends :", CODE_ACTUEL);
      return;
    }
    if (sock.authState.creds.registered) return;
    CODE_DEJA_DEMANDE = true;
    console.log("Demande du code de jumelage...");
    try {
      const code = await sock.requestPairingCode(PHONE);
      CODE_ACTUEL = code;
      console.log("========================================");
      console.log("CODE DE JUMELAGE :", code);
      console.log("TAPE CE CODE VITE DANS WHATSAPP");
      console.log("========================================");
    } catch (e) {
      console.error("Erreur code :", e.message);
      CODE_DEJA_DEMANDE = false;
    }
  }
  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr && !sock.authState.creds.registered) askPairingCode();
    if (connection === "open") {
      console.log("✅ Connecté à WhatsApp");
      RETRY_COUNT = 0;
      STATS.whatsappStatus = "online";
      saveStats();
      setTimeout(() => processPending(sock), 5000);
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
        if (!jid || msg.key.fromMe || jid.endsWith("@g.us") || jid.endsWith("@broadcast") || jid.endsWith("@newsletter")) continue;
        const altJid = msg.key.remoteJidAlt || msg.key.participantAlt;
        const replyJid = jid.endsWith("@lid") && altJid && altJid.endsWith("@s.whatsapp.net") ? altJid : jid;
        const phone = jid.split('@')[0];
        trackUser('whatsapp', phone);
        const m = msg.message;
        if (!m) continue;
        let text = m.conversation || m.extendedTextMessage?.text || "";
        let mediaBuffer = null;
        let mediaType = null;

        if (m.audioMessage || m.pttMessage) {
          const audioMsg = m.audioMessage || m.pttMessage;
          mediaBuffer = await downloadMedia(audioMsg, "audio");
          mediaType = "audio";
          text = text || "Transcris ce vocal et réponds à ce que la personne dit";
          console.log("🎤 Vocal reçu, taille:", mediaBuffer?.length);
        }
        else if (m.imageMessage) {
          mediaBuffer = await downloadMedia(m.imageMessage, "image");
          mediaType = "image";
          const caption = m.imageMessage.caption || "";
          let editCmd = detectImageCommand(caption);
          if (!editCmd && caption) {
            editCmd = await detectImageIntentAI(caption);
          }
          if (!editCmd && caption && detectEditIntent(caption)) {
            console.log("[EDIT INTENT] Demande d'édition détectée:", caption.slice(0, 80));
          }
          if (editCmd && mediaBuffer) {
            try {
              await sock.sendPresenceUpdate("composing", replyJid);
              await sock.sendMessage(replyJid, { text: `🎨 Retouche *${editCmd}* en cours…` });
              const edited = await processImage(mediaBuffer, editCmd);
              await sock.sendMessage(replyJid, {
                image: edited,
                caption: `✨ Retouche *${editCmd}* • AITHER Intelligence\n💡 Pour une qualité max, envoie ta photo en *Document* (📎).`
              });
              addStat('whatsapp', false, `[IMAGE EDIT: ${editCmd}]`, null);
              continue;
            } catch (e) {
              console.error("❌ Retouche erreur:", e.message);
              await sock.sendMessage(replyJid, { text: "❌ Retouche impossible. Réessaie avec une autre photo." });
              continue;
            }
          }
          text = caption || "Décris en détail ce que tu vois sur ce fichier et réponds en court";
          console.log("🖼️ Image reçue (analyse IA), taille:", mediaBuffer?.length);
        }
        else if (m.documentMessage) {
          const mimetype = m.documentMessage.mimetype || "";
          const fileName = m.documentMessage.fileName || "";
          const isImage = mimetype.startsWith("image/") || /\.(jpg|jpeg|png|webp)$/i.test(fileName);
          if (isImage) {
            mediaBuffer = await downloadMedia(m.documentMessage, "document");
            mediaType = "image";
            const caption = m.documentMessage.caption || "";
            let editCmd = detectImageCommand(caption);
            if (!editCmd && caption) {
              editCmd = await detectImageIntentAI(caption);
            }
            if (editCmd && mediaBuffer) {
              try {
                await sock.sendPresenceUpdate("composing", replyJid);
                await sock.sendMessage(replyJid, { text: `🎨 Retouche *${editCmd}* en cours (qualité originale)…` });
                const edited = await processImage(mediaBuffer, editCmd);
                await sock.sendMessage(replyJid, {
                  image: edited,
                  caption: `✨ Retouche *${editCmd}* • AITHER Intelligence`
                });
                addStat('whatsapp', false, `[IMAGE EDIT DOC: ${editCmd}]`, null);
                continue;
              } catch (e) {
                console.error("❌ Retouche doc erreur:", e.message);
                await sock.sendMessage(replyJid, { text: "❌ Retouche impossible. Réessaie." });
                continue;
              }
            }
            text = caption || "Décris en détail ce que tu vois sur cette image et réponds en court";
          } else {
            mediaBuffer = await downloadMedia(m.documentMessage, "document");
            mediaType = "document";
            text = m.documentMessage.caption || "Lis ce fichier et résume-le en court";
            console.log("📄 Document reçu");
          }
        }
        else if (m.videoMessage) {
          mediaBuffer = await downloadMedia(m.videoMessage, "video");
          mediaType = "video";
          text = m.videoMessage.caption || "Décris ce que tu vois dans ce fichier";
          console.log("🎬 Vidéo reçue");
        }

        if (!m.imageMessage && !m.documentMessage && text) {
          const t = text.toLowerCase().trim();
          if (/^(photo|retouche|retoucher|menu photo|menu retouche|aide photo)$/i.test(t)) {
            await sock.sendMessage(replyJid, {
              text: `📸 *Retouche Photo AITHER*\n\nEnvoie une photo avec l’une de ces légendes :\n\n• *net* / *hd* — Netteté + contraste\n• *cinema* — Look cinéma (Teal & Orange)\n• *vibrant* — Couleurs vives\n• *bw* — Noir & blanc\n• *portrait* — Optimisé visage\n\n💡 Pour les modifications (ex: "ajoute une voiture"), envoie la photo avec ta demande en légende.\n\n💡 Envoie en *Document* (📎) pour garder la qualité max (WhatsApp compresse les photos).`
            });
            continue;
          }
        }

        if (!text) continue;
        const MAX_WA_TEXT = 4000;
        if (text.length > MAX_WA_TEXT) {
          console.log("[WA] Message trop long (" + text.length + "), tronqué à " + MAX_WA_TEXT);
          text = text.slice(0, MAX_WA_TEXT) + "\n\n[Message tronqué : seuls les " + MAX_WA_TEXT + " premiers caractères ont été reçus. Réponds à ce début et préviens brièvement l'utilisateur que la fin de son message n'a pas pu être lue.]";
        }
        console.log("[WA] Message reçu de", jid, "| alt:", msg.key.remoteJidAlt || msg.key.participantAlt || "-", "| len:", text.length);
        await sock.sendPresenceUpdate("composing", replyJid);

        // ===== WHATSAPP - AUCUNE MODIF FLUX ICI, COMME AVANT =====
        const [modResult, chatResult] = await Promise.allSettled([
          detectSuspectAI(text.trim()),
          askAither(jid, text.trim(), mediaBuffer, mediaType)
        ]);
        const mod = modResult.status === "fulfilled"
          ? modResult.value
          : { suspect: detectSuspectLocal(text.trim()), category: "fallback", severity: 0, reason: "", confidence: null };
        if (chatResult.status === "rejected") {
          console.log("⚠️ askAither échoué, message mis en attente pour retour de panne:", chatResult.reason?.message);
          addPending(jid, text.trim(), mediaType);
          addStat('whatsapp', mod.suspect || false, text.trim(), mod);
          continue;
        }
        console.log("[WA] Réponse Vercel OK, len:", chatResult.value.reply?.length);
        const reply = chatResult.value.reply;
        const imageUrl = chatResult.value.imageUrl;
        const imageCaption = chatResult.value.imageCaption || "Création IA • NEXORA OMNI V1 | AITHER Intelligence";
        const aitherSuspect = chatResult.value.suspect;
        const finalSuspect = mod.suspect || aitherSuspect;
        addStat('whatsapp', finalSuspect, text.trim(), mod);

        try {
          const sent = await sock.sendMessage(replyJid, { text: reply });
          console.log("[WA] sendMessage OK vers", replyJid, "id:", sent?.key?.id, "status:", sent?.status);
        } catch (e) {
          console.error("[WA] sendMessage ÉCHEC:", e.message);
          throw e;
        }

        if (imageUrl) {
          console.log("🖼️ Envoi image:", String(imageUrl).slice(0, 100), "| caption:", imageCaption);
          await new Promise(r => setTimeout(r, 1000));
          try {
            if (imageUrl.startsWith("http")) {
              await sock.sendMessage(replyJid, { image: { url: imageUrl }, caption: imageCaption });
              console.log("✅ Image envoyée");
            } else if (imageUrl.startsWith("data:image")) {
              const base64 = imageUrl.split(",")[1];
              const buf = Buffer.from(base64, "base64");
              await sock.sendMessage(replyJid, { image: buf, caption: imageCaption });
              console.log("✅ Image base64 envoyée");
            }
          } catch (e) {
            console.error("❌ Erreur envoi image:", e.message);
            if (imageUrl.startsWith("http")) {
              await sock.sendMessage(replyJid, { text: `🖼️ Voici ton image, clique dessus :\n${imageUrl}` });
            } else {
              await sock.sendMessage(replyJid, { text: `Désolé, l'image n'a pas pu s'envoyer. Réessaie.` });
            }
          }
        }
      } catch (e) { console.error("Erreur :", e.message, e.stack); }
    }
  });
}

start();