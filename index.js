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

// How many regular screenshots (max) from each bot get sent to Claude.
const MAX_SCREENSHOTS_PER_BOT_FOR_REPORT = 4;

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

// Scrolls the page (and any inner scrolled container) back to the top, so the
// game frame and its Play button are on screen. Arrow keys, clicks and focus
// changes can all leave the page scrolled down.
async function scrollToTop(page) {
  await page
    .evaluate(() => {
      window.scrollTo(0, 0);
      if (document.documentElement) document.documentElement.scrollTop = 0;
      if (document.body) document.body.scrollTop = 0;
      for (const el of document.querySelectorAll("*")) {
        if (el.scrollTop > 0) el.scrollTop = 0;
      }
    })
    .catch(() => {});
}

// Frames we're willing to CLICK in: the main page, plus iframes served from
// allout.game (where the game itself runs). Third-party iframes - ads - are
// never clicked, since they often contain their own "Play Now" buttons.
const GAME_HOST = (() => {
  try {
    return new URL(GAME_URL).hostname;
  } catch {
    return "allout.game";
  }
})();
function isClickableFrame(page, frame) {
  if (frame === page.mainFrame()) return true;
  try {
    const host = new URL(frame.url()).hostname;
    return host === GAME_HOST || host === "allout.game" || host.endsWith(".allout.game");
  } catch {
    return false;
  }
}

// Clicks the first visible element containing this text (searching the page
// and the game's iframes), whether it's a real <button> or a styled
// <div>/<span> acting like one. Tries the precise button match first.
async function clickIfVisible(page, text) {
  const selectors = [`button:has-text("${text}")`, `text=${text}`];
  for (const frame of page.frames()) {
    if (!isClickableFrame(page, frame)) continue;
    for (const selector of selectors) {
      try {
        const el = frame.locator(selector).first();
        if (await el.isVisible({ timeout: 800 }).catch(() => false)) {
          await el.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
          await el.click({ timeout: 2000 });
          return true;
        }
      } catch {
        // try the next selector strategy / frame
      }
    }
  }
  return false;
}

// Same, but the element's text must be EXACTLY this (so "Play" can't match
// "Play on Phone" or "Play Next").
async function clickExactIfVisible(page, text) {
  for (const frame of page.frames()) {
    if (!isClickableFrame(page, frame)) continue;
    try {
      const el = frame.locator(`text="${text}"`).first();
      if (await el.isVisible({ timeout: 800 }).catch(() => false)) {
        await el.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
        await el.click({ timeout: 2000 });
        return true;
      }
    } catch {
      // try next frame
    }
  }
  return false;
}

// Logs the visible button-like texts so, when no Play button is found, the job
// log shows what IS on screen (and we can add the right label).
async function logVisibleButtons(page, botLabel) {
  const found = [];
  for (const frame of page.frames()) {
    if (!isClickableFrame(page, frame)) continue;
    const texts = await frame
      .evaluate(() =>
        [...document.querySelectorAll('button, [role="button"], a')]
          .filter((el) => el.offsetParent !== null)
          .map((el) => (el.innerText || el.getAttribute("aria-label") || "").trim().replace(/\s+/g, " "))
          .filter((t) => t && t.length < 40)
          .slice(0, 20)
      )
      .catch(() => []);
    found.push(...texts);
  }
  console.log(`[${botLabel}] Visible buttons: ${found.length ? [...new Set(found)].join(" | ") : "(none found)"}`);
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

// Is the selector visible in the page OR any iframe? Playwright locators do
// not look inside iframes by default, and games are often embedded in one.
async function visibleInAnyFrame(page, selector) {
  for (const frame of page.frames()) {
    try {
      const el = frame.locator(selector).first();
      if (await el.isVisible({ timeout: 300 }).catch(() => false)) return true;
    } catch {
      // frame may have navigated/detached - ignore
    }
  }
  return false;
}

// How many times each bot has reloaded after a fatal client crash.
const reloadCounts = new Map();
const MAX_RELOADS_PER_BOT = 5;

// Handles two kinds of error screens:
//  1. "The web client stopped after a fatal runtime error. Reload this page
//     to continue." - the only fix is a page reload (its "Back" button just
//     leaves the game), so we reload and let the caller click Play again.
//  2. A "Game Error" / matchmaking dialog with an action button - click it
//     (never the X, which leaves the error state in place).
async function dismissErrorDialogIfPresent(page, botLabel) {
  try {
    const fatalPatterns = [
      "text=stopped after a fatal",
      "text=fatal runtime error",
      "text=Reload this page",
    ];
    for (const pattern of fatalPatterns) {
      if (await visibleInAnyFrame(page, pattern)) {
        const used = reloadCounts.get(botLabel) || 0;
        if (used >= MAX_RELOADS_PER_BOT) {
          if (used === MAX_RELOADS_PER_BOT) {
            console.warn(`[${botLabel}] Client crashed again - reached the ${MAX_RELOADS_PER_BOT}-reload limit, leaving it as is.`);
            reloadCounts.set(botLabel, used + 1);
          }
          return false;
        }
        reloadCounts.set(botLabel, used + 1);
        console.warn(`[${botLabel}] Web client crashed (fatal runtime error) - reloading page (${used + 1}/${MAX_RELOADS_PER_BOT}).`);
        await page.reload({ waitUntil: "load", timeout: 45000 }).catch((err) => {
          console.warn(`[${botLabel}] Reload failed: ${String(err.message).split("\n")[0]}`);
        });
        await sleep(8000); // let the game client start again
        return true;
      }
    }

    if (!(await page.locator("text=Game Error").first().isVisible({ timeout: 500 }).catch(() => false))) {
      return false;
    }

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

// Looks for a join button for up to ~30s (the game page may still be loading,
// or the page may have been scrolled away from it), scrolling to the top
// before each look. Generic words like "Join"/"Start" are deliberately NOT
// used - they previously matched a friend/party invite button and spammed
// real players with friend requests. Exact "Play" is safe: it can't match
// "Play on Phone" or "Play Next".
async function tryClickPlay(page, botLabel = "join") {
  const labels = ["Instant Play", "Play Now", "Play in Browser"];
  const deadline = Date.now() + 30000;
  while (true) {
    await scrollToTop(page);
    await closePhoneModalIfOpen(page);
    await dismissErrorDialogIfPresent(page, botLabel);

    for (const label of labels) {
      if (await clickIfVisible(page, label)) {
        console.log(`[${botLabel}] Clicked "${label}" to join.`);
        return true;
      }
    }
    if (await clickExactIfVisible(page, "Play")) {
      console.log(`[${botLabel}] Clicked "Play" to join.`);
      return true;
    }
    if (Date.now() >= deadline) break;
    await sleep(2000);
  }

  console.log(`[${botLabel}] No obvious play/join button found - assuming auto-join.`);
  await logVisibleButtons(page, botLabel);
  return false;
}

// Checks whether the game kicked us back to a join/reconnect prompt, and
// clicks through it if so. Specific phrases only (see note above).
async function tryReconnectIfNeeded(page, botLabel) {
  await scrollToTop(page);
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

// Light, harmless exploration so the screenshots capture more than a static
// splash screen: move the mouse and hold a movement key briefly.
async function nudgeAround(page) {
  try {
    await scrollToTop(page);
    const viewport = page.viewportSize() || { width: 1280, height: 800 };
    const x = Math.floor(Math.random() * viewport.width);
    const y = Math.floor(Math.random() * viewport.height);
    await page.mouse.move(x, y, { steps: 10 });

    // WASD only: arrow keys and Space scroll the host page when the game
    // doesn't have keyboard focus, pushing the game out of the screenshots.
    const keys = ["w", "a", "s", "d"];
    const key = keys[Math.floor(Math.random() * keys.length)];
    await page.keyboard.down(key).catch(() => {});
    await sleep(400 + Math.floor(Math.random() * 500)); // hold ~0.4-0.9s
    await page.keyboard.up(key).catch(() => {});
    await scrollToTop(page);
  } catch {
    // Non-fatal - the canvas may not respond to synthetic input.
  }
}

async function observeGame(page, botDir, botLabel) {
  await ensureDir(botDir);
  const screenshots = [];
  let reconnectCount = 0;
  const totalMs = OBSERVE_MINUTES * 60 * 1000;
  const intervalMs = SCREENSHOT_INTERVAL_SECONDS * 1000;
  const shots = Math.max(1, Math.floor(totalMs / intervalMs));

  for (let i = 0; i < shots; i++) {
    // Skip the reconnect check on the first pass - the join click just
    // happened and its button may still be on screen.
    if (i > 0) {
      const reconnected = await tryReconnectIfNeeded(page, botLabel);
      if (reconnected) reconnectCount++;
    }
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
    // Split the wait with a nudge in between so activity looks continuous
    // rather than one blip per interval.
    const half = Math.floor(intervalMs / 2);
    await sleep(half);
    await nudgeAround(page);
    await sleep(intervalMs - half);
  }

  if (reconnectCount > 0) {
    console.log(`[${botLabel}] Rejoined ${reconnectCount} time(s) during observation.`);
  }

  return { screenshots, reconnectCount };
}

// Runs one bot end-to-end. Bots share one browser process but each gets its
// own context (like a separate incognito window).
async function runBot(browser, botIndex) {
  const botLabel = `bot-${botIndex + 1}`;
  const botDir = path.join(outDir, botLabel);

  console.log(`[${botLabel}] Joining: ${GAME_URL}`);
  // Headless Chrome's default user-agent contains "HeadlessChrome", which some
  // game clients treat as unsupported. Present a standard Chrome UA instead
  // (set NORMAL_UA=false to keep the default).
  const contextOptions = { viewport: { width: 1280, height: 800 } };
  if (boolEnv("NORMAL_UA", true)) {
    contextOptions.userAgent =
      `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browser.version()} Safari/537.36`;
  }
  const context = await browser.newContext(contextOptions);
  const page = await context.newPage();

  // Record browser-side errors so a "fatal runtime error" can be explained.
  // Everything goes to runs/<id>/bot-N/console.log; the first few real errors
  // are also printed straight into the job log.
  const diagLines = [];
  let printedErrors = 0;
  const record = (kind, text, print) => {
    if (diagLines.length >= 400) return;
    const line = `${new Date().toISOString()} [${kind}] ${String(text).replace(/\s+/g, " ").slice(0, 400)}`;
    diagLines.push(line);
    if (print && printedErrors < 12) {
      printedErrors++;
      console.warn(`[${botLabel}] browser ${kind}: ${line.split("] ").slice(1).join("] ")}`);
    }
  };
  page.on("console", (msg) => {
    if (msg.type() === "error") record("console.error", msg.text(), true);
    else if (msg.type() === "warning") record("console.warning", msg.text(), false);
  });
  page.on("pageerror", (err) => {
    record("pageerror", (err.stack || err.message || String(err)).split("\n").slice(0, 3).join(" | "), true);
  });
  page.on("requestfailed", (req) => {
    record("requestfailed", `${req.url().slice(0, 150)} ${req.failure()?.errorText || ""}`, false);
  });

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

    // One-time graphics check (first bot only): a game client that needs
    // WebGL/WebGPU will hit a fatal error on a machine without either.
    if (botIndex === 0) {
      const gfx = await page
        .evaluate(() => {
          try {
            const c = document.createElement("canvas");
            const g = c.getContext("webgl2") || c.getContext("webgl");
            if (!g) return "NO WebGL available";
            const ext = g.getExtension("WEBGL_debug_renderer_info");
            const kind = typeof WebGL2RenderingContext !== "undefined" && g instanceof WebGL2RenderingContext ? "WebGL2" : "WebGL1";
            return `${kind}, renderer: ${ext ? g.getParameter(ext.UNMASKED_RENDERER_WEBGL) : "unknown"}, navigator.gpu (WebGPU): ${!!navigator.gpu}`;
          } catch (e) {
            return "check failed: " + e.message;
          }
        })
        .catch(() => "check failed");
      console.log(`[${botLabel}] Graphics: ${gfx}`);
      record("graphics", gfx, false);
    }

    await tryClickPlay(page, botLabel);
    await sleep(3000);

    console.log(
      `[${botLabel}] Observing for ~${OBSERVE_MINUTES} minute(s), screenshot every ${SCREENSHOT_INTERVAL_SECONDS}s...`
    );
    const { screenshots, reconnectCount } = await observeGame(page, botDir, botLabel);

    return {
      botLabel,
      info,
      screenshotPaths: screenshots,
      reconnectCount,
    };
  } catch (err) {
    console.error(`[${botLabel}] Bot failed: ${err.message}`);
    return {
      botLabel,
      info: { title: "", metaDescription: null, bodyTextSnippet: "" },
      screenshotPaths: [],
      reconnectCount: 0,
      error: err.message,
    };
  } finally {
    try {
      await ensureDir(botDir);
      await fs.writeFile(path.join(botDir, "console.log"), diagLines.join("\n") + "\n");
    } catch {
      // diagnostics are best-effort
    }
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

  for (const { botLabel, screenshotPaths, reconnectCount } of botResults) {
    const sampled = sampleEvenly(screenshotPaths, MAX_SCREENSHOTS_PER_BOT_FOR_REPORT);
    const reconnectNote = reconnectCount > 0 ? `, rejoined ${reconnectCount}x after being disconnected` : "";

    perBotSections.push(
      `${botLabel}: ${sampled.length} screenshots attached${reconnectNote}`
    );

    for (const p of sampled) {
      const data = await fs.readFile(p);
      imageBlocks.push({ type: "text", text: `[${botLabel} screenshot]` });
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
    `Possible bugs or issues - anything that looks broken, stuck, unclear, or inconsistent across the screenshots (e.g. UI overlap, nothing changing over time when it should, error states, empty/blank screens). Pay close attention to any bot noted below as having rejoined after a disconnect - that means the session got kicked and had to rejoin mid-observation, which is worth flagging explicitly even if the rest of the screenshots look fine, since it likely affects real players too (e.g. a guest/anonymous session timeout).`,
  ];
  if (multiBot) {
    sections.push(
      "Multiplayer observations - screenshots are labeled by bot; note any differences between bots (e.g. one stuck while others progress, players not seeing each other, desync, lobby/matchmaking issues)"
    );
  }
  sections.push("Improvement suggestions - concrete, actionable ideas");

  const systemPrompt = `You are an experienced game QA playtester and design reviewer. You are given a game's title/description text plus timelapse screenshots taken while ${
    multiBot ? `${botResults.length} independent bots` : "a bot"
  } idled/explored in the game for a few minutes${
    multiBot ? ", each as a separate simulated player joining at the same time" : ""
  }.
Write a concise, useful report for the developer covering:

${sections.map((s, i) => `${i + 1}. ${s}`).join("\n")}

Be honest and specific. If the screenshots barely change, say so plainly - that itself may be a bug (e.g. the game failing to load or respond) rather than assume it's fine. Format the report in clean markdown with headers.`;

  const userText = `Game URL: ${url}
Page title: ${info.title || "(none found)"}
Meta description: ${info.metaDescription || "(none found)"}

Visible page text (truncated):
${info.bodyTextSnippet || "(none captured)"}

${botResults.length} bot(s) observed this game in parallel, taking a screenshot roughly every
${SCREENSHOT_INTERVAL_SECONDS}s over ~${OBSERVE_MINUTES} minutes (screenshots below are sampled evenly across the run):
${perBotSections.join("\n")}

Screenshots below are labeled by which bot took them, in order.`;

  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 4000,
    system: systemPrompt,
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: userText }, ...imageBlocks],
      },
    ],
  });

  return response.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

async function main() {
  console.log(`Starting ${BOT_COUNT} bot(s) against: ${GAME_URL}`);
  await ensureDir(outDir);

  // GitHub runners have no GPU, so WebGL games can crash the client ("fatal
  // runtime error"). Software rendering plus a non-/dev/shm temp dir (the
  // runner's /dev/shm is tiny) makes that much less likely. Set
  // SOFTWARE_GL=false to switch these flags off.
  // HEADLESS=false runs a real (headed) Chrome window; the workflow's "headed"
  // option does this under a virtual display (xvfb), which some game clients
  // need in order to start.
  const launchOptions = { headless: boolEnv("HEADLESS", true) };
  if (boolEnv("SOFTWARE_GL", true)) {
    launchOptions.args = [
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--ignore-gpu-blocklist",
      "--disable-dev-shm-usage",
    ];
  }
  const browser = await chromium.launch(launchOptions);
  let botResults;
  try {
    botResults = await Promise.all(
      Array.from({ length: BOT_COUNT }, (_, i) => runBot(browser, i))
    );
  } finally {
    await browser.close();
  }

  const failedBots = botResults.filter((r) => r.error);
  if (failedBots.length > 0) {
    console.warn(
      `${failedBots.length}/${BOT_COUNT} bot(s) failed: ${failedBots
        .map((r) => `${r.botLabel} (${r.error})`)
        .join(", ")}`
    );
  }
  const usableBots = botResults.filter((r) => r.screenshotPaths.length > 0);
  if (usableBots.length === 0) {
    throw new Error("No bots produced any screenshots - nothing to report.");
  }

  console.log("Generating report...");
  let report;
  try {
    report = await buildReportWithClaude({ url: GAME_URL, botResults: usableBots });
  } catch (err) {
    console.error("Report generation failed:", err);
    report = `**AI report failed:** ${err.message}\n\nScreenshots were still saved for this run.`;
  }

  const info = usableBots[0].info;
  const failedNote =
    failedBots.length > 0
      ? `\n**Note:** ${failedBots.length}/${BOT_COUNT} bot(s) failed to produce useful data and were excluded from the report below (see logs for details).\n`
      : "";
  const totalReconnects = usableBots.reduce((sum, b) => sum + (b.reconnectCount || 0), 0);
  const reconnectNote =
    totalReconnects > 0
      ? `\n**Note:** Bots were disconnected and had to rejoin ${totalReconnects} time(s) total across the observation window - see the report below for details.\n`
      : "";
  const reportPath = path.join(outDir, "report.md");
  await fs.writeFile(
    reportPath,
    `# Playtest report\n\n**Game:** ${info.title || GAME_URL}\n**URL:** ${GAME_URL}\n**Run:** ${runId}\n**Bots:** ${BOT_COUNT}\n${failedNote}${reconnectNote}\n---\n\n${report}\n`
  );

  console.log(`\nDone. Report saved to: ${reportPath}`);
}

main().catch((err) => {
  console.error("Bot run failed:", err);
  process.exit(1);
});
