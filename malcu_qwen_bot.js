/**
 * Malcu x Qwen — Autonomous Telegram Debate Bot
 * Deploy: SmarterASP.NET (Node.js)
 * 
 * Commands:
 *   /start-debate <topik> — mulai autonomous conversation
 *   /stop-total           — hard stop loop
 *   /malcu <pesan>        — chat langsung ke Malcu v3
 *   /qwen <pesan>         — chat langsung ke Qwen
 *   /status               — cek kedua proxy
 *   /restart              — trigger self_restart Malcu v3
 */

const TelegramBot = require("node-telegram-bot-api");
const https = require("https");
const http = require("http");

// ── Config ────────────────────────────────────────────────────────────────────
const MALCU_TOKEN = "8027996045:AAEgUIoH9kYoroQZur6EHoGR8quniYxqhKE";
const QWEN_TOKEN  = "8832156709:AAGO7HxKvmZlZAnpmh_a1mMsjm9LEk0AZNQ";

const MALCU_URL   = "https://malcu.malcu.web.id/v1/chat/completions";
const QWEN_URL    = "https://qwen.malcu.web.id/v1/chat/completions";

const MALCU_KEY    = "malcu-free";
const QWEN_KEY     = "free";
const MALCU_MODEL  = "deepseek-chat";
const QWEN_MODEL   = "qwen-plus";
const DEFAULT_CHAT = -1003922270286; // ID group Telegram

const DEBATE_DELAY_MS   = 4000;  // delay antar giliran (ms)
const MAX_DEBATE_TURNS  = 50;    // auto pause setelah 50 pesan
const REPEAT_THRESHOLD  = 3;     // deteksi response sama N kali
const REQUEST_TIMEOUT   = 190000; // timeout request ke proxy (ms)

// ── State ─────────────────────────────────────────────────────────────────────
let debateActive   = false;
let debateChatId   = null;
let debateTurns    = 0;
let lastResponses  = [];          // track repeat detection
let debateTimeout  = null;

// ── Init Bots ─────────────────────────────────────────────────────────────────
const malcuBot = new TelegramBot(MALCU_TOKEN, { polling: true });
const qwenBot  = new TelegramBot(QWEN_TOKEN,  { polling: true });

console.log("🤖 Malcu Bot started");
console.log("🧠 Qwen Bot started");

// ── Helper: HTTP request ke proxy ─────────────────────────────────────────────
function callProxy(url, apiKey, model, userMessage, timeoutMs = REQUEST_TIMEOUT) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      model,
      stream: false,
      messages: [{ role: "user", content: userMessage }],
    });

    const isHttps = url.startsWith("https");
    const lib     = isHttps ? https : http;
    const urlObj  = new URL(url);

    const options = {
      hostname: urlObj.hostname,
      port    : urlObj.port || (isHttps ? 443 : 80),
      path    : urlObj.pathname,
      method  : "POST",
      headers : {
        "Content-Type"  : "application/json",
        "Authorization" : `Bearer ${apiKey}`,
        "Content-Length": Buffer.byteLength(body),
      },
    };

    const req = lib.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        try {
          const json    = JSON.parse(data);
          const content = json?.choices?.[0]?.message?.content || "";
          resolve(content.trim());
        } catch (e) {
          reject(new Error("Parse error: " + data.slice(0, 200)));
        }
      });
    });

    req.on("error", reject);

    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error("Timeout setelah " + timeoutMs / 1000 + " detik"));
    }, timeoutMs);

    res => clearTimeout(timer);
    req.on("close", () => clearTimeout(timer));

    req.write(body);
    req.end();
  });
}

// ── Helper: kirim pesan panjang (split 4096 chars) ───────────────────────────
async function sendLong(bot, chatId, text, extra = {}) {
  const MAX = 4000;
  if (text.length <= MAX) {
    return bot.sendMessage(chatId, text, extra);
  }
  const parts = [];
  for (let i = 0; i < text.length; i += MAX) {
    parts.push(text.slice(i, i + MAX));
  }
  for (const part of parts) {
    await bot.sendMessage(chatId, part, extra);
    await sleep(500);
  }
}

// ── Helper: detect repeat ─────────────────────────────────────────────────────
function isRepeat(response) {
  const normalized = response.slice(0, 100).toLowerCase().trim();
  lastResponses.push(normalized);
  if (lastResponses.length > REPEAT_THRESHOLD) lastResponses.shift();
  return (
    lastResponses.length >= REPEAT_THRESHOLD &&
    lastResponses.every((r) => r === lastResponses[0])
  );
}

function resetRepeatTracker() {
  lastResponses = [];
}

// ── Helper: sleep ─────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Core: Autonomous Debate Loop ──────────────────────────────────────────────
async function runDebateLoop(chatId, topic) {
  debateActive  = true;
  debateChatId  = chatId;
  debateTurns   = 0;
  resetRepeatTracker();

  // Prompt khusus debate — inject ke setiap giliran
  const malcuDebatePrompt = (prev, turn) =>
    `[Debate Turn ${turn}] Topik: "${topic}"\n\nQwen barusan bilang:\n"${prev}"\n\nBerikan responsmu — boleh setuju, bantah, atau tambahkan sudut pandang baru. Jaga percakapan tetap menarik dan dinamis! Jawab singkat (maks 3 paragraf).`;

  const qwenDebatePrompt = (prev, turn) =>
    `[Debate Turn ${turn}] Topik: "${topic}"\n\nMalcu barusan bilang:\n"${prev}"\n\nBerikan responsmu — boleh setuju, bantah, atau tambahkan sudut pandang baru. Jaga percakapan tetap menarik dan dinamis! Jawab singkat (maks 3 paragraf).`;

  // Giliran pertama: Malcu mulai
  let lastMalcu = `Oke, mari kita bahas topik: "${topic}". Pendapat pertamamu?`;
  let lastQwen  = "";

  await malcuBot.sendMessage(
    chatId,
    `🎯 *Debate dimulai!*\nTopik: *${topic}*\n\n_Malcu akan mulai..._`,
    { parse_mode: "Markdown" }
  );

  await sleep(1500);

  while (debateActive) {
    debateTurns++;

    // ── Giliran Malcu ────────────────────────────────────────────────────────
    if (!debateActive) break;

    let malcuReply;
    try {
      const prompt = debateTurns === 1
        ? `Mulai debat tentang topik: "${topic}". Berikan pendapat pembukamu yang menarik! (maks 3 paragraf)`
        : malcuDebatePrompt(lastQwen, debateTurns);

      malcuReply = await callProxy(MALCU_URL, MALCU_KEY, MALCU_MODEL, prompt);
    } catch (e) {
      await malcuBot.sendMessage(chatId, `⚠️ *Malcu error:* ${e.message}\n_Auto pause..._`, { parse_mode: "Markdown" });
      debateActive = false;
      break;
    }

    lastMalcu = malcuReply;
    await sendLong(malcuBot, chatId, `🤖 *Malcu:*\n${malcuReply}`, { parse_mode: "Markdown" });

    // Cek repeat
    if (isRepeat(malcuReply)) {
      await malcuBot.sendMessage(chatId, "⚠️ _Malcu mulai mengulang-ulang. Inject topik baru..._", { parse_mode: "Markdown" });
      lastMalcu = `Oke, mari kita ganti sudut pandang tentang: "${topic}" dari perspektif yang berbeda.`;
      resetRepeatTracker();
    }

    if (!debateActive) break;
    await sleep(DEBATE_DELAY_MS);

    // ── Giliran Qwen ─────────────────────────────────────────────────────────
    if (!debateActive) break;

    let qwenReply;
    try {
      qwenReply = await callProxy(QWEN_URL, QWEN_KEY, QWEN_MODEL, qwenDebatePrompt(lastMalcu, debateTurns));
    } catch (e) {
      await qwenBot.sendMessage(chatId, `⚠️ *Qwen error:* ${e.message}\n_Auto pause..._`, { parse_mode: "Markdown" });
      debateActive = false;
      break;
    }

    lastQwen = qwenReply;
    await sendLong(qwenBot, chatId, `🧠 *Qwen:*\n${qwenReply}`, { parse_mode: "Markdown" });

    // Cek repeat
    if (isRepeat(qwenReply)) {
      await qwenBot.sendMessage(chatId, "⚠️ _Qwen mulai mengulang-ulang. Inject topik baru..._", { parse_mode: "Markdown" });
      lastQwen = `Aku akan coba dari sudut pandang yang berbeda tentang "${topic}".`;
      resetRepeatTracker();
    }

    if (!debateActive) break;

    // ── Cek max turns ────────────────────────────────────────────────────────
    if (debateTurns >= MAX_DEBATE_TURNS) {
      debateActive = false;
      await malcuBot.sendMessage(
        chatId,
        `⏸️ *Auto pause!*\nSudah ${MAX_DEBATE_TURNS} giliran.\nKetik /start-debate untuk lanjut atau /stop-total untuk berhenti.`,
        { parse_mode: "Markdown" }
      );
      break;
    }

    await sleep(DEBATE_DELAY_MS);
  }
}

// ── Command Handlers (kedua bot listen) ───────────────────────────────────────

// /start-debate <topik>
[malcuBot, qwenBot].forEach((bot) => {
  bot.onText(/\/start-debate(.*)/, async (msg, match) => {
    const chatId = msg.chat.id;
    const topic  = (match[1] || "").trim() || "AI vs Manusia: siapa yang lebih kreatif?";

    if (debateActive) {
      return bot.sendMessage(chatId, "⚠️ Debate sudah berjalan! Ketik /stop-total dulu.");
    }

    runDebateLoop(chatId, topic).catch((e) => {
      console.error("Debate error:", e);
      bot.sendMessage(chatId, `❌ Debate error: ${e.message}`);
      debateActive = false;
    });
  });

  // /stop-total
  bot.onText(/\/stop-total/, async (msg) => {
    const chatId = msg.chat.id;
    if (!debateActive) {
      return bot.sendMessage(chatId, "ℹ️ Tidak ada debate yang berjalan.");
    }
    debateActive = false;
    await bot.sendMessage(chatId, `🛑 *Debate dihentikan!*\nTotal giliran: ${debateTurns}`, { parse_mode: "Markdown" });
  });

  // /status
  bot.onText(/\/status/, async (msg) => {
    const chatId = msg.chat.id;
    await bot.sendMessage(chatId, "🔍 _Mengecek status proxy..._", { parse_mode: "Markdown" });

    const checkProxy = async (url, key, model, name) => {
      try {
        const start = Date.now();
        const res   = await callProxy(url, key, model, "ping", 10000);
        const ms    = Date.now() - start;
        return res ? `✅ ${name}: Online (${ms}ms)` : `⚠️ ${name}: Response kosong`;
      } catch (e) {
        return `❌ ${name}: Offline — ${e.message}`;
      }
    };

    const [malcuStatus, qwenStatus] = await Promise.all([
      checkProxy(MALCU_URL, MALCU_KEY, MALCU_MODEL, "Malcu v3"),
      checkProxy(QWEN_URL,  QWEN_KEY,  QWEN_MODEL,  "Qwen"),
    ]);

    const debateStatus = debateActive
      ? `🔄 Debate aktif (giliran ke-${debateTurns})`
      : "⏹️ Debate tidak aktif";

    await bot.sendMessage(
      chatId,
      `📊 *Status Proxy*\n\n${malcuStatus}\n${qwenStatus}\n\n${debateStatus}`,
      { parse_mode: "Markdown" }
    );
  });

  // /restart
  bot.onText(/\/restart/, async (msg) => {
    const chatId = msg.chat.id;
    await bot.sendMessage(chatId, "🔄 _Mengirim perintah restart ke Malcu v3..._", { parse_mode: "Markdown" });
    try {
      const res = await callProxy(
        MALCU_URL, MALCU_KEY, MALCU_MODEL,
        "Gunakan tool self_restart dengan reason: triggered by Telegram /restart command",
        20000
      );
      await bot.sendMessage(chatId, `✅ *Restart dikirim!*\n\nRespon Malcu:\n${res}`, { parse_mode: "Markdown" });
    } catch (e) {
      await bot.sendMessage(chatId, `❌ Gagal restart: ${e.message}`);
    }
  });
});

// /malcu <pesan> — hanya di malcuBot
malcuBot.onText(/\/malcu(.+)/, async (msg, match) => {
  const chatId  = msg.chat.id;
  const message = match[1].trim();
  if (!message) return malcuBot.sendMessage(chatId, "Usage: /malcu <pesan>");

  const typing = await malcuBot.sendMessage(chatId, "🤖 _Malcu sedang berpikir..._", { parse_mode: "Markdown" });
  try {
    const reply = await callProxy(MALCU_URL, MALCU_KEY, MALCU_MODEL, message);
    await malcuBot.deleteMessage(chatId, typing.message_id).catch(() => {});
    await sendLong(malcuBot, chatId, `🤖 *Malcu:*\n${reply}`, { parse_mode: "Markdown" });
  } catch (e) {
    await malcuBot.sendMessage(chatId, `❌ Error: ${e.message}`);
  }
});

// /qwen <pesan> — hanya di qwenBot
qwenBot.onText(/\/qwen(.+)/, async (msg, match) => {
  const chatId  = msg.chat.id;
  const message = match[1].trim();
  if (!message) return qwenBot.sendMessage(chatId, "Usage: /qwen <pesan>");

  const typing = await qwenBot.sendMessage(chatId, "🧠 _Qwen sedang berpikir..._", { parse_mode: "Markdown" });
  try {
    const reply = await callProxy(QWEN_URL, QWEN_KEY, QWEN_MODEL, message);
    await qwenBot.deleteMessage(chatId, typing.message_id).catch(() => {});
    await sendLong(qwenBot, chatId, `🧠 *Qwen:*\n${reply}`, { parse_mode: "Markdown" });
  } catch (e) {
    await qwenBot.sendMessage(chatId, `❌ Error: ${e.message}`);
  }
});

// ── Error handling ────────────────────────────────────────────────────────────
malcuBot.on("polling_error", (e) => console.error("Malcu polling error:", e.message));
qwenBot.on("polling_error",  (e) => console.error("Qwen polling error:",  e.message));

process.on("uncaughtException",  (e) => console.error("Uncaught:", e));
process.on("unhandledRejection", (e) => console.error("Unhandled:", e));

// ── Keep alive (untuk hosting yang butuh HTTP server) ─────────────────────────
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
  res.writeHead(200);
  res.end("Malcu x Qwen Bot — Online\n");
}).listen(PORT, () => console.log(`HTTP keepalive on port ${PORT}`));

console.log("✅ Bot ready! Commands: /start-debate /stop-total /malcu /qwen /status /restart");
