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

// "feedback" (default): each bot looks at the game and Claude writes a short,
// specific feedback message for it to post in chat. Needs ANTHROPIC_API_KEY;
// without one the bots fall back to the generic preset lines above.
// "preset": only ever post the generic lines.
const CHAT_MODE =
  (process.env.CHAT_MODE || "feedback").toLowerCase() === "preset" ? "preset" : "feedback";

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
// Per the All Out wiki, the chat box shows "Press 'Enter' to start typing"
// (desktop) or "Tap here to start typing" (mobile) with a "Send" button, so
// those placeholders come first.
const CHAT_INPUT_SELECTORS = [
  'input[placeholder*="start typing" i]',
  'textarea[placeholder*="start typing" i]',
  'input[placeholder*="typing" i]',
  'textarea[placeholder*="typing" i]',
  'input[placeholder*="chat" i]',
  'textarea[placeholder*="chat" i]',
  'input[aria-label*="chat" i]',
  'textarea[aria-label*="chat" i]',
  '[contenteditable="true"][aria-label*="chat" i]',
  // Deliberately NOT matching loose placeholders like "message" or "say", or
  // bare contenteditable: those could be a friend/DM box or a name field, and
  // the bot must never type into (or send to) real players' private channels.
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

// The chat button is an icon (speech bubble with three dots) in the top-right
// toolbar. Opening it shows the chat log (top-left) and the typing box.
// Icons have no text, so first try DOM attributes, then fall back to finding
// the icon visually (see "Remembering what the chat button looks like").
const CHAT_BUTTON_SELECTORS = [
  'button[aria-label*="chat" i]',
  '[role="button"][aria-label*="chat" i]',
  'button[title*="chat" i]',
  'img[alt*="chat" i]',
];

async function clickChatButtonByDom(page) {
  for (const selector of CHAT_BUTTON_SELECTORS) {
    try {
      const el = page.locator(selector).first();
      if (!(await el.isVisible({ timeout: 300 }).catch(() => false))) continue;
      const box = await el.boundingBox();
      if (!box || box.y > 150) continue; // the toolbar runs along the top edge
      await el.click({ timeout: 1500 });
      return true;
    } catch {
      // try next selector
    }
  }
  return false;
}

// ---- Remembering what the chat button looks like ----
// Toolbar button ORDER changes from game to game, so we don't rely on
// position. Instead every image in ./assets whose name starts with
// "chat-icon" is a reference picture of the button, and Claude is asked to
// find that icon in the top strip of the screen. To support a game whose
// chat button looks different, just drop another reference crop in ./assets
// (e.g. assets/chat-icon-2.png).
let referenceIcons = null;
async function loadReferenceIcons() {
  if (referenceIcons) return referenceIcons;
  referenceIcons = [];
  try {
    const dir = new URL("./assets/", import.meta.url);
    const files = (await fs.readdir(dir)).filter(
      (f) => f.startsWith("chat-icon") && /\.(png|jpe?g|webp)$/i.test(f)
    );
    for (const f of files.sort()) {
      const data = await fs.readFile(new URL(f, dir));
      const ext = f.split(".").pop().toLowerCase();
      const media_type = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
      referenceIcons.push({ name: f, media_type, data: data.toString("base64") });
    }
  } catch {
    // no assets folder - fall back to the text description only
  }
  return referenceIcons;
}

// Once any bot finds the button, the others reuse its position (all bots
// load the same game, so the toolbar is laid out identically).
let chatButtonCache = null;

// Asks Claude to find the reference chat icon in the top strip of the screen.
// The guess is only accepted if it's inside that strip and not at the very
// edges, so a bad guess can't hit the close X in the far corner.
async function locateChatButtonWithClaude(page, botLabel) {
  try {
    const vp = page.viewportSize() || { width: 1280, height: 800 };
    const STRIP_H = 140;
    // Cropping to the top strip (anchored at y=0) keeps coordinates identical
    // to page coordinates and gives Claude a much tighter, clearer image.
    const shot = await page.screenshot({
      type: "jpeg",
      quality: 80,
      clip: { x: 0, y: 0, width: vp.width, height: STRIP_H },
    });
    const refs = await loadReferenceIcons();
    const content = [];
    if (refs.length > 0) {
      content.push({
        type: "text",
        text: `Reference picture(s) of the CHAT button (a speech bubble with three dots). Match by appearance:`,
      });
      for (const r of refs) {
        content.push({ type: "image", source: { type: "base64", media_type: r.media_type, data: r.data } });
      }
    }
    content.push({
      type: "text",
      text:
        `Below is the top strip of a game screen, ${vp.width}x${STRIP_H} pixels. It usually has a row of square icon buttons ` +
        "(e.g. friends, record, microphone, trophy, chat bubble, settings gear, move arrows, a white X close button) " +
        "in an order that differs per game. Find the button that looks like the reference chat icon and give its pixel center. " +
        "Never return the X, gear, arrows, trophy or microphone.",
    });
    content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: shot.toString("base64") } });

    const response = await getClient().messages.create({
      model: MODEL,
      max_tokens: 60,
      system:
        "You locate UI buttons in game screenshots. Reply with ONLY a JSON object like {\"x\":123,\"y\":45} " +
        "giving pixel coordinates in the strip image, or {\"x\":null,\"y\":null} if the chat button isn't visible.",
      messages: [{ role: "user", content }],
    });
    const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join(" ");
    const match = text.match(/\{[^}]*\}/);
    if (!match) return null;
    const { x, y } = JSON.parse(match[0]);
    if (typeof x !== "number" || typeof y !== "number") return null;
    const safe = y > 5 && y < STRIP_H - 5 && x > 20 && x < vp.width - 100;
    if (!safe) {
      console.warn(`[${botLabel}] Ignoring unsafe chat-button guess at (${x}, ${y}).`);
      return null;
    }
    return { x, y };
  } catch (err) {
    console.warn(`[${botLabel}] Couldn't locate chat button: ${String(err.message).split("\n")[0]}`);
    return null;
  }
}

// Tries once to open the chat panel via its toolbar button. Returns
// { clicked, point } - point is set when the button was found visually.
async function openChatPanel(page, botLabel) {
  if (await clickChatButtonByDom(page)) {
    console.log(`[${botLabel}] Clicked chat button (found via page attributes).`);
    await sleep(800);
    return { clicked: true, point: null };
  }
  let point = chatButtonCache;
  let source = "remembered position";
  if (!point) {
    if (!ANTHROPIC_API_KEY) return { clicked: false, point: null };
    point = await locateChatButtonWithClaude(page, botLabel);
    source = "located by matching the reference icon";
  }
  if (!point) return { clicked: false, point: null };
  await page.mouse.click(point.x, point.y);
  console.log(`[${botLabel}] Clicked chat button at (${Math.round(point.x)}, ${Math.round(point.y)}) (${source}).`);
  await sleep(800);
  return { clicked: true, point };
}

// Types one message into the chat and presses Enter. If no chat box is
// visible, presses Enter once to open chat (a common game convention) and
// looks again. Never types blindly: if no text field is found, nothing is typed.
async function sendChat(page, message, chat, botLabel) {
  try {
    let input = await findChatInput(page);
    // The button toggles the panel, so only ever click it ONCE per bot -
    // a second click could close the panel we just opened.
    if (!input && !chat.panelClickTried) {
      const opened = await openChatPanel(page, botLabel);
      if (opened.clicked) {
        chat.panelClickTried = true; // a failed locate (e.g. game still loading) can retry next round
        input = await findChatInput(page);
        // Only remember the position once it demonstrably opened the chat box.
        if (input && opened.point) chatButtonCache = opened.point;
      }
    }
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
    await sleep(300);
    // If Enter didn't submit (text still in the box), click the chat's
    // "Send" button. EXACT match only - a loose text match could hit other
    // buttons (like friend requests), which we never want to click.
    const leftover = await input.inputValue().catch(() => "");
    if (leftover && leftover.includes(message.slice(0, 20))) {
      const sendBtn = page.getByRole("button", { name: "Send", exact: true }).first();
      if (await sendBtn.isVisible({ timeout: 500 }).catch(() => false)) {
        await sendBtn.click({ timeout: 1500 }).catch(() => {});
      } else {
        const sendText = page.locator('text="Send"').first();
        if (await sendText.isVisible({ timeout: 500 }).catch(() => false)) {
          await sendText.click({ timeout: 1500 }).catch(() => {});
        }
      }
    }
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
  return msg.slice(0, 80);
}

let 
