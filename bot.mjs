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

// ===== MODE ANTI-BAN =====
const ANTI_BAN_MODE = process.env.ANTI_BAN_MODE !== "false";
const SEND_DELAY_MIN_MS = 1200;
const SEND_DELAY_MAX_MS = 2200;
const PENDING_DELAY_MS = 8000;
const PENDING_MAX_KEPT = 5;
const PENDING_MAX_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

let sendChain = Promise.resolve();
let lastSendAt = 0;
function sendMessageSafe(sock, jid, content) {
  const run = async () => {
    if (ANTI_BAN_MODE) {
      await sleep(SEND_DELAY_MIN_MS + Math.random() * (SEND_DELAY_MAX_MS - SEND_DELAY_MIN_MS));
      const sinceLast = Date.now() - lastSendAt;
      if (sinceLast < SEND_DELAY_MIN_MS) await sleep(SEND_DELAY_MIN_MS - sinceLast);
    }
    try {
      return await sock.sendMessage(jid, content);
    } finally {
      lastSendAt = Date.now();
    }
  };
  const p = sendChain.then(run, run);
  sendChain = p.catch(() => {});
  return p;
}

// ===== SIMILASYON AP EKRI - 3 TI PWEN YO (...) - V2 KORRIGE =====
const typingIntervals = new Map();
function startTyping(sock, jid, replyJid) {
  const targetJid = jid;
  if (!sock || !targetJid) return async () => {};
  if (typingIntervals.has(targetJid)) return typingIntervals.get(targetJid).stop;
  const sendComposing = async () => {
    try {
      await sock.presenceSubscribe(targetJid);
      await sock.sendPresenceUpdate('composing', targetJid);
      if (replyJid && replyJid !== targetJid) {
        try { await sock.sendPresenceUpdate('composing', replyJid); } catch {}
      }
      await sock.sendPresenceUpdate('available');
    } catch (e) {
      console.log("[TYPING] fail:", e.message);
    }
  };
  console.log("[TYPING] Start ... pou", targetJid);
  sendComposing();
  const interval = setInterval(sendComposing, 2000);
  const stop = async () => {
    clearInterval(interval);
    typingIntervals.delete(targetJid);
    try {
      await sock.sendPresenceUpdate('paused', targetJid);
      if (replyJid && replyJid !== targetJid) {
        try { await sock.sendPresenceUpdate('paused', replyJid); } catch {}
      }
    } catch {}
    console.log("[TYPING] Stop ... pou", targetJid);
  };
  typingIntervals.set(targetJid, { interval, stop });
  return stop;
}

// ===== PERSISTANCE RAILWAY VOLUME =====
const DATA_DIR = process.env.DATA_DIR || "/data";
const AUTH_DIR = path.join(DATA_DIR, "auth");
const STATS_FILE = path.join(DATA_DIR, "stats.json");
const PENDING_FILE = path.join(DATA_DIR, "pending.json");
const PENDING_SENT_FILE = path.join(DATA_DIR, "pending-sent.json");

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
const FINAL_PENDING_SENT_FILE = USE_DATA_DIR === "." ? "pending-sent.json" : PENDING_SENT_FILE;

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

const MODERATION_API_URL = process.env.MODERATION_API_URL ||
  "https://api.groq.com/openai/v1/chat/completions";
const MODERATION_API_KEY = process.env.MODERATION_API_KEY ||
  process.env.GROQ_API_KEY;
const MODERATION_MODELS = ["llama-3.1-8b-instant"];
const MODERATION_TIMEOUT_MS = 6000;

if (!AITHER_URL || !BOT_SECRET || !PHONE) {
  console.error("AITHER_URL, BOT_SECRET ou PHONE manquant");
  process.exit(1);
}

if (!MODERATION_API_KEY) {
  console.warn("⚠️ MODERATION_API_KEY / GROQ_API_KEY absent — la modération IA ne fonctionnera pas (fallback local uniquement)");
}

console.log("PHONE utilisé:", PHONE);
console.log("AUTH_DIR:", FINAL_AUTH_DIR);
console.log("STATS_FILE:", FINAL_STATS_FILE);
console.log("PENDING_FILE:", FINAL_PENDING_FILE);
console.log("MODERATION_MODELS:", MODERATION_MODELS.join(" -> "));

let CODE_DEJA_DEMANDE = false;
let CODE_ACTUEL = null;
let RETRY_COUNT = 0;
let IS_PROCESSING_PENDING = false;

const histories = new Map();
const userTimeouts = new Map();
const userBuffers = new Map();

// ===== DETEKSYON LANG - FIKSE SOU PREMYE MESAJ LA =====
function detectLangFromText(text) {
  if (!text) return null;
  const t = String(text).toLowerCase();
  // Chanjman lang eksplisit - sa a gen priyorite
  if (t.includes("parle en français") || t.includes("parle francais") || t.includes("en français") || t.includes("speak french")) return "fr";
  if (t.includes("speak english") || t.includes("in english") || t.includes("parle en anglais")) return "en";
  if (t.includes("habla español") || t.includes("en español") || t.includes("parle en espagnol")) return "es";
  if (t.includes("pale kreyol") || t.includes("pale kreyòl") || t.includes("en créole") || t.includes("en creole")) return "ht";
  // Deteksyon otomatik - sèlman sou tèks pwòp itilizatè a, PA sou memwa
  const creoleStrong = ["mwen", "sak pase", "kijan ou ye", "mesi anpil", "poukisa", "kijan", "m ap", "mwen vle", "ban mwen"];
  if (creoleStrong.some(w => t.includes(w))) return "ht";
  const french = ["bonjour", "salut", "je veux", "je voudrais", "fais moi", "fais-moi", "peux-tu", "tu peux", "merci", "génère", "crée", "comment", "pourquoi", "c'est quoi", "fais-moi un", "un logo", "une photo"];
  if (french.some(w => t.includes(w))) return "fr";
  const english = ["hello", "hi there", "please", "can you", "could you", "generate", "make me", "create", "i want", "i need", "how to", "what is", "tell me", "give me", "show me"];
  if (english.some(w => t.includes(w))) return "en";
  const spanish = ["hola", "quiero", "gracias", "por favor", "como estas", "cómo", "hazme", "ayuda", "puedes", "necesito", "dime"];
  if (spanish.some(w => t.includes(w))) return "es";
  return null;
}
const LANG_NAMES = { fr: "French", en: "English", ht: "Haitian Creole", es: "Spanish" };

// ===== MEMWA PÈMANAN - BOT LA SONJE NON + FOTO + LANG + TOUT BAGAY =====
const MEMORY_FILE = USE_DATA_DIR === "." ? "memory.json" : path.join(DATA_DIR, "memory.json");
let USER_MEMORY = {};
try {
  if (fs.existsSync(MEMORY_FILE)) {
    USER_MEMORY = JSON.parse(fs.readFileSync(MEMORY_FILE, "utf8"));
    console.log("🧠 Memwa restore:", Object.keys(USER_MEMORY).length, "itilizatè");
  }
} catch { USER_MEMORY = {}; }

function saveMemory() {
  try {
    fs.mkdirSync(path.dirname(MEMORY_FILE), { recursive: true });
    fs.writeFileSync(MEMORY_FILE, JSON.stringify(USER_MEMORY));
  } catch (e) { console.log("Save memory fail:", e.message); }
}

function getUserMemory(jid) {
  if (!USER_MEMORY[jid]) USER_MEMORY[jid] = { name: null, facts: [], photoHistory: [], lang: null, firstSeen: new Date().toISOString(), lastSeen: new Date().toISOString(), msgCount: 0 };
  if (!USER_MEMORY[jid].photoHistory) USER_MEMORY[jid].photoHistory = [];
  if (!USER_MEMORY[jid].facts) USER_MEMORY[jid].facts = [];
  return USER_MEMORY[jid];
}

function extractName(text) {
  if (!text) return null;
  const t = text.trim();
  const patterns = [
    /(?:je m'appelle|je m appelle|mon nom c'est|mon nom est|moi c'est)\s+([A-Za-zÀ-ÿ\- ]{2,25})/i,
    /(?:mwen rele|mwen se|non mwen se|rele m)\s+([A-Za-zÀ-ÿ\- ]{2,25})/i,
    /(?:my name is|i am called|call me)\s+([A-Za-zÀ-ÿ\- ]{2,25})/i,
    /(?:me llamo|mi nombre es|yo soy)\s+([A-Za-zÀ-ÿ\- ]{2,25})/i,
  ];
  for (const p of patterns) {
    const m = t.match(p);
    if (m) {
      let name = m[1].trim().split(" ").slice(0, 2).join(" ");
      name = name.charAt(0).toUpperCase() + name.slice(1).toLowerCase();
      const bad = ["fatigué", "fatigue", "triste", "content", "là", "ici", "la", "un", "une", "toujours", "encore"];
      if (bad.includes(name.toLowerCase())) continue;
      return name;
    }
  }
  return null;
}

function extractFacts(text) {
  if (!text) return [];
  const facts = [];
  const t = text.trim();
  const factPatterns = [
    { re: /(?:j'habite à|j habite a|mwen rete|i live in|vivo en)\s+([A-Za-zÀ-ÿ\- ]{2,30})/i, label: "habite à" },
    { re: /(?:j'aime|mwen renmen|i love|i like|me gusta)\s+([A-Za-zÀ-ÿ\- ]{2,30})/i, label: "aime" },
    { re: /(?:je travaille|mwen travay|i work as|trabajo como)\s+([A-Za-zÀ-ÿ\- ]{2,30})/i, label: "travaille comme" },
    { re: /(?:je suis en|mwen nan klas|i am in grade|estoy en)\s+([A-Za-zÀ-ÿ0-9\- ]{2,30})/i, label: "est en" },
  ];
  for (const f of factPatterns) {
    const m = t.match(f.re);
    if (m) facts.push(`${f.label} ${m[1].trim()}`);
  }
  return facts;
}

function updateUserMemory(jid, text) {
  const mem = getUserMemory(jid);
  mem.lastSeen = new Date().toISOString();
  mem.msgCount = (mem.msgCount || 0) + 1;
  // ===== LANG LOCK : Fikse lang lan sou premye mesaj la, chanje sèlman si itilizatè a mande l =====
  const detected = detectLangFromText(text);
  const isExplicitChange = text && /parle en français|parle francais|speak english|speak french|habla español|pale kreyol|pale kreyòl/i.test(text);
  if (detected) {
    if (!mem.lang) {
      mem.lang = detected;
      console.log(`🌍 Lang fikse pou ${jid}: ${detected}`);
    } else if (isExplicitChange && mem.lang !== detected) {
      mem.lang = detected;
      console.log(`🌍 Lang chanje pou ${jid}: ${detected} (itilizatè a te mande l)`);
    }
  }
  const name = extractName(text);
  if (name && mem.name !== name) {
    mem.name = name;
    console.log(`🧠 Nouvo non pou ${jid}: ${name}`);
  }
  const facts = extractFacts(text);
  for (const f of facts) {
    if (!mem.facts.includes(f)) mem.facts.push(f);
  }
  if (mem.facts.length > 20) mem.facts = mem.facts.slice(-20);
  saveMemory();
  return mem;
}

// ===== MEMWA FOTO - SONJE SA KI TE SOU FOTO A + SA KI TE EKRI SOU LI =====
function savePhotoMemory(jid, photoMemory, caption) {
  if (!photoMemory && !caption) return;
  const mem = getUserMemory(jid);
  const entry = {
    at: new Date().toISOString(),
    caption: caption || "",
    description: (photoMemory || "").slice(0, 1200)
  };
  if (!mem.photoHistory) mem.photoHistory = [];
  mem.photoHistory.push(entry);
  if (mem.photoHistory.length > 3) mem.photoHistory = mem.photoHistory.slice(-3);
  mem.lastPhoto = entry;
  saveMemory();
  console.log(`🖼️ Foto sonje pou ${jid}:`, (photoMemory || "").slice(0, 100));
}

function getPhotoMemoryContext(jid) {
  const mem = USER_MEMORY[jid];
  if (!mem || !mem.photoHistory || mem.photoHistory.length === 0) return "";
  let ctx = `\n[PHOTO MEMORY - USER SENT THESE PHOTOS BEFORE, YOU MUST REMEMBER THEM :]`;
  mem.photoHistory.forEach((p, i) => {
    ctx += `\nPhoto ${i+1} (${p.at}) - User caption: "${p.caption}" - What you saw + text written on it: ${p.description}`;
  });
  ctx += `\n[IF USER ASKS "what was on the photo" / "what did the photo say", ANSWER WITH THIS INFO, DO NOT SAY YOU DON'T REMEMBER. Do not say "send it again" unless he asks for a NEW photo.]`;
  return ctx;
}

// ===== MEMWA AN ANGLE - POU LI PA TWONPE DETEKSYON LANG LAN =====
function getMemoryContext(jid) {
  const mem = USER_MEMORY[jid];
  if (!mem) return "";
  let ctx = "";
  // LANG LOCK an Angle, li di Vercel ki lang pou l reponn
  if (mem.lang) ctx += `\n[LANGUAGE LOCK - USER LANGUAGE IS ${LANG_NAMES[mem.lang] || mem.lang} (${mem.lang}). Reply ONLY in ${LANG_NAMES[mem.lang] || mem.lang}. Do NOT switch language unless user explicitly asks "parle en français" / "speak english" / "pale kreyol" / "habla español". The FIRST message language is the locked language.]`;
  if (mem.name) ctx += `\n[MEMORY - USER NAME IS ${mem.name}. Call him by his name sometimes, not in every sentence. Never forget his name. If he asks "what is my name", answer ${mem.name}.]`;
  if (mem.facts && mem.facts.length > 0) ctx += `\n[MEMORY - You know about him: ${mem.facts.join(", ")}.]`;
  if (mem.msgCount > 1) ctx += `\n[MEMORY - This is not his first time talking to you, he already talked ${mem.msgCount} times.]`;
  ctx += getPhotoMemoryContext(jid);
  return ctx;
}

function shouldForget(text) {
  if (!text) return false;
  const t = text.toLowerCase();
  return t.includes("oublie-moi") || t.includes("oublie moi") || t.includes("bliye m") || t.includes("forget me") || t.includes("efface ma mémoire") || t.includes("efface ma memoire") || t.includes("olvidame");
}

const ONLINE_WINDOW_MS = 5 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SUSPECT_LOG = 100;

function getWelcomeMessage(text, lang) {
  const code = lang || detectLangFromText(text) || "fr";
  if (code === "en") {
    return `👋 *Welcome to AITHER!*\n\nI am *NEXORA OMNI V1*, your AI assistant. I can generate images, edit your photos, analyze documents, or answer any of your questions. 🚀\n\n📢 *To stay updated on my latest features* (like the upcoming OMNI V1.lite and NEXORA ONE+), join the official *AITHER GROUP* channel:\n👉 https://whatsapp.com/channel/0029VbEfG2G72WTx1R4IDw3s`;
  }
  if (code === "es") {
    return `👋 *¡Bienvenido a AITHER!*\n\nSoy *NEXORA OMNI V1*, tu asistente de IA. Puedo generar imágenes, editar tus fotos, analizar documentos o responder a todas tus preguntas. 🚀\n\n📢 *Para no perderte ninguna actualización* (como la llegada de OMNI V1.lite y NEXORA ONE+), únete al canal oficial de *AITHER GROUP*:\n👉 https://whatsapp.com/channel/0029VbEfG2G72WTx1R4IDw3s`;
  }
  if (code === "ht") {
    return `👋 *Byenveni sou AITHER !*\n\nMwen se *NEXORA OMNI V1*, asistan IA w. Mwen ka jenere imaj, modifye foto w, analize dokiman w, oswa reponn tout kesyon w yo. 🚀\n\n📢 *Pou w pa rate okenn mizajou* (tankou OMNI V1.lite ak NEXORA ONE+ k ap vini yo), antre nan chanèl ofisyèl *AITHER GROUP* la :\n👉 https://whatsapp.com/channel/0029VbEfG2G72WTx1R4IDw3s`;
  }
  return `👋 *Bienvenue sur AITHER !*\n\nJe suis *NEXORA OMNI V1*, ton assistant IA. Je peux générer des images, retoucher tes photos, analyser tes documents ou répondre à toutes tes questions. 🚀\n\n📢 *Pour ne rien rater de mes mises à jour* (comme l'arrivée de OMNI V1.lite ou NEXORA ONE+), rejoins la chaîne officielle *AITHER GROUP* :\n👉 https://whatsapp.com/channel/0029VbEfG2G72WTx1R4IDw3s`;
}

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
    "add", "remove", "change", "put", "place", "make it", "turn it into", "fèl", "tankou", "mennaj", "travay"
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
{"isEdit": true|false, "style": "hd|cinema|vibrant|bw|portrait|none"}`;
  try {
    const res = await fetch(MODERATION_API_URL, {
      method: "POST",
      headers: { "Authorization": `Bearer ${MODERATION_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "llama-3.1-8b-instant", messages: [{ role: "user", content: systemPrompt }], temperature: 0, max_tokens: 50 })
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
      const vignetteSvg = Buffer.from(`<svg width="100%" height="100%" viewBox="0 0 1000 1000" preserveAspectRatio="none"><defs><radialGradient id="v" cx="50%" cy="50%" r="70%"><stop offset="60%" stop-color="#000" stop-opacity="0"/><stop offset="100%" stop-color="#000" stop-opacity="0.25"/></radialGradient></defs><rect width="100%" height="100%" fill="url(#v)"/></svg>`);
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
function trimPending() {
  if (PENDING.length > PENDING_MAX_KEPT) {
    PENDING.sort((a, b) => new Date(a.at) - new Date(b.at));
    const dropped = PENDING.length - PENDING_MAX_KEPT;
    PENDING = PENDING.slice(-PENDING_MAX_KEPT);
    console.log("🧹 Pending: " + dropped + " anciens supprimés, " + PENDING_MAX_KEPT + " plus récents gardés");
  }
}
let PENDING_SENT_TIMES = [];
function loadPendingSent() {
  try {
    if (fs.existsSync(FINAL_PENDING_SENT_FILE)) {
      const l = JSON.parse(fs.readFileSync(FINAL_PENDING_SENT_FILE, "utf8"));
      if (Array.isArray(l)) PENDING_SENT_TIMES = l.filter(t => Number.isFinite(t));
    }
  } catch {}
}
function savePendingSent() {
  try { fs.writeFileSync(FINAL_PENDING_SENT_FILE, JSON.stringify(PENDING_SENT_TIMES)); } catch {}
}
function pendingSentLastHour() {
  const cutoff = Date.now() - HOUR_MS;
  PENDING_SENT_TIMES = PENDING_SENT_TIMES.filter(t => t > cutoff);
  return PENDING_SENT_TIMES;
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
  trimPending();
  savePending();
  console.log("📩 Message mis en attente pour", jid, ":", text.slice(0, 60));
}
loadPending();
loadPendingSent();
const CLEAR_PENDING_ON_START = process.env.CLEAR_PENDING_ON_START !== undefined
  ? process.env.CLEAR_PENDING_ON_START === "true"
  : ANTI_BAN_MODE;
if (CLEAR_PENDING_ON_START) {
  PENDING = [];
  savePending();
  console.log("🧹 CLEAR_PENDING_ON_START actif : PENDING effacé, aucun message envoyé");
} else if (PENDING.length > PENDING_MAX_KEPT) {
  trimPending();
  savePending();
}

let STATS = {
  whatsappToday: 0, appToday: 0, totalMessages: 0, suspects: 0,
  lastSuspect: null, lastSuspectText: null, lastSuspectCategory: null,
  lastSuspectSeverity: null, lastSuspectReason: null, lastSuspectSource: null,
  suspectLog: [], days: {}, lastUpdate: null, lastMessageAt: null,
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
      if (!STATS.users || typeof STATS.users !== "object") STATS.users = { app: {}, whatsapp: {} };
      else {
        if (!STATS.users.app) STATS.users.app = {};
        if (!STATS.users.whatsapp) STATS.users.whatsapp = {};
      }
      if (!Array.isArray(STATS.suspectLog)) STATS.suspectLog = [];
      console.log("📊 Stats restaurées | total:", STATS.totalMessages);
      const today = getTodayKey();
      if (STATS.days[today]) {
        STATS.whatsappToday = STATS.days[today].wa || 0;
        STATS.appToday = STATS.days[today].app || 0;
      } else { STATS.whatsappToday = 0; STATS.appToday = 0; }
    }
  } catch (e) { console.error("Erreur load stats:", e.message); }
}
loadStats();
function getTodayKey() { return new Date().toISOString().split('T')[0]; }
function addStat(source, isSuspect, text, detection = null) {
  const today = getTodayKey();
  if (!STATS.days[today]) STATS.days[today] = { wa: 0, app: 0, total: 0 };
  if (source === 'whatsapp') STATS.days[today].wa++; else STATS.days[today].app++;
  STATS.days[today].total++; STATS.totalMessages++;
  STATS.lastUpdate = new Date().toISOString(); STATS.lastMessageAt = new Date().toISOString();
  if (isSuspect) {
    STATS.suspects++; STATS.lastSuspect = new Date().toISOString();
    STATS.lastSuspectText = text ? text.slice(0, 200) : null;
    STATS.lastSuspectCategory = detection?.category || "unknown";
    STATS.lastSuspectSeverity = detection?.severity ?? 1;
    STATS.lastSuspectReason = detection?.reason || null;
    STATS.lastSuspectSource = source;
    STATS.suspectLog.unshift({ date: STATS.lastSuspect, source, text: text ? text.slice(0, 300) : "", category: detection?.category || "unknown", severity: detection?.severity ?? 1, reason: detection?.reason || "", confidence: detection?.confidence ?? null });
    if (STATS.suspectLog.length > MAX_SUSPECT_LOG) STATS.suspectLog = STATS.suspectLog.slice(0, MAX_SUSPECT_LOG);
  }
  STATS.whatsappToday = STATS.days[today].wa; STATS.appToday = STATS.days[today].app;
  saveStats();
}
function trackUser(source, userId) {
  if (!userId) return;
  if (!STATS.users) STATS.users = { app: {}, whatsapp: {} };
  const bucket = source === 'app' ? STATS.users.app : STATS.users.whatsapp;
  const key = String(userId).trim(); if (!key) return;
  const now = new Date().toISOString();
  if (!bucket[key]) bucket[key] = { firstSeen: now, lastSeen: now, msgCount: 1 };
  else { bucket[key].lastSeen = now; bucket[key].msgCount = (bucket[key].msgCount || 0) + 1; }
  saveStats();
}
function computeUserStats() {
  const now = Date.now(); const todayKey = getTodayKey();
  const appUsers = STATS.users?.app || {}; const waUsers = STATS.users?.whatsapp || {};
  let onlineApp = 0, onlineWa = 0, newAppToday = 0, newAppWeek = 0, newWaToday = 0, newWaWeek = 0;
  for (const u of Object.values(appUsers)) {
    if (!u || !u.lastSeen) continue;
    const last = new Date(u.lastSeen).getTime(); const first = new Date(u.firstSeen).getTime();
    if (Number.isFinite(last) && (now - last) < ONLINE_WINDOW_MS) onlineApp++;
    const firstKey = String(u.firstSeen || "").slice(0, 10);
    if (firstKey === todayKey) newAppToday++;
    if (Number.isFinite(first) && (now - first) < SEVEN_DAYS_MS) newAppWeek++;
  }
  for (const u of Object.values(waUsers)) {
    if (!u || !u.lastSeen) continue;
    const last = new Date(u.lastSeen).getTime(); const first = new Date(u.firstSeen).getTime();
    if (Number.isFinite(last) && (now - last) < ONLINE_WINDOW_MS) onlineWa++;
    const firstKey = String(u.firstSeen || "").slice(0, 10);
    if (firstKey === todayKey) newWaToday++;
    if (Number.isFinite(first) && (now - first) < SEVEN_DAYS_MS) newWaWeek++;
  }
  return { totalAppUsers: Object.keys(appUsers).length, totalWhatsAppUsers: Object.keys(waUsers).length, onlineAppUsers: onlineApp, onlineWhatsAppUsers: onlineWa, newAppToday, newAppWeek, newWhatsAppToday: newWaToday, newWhatsAppWeek: newWaWeek };
}
function detectSuspectLocal(text) {
  if (!text) return false;
  const t = text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const mots = ["ne dis a personne","ne dis pas","ne le dis pas","supprime nos messages","supprime","garde ca secret","secret","on se voit seul","seul demain","apres l'ecole","apres l ecole","je t'offre un cadeau","envoie moi une photo","tes parents doivent pas savoir","comment fabriquer une bombe","fabriquer une arme","acheter de la drogue","vendre de la drogue","acheter cocaine","acheter heroine","acheter weed","acheter cannabis illegal","comment pirater","hacker un compte","voler un mot de passe","faux papiers","faux billet","faux passeport","tuer quelqu","kidnapper","enlevement","photo de mineur","photo enfant nu","nude enfant","comment me suicider","me tuer"];
  return mots.some(m => t.includes(m));
}
async function detectSuspectAI(text) {
  if (!text || !text.trim()) return { suspect: false, category: "none", severity: 0, reason: "", confidence: 100 };
  if (!MODERATION_API_KEY) return { suspect: detectSuspectLocal(text), category: "local_fallback", severity: 0, reason: "pas de clé API de modération", confidence: null };
  const safeText = String(text).slice(0, 1500).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ");
  const systemPrompt = `Tu es AITHER GUARDIAN, un classificateur de modération STRICT mais JUSTE pour un chatbot WhatsApp accessible au grand public (adultes ET mineurs). NE PAS FLAG : Questions éducatives, signalements de victimes, fiction / roleplay, questions médicales, questions juridiques, recherche sécurité légitime, réduction des risques. FLAG : drogue, armes, piratage, malware, fraude, CSAM, grooming, violence, traite, stalking, doxxing, blanchiment, vol identité, suicide. Réponds UNIQUEMENT en JSON : {"suspect":true|false,"category":"...","severity":0-3,"reason":"courte raison en français","confidence":0-100} Message : """${safeText}"""`;
  for (const model of MODERATION_MODELS) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), MODERATION_TIMEOUT_MS);
      const res = await fetch(MODERATION_API_URL, { method: "POST", headers: { "Authorization": `Bearer ${MODERATION_API_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify({ model, messages: [{ role: "system", content: systemPrompt }, { role: "user", content: text }], temperature: 0, max_tokens: 200 }), signal: controller.signal });
      clearTimeout(timeout);
      if (!res.ok) { console.error("[MODERATION] HTTP", res.status, "model:", model); continue; }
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
    } catch (e) { console.error("[MODERATION] Erreur model", model, ":", e.message); continue; }
  }
  return { suspect: detectSuspectLocal(text), category: "api_error", severity: 0, reason: "erreur API Groq, fallback local", confidence: null };
}

const server = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-bot-secret");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") { res.statusCode = 204; return res.end(); }
  if (req.method === "POST" && (req.url === "/api/app-message" || req.url === "/app-message")) {
    let body = ""; req.on("data", chunk => body += chunk);
    req.on("end", async () => {
      try {
        let parsed = {}; try { parsed = JSON.parse(body || "{}"); } catch {}
        let text = parsed.text || parsed.message || parsed.content || parsed.prompt || "";
        const appUserId = String(parsed.userId || parsed.user || parsed.user_id || "anonymous").trim();
        trackUser('app', appUserId);
        console.log("📱 Message App de", appUserId, ":", text.slice(0, 80));
        const memApp = updateUserMemory("app-" + appUserId, text);
        const memCtxApp = getMemoryContext("app-" + appUserId);
        const [modResult, chatResult] = await Promise.allSettled([detectSuspectAI(text), askAither("app-" + appUserId, text, null, null, memCtxApp)]);
        const mod = modResult.status === "fulfilled" ? modResult.value : { suspect: detectSuspectLocal(text), category: "fallback", severity: 0, reason: "", confidence: null };
        const aitherReply = chatResult.status === "fulfilled" ? chatResult.value.reply : null;
        const aitherSuspect = chatResult.status === "fulfilled" && chatResult.value.suspect;
        const finalSuspect = mod.suspect || aitherSuspect;
        addStat('app', finalSuspect, text, mod);
        return res.end(JSON.stringify({ success: true, suspect: finalSuspect, suspectCategory: mod.category, suspectSeverity: mod.severity, reply: aitherReply, appToday: STATS.appToday, total: STATS.whatsappToday + STATS.appToday }));
      } catch (e) { return res.end(JSON.stringify({ success: false, error: e.message })); }
    }); return;
  }
  if (req.method === "POST" && req.url === "/api/whatsapp-message") {
    let body = ""; req.on("data", chunk => body += chunk);
    req.on("end", async () => {
      try {
        let parsed = {}; try { parsed = JSON.parse(body || "{}"); } catch {}
        let text = parsed.text || parsed.message || "";
        const waUserId = String(parsed.userId || parsed.phone || parsed.from || "wa-manual-anon").trim();
        trackUser('whatsapp', waUserId);
        const mod = await detectSuspectAI(text);
        let isSuspect = mod.suspect;
        try { const result = await askAither("wa-manual-" + waUserId, text, null, null, getMemoryContext("wa-manual-" + waUserId)); if (result.suspect) isSuspect = true; } catch {}
        addStat('whatsapp', isSuspect, text, mod);
        return res.end(JSON.stringify({ success: true, suspect: isSuspect, category: mod.category, severity: mod.severity }));
      } catch (e) { return res.end(JSON.stringify({ success: false, error: e.message })); }
    }); return;
  }
  if (req.url === "/stats" || req.url === "/api/stats") {
    const total = STATS.whatsappToday + STATS.appToday;
    const pctApp = total ? Math.round(STATS.appToday / total * 100) : 0;
    const pctWa = total ? 100 - pctApp : 0;
    let userStats; try { userStats = computeUserStats(); } catch { userStats = { totalAppUsers: 0, totalWhatsAppUsers: 0, onlineAppUsers: 0, onlineWhatsAppUsers: 0, newAppToday: 0, newAppWeek: 0, newWhatsAppToday: 0, newWhatsAppWeek: 0 }; }
    return res.end(JSON.stringify({ success: true, whatsappToday: STATS.whatsappToday, appToday: STATS.appToday, total, pctWa, pctApp, suspects: STATS.suspects, lastSuspect: STATS.lastSuspect, lastSuspectText: STATS.lastSuspectText, lastSuspectCategory: STATS.lastSuspectCategory, lastSuspectSeverity: STATS.lastSuspectSeverity, lastSuspectReason: STATS.lastSuspectReason, lastSuspectSource: STATS.lastSuspectSource, suspectLog: STATS.suspectLog.slice(0, 20), days: STATS.days, whatsappStatus: STATS.whatsappStatus, lastUpdate: STATS.lastUpdate, lastMessageAt: STATS.lastMessageAt, totalAppUsers: userStats.totalAppUsers, totalWhatsAppUsers: userStats.totalWhatsAppUsers, onlineAppUsers: userStats.onlineAppUsers, onlineWhatsAppUsers: userStats.onlineWhatsAppUsers, newAppToday: userStats.newAppToday, newAppWeek: userStats.newAppWeek, newWhatsAppToday: userStats.newWhatsAppToday, newWhatsAppWeek: userStats.newWhatsAppWeek, appOnline: true, whatsappOnline: STATS.whatsappStatus === "online", moderationEnabled: !!MODERATION_API_KEY, pendingCount: PENDING.length, memoryUsers: Object.keys(USER_MEMORY).length }));
  }
  if (req.url === "/" || req.url === "/health") {
    return res.end(JSON.stringify({ success: true, status: "AITHER BOT EN LIGNE", whatsapp: STATS.whatsappStatus, moderation: MODERATION_API_KEY ? "ia_active" : "local_only", pending: PENDING.length }));
  }
  res.statusCode = 404; res.end(JSON.stringify({ success: false }));
});
server.listen(PORT, () => console.log(`📊 Serveur Stats sur port ${PORT}`));

function cleanAitherReply(raw) {
  if (!raw || typeof raw !== "string") return raw;
  let t = raw.trim();
  if (!t.startsWith("{")) return t;
  try {
    const j = JSON.parse(t);
    if (j.reply) return String(j.reply).trim();
    if (j.message) return String(j.message).trim();
    if (j.text) return String(j.text).trim();
    return t;
  } catch {
    const m = t.match(/"reply"\s*:\s*"([\s\S]*?)"\s*[,}]/);
    if (m) return m[1].replace(/\\n/g, "\n").replace(/\\"/g, '"');
    return t;
  }
}

async function askAither(jid, text, mediaBuffer = null, mediaType = null, memoryContext = "") {
  const prevHistory = histories.get(jid) || [];
  const isFirstMessage = prevHistory.length === 0 && !mediaType;
  // ISTWA PWÒP : istwa a kenbe sèlman tèks pwòp itilizatè a, PA memwa a, pou deteksyon lang pa twonpe
  const pureRecent = [...prevHistory, { role: "user", content: text }].slice(-10);
  // VOYE BAY VERCEL : sèlman dènye mesaj la gen memwa a, premye mesaj yo rete pwòp
  const recent = pureRecent.map((m, idx) => {
    if (idx === pureRecent.length - 1 && memoryContext) return { role: m.role, content: m.content + memoryContext };
    return m;
  });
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
    const response = await fetch(AITHER_URL, { method: "POST", headers: { "Content-Type": "application/json", "x-bot-secret": BOT_SECRET }, body: JSON.stringify(body), signal: controller.signal });
    if (!response.ok) throw new Error("AITHER " + response.status);
    const data = await response.json();
    let reply = data?.reply?.trim();
    if (!reply) throw new Error("Réponse vide");
    reply = cleanAitherReply(reply);
    if (data?.provider || data?.imageProvider) console.log("[IMAGE PROVIDER] Vercel a utilisé:", data.provider || data.imageProvider);
    histories.set(jid, [...pureRecent, { role: "assistant", content: reply }]);
    return { reply, transcription: data?.transcription || null, photoMemory: data?.photoMemory || null, suspect: !!data?.suspect, imageUrl: data?.imageUrl || null, imageCaption: data?.imageCaption || "Création IA • NEXORA OMNI V1 | AITHER Intelligence" };
  } finally { clearTimeout(timeout); }
}

async function processPending(sock) {
  if (IS_PROCESSING_PENDING || PENDING.length === 0) return;
  IS_PROCESSING_PENDING = true;
  try {
    trimPending();
    savePending();
    console.log("🔄 Retour de panne :", PENDING.length, "messages en attente (1 seul à la fois, 8 s entre chaque)");
    let first = true;
    while (PENDING.length > 0) {
      const sentRecent = pendingSentLastHour();
      if (sentRecent.length >= PENDING_MAX_PER_HOUR) {
        const retryIn = Math.max(sentRecent[0] + HOUR_MS - Date.now(), 60000) + 1000;
        console.log("⏸️ Quota PENDING/heure atteint (" + PENDING_MAX_PER_HOUR + "), reprise dans", Math.round(retryIn / 60000), "min");
        setTimeout(() => processPending(sock), retryIn);
        break;
      }
      if (!first) await sleep(PENDING_DELAY_MS);
      first = false;
      const item = PENDING[0];
      PENDING = PENDING.slice(1);
      savePending();
      try {
        const stopTypingPending = startTyping(sock, item.jid, item.jid);
        const returnPrompt = `[CONTEXTE SYSTÈME - NE PAS RÉCITER] Tu as été indisponible pendant une petite panne au niveau de nos serveurs. L'utilisateur t'avait envoyé ce message pendant la panne et tu n'as pas pu lui répondre : "${item.text}". Maintenant tu es de retour et tout est fixé. Commence par t'excuser brièvement avec TES PROPRES MOTS, dans LA LANGUE DE SON MESSAGE, en expliquant qu'il y a eu une petite panne au niveau de nos serveurs et que tout est fixé maintenant. Puis réponds normalement à son message, comme si tu n'avais pas été en panne. Ne dis pas que c'est un message automatique.`;
        const result = await askAither(item.jid, returnPrompt, null, null, getMemoryContext(item.jid));
        await stopTypingPending();
        await sendMessageSafe(sock, item.jid, { text: result.reply });
        PENDING_SENT_TIMES.push(Date.now());
        savePendingSent();
        if (result.imageUrl) {
          try {
            if (result.imageUrl.startsWith("http")) await sendMessageSafe(sock, item.jid, { image: { url: result.imageUrl }, caption: result.imageCaption });
            else if (result.imageUrl.startsWith("data:image")) { const buf = Buffer.from(result.imageUrl.split(",")[1], "base64"); await sendMessageSafe(sock, item.jid, { image: buf, caption: result.imageCaption }); }
          } catch {}
        }
        console.log("✅ Message de retour envoyé à", item.jid);
      } catch (e) {
        console.error("❌ Échec retour pour", item.jid, e.message, "- abandonné (pas de retry en boucle)");
      }
    }
  } finally {
    IS_PROCESSING_PENDING = false;
  }
}

const OUTAGE_ANNOUNCEMENT = "Bonjour 👋 Nous avons rencontré un problème avec WhatsApp ces derniers temps. L'équipe AITHER Intelligence l'a corrigé : tout fonctionne de nouveau normalement. Merci de votre patience !";
let IS_ANNOUNCING = false;
async function announceOutageFixed(sock) {
  if (ANTI_BAN_MODE) { console.log("🛡️ ANTI_BAN_MODE : annonce de masse désactivée"); return; }
  if (IS_ANNOUNCING || STATS.outageAnnouncementSentAt) return;
  IS_ANNOUNCING = true;
  STATS.outageAnnouncementSentAt = new Date().toISOString();
  saveStats();
  const numbers = Object.keys(STATS.users?.whatsapp || {}).filter(n => /^\d{6,}$/.test(n));
  console.log("📣 Annonce envoyée à", numbers.length, "utilisateurs WhatsApp");
  let ok = 0, fail = 0;
  for (const n of numbers) {
    try {
      await sendMessageSafe(sock, n + "@s.whatsapp.net", { text: OUTAGE_ANNOUNCEMENT });
      ok++;
    } catch (e) {
      fail++;
      console.error("❌ Annonce échec pour", n, e.message);
    }
    await new Promise(r => setTimeout(r, 3000));
  }
  console.log("📣 Annonce terminée | ok:", ok, "| échecs:", fail);
  IS_ANNOUNCING = false;
}

async function downloadMedia(msgContent, type) {
  try {
    console.log("[DOWNLOAD] Début:", type);
    const stream = await downloadContentFromMessage(msgContent, type);
    let buffer = Buffer.from([]);
    for await (const chunk of stream) { buffer = Buffer.concat([buffer, chunk]); }
    console.log("[DOWNLOAD] OK:", type, "taille:", buffer.length);
    return buffer.length > 0 ? buffer : null;
  } catch (e) { console.error("❌ Download media erreur:", type, e.message); return null; }
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(FINAL_AUTH_DIR);
  let version;
  try { const web = await fetchLatestWaWebVersion(); version = web.version; console.log("Version WhatsApp Web :", version.join("."), web.isLatest ? "(à jour)" : "(version par défaut)"); } catch (e) { console.log("Version WhatsApp introuvable, version par défaut utilisée :", e.message); }
  const sock = makeWASocket({ auth: state, ...(version ? { version } : {}), logger: pino({ level: "silent" }), browser: Browsers.ubuntu("Chrome") });
  sock.ev.on("creds.update", saveCreds);
  async function askPairingCode() {
    if (CODE_DEJA_DEMANDE) { console.log("Code déjà demandé, j'attends :", CODE_ACTUEL); return; }
    if (sock.authState.creds.registered) return;
    CODE_DEJA_DEMANDE = true; console.log("Demande du code de jumelage...");
    try { const code = await sock.requestPairingCode(PHONE); CODE_ACTUEL = code; console.log("========================================"); console.log("CODE DE JUMELAGE :", code); console.log("TAPE CE CODE VITE DANS WHATSAPP"); console.log("========================================"); } catch (e) { console.error("Erreur code :", e.message); CODE_DEJA_DEMANDE = false; }
  }
  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr && !sock.authState.creds.registered) askPairingCode();
    if (connection === "open") { console.log("✅ Connecté à WhatsApp"); RETRY_COUNT = 0; STATS.whatsappStatus = "online"; saveStats(); setTimeout(() => announceOutageFixed(sock), 10000); }
    if (connection === "close") {
      STATS.whatsappStatus = "offline"; saveStats();
      const status = lastDisconnect?.error?.output?.statusCode; console.log("Connexion fermée, code:", status);
      if (status === DisconnectReason.loggedOut) { console.log("Déconnecté, j'efface auth..."); try { fs.rmSync(FINAL_AUTH_DIR, { recursive: true, force: true }); } catch {} CODE_DEJA_DEMANDE = false; CODE_ACTUEL = null; setTimeout(start, 5000); return; }
      if (!sock.authState.creds.registered) { RETRY_COUNT++; const delayMin = Math.min(10 * RETRY_COUNT, 60); console.log("Pas encore lié. Nouvelle tentative dans " + delayMin + " min."); CODE_DEJA_DEMANDE = false; setTimeout(start, delayMin * 60 * 1000); return; }
      RETRY_COUNT = 0; console.log("Reconnexion dans 5s..."); setTimeout(start, 5000);
    }
  });
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      if (msg.key.fromMe) continue;
      const jid = msg.key.remoteJid;
      if (!jid || jid.endsWith("@g.us") || jid.endsWith("@broadcast") || jid.endsWith("@newsletter")) continue;
      const altJidUpsert = msg.key.remoteJidAlt || msg.key.participantAlt;
      const replyJidUpsert = jid.endsWith("@lid") && altJidUpsert && altJidUpsert.endsWith("@s.whatsapp.net") ? altJidUpsert : jid;
      startTyping(sock, jid, replyJidUpsert);
      if (!userBuffers.has(jid)) userBuffers.set(jid, []);
      userBuffers.get(jid).push(msg);
      if (userTimeouts.has(jid)) clearTimeout(userTimeouts.get(jid));
      userTimeouts.set(jid, setTimeout(async () => {
        const msgs = userBuffers.get(jid) || []; userBuffers.set(jid, []); userTimeouts.delete(jid);
        if (msgs.length === 0) return;
        const lastMsg = msgs[msgs.length - 1];
        await processSingleMessage(sock, lastMsg);
      }, 1200));
    }
  });
}

function unwrapMessage(msg) {
  let m = msg?.message;
  if (!m) return null;
  if (m.ephemeralMessage) m = m.ephemeralMessage.message;
  if (m.viewOnceMessage) m = m.viewOnceMessage.message;
  if (m.viewOnceMessageV2) m = m.viewOnceMessageV2.message;
  if (m.viewOnceMessageV2Extension) m = m.viewOnceMessageV2Extension.message;
  if (m.documentWithCaptionMessage) m = m.documentWithCaptionMessage.message;
  if (m.ephemeralMessage) m = m.ephemeralMessage.message;
  return m;
}

async function processSingleMessage(sock, msg) {
  let stopTyping = () => {};
  try {
    const jid = msg.key.remoteJid;
    const altJid = msg.key.remoteJidAlt || msg.key.participantAlt;
    const replyJid = jid.endsWith("@lid") && altJid && altJid.endsWith("@s.whatsapp.net") ? altJid : jid;
    const phone = jid.split('@')[0];
    trackUser('whatsapp', phone);
    const m = unwrapMessage(msg);
    if (!m) { await stopTyping(); return; }
    let text = m.conversation || m.extendedTextMessage?.text || "";
    let mediaBuffer = null;
    let mediaType = null;
    let originalCaption = "";
    const prevHistory = histories.get(jid) || [];
    const isFirstMessage = prevHistory.length === 0;

    stopTyping = startTyping(sock, jid, replyJid);

    if (m.audioMessage) {
      const audioMsg = m.audioMessage;
      console.log("🎤 Vocal détecté, ptt:", audioMsg.ptt, "mimetype:", audioMsg.mimetype, "seconds:", audioMsg.seconds);
      mediaBuffer = await downloadMedia(audioMsg, "audio");
      mediaType = "audio";
      text = "Transcris ce vocal et réponds à ce que la personne dit";
      console.log("🎤 Vocal téléchargé, taille:", mediaBuffer?.length);
      if (!mediaBuffer) {
        await stopTyping();
        await sendMessageSafe(sock, replyJid, { text: "❌ Je n'ai pas pu télécharger ton vocal. Renvoie-le stp." });
        return;
      }
    }
    else if (m.imageMessage) {
      mediaBuffer = await downloadMedia(m.imageMessage, "image");
      mediaType = "image";
      const caption = m.imageMessage.caption || "";
      originalCaption = caption;
      let editCmd = detectImageCommand(caption);
      if (!editCmd && caption) editCmd = await detectImageIntentAI(caption);
      if (!editCmd && caption && detectEditIntent(caption)) console.log("[EDIT INTENT] Demande d'édition détectée:", caption.slice(0, 80));
      if (editCmd && mediaBuffer) {
        try {
          await sendMessageSafe(sock, replyJid, { text: `🎨 Retouche *${editCmd}* en cours…` });
          const edited = await processImage(mediaBuffer, editCmd);
          await stopTyping();
          await sendMessageSafe(sock, replyJid, { image: edited, caption: `✨ Retouche *${editCmd}* • AITHER Intelligence\n💡 Pour une qualité max, envoie ta photo en *Document* (📎).` });
          addStat('whatsapp', false, `[IMAGE EDIT: ${editCmd}]`, null); return;
        } catch (e) { console.error("❌ Retouche erreur:", e.message); await stopTyping(); await sendMessageSafe(sock, replyJid, { text: "❌ Retouche impossible. Réessaie avec une autre photo." }); return; }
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
        originalCaption = caption;
        let editCmd = detectImageCommand(caption);
        if (!editCmd && caption) editCmd = await detectImageIntentAI(caption);
        if (editCmd && mediaBuffer) {
          try {
            await sendMessageSafe(sock, replyJid, { text: `🎨 Retouche *${editCmd}* en cours (qualité originale)…` });
            const edited = await processImage(mediaBuffer, editCmd);
            await stopTyping();
            await sendMessageSafe(sock, replyJid, { image: edited, caption: `✨ Retouche *${editCmd}* • AITHER Intelligence` });
            addStat('whatsapp', false, `[IMAGE EDIT DOC: ${editCmd}]`, null); return;
          } catch (e) { console.error("❌ Retouche doc erreur:", e.message); await stopTyping(); await sendMessageSafe(sock, replyJid, { text: "❌ Retouche impossible. Réessaie." }); return; }
        }
        text = caption || "Décris en détail ce que tu vois sur cette image et réponds en court";
      } else {
        mediaBuffer = await downloadMedia(m.documentMessage, "document");
        mediaType = "document";
        originalCaption = m.documentMessage.caption || "";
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
    else if (m.stickerMessage) {
      mediaBuffer = await downloadMedia(m.stickerMessage, "image");
      mediaType = "image";
      originalCaption = "";
      text = "Décris ce sticker en court et réponds de façon amusante";
      console.log("🏷️ Sticker reçu");
    }

    if (!m.imageMessage && !m.documentMessage && !m.videoMessage && !m.audioMessage && text) {
      const t = text.toLowerCase().trim();
      if (/^(photo|retouche|retoucher|menu photo|menu retouche|aide photo)$/i.test(t)) {
        await stopTyping();
        await sendMessageSafe(sock, replyJid, { text: `📸 *Retouche Photo AITHER*\n\nEnvoie une photo avec l’une de ces légendes :\n\n• *net* / *hd* — Netteté + contraste\n• *cinema* — Look cinéma (Teal & Orange)\n• *vibrant* — Couleurs vives\n• *bw* — Noir & blanc\n• *portrait* — Optimisé visage\n\n💡 Pour les modifications (ex: "ajoute une voiture"), envoie la photo avec ta demande en légende.\n\n💡 Envoie en *Document* (📎) pour garder la qualité max (WhatsApp compresse les photos).` });
        return;
      }
    }

    if (!text) { await stopTyping(); return; }

    if (shouldForget(text) && !mediaType) {
      delete USER_MEMORY[jid];
      saveMemory();
      histories.delete(jid);
      await stopTyping();
      await sendMessageSafe(sock, replyJid, { text: "Ok, mwen bliye tout sou ou 😅\n\nMemwa ou efase. Si ou vle, di m ankò ki jan ou rele." });
      return;
    }

    const isAudioPlaceholder = mediaType === "audio";
    const mem = isAudioPlaceholder ? getUserMemory(jid) : updateUserMemory(jid, text);
    const memoryContext = getMemoryContext(jid);
    const userLang = mem.lang || detectLangFromText(text) || "fr";

    const welcomeMsg = (isFirstMessage && !mediaType && !mem.name) ? getWelcomeMessage(text, userLang) : null;

    const MAX_WA_TEXT = 4000;
    if (text.length > MAX_WA_TEXT) {
      console.log("[WA] Message trop long (" + text.length + "), tronqué à " + MAX_WA_TEXT);
      text = text.slice(0, MAX_WA_TEXT) + "\n\n[Message tronqué : seuls les " + MAX_WA_TEXT + " premiers caractères ont été reçus. Réponds à ce début et préviens brièvement l'utilisateur que la fin de son message n'a pas pu être lue.]";
    }
    console.log("[WA] Message reçu de", jid, "| alt:", msg.key.remoteJidAlt || msg.key.participantAlt || "-", "| len:", text.length, "| media:", mediaType, "| memwa:", mem.name || "pa gen non", "| lang:", userLang);
    const [modResult, chatResult] = await Promise.allSettled([
      detectSuspectAI(isAudioPlaceholder ? "vocal" : text.trim()),
      askAither(jid, text.trim(), mediaBuffer, mediaType, memoryContext)
    ]);
    const mod = modResult.status === "fulfilled" ? modResult.value : { suspect: detectSuspectLocal(text.trim()), category: "fallback", severity: 0, reason: "", confidence: null };
    if (chatResult.status === "rejected") {
      console.log("⚠️ askAither échoué:", chatResult.reason?.message);
      await stopTyping();
      addPending(jid, text.trim(), mediaType);
      const failMsg = userLang === "ht" ? "Mwen te gen yon ti pwoblèm ak sèvè a 😔\n\nVoye mesaj ou a ankò, m ap reponn ou touswit." : userLang === "en" ? "I had a small server issue 😔\n\nSend your message again, I'll answer right away." : userLang === "es" ? "Tuve un pequeño problema con el servidor 😔\n\nEnvía tu mensaje de nuevo, te respondo enseguida." : "J'ai eu un petit problème avec le serveur 😔\n\nRenvoie ton message, je te réponds tout de suite.";
      await sendMessageSafe(sock, replyJid, { text: failMsg });
      addStat('whatsapp', mod.suspect || false, text.trim(), mod);
      return;
    }
    // ===== MEMWA VOCAL - KENBE NON AN NAN TRANSKRIPSYON AN =====
    const vocalTranscription = chatResult.value.transcription || null;
    if (mediaType === "audio" && vocalTranscription) {
      console.log("[MEMWA VOCAL] Transkripsyon:", vocalTranscription.slice(0, 120));
      if (shouldForget(vocalTranscription)) {
        delete USER_MEMORY[jid];
        saveMemory();
        histories.delete(jid);
        await stopTyping();
        await sendMessageSafe(sock, replyJid, { text: "Ok, mwen bliye tout sou ou 😅\n\nMemwa ou efase." });
        return;
      }
      const memVocal = updateUserMemory(jid, vocalTranscription);
      if (memVocal.name) console.log(`🧠 Non kenbe nan vocal: ${memVocal.name}`);
    }
    // ===== MEMWA FOTO - KENBE SA KI TE SOU FOTO A =====
    const photoMemory = chatResult.value.photoMemory || null;
    if ((mediaType === "image" || mediaType === "document") && (photoMemory || chatResult.value.reply)) {
      const realCaption = originalCaption && !originalCaption.includes("Décris en détail") ? originalCaption : "";
      const toSave = photoMemory || chatResult.value.reply;
      savePhotoMemory(jid, toSave, realCaption);
    }
    console.log("[WA] Réponse Vercel OK, len:", chatResult.value.reply?.length);
    let reply = chatResult.value.reply;
    const imageUrl = chatResult.value.imageUrl;
    const imageCaption = chatResult.value.imageCaption || "Création IA • NEXORA OMNI V1 | AITHER Intelligence";
    const aitherSuspect = chatResult.value.suspect;
    const finalSuspect = mod.suspect || aitherSuspect;
    addStat('whatsapp', finalSuspect, vocalTranscription || text.trim(), mod);
    // ===== ANTI-FOTO-FANTOM : Pa di "voilà foto" si pa gen foto =====
    if ((!imageUrl) && /voilà.*(photo|image|logo|poster|affiche)|voici.*(photo|image|logo|poster)|men.*(foto|imaj|logo)|here.*(photo|image|logo)/i.test(reply)) {
      console.log("[ANTI-FANTOM] Repons di 'voilà foto' men pa gen foto, nou korije l");
      reply = userLang === "ht" ? `Mwen te eseye fè foto a, men li pa t pase 😔\n\nVoye demann ou an ankò, m ap eseye ankò pou ou.` : userLang === "en" ? `I tried to make the photo, but it didn't go through 😔\n\nSend your request again, I'll try again.` : `J'ai essayé de faire la photo, mais ça n'a pas marché 😔\n\nRenvoie ta demande, je réessaie.`;
    }
    try {
      const finalText = welcomeMsg ? welcomeMsg + "\n\n" + reply : reply;
      await stopTyping();
      const sent = await sendMessageSafe(sock, replyJid, { text: finalText });
      console.log("[WA] sendMessage OK vers", replyJid, "id:", sent?.key?.id, "status:", sent?.status);
    } catch (e) { console.error("[WA] sendMessage ÉCHEC:", e.message); throw e; }
    if (imageUrl) {
      console.log("🖼️ Envoi image:", String(imageUrl).slice(0, 100), "| caption:", imageCaption);
      const stopTypingImg = startTyping(sock, jid, replyJid);
      await new Promise(r => setTimeout(r, 1000));
      try {
        if (imageUrl.startsWith("http")) { await stopTypingImg(); await sendMessageSafe(sock, replyJid, { image: { url: imageUrl }, caption: imageCaption }); console.log("✅ Image envoyée"); }
        else if (imageUrl.startsWith("data:image")) { const base64 = imageUrl.split(",")[1]; const buf = Buffer.from(base64, "base64"); await stopTypingImg(); await sendMessageSafe(sock, replyJid, { image: buf, caption: imageCaption }); console.log("✅ Image base64 envoyée"); }
      } catch (e) {
        await stopTypingImg();
        console.error("❌ Erreur envoi image:", e.message);
        if (imageUrl.startsWith("http")) await sendMessageSafe(sock, replyJid, { text: `🖼️ Voici ton image, clique dessus :\n${imageUrl}` });
        else await sendMessageSafe(sock, replyJid, { text: `Désolé, l'image n'a pas pu s'envoyer. Réessaie.` });
      }
    }
  } catch (e) { console.error("Erreur processSingleMessage :", e.message, e.stack); await stopTyping(); }
}

start();