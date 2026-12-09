import "dotenv/config";
import { chromium } from "playwright";
import Anthropic from "@anthropic-ai/sdk";
import fs from "node:fs/promises";
import path from "node:path";

// ---------- config ----------
const GAME_URL = process.argv[2];

// Reads a numeric env var, falling back (instead of producing NaN) when it's
// missing/invalid, and clamping it to a sane range.
const numEnv = (name, fallback, min, max) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min ? Math.min(n, max) : fallback;
};
const boolEnv = (name, fallback) => {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  return !["false", "0", "no", "off"].includes(v.toLowerCase());
};

const OBSERVE_MINUTES = numEnv("OBSERVE_MINUTES", 5, 0.5, 60);
const SCREENSHOT_INTERVAL_SECONDS = numEnv("SCREENSHOT_INTERVAL_SECONDS", 20, 5, 600);
// Capped at 10 - bots share one browser process (separate contexts), and
// GitHub's free runners only have 2 CPU cores / 7GB RAM.
const BOT_COUNT = Math.floor(numEnv("BOT_COUNT", 1, 1, 10));
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const MODEL = process.env.CLAUDE_MODEL || "claude-sonnet-5-5";

// Chat: bots periodically type a short message into the game's chat.
const CHAT_ENABLED = boolEnv("CHAT_ENABLED", true);
const CHAT_INTERVAL_SECONDS = numEnv("CHAT_INTERVAL_SECONDS", 45, 10, 600);
// Every message is prefixed so other players/devs can tell it's a test bot.
// Set CHAT_PREFIX="" to turn the prefix off (only do that on your own games).
const CHAT_PREFIX = process.env.CHAT_PREFIX ?? "[playtest bot]";
const DEFAULT_CHAT_MESSAGES = [
  "hey everyone",
  "gg",
  "this map looks cool",
  "anyone here?",
  "nice game so far",
  "testing chat, hi!",
  "how do I get more points?",
  "is anyone else seeing lag?",
  "good luck all",
  "that was fun",
  "what's the goal here?",
  "love the art style",
];
const CHAT_MESSAGES = process.env.CHAT_MESSAGES
  ? process.env.CHAT_MESSAGES.split("|").map((s) => s.trim()).filter(Boolean)
  : DEFAULT_CHAT_MESSAGES;

// How many regular screenshots (max) from each bot get sent to Claude.
const MAX_SCREENSHOTS_PER_BOT_FOR_REPORT = 4;
// Extra "right after sending chat" screenshots (max) per bot sent to Claude.
const MAX_CHAT_SCREENSHOTS_PER_BOT_FOR_REPORT = 2;

if (!GAME_URL) {
  console.error("Usage: node index.js <allout.game link>");
  process.exit(1);
}

let parsedUrl;
try {
  parsedUrl = new URL(GAME_URL);
} catch {
  console.error("Invalid URL.");
  process.exit(1);
}
if (
  parsedUrl.protocol !== "https:" ||
  !(parsedUrl.hostname === "allout.game" || parsedUrl.hostname.endsWith(".allout.game"))
) {
  console.error("Only https://allout.game links are allowed.");
  process.exit(1);
}

const runId = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = path.join("runs", runId);

// ---------- helpers ----------
async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Picks `max` items spread evenly across the array (always includes first
// and last), so the report covers the whole run instead of just the start.
function sampleEvenly(items, max) {
  if (items.length <= max) return items;
  if (max <= 1) return [items[0]];
  return Array.from({ length: max }, (_, i) =>
    items[Math.round((i * (items.length - 1)) / (max - 1))]
  );
}

// Clicks the first visible element containing this text, regardless of
// whether it's an actual <button> tag or a styled <div>/<span> acting like
// one (common in canvas-overlay game UIs). Tries the more precise
// button-tag match first since it's less likely to misfire.
async function clickIfVisible(page, text) {
  const selectors = [`button:has-text("${text}")`, `text=${text}`];
  for (const selector of selectors) {
    try {
      const el = page.locator(selector).first();
      if (await el.isVisible({ timeout: 800 }).catch(() => false)) {
        await el.click({ timeout: 2000 });
        return true;
      }
    } catch {
      // try the next selector strategy
    }
  }
  return false;
}

// Closes a "Play on Phone" (QR code) modal if one is open, so it doesn't
// block later attempts to find the real "Instant Play" button underneath.
async function closePhoneModalIfOpen(page) {
  try {
    // "Play on Phone" is also a persistent menu button, so require the QR
    // popup's "Scan with your camera" text too before treating it as a modal.
    const modalVisible =
      (await page.locator("text=Play on Phone").first().isVisible({ timeout: 500 }).catch(() => false)) &&
      (await page.locator("text=Scan with your camera").first().isVisible({ timeout: 500 }).catch(() => false));
    if (modalVisible) {
      console.log("Closing 'Play on Phone' QR modal to reveal the real join button.");
      const closeBtn = page.locator('button[aria-label="Close"]').first();
      if (await closeBtn.isVisible({ timeout: 500 }).catch(() => false)) {
        await closeBtn.click({ timeout: 1000 }).catch(() => {});
        await sleep(500);
      }
      // No Escape-key fallback: Escape often opens the game's own pause menu.
    }
  } catch {
    // No modal present - nothing to do.
  }
}

// Dismisses the "Game Error" / matchmaking error dialog if present, by
// clicking its action button (never the X, which leaves the error state).
async function dismissErrorDialogIfPresent(page, botLabel) {
  try {
    const errorPatterns = [
      "text=Game Error",
      "text=fatal runtime error",
      "text=stopped after a fatal",
    ];
    let errorVisible = false;
    for (const pattern of errorPatterns) {
      if (await page.locator(pattern).first().isVisible({ timeout: 500 }).catch(() => false)) {
        errorVisible = true;
        break;
      }
    }
    if (!errorVisible) return false;

    const actionLabels = ["Resume", "Main Menu", "Rejoin", "Try Again", "Retry"];
    for (const label of actionLabels) {
      if (await clickIfVisible(page, label)) {
        console.log(`[${botLabel}] Detected error dialog - clicked "${label}".`);
        await sleep(1500);
        return true;
      }
    }
    console.log(`[${botLabel}] Error dialog visible but no known action button matched.`);
  } catch {
    // No error dialog present - nothing to do.
  }
  return false;
}

// Try a handful of specific labels for a join button. Generic words like
// "Join"/"Start" are deliberately NOT used - they previously matched a
// friend/party invite button and spammed real players with friend requests.
async function tryClickPlay(page, botLabel = "join") {
  await closePhoneModalIfOpen(page);
  await dismissErrorDialogIfPresent(page, botLabel);

  const labels = ["Instant Play", "Play Now", "Play in Browser"];
  for (const label of labels) {
    if (await clickIfVisible(page, label)) {
      console.log(`[${botLabel}] Clicked "${label}" to join.`);
      return true;
    }
  }

  console.log(`[${botLabel}] No obvious play/join button found - assuming auto-join.`);
  return false;
}

// Checks whether the game kicked us back to a join/reconnect prompt, and
// clicks through it if so. Specific phrases only (see note above).
async function tryReconnectIfNeeded(page, botLabel) {
  await closePhoneModalIfOpen(page);
  const dismissedError = await dismissErrorDialogIfPresent(page, botLabel);

  const labels = ["Reconnect", "Rejoin", "Instant Play", "Play Now"];
  for (const label of labels) {
    if (await clickIfVisible(page, label)) {
      console.log(`[${botLabel}] Detected disconnect/rejoin prompt - clicked "${label}".`);
      await sleep(3000);
      return true;
    }
  }

  return dismissedError;
}

async function extractGameInfo(page) {
  const title = await page.title().catch(() => "");

  const metaDescription = await page
    .locator('meta[name="description"]')
    .first()
    .getAttribute("content")
    .catch(() => null);

  const bodyText = await page
    .evaluate(() => document.body?.innerText || "")
    .catch(() => "");

  return {
    title,
    metaDescription: metaDescription || null,
    bodyTextSnippet: bodyText.slice(0, 1500),
  };
}

// If a text field (e.g. the chat box) still has focus, release it so the
// movement keys below move the character instead of typing "wasd" into chat.
async function blurTextFocus(page) {
  await page
    .evaluate(() => {
      const a = document.activeElement;
      if (a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.isContentEditable)) {
        a.blur();
      }
    })
    .catch(() => {});
}

// Light, harmless exploration so the screenshots capture more than a static
// splash screen: move the mouse and hold a movement key briefly.
async function nudgeAround(page) {
  try {
    await blurTextFocus(page);
    const viewport = page.viewportSize() || { width: 1280, height: 800 };
    const x = Math.floor(Math.random() * viewport.width);
    const y = Math.floor(Math.random() * viewport.height);
    await page.mouse.move(x, y, { steps: 10 });

    const keys = [
      "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
      "w", "a", "s", "d",
      "Space",
    ];
    const key = keys[Math.floor(Math.random() * keys.length)];
    await page.keyboard.down(key).catch(() => {});
    await sleep(400 + Math.floor(Math.random() * 500)); // hold ~0.4-0.9s
    await page.keyboard.up(key).catch(() => {});
  } catch {
    // Non-fatal - the canvas may not respond to synthetic input.
  }
}

// ---------- chat ----------
// Finds a visible chat text field. This is heuristic - if allout.game's chat
// uses something different, add its selector to this list.
const CHAT_INPUT_SELECTORS = [
  'input[placeholder*="chat" i]',
  'textarea[placeholder*="chat" i]',
  'input[placeholder*="message" i]',
  'textarea[placeholder*="message" i]',
  'input[placeholder*="say" i]',
  'input[aria-label*="chat" i]',
  'textarea[aria-label*="chat" i]',
  '[contenteditable="true"][aria-label*="chat" i]',
  '[contenteditable="true"]',
];

async function findChatInput(page) {
  for (const selector of CHAT_INPUT_SELECTORS) {
    try {
      const el = page.locator(selector).first();
      if (await el.isVisible({ timeout: 300 }).catch(() => false)) return el;
    } catch {
      // try next selector
    }
  }
  return null;
}

// Types one message into the chat and presses Enter. If no chat box is
// visible, presses Enter once to open chat (a common game convention) and
// looks again. Never types blindly: if no text field is found, nothing is typed.
async function sendChat(page, message) {
  try {
    let input = await findChatInput(page);
    let triedOpening = false;
    if (!input) {
      triedOpening = true;
      await page.keyboard.press("Enter").catch(() => {});
      await sleep(500);
      input = await findChatInput(page);
    }
    if (!input) {
      // Enter may have opened a canvas-drawn chat we can't see/type into;
      // press it again so we don't leave an invisible chat eating keys.
      if (triedOpening) await page.keyboard.press("Enter").catch(() => {});
      return { sent: false, reason: "no chat input found" };
    }
    await input.click({ timeout: 1500 });
    await input.fill(message, { timeout: 1500 });
    await page.keyboard.press("Enter");
    return { sent: true };
  } catch (err) {
    return { sent: false, reason: err.message.split("\n")[0] };
  }
}

function pickChatMessage(recent) {
  const pool = CHAT_MESSAGES.filter((m) => !recent.includes(m));
  const choices = pool.length > 0 ? pool : CHAT_MESSAGES;
  const msg = choices[Math.floor(Math.random() * choices.length)];
  recent.push(msg);
  if (recent.length > 4) recent.shift();
  return msg.slice(0, 100);
}

// Sends a chat message if it's time. Gives up after 3 failures in a row so a
// game without findable chat doesn't get Enter pressed over and over.
async function maybeChat(page, botDir, botLabel, chat) {
  if (chat.disabled || Date.now() < chat.nextAt) return;
  // Jitter the next send time by +/-20% so bots don't all talk in sync.
  chat.nextAt = Date.now() + CHAT_INTERVAL_SECONDS * 1000 * (0.8 + Math.random() * 0.4);

  const text = pickChatMessage(chat.recent);
  const message = CHAT_PREFIX ? `${CHAT_PREFIX} ${text}` : text;
  const result = await sendChat(page, message);
  chat.log.push({ message, sent: result.sent, reason: result.reason || null });

  if (result.sent) {
    chat.failures = 0;
    console.log(`[${botLabel}] Chat sent: "${message}"`);
    await sleep(1200); // let the message render before the screenshot
    const shotPath = path.join(botDir, `chat-${String(chat.shots.length).padStart(3, "0")}.jpg`);
    try {
      await page.screenshot({ path: shotPath, type: "jpeg", quality: 70 });
      chat.shots.push(shotPath);
    } catch {
      // non-fatal
    }
  } else {
    chat.failures++;
    console.warn(`[${botLabel}] Chat failed (${chat.failures}/3): ${result.reason}`);
    if (chat.failures >= 3) {
      chat.disabled = true;
      console.warn(`[${botLabel}] Giving up on chat for this run.`);
    }
  }
}

async function observeGame(page, botDir, botLabel, botIndex) {
  await ensureDir(botDir);
  const screenshots = [];
  let reconnectCount = 0;
  const totalMs = OBSERVE_MINUTES * 60 * 1000;
  const intervalMs = SCREENSHOT_INTERVAL_SECONDS * 1000;
  const shots = Math.max(1, Math.floor(totalMs / intervalMs));

  // Stagger first messages per bot so they don't all speak at once.
  const chat = {
    log: [],
    shots: [],
    recent: [],
    failures: 0,
    disabled: !CHAT_ENABLED,
    nextAt: Date.now() + 8000 + botIndex * 7000 + Math.random() * 8000,
  };

  for (let i = 0; i < shots; i++) {
    // Skip the reconnect check on the first pass - the join click just
    // happened and its button may still be on screen.
    if (i > 0) {
      const reconnected = await tryReconnectIfNeeded(page, botLabel);
      if (reconnected) reconnectCount++;
    }
    await maybeChat(page, botDir, botLabel, chat);
    await nudgeAround(page);
    const filePath = path.join(botDir, `shot-${String(i).padStart(3, "0")}.jpg`);
    try {
      await page.screenshot({ path: filePath, type: "jpeg", quality: 70 });
      screenshots.push(filePath);
      console.log(`[${botLabel}] Saved screenshot ${i + 1}/${shots}`);
    } catch (err) {
      console.warn(`[${botLabel}] Screenshot ${i + 1} failed: ${err.message}`);
      if (page.isClosed()) {
        console.error(`[${botLabel}] Page is closed - stopping early.`);
        break;
      }
    }
    // Split the wait with a nudge (and a chat check) in between so activity
    // looks continuous rather than one blip per interval.
    const half = Math.floor(intervalMs / 2);
    await sleep(half);
    await maybeChat(page, botDir, botLabel, chat);
    await nudgeAround(page);
    await sleep(intervalMs - half);
  }

  if (reconnectCount > 0) {
    console.log(`[${botLabel}] Rejoined ${reconnectCount} time(s) during observation.`);
  }

  return { screenshots, reconnectCount, chat };
}

// Runs one bot end-to-end. Bots share one browser process but each gets its
// own context (like a separate incognito window).
async function runBot(browser, botIndex) {
  const botLabel = `bot-${botIndex + 1}`;
  const botDir = path.join(outDir, botLabel);

  console.log(`[${botLabel}] Joining: ${GAME_URL}`);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();

  page.on("crash", () => {
    console.error(`[${botLabel}] Page CRASHED at ${new Date().toISOString()}`);
  });
  page.on("close", () => {
    console.warn(`[${botLabel}] Page closed at ${new Date().toISOString()}`);
  });

  try {
    // "networkidle" never fires on pages with live connections; wait for
    // basic load, then give assets time to render.
    await page.goto(GAME_URL, { waitUntil: "load", timeout: 45000 });
    await sleep(8000);

    const info = await extractGameInfo(page);
    console.log(`[${botLabel}] Extracted page info:`, info.title);

    await tryClickPlay(page, botLabel);
    await sleep(3000);

    console.log(
      `[${botLabel}] Observing for ~${OBSERVE_MINUTES} minute(s), screenshot every ${SCREENSHOT_INTERVAL_SECONDS}s` +
        (CHAT_ENABLED ? `, chat roughly every ${CHAT_INTERVAL_SECONDS}s...` : " (chat off)...")
    );
    const { screenshots, reconnectCount, chat } = await observeGame(page, botDir, botLabel, botIndex);

    return {
      botLabel,
      info,
      screenshotPaths: screenshots,
      reconnectCount,
      chatLog: chat.log,
      chatShots: chat.shots,
      chatGaveUp: chat.disabled && CHAT_ENABLED,
    };
  } catch (err) {
    console.error(`[${botLabel}] Bot failed: ${err.message}`);
    return {
      botLabel,
      info: { title: "", metaDescription: null, bodyTextSnippet: "" },
      screenshotPaths: [],
      reconnectCount: 0,
      chatLog: [],
      chatShots: [],
      chatGaveUp: false,
      error: err.message,
    };
  } finally {
    await context.close().catch(() => {});
  }
}

// ---------- report ----------
async function buildReportWithClaude({ url, botResults }) {
  if (!ANTHROPIC_API_KEY) {
    const note =
      "No ANTHROPIC_API_KEY set - skipping AI summary. " +
      "Add your key to .env (or the ANTHROPIC_API_KEY secret) and re-run to " +
      "generate the written report. Raw screenshots and page info have been " +
      "saved for this run.";
    console.log(note);
    return note;
  }

  const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY });

  const info = botResults[0].info;
  const imageBlocks = [];
  const perBotSections = [];

  for (const { botLabel, screenshotPaths, reconnectCount, chatLog, chatShots, chatGaveUp } of botResults) {
    const sampled = sampleEvenly(screenshotPaths, MAX_SCREENSHOTS_PER_BOT_FOR_REPORT);
    const chatSampled = sampleEvenly(chatShots, MAX_CHAT_SCREENSHOTS_PER_BOT_FOR_REPORT);
    const reconnectNote = reconnectCount > 0 ? `, rejoined ${reconnectCount}x after being disconnected` : "";

    let chatNote = "";
    if (CHAT_ENABLED) {
      const sentCount = chatLog.filter((c) => c.sent).length;
      chatNote = `; chat: ${sentCount}/${chatLog.length} messages typed+submitted`;
      if (chatGaveUp) chatNote += " (bot gave up after repeatedly failing to find a chat input)";
      const sentMsgs = chatLog.filter((c) => c.sent).map((c) => `"${c.message}"`);
      if (sentMsgs.length) chatNote += ` - sent: ${sentMsgs.join(", ")}`;
    }

    perBotSections.push(
      `${botLabel}: ${sampled.length} screenshots + ${chatSampled.length} post-chat screenshots attached${reconnectNote}${chatNote}`
    );

    for (const p of sampled) {
      const data = await fs.readFile(p);
      imageBlocks.push({ type: "text", text: `[${botLabel} screenshot]` });
      imageBlocks.push({
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: data.toString("base64") },
      });
    }
    for (const p of chatSampled) {
      const data = await fs.readFile(p);
      imageBlocks.push({ type: "text", text: `[${botLabel} screenshot taken ~1s after submitting a chat message]` });
      imageBlocks.push({
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: data.toString("base64") },
      });
    }
  }

  const multiBot = botResults.length > 1;

  const sections = [
    "Original concept - your best understanding of what the game is trying to be",
    "What's working - genuine strengths visible in the screenshots/description",
    `Possible bugs or issues - anything that looks broken, stuck, unclear, or inconsistent across the screenshots (e.g. UI overlap, nothing changing over time when it should, error states, empty/blank screens). Pay close attention to any bot noted below as having rejoined after a disconnect - that means the session got kicked and had to rejoin mid-observation, which is worth flagging explicitly even if the rest of the screenshots look fine, since it likely affects real players too (e.g. a guest/an
