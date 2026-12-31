// Cloudflare Worker: Telegram webhook -> GitHub Actions dispatcher (PRIXT)
//
// Required secrets/vars: BOT_TOKEN, WEBHOOK_SECRET, GH_TOKEN, GH_REPO ("user/repo")
// Storage (both optional, but strongly recommended):
//   SETTINGS  a KV namespace: per-chat settings, admin list, cookies, limits
//   COORD     a Durable Object (class Coordinator, deploy with wrangler, see wrangler.jsonc): job queue,
//             Cancel / Retry buttons, duplicate detection, fair scheduling, health numbers.
//             Without COORD the bot still works exactly like before (jobs start immediately, no queue).
// Admin panel: set ADMIN_IDS (comma-separated numeric Telegram IDs of the owners), then send /admin in a private chat.
//   Owners can add more admins inside the panel. Admins manage cookies, limits, access, blocked users.
// Access control (all optional, can also be changed in the panel):
//   ACCESS_MODE        "open" (default) or "allowlist"      ALLOWED_CHAT_IDS   comma-separated IDs (allowlist mode)
//   BLOCKED_IDS        comma-separated user or chat IDs that are always ignored
// Limits (optional defaults, the panel overrides them): RATE_LIMIT_PER_MIN (links per user per minute, default 6),
//   MAX_PARALLEL (jobs running at once, default 6), WAIT_PER_USER (jobs one person may have waiting, default 10,
//   admins exempt), WAIT_PER_CHAT (default 30), QUEUE_CAP (default 100),
//   KEEP_WARM_MIN (minutes a GitHub runner stays alive after a job so the next job starts at once, default 5,
//   0 = off), MAX_IDLE_RUNNERS (default 3). The runner life (default 50 min) is set in the panel.
// Other optional: GH_REF (default "main"), SHOW_SOURCE ("0" = Source link is OFF by default),
//   HEALTH_KEY (secret for GET /health?key=... which returns details; plain GET /health only says ok)
//
// The job (link, chat, topic, options) is encrypted with AES-GCM before it is sent to GitHub,
// so nothing private is visible in workflow run pages, even if the repository is public.
// The key is derived from BOT_TOKEN, which the workflow already has as a secret.
//
// /mp3 <link> (or /mp3 as a reply to a video the bot sent): only the audio, with clean tags and a cover.
// In inline mode too: type  @bot /mp3 <link>  and the result is the audio.
// Quality Control (in /setting): for the sites switched on, the quality buttons come first and the pick is downloaded.
// Optional CONTACT_URL: where the Contact button leads (default: the admin's Telegram profile).
// /gif <link>: the video is sent as a Telegram GIF (silent, looping). "××" anywhere in a message that has a link: the bot ignores it.
// Optional PANEL_TZ (for example Asia/Tehran): the time zone of the clock times in the panel's "Jobs, last hour" list (default UTC).
//
// PRIXT<link>: a message with the word PRIXT right before a link makes the runner try that link even when its site is
// not on the supported list (yt-dlp with a browser-like request first, then the page reader). Not available in inline mode.
//
// Webhook note: the webhook must receive "callback_query" updates (buttons). Do not restrict allowed_updates
// to ["message"] when you call setWebhook. For inline mode it must also receive "inline_query" and
// "chosen_inline_result" (leave allowed_updates unset, or list all four).
//
// "@bot /gif <link>" gives the GIF in the same way.
// "<link> caption: text": the media is sent with that caption (above the Source link). Works inline too.
// Inline mode (type @yourbot <link> in any chat): needs the COORD Durable Object and a VAULT_CHAT variable:
//   1. create a private group, add the bot as admin, send /id there and put that number in VAULT_CHAT
//   2. BotFather: /setinline (placeholder text) and /setinlinefeedback (100%)
//   A link that was downloaded before is offered instantly (the file_id is reused, no download). A new link shows a
//   "Download" result: after the user picks it, the job uploads into the vault chat and the inline message turns into
//   the media by itself. If Telegram doesn't report the pick, the Start button on that message does the same.
//   Admins can switch inline mode off in the panel (Access page) or with INLINE_MODE = "0".

// ============================================================================
//  SUPPORTED SITES  <-- to add a site, edit ONLY this block
//  1) add its domain to SITES (lowercase, no "www." - subdomains match automatically)
//  2) add the same domain to SITES in download.yml (search for "SUPPORTED SITES" there)
//  3) optionally add its name to SITE_LABELS (only used in help texts)
// ============================================================================
const SITES = [
  "instagram.com",
  "tiktok.com",
  "twitter.com",
  "x.com",
  "reddit.com",
  "redd.it",
  "pin.it",
  "youtube.com",
  "youtu.be",
  "pornhub.com",
  "pimpbunny.com",
];
const SITE_LABELS = "Instagram, TikTok, X, Pinterest, Reddit, YouTube";
// (pinterest.* with any country domain is matched separately below)
// ============================================================================

const VERSION = "4.9";
const MAX_LINKS = 3;
const QUALITY_NAMES = { H: "Best", M: "Medium", L: "Low" };
const UPLOAD_NAMES = { a: "Auto", b: "Bot API", m: "MTProto" };

// Sites that can be switched on or off in Quality Control (the key is what is stored in the settings)
const PLATFORMS = [
  { k: "ig", name: "Instagram", hosts: ["instagram.com"] },
  { k: "tt", name: "TikTok", hosts: ["tiktok.com"] },
  { k: "x", name: "X", hosts: ["twitter.com", "x.com"] },
  { k: "pn", name: "Pinterest", hosts: ["pin.it"] },
  { k: "rd", name: "Reddit", hosts: ["reddit.com", "redd.it"] },
  { k: "yt", name: "YouTube", hosts: ["youtube.com", "youtu.be"] },
];
// A link from any other site (Pimpbunny, PRIXT links, ...) is platformOf() = "o". It has no button: only "All" covers it.

function platformOf(url) {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return "o";
  }
  if (/(^|\.)pinterest\.[a-z.]+$/.test(host)) return "pn";
  for (const p of PLATFORMS) if (p.hosts.some((h) => host === h || host.endsWith("." + h))) return p.k;
  return "o";
}

const CONTACT_URL_DEFAULT = "https://t.me/lVvXxI";

// Default limits (overridable with environment variables and in the admin panel)
const LIMIT_DEFAULTS = {
  maxRun: 6, qCap: 100, waitUser: 10, waitChat: 30, rateUser: 6, rateChat: 20, rateGlobal: 120, keepWarm: 5, maxIdle: 3, life: 50, mtConns: 6,
};
const LIMIT_RANGE = {
  maxRun: [1, 20], qCap: [10, 500], waitUser: [3, 50], waitChat: [5, 100], rateUser: [1, 30], rateChat: [5, 100], rateGlobal: [20, 600],
  keepWarm: [0, 15], maxIdle: [0, 10], life: [10, 300], mtConns: [1, 10],
};
const LIMIT_STEP = { maxRun: 1, qCap: 10, waitUser: 1, waitChat: 5, rateUser: 1, rateChat: 5, rateGlobal: 10, keepWarm: 1, maxIdle: 1, life: 10, mtConns: 1 };
const LIMIT_NAMES = {
  maxRun: "Parallel downloads",
  qCap: "Queue size",
  waitUser: "Waiting per user",
  waitChat: "Waiting per chat",
  rateUser: "Links/min per user",
  rateChat: "Links/min per chat",
  rateGlobal: "Links/min total",
  keepWarm: "Keep warm (min)",
  maxIdle: "Idle runners",
  life: "Runner life (min)",
  mtConns: "Upload connections",
};
const ENV_LIMITS = {
  rateUser: "RATE_LIMIT_PER_MIN", maxRun: "MAX_PARALLEL", waitUser: "WAIT_PER_USER", waitChat: "WAIT_PER_CHAT", qCap: "QUEUE_CAP",
  keepWarm: "KEEP_WARM_MIN", maxIdle: "MAX_IDLE_RUNNERS",
};

const RETRY_MAX = 3;                 // a failed download can be retried up to 3 times
const RETRY_BACKOFF_MS = 8000;       // wait 8s, 16s, 32s before the 1st, 2nd, 3rd retry
const LEASE_START_MS = 7 * 60000;    // a started job must send its first heartbeat within 7 minutes
const LEASE_MS = 90000;              // afterwards a heartbeat is expected at least every 90 seconds
const QUEUE_TTL_MS = 30 * 60000;     // jobs that waited longer than this are dropped
const KEEP_FINISHED_MS = 60 * 60000; // finished jobs stay available for Retry for an hour
const DEDUP_TTL_MS = 7 * 24 * 3600000;
const MENU_TTL_MS = 24 * 3600000;    // quality lists are reused for a day (a new video can gain qualities later)
const FORCE_CANCEL_MS = 25000;       // a running job that ignores Cancel for 25 s is stopped through the GitHub API
const MAX_FOLLOWERS = 20;
const HB_PERSIST_MS = 30000;         // the last heartbeat of a job is saved at most this often (survives a restart)
const SUSPECT_MS = 45000;            // a running job silent for this long is checked against GitHub
const CLAIM_MS = 40000;              // a job handed to an idle runner must be picked up within this time
const WARM_START_LEASE_MS = 90000;   // ...and must send its first heartbeat within this time
const RUNNER_LEASE_MS = 75000;       // an idle runner must ask for work at least this often
const DISPATCH_CONFIRM_MS = 60000;   // a started job whose dispatch was never confirmed is started again (once)
const QUIET_AGE_MS = 3600000;        // jobs older than this are cleaned up without touching their old messages
const MIN_LIFE_LEFT_MS = 180000;     // a runner that will end within 3 minutes gets no new job
const POLL_HOLD_MS = 15000;          // how long an idle runner's request for work is held open

// ---------- Bot texts (edit freely; keep them emoji-free) ----------
// Every message follows the same shape: a short title, then Reason / Next step lines when something went wrong.
const T = {
  starting: "Starting...",
  cachePartial: "<b>Some files couldn't be sent</b>\nSend the link again.",
  pickQuality: "<b>Choose a quality from below</b>", // same text as T["pick"] in download.yml
  startFailed: "<b>Couldn't start the download</b>\nThe service didn't respond. Try again.",
  tooMany: `Only the first <b>${MAX_LINKS}</b> links were processed.`,
  unsupported: "<b>Link not supported</b>\nSee /help for supported sites.",
  sendLink: `<b>Send me a link</b>\nSupported sites: ${SITE_LABELS}`,
  linkUsage: "<b>Usage</b>\n\nSend /link together with a link, or reply to a message that has one.\n<b>Example</b>: /link https://...",
  gifUsage: "<b>Usage</b>\n\nSend /gif together with a link, or reply to a message that has one.\n<b>Example</b>: /gif https://...",
  mp3Usage: "<b>Usage</b>\n\nSend /mp3 together with a link, or reply to a video I sent (or to a message that has a link).\n<b>Example</b>: /mp3 https://...",
  mp3NoSource: "<b>I can't tell where this video came from</b>\nSend /mp3 together with its link instead.",
  menuReady: "Your menu is ready below.",
  pickGone: "This menu has expired. Send the link again.",
  rate: (s) => `<b>Slow down a little</b>\nTry again in <b>${s}s</b>.`,
  busyUser: "<b>Too many downloads waiting</b>\nWait for some of your downloads to start, then send the link again.",
  busyChat: "<b>This chat has too many downloads waiting</b>\nWait a moment and send the link again.",
  full: "<b>The bot is very busy right now</b>\nTry again in a few minutes.",
  maintenance: "<b>The bot is under maintenance</b>\nPlease try again later.",
  privateOnly: (id) =>
    `<b>This bot is private</b>\nYour ID: <code>${id}</code>\nSend it to the bot owner to get access.`,
  notAllowed: "This chat isn't allowed to use the bot.",
  chatId: (id, thread) =>
    `<b>Chat ID</b>: <code>${id}</code>` + (thread ? `\n<b>Topic ID</b>: <code>${thread}</code>` : ""),
  start: [
    "<b>Welcome to PRIXT</b>",
    "Send me a link and I will post the media right here.",
    "",
    `Supported: ${SITE_LABELS}.`,
  ].join("\n"),
  help: [
    "<b>PRIXT</b>",
    `You can send up to ${MAX_LINKS} links per message.`,
    "",
    "<b>Supported Platforms</b>",
    SITE_LABELS.split(", ").join(" \u00b7 "),
    "",
    "<b>Quick Options</b>",
    "Add any of these options to your message:",
    "",
    "\u2022 /gif  Send the video as a GIF.",
    "\u2022 /mp3  Send audio only.",
    "\u2022 /link  Get a direct download link.",
    "\u2022 Q:H \u2014 Best available quality.",
    "\u2022 Q:M \u2014 Medium quality.",
    "\u2022 Q:L \u2014 Low quality.",
    "\u2022 caption: text \u2014 Add your own caption (write it last).",
    "\u2022 \u00d7\u00d7 \u2014 Ignore all links in a message.",
    "",
    "<b>Commands</b>",
    "\u2022 /setting \u2014 Manage your preferences.",
    "\u2022 /help \u2014 Show this help message.",
    "",
    "In groups with Topics enabled, each topic has its own independent settings.",
  ].join("\n"),
  menuUpdated: "Menu updated.",
  contact: "<b>Questions, ideas or a problem?</b>\nSend a message to the admin.",
  // shown under /help in private chats only
  setup: "To use PRIXT in your group, use the button below.\nDon't forget to grant it the Delete Messages permission.",
  adminOnly: "Only group admins can change the settings.",
  noStorage: "<b>Settings aren't available yet</b>\nThe bot owner needs to connect a KV namespace named <code>SETTINGS</code>.",
  saved: "Saved",
  tooOld: "This menu is too old. Send /setting again.",
  closed: "Closed.",
  failedSave: "Couldn't save the setting. Please try again.",
  queued: (n) => `<b>Queued</b>\nPosition <b>${n}</b>. The download starts automatically.`,
  follow: "<b>Already in progress</b>\nThe file will be sent here as soon as it is ready.",
  cancelled: "<b>Cancelled</b>\nThe download was stopped.",
  cancelling: "Cancelling...",
  crash: "<b>Something went wrong</b>\nThe download stopped. Try again.",
  expired: "<b>Couldn't start the download in time</b>\nSend the link again.",
  followFailed: "<b>Download failed</b>\nSend the link again.",
  noCancel: "Cancel isn't available for this download.",
  jobGone: "This download is no longer available. Send the link again.",
  inPrep: "<b>Download</b>\nTap Start if nothing happens in a few seconds.",
  inNoFile: "<b>Couldn't attach the file</b>\nSend the link to the bot in a private chat.",
  inUsed: "Already started.",
  inOwner: "Only the person who typed this can use it.",
  inButton: "Paste a link from a supported site",
};

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const escHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const HOST_RE = new RegExp(
  "^(?:[a-z0-9-]+\\.)*(?:" +
    SITES.map(esc).join("|") +
    "|pinterest\\.[a-z]{2,3}(?:\\.[a-z]{2})?)$",
  "i"
);
const TW_MIRROR_RE = /^(?:[a-z0-9-]+\.)*(?:fxtwitter\.com|vxtwitter\.com|fixupx\.com|fixvx\.com)$/i;
const URL_RE = /https?:\/\/[^\s<>"']+/gi;
const Q_RE = /(?:^|\s)Q:([HML])(?=[\s.,;!?]|$)/i;
const CMD_RE = /^\/(\w+)(?:@(\w+))?(?:\s|$)/;
const LINK_RE = /(?:^|\s)\/link(?:@(\w+))?(?=\s|$)/i;
const GIF_RE = /(?:^|\s)\/gif(?:@(\w+))?(?=\s|$)/i;
const MP3_RE = /(?:^|\s)\/mp3(?:@(\w+))?(?=\s|$)/i;
// Two multiplication signs in a message that has a link: the bot leaves the whole message alone.
const SKIP_MARK = "\u00d7\u00d7";
// "PRIXT<link>" (spaces and < > around the link are allowed) asks for that one link to be tried even when its site is not on the list.
const PRIXT_RE = /PRIXT[ \t]*<?(https?:\/\/[^\s<>"']+)/gi;
const PRIXT_WORD = /PRIXT/i;
const OPEN_BLOCKED_TLD = /^(?:local|localhost|internal|intranet|lan|home|corp|localdomain|test|invalid|example|onion|arpa)$/i;

let botUsername = null;

// ---------- Small helpers ----------
const idList = (v) =>
  String(v || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

function toB64Url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64Url(str) {
  const s = String(str).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(s + "=".repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const newId = () => toB64Url(crypto.getRandomValues(new Uint8Array(9)));

// ---------- Crypto (everything is derived from BOT_TOKEN, which the workflow also has) ----------
const keyCache = new Map();
async function aesKey(env, label) {
  const ck = label + "|" + env.BOT_TOKEN;
  if (keyCache.has(ck)) return keyCache.get(ck);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(label + "|" + env.BOT_TOKEN));
  const key = await crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  keyCache.set(ck, key);
  return key;
}

async function sealWith(env, label, obj) {
  const key = await aesKey(env, label);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(obj)))
  );
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv, 0);
  out.set(ct, iv.length);
  return toB64Url(out);
}

async function unsealWith(env, label, str) {
  const raw = fromB64Url(str);
  const key = await aesKey(env, label);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) }, key, raw.slice(12));
  return JSON.parse(new TextDecoder().decode(pt));
}

// Encrypted job payload: AES-GCM, key = SHA-256 of "dlbot-job-v1|" + BOT_TOKEN
const sealJob = (env, obj) => sealWith(env, "dlbot-job-v1", obj);

// Job token: proves that a callback comes from the job that was started for this id (stateless HMAC).
const hmacKeys = new Map();
async function hmacKey(env) {
  if (hmacKeys.has(env.BOT_TOKEN)) return hmacKeys.get(env.BOT_TOKEN);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("dlbot-cb-v1|" + env.BOT_TOKEN));
  const key = await crypto.subtle.importKey("raw", digest, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  hmacKeys.set(env.BOT_TOKEN, key);
  return key;
}

async function jobToken(env, id) {
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(env), new TextEncoder().encode(String(id))));
  return toB64Url(sig.slice(0, 16));
}

async function verifyJobToken(env, id, token) {
  try {
    const sig = fromB64Url(token);
    if (sig.length !== 16) return false;
    const full = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(env), new TextEncoder().encode(String(id))));
    let diff = 0;
    for (let i = 0; i < 16; i++) diff |= full[i] ^ sig[i]; // constant time
    return diff === 0;
  } catch {
    return false;
  }
}

// ---------- Telegram / GitHub ----------
async function tg(env, method, body) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const j = await res.json();
      // a short flood wait is simply waited out once
      if (!j.ok && j.error_code === 429 && attempt === 0) {
        const wait = Number((j.parameters && j.parameters.retry_after) || 0);
        if (wait > 0 && wait <= 3) {
          await new Promise((r) => setTimeout(r, wait * 1000 + 100));
          continue;
        }
      }
      return j;
    } catch {
      console.log("telegram call failed:", method);
      return { ok: false };
    }
  }
  return { ok: false };
}

const GH_HEADERS = (env) => ({
  Authorization: `Bearer ${env.GH_TOKEN}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "tg-dl-worker",
});

async function ghDispatch(env, sealed) {
  let last = { ok: false, status: 0 };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(
        `https://api.github.com/repos/${env.GH_REPO}/actions/workflows/download.yml/dispatches`,
        {
          method: "POST",
          headers: { ...GH_HEADERS(env), "Content-Type": "application/json" },
          body: JSON.stringify({ ref: env.GH_REF || "main", inputs: { job: sealed } }),
          signal: AbortSignal.timeout(15000),
        }
      );
      if (res.status === 204) return { ok: true, status: 204 };
      console.log("github dispatch failed:", res.status, (await res.text()).slice(0, 300));
      last = { ok: false, status: res.status };
      if (res.status < 500) return last; // a refusal (token, repo, workflow name) does not get better by asking again
    } catch (e) {
      console.log("github dispatch error:", e && e.message);
      last = { ok: false, status: 0 };
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 800));
  }
  return last;
}

// The workflow runs that are queued or running right now (to tell real jobs from ghosts).
async function ghActiveRuns(env) {
  const ids = [];
  try {
    for (const st of ["in_progress", "queued"]) {
      const res = await fetch(
        `https://api.github.com/repos/${env.GH_REPO}/actions/workflows/download.yml/runs?status=${st}&per_page=100`,
        { headers: GH_HEADERS(env), signal: AbortSignal.timeout(15000) }
      );
      if (!res.ok) return { ok: false, ids: [], total: 0 };
      const j = await res.json();
      for (const r of j.workflow_runs || []) ids.push(String(r.id));
    }
    return { ok: true, ids, total: ids.length };
  } catch {
    return { ok: false, ids: [], total: 0 };
  }
}

async function ghCancelRun(env, runId) {
  if (!/^\d+$/.test(String(runId))) return false;
  try {
    const res = await fetch(`https://api.github.com/repos/${env.GH_REPO}/actions/runs/${runId}/cancel`, {
      method: "POST",
      headers: GH_HEADERS(env),
    });
    return res.status === 202;
  } catch {
    return false;
  }
}

async function ghPing(env) {
  const t0 = Date.now();
  try {
    const res = await fetch(`https://api.github.com/repos/${env.GH_REPO}/actions/workflows/download.yml`, {
      headers: GH_HEADERS(env),
    });
    return { ok: res.status === 200, status: res.status, ms: Date.now() - t0 };
  } catch {
    return { ok: false, status: 0, ms: Date.now() - t0 };
  }
}

// The step times of one workflow run (used to measure where the start-up seconds go).
async function ghRunJobs(env, runId) {
  if (!/^\d+$/.test(String(runId))) return null;
  try {
    const res = await fetch(`https://api.github.com/repos/${env.GH_REPO}/actions/runs/${runId}/jobs?per_page=5`, {
      headers: GH_HEADERS(env),
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

async function getBotUsername(env) {
  if (botUsername) return botUsername;
  const me = await tg(env, "getMe", {});
  if (me.ok && me.result && me.result.username) botUsername = me.result.username.toLowerCase();
  return botUsername;
}

// ============================================================================
//  Coordinator: job queue, fair scheduling, warm runners, Cancel / Retry, duplicate detection, stats.
//  Core is plain logic over a tiny storage interface ({get, put, delete, list}); it runs inside the Durable Object.
//  Every operation returns {..., fx: [effects]}: things for the caller to do (dispatch to GitHub, edit a message...).
//  The Core never makes network calls itself, so its state changes are small, fast and consistent.
//
//  Vocabulary: a JOB is one download. A RUNNER is one GitHub Actions run; it can serve several jobs one after the
//  other (it stays "warm" for a few minutes after a job so the next one starts at once).
// ============================================================================

// How often a job edits its progress message: private chats allow about one edit per second, groups about 20
// messages a minute for everything the bot says there, shared by every job running in that group.
function progressInterval(chat, running) {
  const n = Math.max(1, running);
  const iv = Number(chat) > 0 ? Math.max(2, Math.round(1.2 * n * 10) / 10) : Math.max(4, Math.ceil(3.4 * n));
  return Math.min(20, iv);
}

// The file_id records a runner reports (checked: they go into storage and later into Telegram calls).
function cleanFids(v) {
  const out = [];
  for (const r of Array.isArray(v) ? v : []) {
    if (!r || typeof r !== "object" || !["photo", "video", "animation", "document", "audio"].includes(r.t)) continue;
    if (typeof r.i !== "string" || !/^[A-Za-z0-9_-]{10,200}$/.test(r.i)) continue;
    const o = { t: r.t, i: r.i };
    for (const k of ["s", "d", "w", "h", "m"]) if (Number.isInteger(r[k]) && r[k] >= 0) o[k] = r[k];
    if (/^\d{1,30}$/.test(r.g)) o.g = String(r.g);       // album
    if (/^Part \d+\/\d+$/.test(r.p)) o.p = r.p;          // part of a split video
    out.push(o);
    if (out.length >= 30) break;
  }
  return out;
}

// The quality list a runner reports (checked like cleanFids): [[height, bytes or null]], best first.
function cleanOpts(v) {
  const out = [];
  for (const o of Array.isArray(v) ? v : []) {
    if (!Array.isArray(o) || !Number.isInteger(o[0]) || o[0] < 144 || o[0] > 9999) continue;
    out.push([o[0], Number.isInteger(o[1]) && o[1] > 0 ? o[1] : null, Number.isInteger(o[2]) && o[2] > 0 ? o[2] : null]);
    if (out.length >= 6) break;
  }
  return out;
}

// Where the quality list of a link is stored ("" = a link whose content may change: never stored).
function menuKey(p) {
  const id = p && p.u ? contentId(p.u) : null;
  return id ? "qr:" + id + (p.imp ? "|imp" : "") : "";
}

// The same file with another Spoiler or Source setting: those are applied when a file_id is sent, so they are not
// part of this key (dedupeKey is "content|quality|spoiler|source" plus "|imp", "|gif", "|mp3").
// Audio is the same file whatever the video quality setting, so the quality is left out of its key too.
const mediaKey = (key) => {
  const k = String(key).replace(/\|[01]\|[01](?=\||$)/, "");
  return k.endsWith("|mp3") ? k.replace(QUALITY_PART, "") : k;
};
const QUALITY_PART = /\|(H|M|L|R\d{3,4})(?=\||$)/;
const QUALITY_CAP = { H: Infinity, M: 720, L: 480 };

// Other keys that stand for the very same file. "M", "L", "H" and a height picked in the quality menu ("R720") are
// only different ways of asking: with the link's quality list it is known which of them download the same format
// (the runner takes the biggest "res" up to the cap). opts = [[height, bytes, res]].
function sameFileKeys(key, opts) {
  const m = String(key).match(QUALITY_PART);
  if (!m) return [key];
  const swap = (q) => key.replace(QUALITY_PART, "|" + q);
  if (key.endsWith("|mp3")) return [...new Set([key, swap("H"), swap("M"), swap("L")])];
  const list = (opts || []).filter((o) => o[2] > 0);
  const gets = (q) => {
    const cap = q[0] === "R" ? Number(q.slice(1)) : QUALITY_CAP[q];
    const fit = list.filter((o) => o[2] <= cap).sort((a, b) => b[2] - a[2] || b[0] - a[0])[0];
    return fit ? fit[0] : null;
  };
  const want = gets(m[1]);
  if (want === null) return [key];
  const others = ["H", "M", "L", ...list.map((o) => "R" + o[0])].filter((q) => gets(q) === want);
  return [...new Set([key, ...others.map(swap)])];
}

class Core {
  constructor(store, now) {
    this.s = store;
    this.now = now || (() => Date.now());
    this.S = null;
    this.snap = "";
    this.rl = new Map(); // rate windows (memory only: a restart just forgives a minute of history)
    this.hb = new Map(); // last heartbeat per running job (memory only; a copy is saved every 30 s)
    this.fx = [];
    this.lastExp = 0;
  }

  async load() {
    if (this.S) return this.S;
    const saved = (await this.s.get("S")) || {};
    this.S = Object.assign(
      { q: [], run: [], act: {}, rn: {}, st: {}, errs: [], waitEma: 0, base: "", lastClean: 0, lim: null, last: {}, vAt: 0 },
      saved
    );
    this.snap = JSON.stringify(this.S);
    return this.S;
  }

  async save() {
    const cur = JSON.stringify(this.S);
    if (cur !== this.snap) {
      await this.s.put("S", this.S);
      this.snap = cur;
    }
  }

  lim() {
    return Object.assign({}, LIMIT_DEFAULTS, (this.S && this.S.lim) || {});
  }

  async call(op, a) {
    a = a || {};
    this.fx = [];
    await this.load();
    const now = this.now();
    if (a.base) this.S.base = a.base;
    if (a.lim) this.S.lim = a.lim;
    const fn = this["op_" + op];
    if (!fn) return { error: "unknown op", fx: [] };
    if (op !== "sweep" && now - this.lastExp > 15000) {
      this.lastExp = now;
      await this.op_sweep({}, now);
    }
    const res = await fn.call(this, a, now);
    await this.save();
    return Object.assign({}, res, { fx: this.fx });
  }

  // ----- helpers -----
  async sameKeys(key, p) {
    const mk = menuKey(p);
    const v = mk ? await this.s.get(mk) : null;
    return sameFileKeys(key, v && v.o);
  }

  // The file_id record of a request: { f, ts, key } (key = the one it was found under), or null.
  async freshMedia(key, p, now) {
    if (!key) return null;
    for (const k of await this.sameKeys(key, p)) {
      const v = await this.s.get("fm:" + mediaKey(k));
      if (v && now - v.ts < DEDUP_TTL_MS && Array.isArray(v.f) && v.f.length) return { ...v, key: k };
    }
    return null;
  }

  // The delivered messages of a request (copyMessages), for the same Spoiler and Source settings.
  async freshRef(key, p, now) {
    if (!key) return null;
    for (const k of await this.sameKeys(key, p)) {
      const c = await this.s.get("d:" + k);
      if (c && now - c.ts < DEDUP_TTL_MS) return { chat: c.chat, ids: c.ids, key: k };
    }
    return null;
  }
  job(id) { return this.s.get("j:" + id); }
  putJob(j) { return this.s.put("j:" + j.id, j); }
  lastSeen(j) { return Math.max(this.hb.get(j.id) || 0, j.th || 0, j.td || 0); }
  // Where the status message of a job (or of a follower) lives: a chat message, or an inline message.
  tgt(x) { return x.im ? { im: x.im } : { chat: x.chat, msg: x.sid }; }
  // Inline messages are not limited like a chat is: progress edits may be as frequent as in a private chat.
  piOf(j) { return progressInterval(j.im ? 1 : j.chat, this.chatRunning(j.chat)); }

  bump(k) {
    const d = new Date(this.now()).toISOString().slice(0, 10);
    if (this.S.st.day !== d) this.S.st = { day: d };
    this.S.st[k] = (this.S.st[k] || 0) + 1;
  }

  err(reason) {
    this.S.errs.push({ t: this.now(), r: String(reason).slice(0, 60) });
    if (this.S.errs.length > 10) this.S.errs.shift();
  }

  rateCheck(user, chat, lim, cost, now) {
    const keys = [["u", user, lim.rateUser], ["c", chat, lim.rateChat], ["g", "all", lim.rateGlobal]];
    const arrs = keys.map(([sc, id]) => (this.rl.get(sc + ":" + id) || []).filter((t) => now - t < 60000));
    for (let i = 0; i < keys.length; i++) {
      const c = Math.min(cost, keys[i][2]);
      if (arrs[i].length + c > keys[i][2]) {
        return { wait: Math.max(1, Math.ceil((60000 - (now - arrs[i][0])) / 1000)), scope: keys[i][0] };
      }
    }
    keys.forEach(([sc, id, limit], i) => {
      for (let n = 0; n < Math.min(cost, limit); n++) arrs[i].push(now);
      this.rl.set(sc + ":" + id, arrs[i]);
    });
    if (this.rl.size > 3000) {
      for (const [k, v] of this.rl) if (!v.length || now - v[v.length - 1] > 60000) this.rl.delete(k);
    }
    return null;
  }

  // The queued job that should start next. Fair order: users (then chats) with fewer running jobs first, then the
  // one whose last start is the oldest (round robin, so a long backlog of one user never blocks the others), then FIFO.
  pick() {
    const S = this.S;
    const runU = {};
    const runC = {};
    for (const id of S.run) {
      const a = S.act[id];
      if (a) {
        runU[a.u] = (runU[a.u] || 0) + 1;
        runC[a.c] = (runC[a.c] || 0) + 1;
      }
    }
    const last = S.last || {};
    let best = -1;
    let bestKey = null;
    const n = Math.min(S.q.length, 300);
    for (let i = 0; i < n; i++) {
      const a = S.act[S.q[i]];
      if (!a) continue;
      const key = [runU[a.u] || 0, runC[a.c] || 0, last[a.u] || 0, i];
      if (!bestKey || this.less(key, bestKey)) {
        bestKey = key;
        best = i;
      }
    }
    return best;
  }

  less(a, b) {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
    return false;
  }

  // The warm runner that most recently became idle (older idle runners are left to time out).
  findIdle(now) {
    let best = null;
    for (const r of Object.values(this.S.rn)) {
      if (r.st !== "idle" || r.pend || r.job || !r.pl) continue; // pl: proven to be a runner that can serve more jobs
      if (now - r.th > RUNNER_LEASE_MS) continue;
      if (r.l - (now - r.t0) < MIN_LIFE_LEFT_MS) continue;
      if (!best || r.is > best.is) best = r;
    }
    return best;
  }

  chatRunning(chat) {
    let n = 0;
    for (const rid of this.S.run) if (this.S.act[rid] && this.S.act[rid].c === chat) n++;
    return n;
  }

  // Starts as many queued jobs as there is room for: on an idle warm runner when there is one, otherwise on a new runner.
  async schedule() {
    const S = this.S;
    const now = this.now();
    const lim = this.lim();
    while (S.run.length < lim.maxRun && S.q.length) {
      const i = this.pick();
      if (i < 0) {
        S.q = S.q.filter((id) => S.act[id]);
        break;
      }
      const id = S.q.splice(i, 1)[0];
      const j = await this.job(id);
      if (!j || j.st !== "queued") {
        delete S.act[id];
        continue;
      }
      j.st = "running";
      j.td = now;
      j.th = 0;
      j.hs = 0;
      j.dc = 0;
      j.wm = 0;
      delete j.rid;
      S.last = S.last || {};
      S.last[j.user] = now;
      const lk = Object.keys(S.last);
      if (lk.length > 400) for (const u of lk.sort((x, y) => S.last[x] - S.last[y]).slice(0, 200)) delete S.last[u];
      S.run.push(id);
      this.hb.set(id, now);
      const pi = this.piOf(j);
      const idle = lim.keepWarm > 0 ? this.findIdle(now) : null;
      if (idle) {
        idle.job = id;
        idle.pend = { id, p: j.p, at: j.at, pi };
        idle.pa = now;
        idle.cl = 0;
        idle.is = 0;
        idle.st = "busy";
        j.rid = idle.id;
        j.dc = 1;
        j.wm = 1;
        this.fx.push({ t: "assign", rid: idle.id });
      } else {
        const e = { t: "dispatch", id, p: j.p, at: j.at, pi };
        if (lim.keepWarm > 0) {
          const rid = newId();
          S.rn[rid] = { id: rid, st: "busy", job: id, t0: now, th: now, is: 0, pend: null, pa: 0, cl: 0, run: "" };
          S.rn[rid].l = lim.life * 60000;
          j.rid = rid;
          e.rid = rid;
          e.warm = { k: lim.keepWarm * 60, l: lim.life * 60 };
        }
        this.fx.push(e);
      }
      await this.putJob(j);
    }
  }

  // The runner that served a job is free again (kept warm) or gone (it misbehaved).
  releaseRunner(j, keep, now) {
    const r = j.rid && this.S.rn[j.rid];
    if (!r) return;
    if (keep && !(r.job && r.job !== j.id)) {
      r.job = "";
      r.pend = null;
      r.st = "idle";
      r.is = now;
      r.th = now;
    } else if (!keep) {
      delete this.S.rn[j.rid];
    }
  }

  // Takes a job out of every list and marks how it ended.
  async finish(j, st, now) {
    const S = this.S;
    S.run = S.run.filter((x) => x !== j.id);
    S.q = S.q.filter((x) => x !== j.id);
    delete S.act[j.id];
    this.hb.delete(j.id);
    j.st = st;
    j.tf = now;
    if (j.key && (await this.s.get("f:" + j.key)) === j.id) await this.s.delete("f:" + j.key);
  }

  async deliverFollowers(j, ids, fids) {
    for (const f of j.fl || []) {
      if (f.im) {
        this.fx.push({ t: "ifin", im: f.im, f: (fids && fids[0]) || null });
      } else if (String(f.chat) === String(j.chat) && String(f.thread || "") === String(j.thread || "")) {
        this.fx.push({ t: "del", chat: f.chat, msg: f.sid }); // same place: the file is already right there
      } else {
        this.fx.push({ t: "deliver", to: { chat: f.chat, thread: f.thread, sid: f.sid }, from: { chat: j.chat, ids } });
      }
    }
  }

  failFollowers(j, quiet) {
    if (quiet) return;
    for (const f of j.fl || []) this.fx.push(Object.assign({ t: "edit", kind: "followFailed" }, this.tgt(f)));
  }

  // When the person who started a download cancels it, the next person waiting for the same file takes over.
  async promote(j, now) {
    const [first, ...rest] = j.fl || [];
    if (!first) return;
    const inl = !!first.im;
    const p = Object.assign({}, j.p, {
      c: String(first.chat), t: first.thread ? String(first.thread) : "", s: inl ? "" : String(first.sid), rp: "", im: inl ? first.im : "",
    });
    const nj = {
      id: newId(), user: first.user, chat: first.chat, thread: first.thread || "", sid: first.sid || "", key: j.key,
      mode: j.mode, p, at: 0, st: "queued", t0: now, fl: rest, im: inl ? first.im : "", cs: inl ? "i:" + first.user : "",
    };
    this.S.act[nj.id] = { u: nj.user, c: nj.cs || nj.chat };
    this.S.q.push(nj.id);
    await this.putJob(nj);
    if (nj.key) await this.s.put("f:" + nj.key, nj.id);
    this.fx.push(Object.assign({ t: "edit", kind: "starting", cid: nj.id }, this.tgt(nj)));
  }

  // A job that is lost, refused or released: the user gets the error (with Retry) unless the job is old
  // (then its message is long forgotten and is left alone).
  async failJob(j, reason, retryable, now, keepRunner) {
    await this.finish(j, "failed", now);
    this.releaseRunner(j, !!keepRunner, now);
    j.rt = !!retryable;
    j.rs = reason;
    this.bump("fail");
    this.err(reason);
    const quiet = now - (j.t0 || now) > QUIET_AGE_MS;
    if (!quiet) {
      this.fx.push(Object.assign({ t: "edit", kind: reason === "dispatch" ? "startFailed" : "crash", rid: retryable ? j.id : "" }, this.tgt(j)));
    }
    this.failFollowers(j, quiet);
    await this.putJob(j);
  }

  // Admission: duplicates, caps, then the queue. Returns {state: cached|follow|rate|busy|full|started|queued, ...}.
  async admit(spec, opts) {
    const S = this.S;
    const now = this.now();
    const lim = this.lim();
    const scope = spec.cs || spec.chat; // inline jobs share one vault chat: their "chat" for limits is the person
    if (!opts.noRate) {
      const r = this.rateCheck(spec.user, scope, lim, 1, now);
      if (r) return { state: "rate", wait: r.wait, scope: r.scope };
    }
    if (spec.key && spec.mode !== "link") {
      if (!opts.noCache) {
        const m = await this.freshMedia(spec.key, spec.p, now);
        // copied messages keep their caption, so they are only for requests without one
        const ref = spec.p && spec.p.cap ? null : await this.freshRef(spec.key, spec.p, now);
        if (m || ref) {
          this.bump("cached");
          const p = spec.p || {};
          return { state: "cached", ref, key: (m && m.key) || spec.key, media: m ? { items: m.f, sp: p.sp, n: p.n, u: p.u, rp: p.rp, cap: p.cap } : null };
        }
      }
      // a follower gets a copy of the leader's messages: captioned requests neither follow nor lead
      const lid = spec.p && spec.p.cap ? null : await this.s.get("f:" + spec.key);
      if (lid) {
        const lj = await this.job(lid);
        if (lj && (lj.st === "queued" || lj.st === "running")) {
          lj.fl = lj.fl || [];
          if (lj.fl.length >= MAX_FOLLOWERS) return { state: "busy", scope: "chat" };
          lj.fl.push({ chat: spec.chat, thread: spec.thread || "", sid: spec.sid, user: spec.user, im: spec.im || "" });
          await this.putJob(lj);
          return { state: "follow", leader: lj.id };
        }
        await this.s.delete("f:" + spec.key);
      }
    }
    // Caps only matter when the job would have to wait. A job that can start right away is always accepted
    // (so a message with three links is never cut in the middle), and admins have no per-person waiting cap.
    if (S.run.length >= lim.maxRun) {
      let wU = 0;
      let wC = 0;
      for (const id of S.q) {
        const a = S.act[id];
        if (a && a.u === spec.user) wU++;
        if (a && a.c === scope) wC++;
      }
      if (!opts.adm && wU >= lim.waitUser) return { state: "busy", scope: "user" };
      if (!opts.adm && wC >= lim.waitChat) return { state: "busy", scope: "chat" };
      if (S.q.length >= lim.qCap) return { state: "full" };
    }
    const j = {
      id: spec.id, user: spec.user, chat: spec.chat, thread: spec.thread || "", sid: spec.sid, key: spec.key || "",
      mode: spec.mode || "download", p: spec.p, at: spec.at || 0, st: "queued", t0: now, fl: [], im: spec.im || "", cs: spec.cs || "",
    };
    S.act[j.id] = { u: j.user, c: scope };
    S.q.push(j.id);
    await this.putJob(j);
    if (j.key && j.mode !== "link" && !(j.p && j.p.cap)) await this.s.put("f:" + j.key, j.id);
    await this.schedule();
    if (S.run.includes(j.id)) return { state: "started", id: j.id };
    return { state: "queued", id: j.id, pos: S.q.indexOf(j.id) + 1 };
  }

  // ----- operations: jobs -----
  async op_submit(a) {
    return this.admit(
      { id: a.id, user: String(a.user), chat: String(a.chat), thread: a.thread ? String(a.thread) : "", sid: String(a.sid || ""), key: a.key || "", mode: a.mode, p: a.p, at: 0, im: a.im || "", cs: a.cs || "" },
      { noCache: !!a.noCache, adm: !!a.adm }
    );
  }

  // A quality menu for a link that was asked about before: no runner is needed. The job is stored as "asked",
  // exactly like one whose runner has shown the menu, so the buttons work the same way.
  async op_menu(a, now) {
    const k = menuKey(a.p);
    const v = k ? await this.s.get(k) : null;
    if (!v || now - v.ts >= MENU_TTL_MS) return { state: "none" };
    const user = String(a.user);
    const chat = String(a.chat);
    const r = this.rateCheck(user, chat, this.lim(), 1, now);
    if (r) return { state: "rate", wait: r.wait, scope: r.scope };
    const sent = async (key) => {
      return !!(await this.freshMedia(key, a.p, now)) || (!a.p.cap && !!(await this.freshRef(key, a.p, now)));
    };
    const opts = [];
    for (const [h, size] of v.o) opts.push({ h, size, ready: await sent(pickKey(a.p, "R" + h)) });
    const audio = await sent(pickKey(a.p, "a"));
    await this.putJob({
      id: a.id, user, chat, thread: a.thread ? String(a.thread) : "", sid: String(a.sid), key: "",
      mode: "download", p: a.p, at: 0, st: "asked", t0: now, tf: now, fl: [], im: "", cs: "",
    });
    this.bump("ask");
    return { state: "menu", id: a.id, opts, audio };
  }

  // ----- operations: inline mode -----
  // Known file_ids of a result (no download needed).
  async op_fidGet(a, now) {
    const v = (await this.freshMedia(a.key, { u: a.u }, now)) || (a.key ? await this.s.get("fi:" + a.key) : null);
    return { f: v && now - v.ts < DEDUP_TTL_MS && Array.isArray(v.f) && v.f.length ? v.f : null };
  }

  // One inline query: known file_ids, or a note of what the placeholder result (id) stands for.
  async op_inq(a, now) {
    const v = (await this.freshMedia(a.key, { u: a.u }, now)) || (a.key ? await this.s.get("fi:" + a.key) : null);
    if (v && now - v.ts < DEDUP_TTL_MS && Array.isArray(v.f) && v.f.length) return { f: v.f };
    await this.s.put("iq:" + a.id, { u: String(a.u).slice(0, 2000), q: a.q, user: String(a.user), ts: now, used: 0, am: a.am ? 1 : 0, gf: a.gf ? 1 : 0, cap: String(a.cap || "") });
    return { f: null };
  }

  // The person picked (or pressed Start): the first caller gets the note, later callers are told it is used.
  async op_iqTake(a, now) {
    const k = "iq:" + a.id;
    const v = await this.s.get(k);
    if (!v) return { rec: null };
    if (String(v.user) !== String(a.user)) return { denied: true };
    if (v.used) return { used: true };
    v.used = 1;
    await this.s.put(k, v);
    return { rec: v };
  }

  // Cancel pressed before the pick was ever reported: the pick must not start anything later.
  async op_iqKill(a) {
    const k = "iq:" + a.id;
    const v = await this.s.get(k);
    if (!v || v.used || String(v.user) !== String(a.user)) return { killed: false };
    v.used = 1;
    await this.s.put(k, v);
    return { killed: true };
  }

  async op_dropCache(a) {
    if (a.key) await this.s.delete("d:" + a.key);
    if (a.key && a.media) await this.s.delete("fm:" + mediaKey(a.key)); // Telegram no longer accepts its file_ids
    return { ok: true };
  }

  async op_hb(a, now) {
    const j = await this.job(a.id);
    if (!j) return { cancel: false, unknown: true };
    if (j.st !== "running") return { cancel: j.st === "cancelled" || !!j.cx };
    const run = a.run ? String(a.run) : "";
    // a second run for a job that another run already owns (a double start): it must leave without a trace
    if (run && j.run && j.run !== run) return { cancel: false, dup: true };
    this.hb.set(j.id, now);
    let dirty = false;
    if (!j.hs) {
      j.hs = 1;
      j.h1 = now; // time of the first heartbeat: the job is really up
      dirty = true;
      const wait = now - (j.t0 || now);
      this.S.waitEma = this.S.waitEma ? Math.round(this.S.waitEma * 0.8 + wait * 0.2) : wait;
      if (j.wm) {
        // a job that went to a warm runner: how long from the hand-over to the first heartbeat
        const wmx = this.S.warm || { n: 0, ms: 0 };
        const ms = Math.max(0, now - (j.td || now));
        wmx.ms = wmx.n ? Math.round(wmx.ms * 0.8 + ms * 0.2) : ms;
        wmx.n = Math.min(wmx.n + 1, 100000);
        this.S.warm = wmx;
      }
    }
    if (run && !j.run) {
      j.run = run;
      dirty = true;
    }
    if (now - (j.th || 0) > HB_PERSIST_MS) {
      j.th = now; // survives a restart of the coordinator: the job keeps the time it was last seen
      dirty = true;
    }
    const r = j.rid && this.S.rn[j.rid];
    if (r) {
      if (a.sv) r.pl = 1; // the job runs under the supervisor: this runner will ask for more work
      if (r.pend) {
        r.pend = null; // the job picked up by the warm runner is now really running
        r.cl = r.cl || now;
      }
      if (run && !r.run) r.run = run;
    }
    if (j.cx && now - j.cx > FORCE_CANCEL_MS && j.run && !j.fk) {
      j.fk = 1;
      dirty = true;
      this.fx.push({ t: "ghcancel", run: j.run });
    }
    if (dirty) await this.putJob(j);
    return { cancel: !!j.cx };
  }

  async op_done(a, now) {
    const j = await this.job(a.id);
    if (!j) return { unknown: true, cancelled: false };
    if (j.st !== "running" && j.st !== "queued") return { cancelled: j.st === "cancelled" };
    const ids = Array.isArray(a.ids) ? a.ids.filter((x) => Number.isInteger(x)).slice(0, 100) : [];
    const cancelled = !!a.cancelled || (!a.ok && !!j.cx);
    const tm = !j.wm && j.run && j.h1 && j.td ? { run: j.run, t0: j.t0, td: j.td, h1: j.h1 } : null;
    if (a.ok && a.reason === "asked") {
      await this.finish(j, "asked", now); // the quality menu is on screen; the pick starts a new job
      const mk = menuKey(j.p);
      const opts = cleanOpts(a.opts);
      if (mk && opts.length > 1) await this.s.put(mk, { o: opts, ts: now });
      this.bump("ask");
    } else if (a.ok) {
      await this.finish(j, "done", now);
      j.ids = ids;
      this.bump("ok");
      const fids = cleanFids(a.fids);
      if (j.key && j.mode !== "link" && ids.length && a.reason !== "partial" && !(j.p && j.p.cap)) {
        await this.s.put("d:" + j.key, { chat: j.chat, ids, ts: now });
      }
      // only a complete set: a file without a file_id must never be silently missing from a later delivery
      if (j.key && j.mode !== "link" && fids.length && fids.length === ids.length && a.reason !== "partial") {
        await this.s.put("fi:" + j.key, { f: fids, ts: now }); // inline mode reuses these file_ids: no second download
        await this.s.put("fm:" + mediaKey(j.key), { f: fids, ts: now }); // chats reuse them with their own settings
      }
      if (j.im) {
        const p = j.p || {};
        this.fx.push({ t: "ifin", im: j.im, f: fids[0] || null, c: captionHtml(p.cap) }); // inline never shows Source
      }
      // remember the link of every message (lets /mp3 work as a reply to it)
      if (j.mode !== "link" && j.p && j.p.u) for (const id of ids.slice(0, 20)) await this.s.put("mm:" + j.chat + ":" + id, { u: String(j.p.u), t: now });
      await this.deliverFollowers(j, ids, fids);
    } else if (cancelled) {
      await this.finish(j, "cancelled", now);
      this.bump("cancel");
      await this.promote(j, now);
    } else {
      await this.finish(j, "failed", now);
      j.rt = !!a.retryable;
      j.rs = String(a.reason || "failed").slice(0, 40);
      this.bump("fail");
      if (a.reason === "crash" || j.rs === "failed") this.err(j.rs);
      this.failFollowers(j, false);
    }
    if (a.sv && j.rid && this.S.rn[j.rid]) this.S.rn[j.rid].pl = 1;
    // The runner stays warm, unless the job says its address is rate-limited. It is dropped here, before schedule(),
    // so no job can be handed to it; its next request for work is answered with "exit".
    this.releaseRunner(j, !a.retire, now);
    await this.putJob(j);
    await this.schedule();
    return { cancelled: j.st === "cancelled", tm };
  }

  async op_dispatched(a, now) {
    const j = await this.job(a.id);
    if (!j || j.st !== "running") return { ok: true };
    if (a.ok) {
      j.dc = 1;
      await this.putJob(j);
      this.bump("dok");
      return { ok: true };
    }
    this.bump("dfail");
    this.err("dispatch " + (a.code || 0));
    await this.failJob(j, "dispatch", true, now, false);
    await this.schedule();
    return { ok: false };
  }

  async op_cancel(a, now) {
    const j = await this.job(a.id);
    if (!j) return { state: "gone" };
    if (j.st !== "queued" && j.st !== "running") return { state: "finished" };
    if (!a.force && String(j.user) !== String(a.user)) return { state: "denied" };
    if (j.st === "queued") {
      await this.finish(j, "cancelled", now);
      this.bump("cancel");
      await this.putJob(j);
      this.fx.push(Object.assign({ t: "edit", kind: "cancelled" }, this.tgt(j)));
      await this.promote(j, now);
      await this.schedule();
      return { state: "cancelled" };
    }
    if (!j.cx) {
      j.cx = now;
      await this.putJob(j);
      this.fx.push(Object.assign({ t: "edit", kind: "cancelling" }, this.tgt(j)));
    }
    return { state: "cancelling" };
  }

  async op_retry(a, now) {
    const j = await this.job(a.id);
    if (!j) return { state: "gone" };
    if (j.st === "queued" || j.st === "running") return { state: "busy" };
    if (j.st === "done") return { state: "done" };
    if (!j.rt) return { state: "no" };
    if (j.at >= RETRY_MAX) return { state: "limit" };
    if (!a.force && String(j.user) !== String(a.user)) return { state: "denied" };
    const wait = RETRY_BACKOFF_MS * Math.pow(2, j.at);
    if (j.tf && now - j.tf < wait) return { state: "wait", s: Math.ceil((wait - (now - j.tf)) / 1000) };
    if (a.noCache && j.key) await this.s.delete("d:" + j.key);
    const r = await this.admit(
      { id: newId(), user: String(j.user), chat: String(j.chat), thread: j.thread, sid: j.sid, key: j.key, mode: j.mode, p: j.p, at: j.at + 1, im: j.im || "", cs: j.cs || "" },
      { noRate: true, noCache: !!a.noCache || !!j.im, adm: !!a.adm }
    );
    if (r.state === "started" || r.state === "queued" || r.state === "follow") {
      j.rt = false; // one retry per failure
      await this.putJob(j);
    }
    return r;
  }

  // ----- operations: warm runners -----
  // A runner whose job has ended asks for more work. Answers: {job}, {wait: true} (ask again) or {exit: true}.
  async op_next(a, now) {
    const S = this.S;
    const lim = this.lim();
    const r = S.rn[a.rid];
    if (!r) return { exit: true };
    r.th = now;
    r.pl = 1;
    if (a.run && !r.run) r.run = String(a.run).slice(0, 20);
    if (r.job && !r.pend) {
      // The runner only asks for work after the job process ended. If that job never reported, it is over.
      const j = await this.job(r.job);
      if (j && j.st === "running") await this.failJob(j, "lost", true, now, true);
      r.job = "";
    }
    if (r.pend) {
      r.cl = now;
      return { job: r.pend };
    }
    if (lim.keepWarm === 0 || now - r.t0 > r.l) {
      delete S.rn[r.id];
      return { exit: true };
    }
    r.st = "idle";
    if (!r.is) r.is = now;
    await this.schedule(); // a waiting job may be handed to this very runner
    if (r.pend) {
      r.cl = now;
      return { job: r.pend };
    }
    const idle = Object.values(S.rn).filter((x) => x.st === "idle" && !x.pend).sort((x, y) => y.is - x.is);
    if (now - r.is > lim.keepWarm * 60000 || idle.findIndex((x) => x.id === r.id) >= lim.maxIdle) {
      delete S.rn[r.id];
      return { exit: true };
    }
    return { wait: true };
  }

  async op_peek(a, now) {
    const r = this.S.rn[a.rid];
    if (r && r.pend) {
      r.cl = now;
      return { job: r.pend };
    }
    return { job: null };
  }

  async op_bye(a) {
    delete this.S.rn[a.rid];
    await this.schedule();
    return { ok: true };
  }

  // ----- operations: maintenance -----
  async op_sweep(a, now) {
    const S = this.S;
    const lim = this.lim();
    const suspectJobs = [];
    for (const id of [...S.run]) {
      const j = await this.job(id);
      if (!j) {
        S.run = S.run.filter((x) => x !== id);
        delete S.act[id];
        continue;
      }
      const last = this.lastSeen(j);
      const lease = j.hs ? LEASE_MS : j.wm ? WARM_START_LEASE_MS : LEASE_START_MS;
      if (now - last > lease) {
        // temporary hiccups are survived by the lease; a job that is silent for this long is gone
        await this.failJob(j, "lost", true, now, false);
        continue;
      }
      // a started job whose dispatch was never confirmed (the Worker died in between): start it once more
      if (!j.hs && !j.dc && !j.wm && now - j.td > DISPATCH_CONFIRM_MS) {
        if (!j.rd) {
          j.rd = 1;
          j.td = now;
          await this.putJob(j);
          const e = { t: "dispatch", id, p: j.p, at: j.at, pi: this.piOf(j) };
          if (j.rid && S.rn[j.rid]) {
            e.rid = j.rid;
            e.warm = { k: lim.keepWarm * 60, l: lim.life * 60 };
          }
          this.fx.push(e);
        } else {
          await this.failJob(j, "dispatch", true, now, false);
        }
        continue;
      }
      if (now - last > SUSPECT_MS) {
        const r = j.rid && S.rn[j.rid];
        suspectJobs.push({ id, run: j.run || (r && r.run) || "" });
      }
    }
    const suspectRunners = [];
    for (const r of Object.values(S.rn)) {
      if (r.pend && !r.cl && now - r.pa > CLAIM_MS) {
        // handed a job but never picked it up: the runner is gone, the job goes back to the front of the queue
        const j = await this.job(r.job);
        delete S.rn[r.id];
        if (j && j.st === "running") {
          S.run = S.run.filter((x) => x !== j.id);
          this.hb.delete(j.id);
          j.st = "queued";
          delete j.rid;
          j.wm = 0;
          S.q.unshift(j.id);
          await this.putJob(j);
        }
        continue;
      }
      if (r.st === "idle") {
        if (now - r.th > RUNNER_LEASE_MS || now - r.t0 > r.l || now - r.is > lim.keepWarm * 60000 + 60000) {
          delete S.rn[r.id];
        } else if (now - r.th > SUSPECT_MS && r.run) suspectRunners.push({ id: r.id, run: r.run });
      }
    }
    for (const id of [...S.q]) {
      const j = await this.job(id);
      if (!j) {
        S.q = S.q.filter((x) => x !== id);
        delete S.act[id];
      } else if (now - j.t0 > QUEUE_TTL_MS) {
        await this.finish(j, "failed", now);
        j.rt = false;
        j.rs = "expired";
        this.bump("fail");
        await this.putJob(j);
        if (now - j.t0 < QUIET_AGE_MS * 3) this.fx.push(Object.assign({ t: "edit", kind: "expired" }, this.tgt(j)));
        this.failFollowers(j, false);
      }
    }
    if ((suspectJobs.length || suspectRunners.length) && now - (S.vAt || 0) > 25000) {
      S.vAt = now;
      this.fx.push({ t: "verify", jobs: suspectJobs, runners: suspectRunners });
    }
    if (now - (S.lastClean || 0) > 10 * 60000) {
      S.lastClean = now;
      const jobs = await this.s.list({ prefix: "j:" });
      for (const [k, v] of jobs) {
        if (v && v.st !== "queued" && v.st !== "running" && now - (v.tf || 0) > KEEP_FINISHED_MS) await this.s.delete(k);
      }
      const dd = await this.s.list({ prefix: "d:" });
      for (const [k, v] of dd) if (!v || now - v.ts > DEDUP_TTL_MS) await this.s.delete(k);
      for (const [k, v] of await this.s.list({ prefix: "fi:" })) if (!v || now - v.ts > DEDUP_TTL_MS) await this.s.delete(k);
      for (const [k, v] of await this.s.list({ prefix: "fm:" })) if (!v || now - v.ts > DEDUP_TTL_MS) await this.s.delete(k);
      for (const [k, v] of await this.s.list({ prefix: "qr:" })) if (!v || now - v.ts > DEDUP_TTL_MS) await this.s.delete(k);
      for (const [k, v] of await this.s.list({ prefix: "iq:" })) if (!v || now - v.ts > 2 * 3600000) await this.s.delete(k);
      if (now - (this.S.mmAt || 0) > 3600000) {
        this.S.mmAt = now; // once an hour: forget the links of messages older than two weeks
        for (const [k, v] of await this.s.list({ prefix: "mm:" })) if (!v || now - (v.t || 0) > 14 * 86400000) await this.s.delete(k);
      }
      const ff = await this.s.list({ prefix: "f:" });
      for (const [k, id] of ff) {
        if (!S.act[id]) await this.s.delete(k);
      }
    }
    await this.schedule();
    return { run: S.run.length, q: S.q.length };
  }

  // GitHub's answer about which runs are alive: silent jobs whose run is gone are freed at once.
  async op_verified(a, now) {
    if (!a.ok) return { ok: false };
    const alive = new Set((a.ids || []).map(String));
    const S = this.S;
    for (const sj of a.jobs || []) {
      const j = await this.job(sj.id);
      if (!j || j.st !== "running" || now - this.lastSeen(j) <= SUSPECT_MS) continue;
      const ghost = sj.run ? !alive.has(String(sj.run)) : a.total === 0 && now - j.td > 90000;
      if (ghost) await this.failJob(j, "lost", true, now, false);
    }
    for (const sr of a.runners || []) {
      const r = S.rn[sr.id];
      if (r && !r.job && sr.run && !alive.has(String(sr.run)) && now - r.th > SUSPECT_MS) delete S.rn[sr.id];
    }
    await this.schedule();
    return { ok: true };
  }

  // ----- operations: information and admin actions -----
  async op_stats() {
    const S = this.S;
    const now = this.now();
    const rn = Object.values(S.rn);
    return {
      run: S.run.length, queued: S.q.length, lim: this.lim(), st: S.st, errs: S.errs.slice(-5), waitMs: S.waitEma || 0,
      tm: S.tm || null, warm: S.warm || null, base: S.base, now,
      runners: {
        busy: rn.filter((r) => r.job).length,
        idle: rn.filter((r) => r.st === "idle" && !r.job).length,
        oldestIdleMs: Math.max(0, ...rn.filter((r) => r.st === "idle" && !r.job).map((r) => now - r.is)),
      },
    };
  }

  async op_jobs() {
    const S = this.S;
    const now = this.now();
    const run = [];
    for (const id of S.run.slice(0, 20)) {
      const j = await this.job(id);
      if (!j) continue;
      run.push({ id, user: j.user, age: now - (j.td || j.t0), seen: now - this.lastSeen(j), hs: !!j.hs, warm: !!j.wm, rid: j.rid || "" });
    }
    const rn = Object.values(S.rn).slice(0, 20).map((r) => ({
      id: r.id, st: r.job ? "busy" : r.pend ? "pending" : r.st, age: now - r.t0, seen: now - r.th, idle: r.is ? now - r.is : 0,
    }));
    return { run, queued: S.q.length, runners: rn };
  }

  // The link a bot message came from.
  async op_src(a) {
    const v = await this.s.get("mm:" + a.chat + ":" + a.id);
    return { u: v && v.u ? String(v.u) : "" };
  }

  // What the quality menu needs to know about the job it belongs to.
  async op_askinfo(a) {
    const j = await this.job(a.id);
    if (!j) return { state: "gone" };
    return { state: j.st, user: String(j.user), chat: String(j.chat), thread: j.thread || "", sid: j.sid, u: String((j.p && j.p.u) || ""), am: !!(j.p && j.p.am) };
  }

  // The user picked a quality (q = "R720") or audio only: start the real download in the same message.
  async op_pick(a, now) {
    const j = await this.job(a.id);
    if (!j) return { state: "gone" };
    if (j.st === "queued" || j.st === "running") return { state: "busy" };
    if (j.st !== "asked") return { state: "done" };
    if (!a.force && String(j.user) !== String(a.user)) return { state: "denied" };
    if (!a.audio && !/^R\d{3,4}$/.test(String(a.q))) return { state: "gone" };
    const p = Object.assign({}, j.p, a.audio ? { am: 1 } : { q: String(a.q) }, { ask: 0 });
    const r = await this.admit(
      { id: newId(), user: String(j.user), chat: String(j.chat), thread: j.thread, sid: j.sid, key: String(a.key || ""), mode: j.mode, p, at: 0, im: "", cs: "" },
      { noRate: true, noCache: !!a.noCache, adm: !!a.adm }
    );
    if (r.state === "started" || r.state === "queued" || r.state === "follow") {
      j.st = "picked"; // one pick per menu
      await this.putJob(j);
    }
    return r;
  }

  // Admin: the jobs of the last hour (waiting, running or finished), newest first. Finished jobs are kept for an hour
  // anyway (that is what Retry needs), so this reads what is already stored and keeps nothing extra.
  async op_recent(a, now) {
    const cutoff = now - 3600000;
    const rows = [];
    for (const [, j] of await this.s.list({ prefix: "j:" })) {
      if (!j || !j.p) continue;
      const active = j.st === "queued" || j.st === "running";
      if (!active && (j.t0 || 0) < cutoff) continue;
      rows.push({
        id: j.id, user: String(j.user), t: j.t0 || 0, st: j.st, u: String((j.p && j.p.u) || ""),
        link: j.mode === "link", gf: !!(j.p && j.p.gf), imp: !!(j.p && j.p.imp),
        also: (j.fl || []).map((f) => String(f.user)),
      });
    }
    rows.sort((x, y) => y.t - x.t);
    const n = Math.min(10, Math.max(1, Number(a.n) || 8));
    const off = Math.max(0, Number(a.off) || 0);
    const users = new Set();
    const counts = {};
    for (const r of rows) {
      users.add(r.user);
      for (const u of r.also) users.add(u);
      counts[r.st] = (counts[r.st] || 0) + 1;
    }
    return { total: rows.length, users: users.size, counts, off, n, rows: rows.slice(off, off + n) };
  }

  // Admin: free one job (used for jobs that are stuck).
  async op_release(a, now) {
    const j = await this.job(a.id);
    if (!j || j.st !== "running") return { ok: false };
    await this.failJob(j, "released", true, now, false);
    await this.schedule();
    return { ok: true };
  }

  // Admin: free every running job that has gone silent, and forget runners that no longer answer.
  async op_clearStuck(a, now) {
    const S = this.S;
    let n = 0;
    for (const id of [...S.run]) {
      const j = await this.job(id);
      if (!j) {
        S.run = S.run.filter((x) => x !== id);
        delete S.act[id];
        n++;
        continue;
      }
      const silent = now - this.lastSeen(j);
      if (silent > 60000 && (j.hs || now - j.td > 120000)) { // stricter than the automatic rule: an admin is asking
        await this.failJob(j, "released", true, now, false);
        n++;
      }
    }
    for (const r of Object.values(S.rn)) {
      if (!r.job && now - r.th > RUNNER_LEASE_MS) delete S.rn[r.id];
    }
    await this.schedule();
    return { n };
  }

  // Rolling average of where the seconds before a download starts go (fed by the Worker from GitHub's step times).
  async op_timing(a) {
    const S = this.S;
    const tm = S.tm || { n: 0, avg: {}, order: [], total: 0 };
    const alpha = tm.n ? 0.25 : 1;
    const avg = {};
    const order = [];
    for (const [k, v] of (Array.isArray(a.sample) ? a.sample : []).slice(0, 30)) {
      if (typeof k !== "string" || !Number.isFinite(v)) continue;
      const key = k.slice(0, 40);
      avg[key] = tm.avg[key] !== undefined ? tm.avg[key] * (1 - alpha) + v * alpha : v;
      order.push(key);
    }
    if (Number.isFinite(a.total)) tm.total = tm.n ? tm.total * (1 - alpha) + a.total * alpha : a.total;
    tm.avg = avg;
    tm.order = order;
    tm.n = Math.min((tm.n || 0) + 1, 1000);
    S.tm = tm;
    return { ok: true };
  }

  async op_chk(a) {
    const j = await this.job(a.id);
    return { ok: !!(j && j.st === "running") };
  }

  async op_active() {
    return { n: this.S.run.length + this.S.q.length + Object.keys(this.S.rn).length };
  }

  // small key/value store for the Worker's own settings when no KV namespace is bound
  async op_mget(a) { return { v: (await this.s.get("m:" + a.k)) ?? null }; }
  async op_mput(a) { await this.s.put("m:" + a.k, a.v); return { ok: true }; }
  async op_mdel(a) { await this.s.delete("m:" + a.k); return { ok: true }; }
}

// ---------- Durable Object wrapper ----------
class Coordinator {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.core = new Core(state.storage);
    this.chain = Promise.resolve();
    this.waiters = new Map(); // idle runners that are waiting for a job: rid -> {resolve}
  }

  run(fn) {
    const p = this.chain.then(fn);
    this.chain = p.catch(() => {});
    return p;
  }

  async fetch(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return new Response("bad request", { status: 400 });
    }
    let res;
    if (body.op === "next") res = await this.next(body.a || {});
    else {
      res = await this.run(() => this.core.call(body.op, body.a));
      await this.wake(res.fx);
    }
    await this.armAlarm();
    return new Response(JSON.stringify(res), { headers: { "Content-Type": "application/json" } });
  }

  // An idle runner asks for work. If there is none, its request is held open for a while: the moment a job arrives
  // it is answered, so a warm runner starts a job within a fraction of a second.
  async next(a) {
    const res = await this.run(() => this.core.call("next", a));
    await this.wake(res.fx);
    // other effects of this call (a job that needs a new runner, ...) are carried out here, not dropped
    const rest = (res.fx || []).filter((e) => e.t !== "assign");
    const work = rest.length ? runFx(this.env, this.localCo(), rest, this.core.S.base, 0).catch(() => {}) : null;
    if (res.job || res.exit) {
      if (work) await work;
      return { job: res.job, exit: res.exit };
    }
    return new Promise((resolve) => {
      const old = this.waiters.get(a.rid);
      if (old) old.resolve({ wait: true });
      const hold = Number(this.env && this.env.POLL_HOLD_SEC) > 0 ? Number(this.env.POLL_HOLD_SEC) * 1000 : POLL_HOLD_MS;
      const timer = setTimeout(() => {
        this.waiters.delete(a.rid);
        resolve({ wait: true });
      }, hold);
      this.waiters.set(a.rid, {
        resolve: (v) => {
          clearTimeout(timer);
          this.waiters.delete(a.rid);
          resolve(v);
        },
      });
    });
  }

  localCo() {
    return {
      call: async (op, a) => {
        const r = await this.run(() => this.core.call(op, a));
        await this.wake(r.fx);
        return r;
      },
    };
  }

  // A job was handed to an idle runner: answer the request that runner is holding open.
  async wake(fx) {
    for (const e of fx || []) {
      if (e.t !== "assign") continue;
      const w = this.waiters.get(e.rid);
      if (!w) continue;
      const r = await this.run(() => this.core.call("peek", { rid: e.rid }));
      w.resolve(r.job ? { job: r.job } : { wait: true });
    }
  }

  async armAlarm() {
    const cur = await this.state.storage.getAlarm();
    if (!cur) await this.state.storage.setAlarm(Date.now() + 30000);
  }

  // Runs while jobs or runners exist: finds jobs that went silent, expires queued ones, starts waiting ones.
  async alarm() {
    const co = this.localCo();
    const r = await co.call("sweep", {});
    await runFx(this.env, co, r.fx || [], this.core.S.base, 0);
    const act = await co.call("active", {});
    if (act.n > 0) await this.state.storage.setAlarm(Date.now() + 30000);
    else await this.state.storage.setAlarm(Date.now() + 60 * 60000);
  }
}

// ---------- Talking to the coordinator from the Worker ----------
function coordOf(env) {
  if (!env.COORD) return null;
  return {
    async call(op, a) {
      const stub = env.COORD.get(env.COORD.idFromName("main"));
      const res = await stub.fetch("https://coord.internal/op", { method: "POST", body: JSON.stringify({ op, a }) });
      if (!res.ok) throw new Error("coordinator " + res.status);
      return res.json();
    },
  };
}

// Telegram wants numbers for chat/message ids; the coordinator keeps them as strings.
const cid = (v) => (/^-?\d+$/.test(String(v)) ? Number(v) : v);

const retryKb = (id) => ({ inline_keyboard: [[{ text: "Retry", callback_data: "r:" + id, style: "primary" }]] });
const cancelKb = (id) => ({ inline_keyboard: [[{ text: "Cancel", callback_data: "x:" + id, style: "danger" }]] });

function fxMessage(e) {
  switch (e.kind) {
    case "cancelled": return { text: T.cancelled };
    case "cancelling": return { text: T.cancelling };
    case "crash": return { text: T.crash, kb: e.rid ? retryKb(e.rid) : null };
    case "startFailed": return { text: T.startFailed, kb: e.rid ? retryKb(e.rid) : null };
    case "expired": return { text: T.expired };
    case "followFailed": return { text: T.followFailed };
    case "starting": return { text: T.starting, kb: e.cid ? cancelKb(e.cid) : null };
    case "queued": return { text: T.queued(e.n), kb: e.cid ? cancelKb(e.cid) : null };
    case "inNoFile": return { text: T.inNoFile };
    default: return { text: T.crash };
  }
}

async function editStatusIm(env, im, m) {
  return tg(env, "editMessageText", { inline_message_id: String(im), text: m.text, parse_mode: "HTML", reply_markup: m.kb || { inline_keyboard: [] } });
}

function inputMediaOf(f, caption) {
  const m = { type: f.t, media: f.i };
  if (caption) Object.assign(m, { caption, parse_mode: "HTML" });
  if (f.t === "video") m.supports_streaming = true;
  if (f.t === "video" || f.t === "animation") {
    if (f.w && f.h) {
      m.width = f.w;
      m.height = f.h;
    }
    if (f.d) m.duration = f.d;
  }
  if (f.t === "audio" && f.d) m.duration = f.d; // title, performer and cover stay as the file has them
  return m;
}

// Turns an inline message into the finished media (the file is already on Telegram: only its file_id is used).
async function finishInline(env, im, f, caption) {
  if (f) {
    const r = await tg(env, "editMessageMedia", { inline_message_id: String(im), media: inputMediaOf(f, caption), reply_markup: { inline_keyboard: [] } });
    if (r.ok) return true;
    console.log("inline media edit failed:", String((r && r.description) || "").slice(0, 120));
  }
  await editStatusIm(env, im, { text: T.inNoFile });
  return false;
}

async function editStatus(env, chat, msg, m) {
  return tg(env, "editMessageText", {
    chat_id: cid(chat), message_id: Number(msg), text: m.text, parse_mode: "HTML", reply_markup: m.kb || { inline_keyboard: [] },
  });
}

// Copies the already-delivered media into another chat (used for cached results and for people waiting on the same file).
async function copyDelivered(env, to, from) {
  const body = { chat_id: cid(to.chat), from_chat_id: cid(from.chat), message_ids: from.ids };
  if (to.thread) body.message_thread_id = Number(to.thread);
  const r = await tg(env, "copyMessages", body);
  const n = r.ok && Array.isArray(r.result) ? r.result.length : 0; // Telegram skips messages it cannot copy
  if (n < from.ids.length) console.log("cache copy failed:", n, "of", from.ids.length, String(r.description || "").slice(0, 120));
  return n;
}

// Sends cached file_ids with the Spoiler and Source settings of the destination. Albums stay albums.
async function sendCachedMedia(env, to, media) {
  const items = media.items;
  const under = captionHtml(media.cap, media.n, media.u);
  const base = { chat_id: cid(to.chat) };
  if (to.thread) base.message_thread_id = Number(to.thread);
  if (media.rp) base.reply_parameters = { message_id: Number(media.rp), allow_sending_without_reply: true };
  const dress = (f, i) => {
    const o = {};
    const caption = [f.p, i === 0 ? under : ""].filter(Boolean).join("\n");
    if (caption) Object.assign(o, { caption, parse_mode: "HTML" });
    if (media.sp && ["photo", "video", "animation"].includes(f.t)) o.has_spoiler = true;
    if (f.t === "video") o.supports_streaming = true;
    return o;
  };
  let sent = 0;
  while (sent < items.length) {
    const first = items[sent];
    let n = 1;
    while (first.g && n < 10 && items[sent + n] && items[sent + n].g === first.g) n++;
    const r =
      n > 1
        ? await tg(env, "sendMediaGroup", { ...base, media: items.slice(sent, sent + n).map((f, k) => ({ type: f.t, media: f.i, ...dress(f, sent + k) })) })
        : await tg(env, "send" + first.t[0].toUpperCase() + first.t.slice(1), { ...base, [first.t]: first.i, ...dress(first, sent) });
    if (!r.ok) {
      const why = String(r.description || "no answer");
      console.log("cache delivery failed:", first.t, why.slice(0, 120));
      return { sent, ok: false, dead: /file identifier|file_id|remote file|FILE_REFERENCE/i.test(why) };
    }
    sent += n;
  }
  return { sent, ok: true };
}

// Parallel connections for large uploads (admin panel, Limits); it travels with every job.
async function uploadConns(env) {
  try {
    return limitsOf(env, await getGCfg(env)).mtConns;
  } catch {
    return LIMIT_DEFAULTS.mtConns;
  }
}

// Where the runner may look up the file_id of a large upload without showing anything to the user.
const vaultOf = (env) => (env.VAULT_CHAT ? { vc: String(env.VAULT_CHAT) } : {});

// Executes the effects the coordinator asked for.
async function runFx(env, co, fx, base, depth) {
  if (!fx || !fx.length || depth > 4) return;
  const jobs = [];
  for (const e of fx) {
    if (e.t === "dispatch") {
      jobs.push(
        (async () => {
          const payload = { ...e.p, id: e.id, cb: base, jt: await jobToken(env, e.id), at: e.at, pi: e.pi, hi: 5, mc: await uploadConns(env), ...vaultOf(env) };
          if (e.rid && e.warm) {
            // a warm runner: it learns its own id/token and how long it may stay (seconds)
            payload.rid = e.rid;
            payload.rt = await jobToken(env, "rn:" + e.rid);
            payload.wk = e.warm.k;
            payload.wl = e.warm.l;
          }
          const r = await ghDispatch(env, await sealJob(env, payload));
          const more = await co.call("dispatched", { id: e.id, ok: r.ok, code: r.status });
          await runFx(env, co, more.fx || [], base, depth + 1);
        })()
      );
    } else if (e.t === "edit") {
      jobs.push(e.im ? editStatusIm(env, e.im, fxMessage(e)) : editStatus(env, e.chat, e.msg, fxMessage(e)));
    } else if (e.t === "ifin") {
      jobs.push(finishInline(env, e.im, e.f, e.c));
    } else if (e.t === "del") {
      jobs.push(tg(env, "deleteMessage", { chat_id: cid(e.chat), message_id: Number(e.msg) }));
    } else if (e.t === "deliver") {
      jobs.push(
        (async () => {
          const ok = (await copyDelivered(env, e.to, e.from)) === e.from.ids.length;
          if (ok) await tg(env, "deleteMessage", { chat_id: cid(e.to.chat), message_id: Number(e.to.sid) });
          else await editStatus(env, e.to.chat, e.to.sid, fxMessage({ kind: "followFailed" }));
        })()
      );
    } else if (e.t === "ghcancel") {
      jobs.push(ghCancelRun(env, e.run));
    } else if (e.t === "verify") {
      jobs.push(
        (async () => {
          const r = await ghActiveRuns(env);
          const more = await co.call("verified", { ok: r.ok, ids: r.ids, total: r.total, jobs: e.jobs, runners: e.runners });
          await runFx(env, co, more.fx || [], base, depth + 1);
        })()
      );
    }
  }
  await Promise.all(jobs);
}

// ============================================================================
//  Storage, global settings, cookies and the admin panel
// ============================================================================

// ---------- Small key/value storage: the KV namespace SETTINGS when bound, otherwise the Durable Object ----------
const hasStorage = (env) => !!(env.SETTINGS || env.COORD);

async function metaGet(env, k) {
  try {
    if (env.SETTINGS) return await env.SETTINGS.get(k, "json");
    const co = coordOf(env);
    if (co) return (await co.call("mget", { k })).v;
  } catch {
    console.log("storage read failed");
  }
  return null;
}

async function metaPut(env, k, v, ttlSeconds) {
  if (env.SETTINGS) {
    await env.SETTINGS.put(k, JSON.stringify(v), ttlSeconds ? { expirationTtl: Math.max(60, ttlSeconds) } : undefined);
    return;
  }
  const co = coordOf(env);
  if (!co) throw new Error("no storage");
  await co.call("mput", { k, v });
}

async function metaDel(env, k) {
  if (env.SETTINGS) {
    await env.SETTINGS.delete(k);
    return;
  }
  const co = coordOf(env);
  if (co) await co.call("mdel", { k });
}

// ---------- Global settings (admins, blocked users, limits, maintenance mode) ----------
const toIdArray = (v) => (Array.isArray(v) ? v.map(String).filter((x) => /^-?\d+$/.test(x)) : []);
const gcCache = { t: 0, v: null };

async function getGCfg(env) {
  if (gcCache.v && Date.now() - gcCache.t < 15000) return gcCache.v;
  const v = (await metaGet(env, "cfg:global")) || {};
  const g = {
    lim: v.lim && typeof v.lim === "object" ? v.lim : {},
    maint: v.maint ? 1 : 0,
    inl: v.inl === 0 ? 0 : 1,
    access: v.access === "allowlist" || v.access === "open" ? v.access : "",
    allow: toIdArray(v.allow),
    blocked: toIdArray(v.blocked),
    admins: toIdArray(v.admins),
  };
  gcCache.t = Date.now();
  gcCache.v = g;
  return g;
}

async function saveGCfg(env, g) {
  await metaPut(env, "cfg:global", g);
  gcCache.t = Date.now();
  gcCache.v = g;
}

const clampLimit = (k, n) => Math.max(LIMIT_RANGE[k][0], Math.min(LIMIT_RANGE[k][1], Math.round(n)));

function limitsOf(env, g) {
  const out = { ...LIMIT_DEFAULTS };
  for (const [k, name] of Object.entries(ENV_LIMITS)) {
    const n = parseInt(env[name], 10);
    if (Number.isFinite(n)) out[k] = clampLimit(k, n);
  }
  for (const [k, v] of Object.entries((g && g.lim) || {})) if (LIMIT_RANGE[k] && Number.isFinite(v)) out[k] = clampLimit(k, v);
  return out;
}

const isOwner = (env, id) => id != null && idList(env.ADMIN_IDS).includes(String(id));
const isAdmin = (env, g, id) => id != null && (isOwner(env, id) || g.admins.includes(String(id)));

function isBlocked(env, g, chatId, userId) {
  const ids = [...idList(env.BLOCKED_IDS), ...g.blocked];
  return ids.includes(String(chatId)) || (userId != null && ids.includes(String(userId)));
}

function accessMode(env, g) {
  return String(g.access || env.ACCESS_MODE || "open").toLowerCase() === "allowlist" ? "allowlist" : "open";
}

function isAllowed(env, g, chatId, userId) {
  if (accessMode(env, g) !== "allowlist") return true;
  if (userId != null && isAdmin(env, g, userId)) return true;
  return [...idList(env.ALLOWED_CHAT_IDS), ...g.allow].includes(String(chatId));
}

// ---------- Cookies (Netscape format), stored encrypted ----------
// row = [domain, includeSubdomains, path, secure, expiry(unix s, 0 = session), name, value, httpOnly]
const COOKIE_MAX_ROWS = 800;
const COOKIE_MAX_BYTES = 90 * 1024; // the sealed blob must fit a Durable Object value (128 KiB)
const normDomain = (d) => String(d).replace(/^\./, "").toLowerCase();

function parseNetscape(text) {
  const rows = [];
  let skipped = 0;
  for (let line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let http = 0;
    if (line.startsWith("#HttpOnly_")) {
      http = 1;
      line = line.slice(10);
    } else if (line.startsWith("#")) continue;
    const f = line.split("\t");
    if (f.length !== 7) {
      skipped++;
      continue;
    }
    const [d, sub, path, sec, exp, name, value] = f;
    if (!/^\.?[a-z0-9][a-z0-9.-]*$/i.test(d) || !name || !/^(TRUE|FALSE)$/i.test(sub) || !/^(TRUE|FALSE)$/i.test(sec) || !/^-?\d+$/.test(exp.trim())) {
      skipped++;
      continue;
    }
    rows.push([d.toLowerCase(), sub.toUpperCase(), path || "/", sec.toUpperCase(), Math.max(0, parseInt(exp, 10)), name, value, http]);
  }
  return { rows, skipped };
}

function mergeCookies(existing, incoming, mode) {
  let base = existing.slice();
  if (mode === "replace") {
    const doms = new Set(incoming.map((r) => normDomain(r[0])));
    base = base.filter((r) => !doms.has(normDomain(r[0])));
  }
  const map = new Map(base.map((r) => [r[0] + "|" + r[2] + "|" + r[5], r]));
  for (const r of incoming) map.set(r[0] + "|" + r[2] + "|" + r[5], r);
  const nowS = Math.floor(Date.now() / 1000);
  return [...map.values()].filter((r) => !(r[4] > 0 && r[4] < nowS)); // expired cookies are useless
}

async function loadCookies(env) {
  const rec = await metaGet(env, "ck:v1");
  if (!rec || !rec.s) return [];
  try {
    const rows = await unsealWith(env, "dlbot-ck-v1", rec.s);
    return Array.isArray(rows) ? rows : [];
  } catch {
    console.log("cookie store could not be decrypted");
    return [];
  }
}

async function saveCookies(env, rows) {
  if (!rows.length) {
    await metaDel(env, "ck:v1");
    return { ok: true };
  }
  if (rows.length > COOKIE_MAX_ROWS) return { ok: false, why: "too many cookies" };
  const sealed = await sealWith(env, "dlbot-ck-v1", rows);
  if (sealed.length > COOKIE_MAX_BYTES) return { ok: false, why: "too much cookie data" };
  await metaPut(env, "ck:v1", { s: sealed, n: rows.length, t: Date.now() });
  return { ok: true };
}

function cookieRelevant(domain, host) {
  const d = normDomain(domain);
  const h = String(host || "").toLowerCase();
  if (!h) return false;
  let aliases = [];
  if (/(^|\.)(x|twitter)\.com$/.test(h)) aliases = ["x.com", "twitter.com"];
  else if (/(^|\.)(youtube\.com|youtu\.be)$/.test(h)) aliases = ["youtube.com", "youtu.be", "google.com"];
  if (h === d || h.endsWith("." + d)) return true;
  return aliases.some((a) => a === d || d.endsWith("." + a) || a.endsWith("." + d));
}

function renderCookies(rows, host) {
  const use = rows.filter((r) => cookieRelevant(r[0], host));
  if (!use.length) return "";
  return (
    "# Netscape HTTP Cookie File\n" +
    use.map((r) => `${r[7] ? "#HttpOnly_" : ""}${r[0]}\t${r[1]}\t${r[2]}\t${r[3]}\t${r[4]}\t${r[5]}\t${r[6]}`).join("\n") +
    "\n"
  );
}

function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  if (s < 129600) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

function cookieSummaryLines(rows) {
  const by = new Map();
  const nowS = Math.floor(Date.now() / 1000);
  for (const r of rows) {
    const d = normDomain(r[0]);
    const e = by.get(d) || { n: 0, min: 0 };
    e.n++;
    if (r[4] > 0 && (!e.min || r[4] < e.min)) e.min = r[4];
    by.set(d, e);
  }
  return [...by.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([d, e]) => `${d}: ${e.n} cookie${e.n === 1 ? "" : "s"}, ${e.min ? "earliest expiry in " + ago((e.min - nowS) * 1000) : "session only"}`);
}

// ---------- Health numbers ----------
async function liveHealth(env) {
  const t0 = Date.now();
  const [me, hook, gh] = await Promise.all([tg(env, "getMe", {}), tg(env, "getWebhookInfo", {}), ghPing(env)]);
  const tgMs = Date.now() - t0;
  const w = (hook && hook.ok && hook.result) || {};
  return {
    tg: { ok: !!me.ok, ms: tgMs },
    gh: { ok: gh.ok, ms: gh.ms, status: gh.status },
    hook: { ok: !!hook.ok, pending: w.pending_update_count || 0, err: w.last_error_message ? String(w.last_error_message).slice(0, 80) : "", errAt: w.last_error_date || 0 },
  };
}

function healthLines(h) {
  const lines = [];
  lines.push(`Telegram API: ${h.tg.ok ? "ok" : "not reachable"} (${h.tg.ms} ms)`);
  lines.push(`GitHub API: ${h.gh.ok ? "ok" : "problem (HTTP " + h.gh.status + ")"} (${h.gh.ms} ms)`);
  lines.push(`Webhook: ${h.hook.pending} pending update${h.hook.pending === 1 ? "" : "s"}` + (h.hook.err ? `, last error: ${h.hook.err}` : ", no errors"));
  return lines;
}

// Called by the optional cron trigger. A problem has to be seen twice in a row before the owners are told
// (one failed check is usually a hiccup), and they are told again when everything is back to normal.
async function runHealthCheck(env) {
  const h = await liveHealth(env);
  const bad = !h.tg.ok || !h.gh.ok || h.hook.pending > 50;
  const prev = (await metaGet(env, "health:last")) || { fails: 0, alerted: 0 };
  const rec = { t: Date.now(), fails: bad ? prev.fails + 1 : 0, alerted: prev.alerted, h };
  const owners = idList(env.ADMIN_IDS);
  if (bad && rec.fails >= 2 && !prev.alerted) {
    rec.alerted = 1;
    const text = "Health alert\n" + healthLines(h).join("\n") + "\nThis has lasted for at least two checks.";
    for (const o of owners) await tg(env, "sendMessage", { chat_id: o, text });
  } else if (!bad && prev.alerted) {
    rec.alerted = 0;
    for (const o of owners) await tg(env, "sendMessage", { chat_id: o, text: "Health recovered\nAll checks pass again." });
  }
  const changed = rec.alerted !== prev.alerted || (rec.fails === 0) !== (prev.fails === 0) || !prev.t || Date.now() - prev.t > 30 * 60000;
  if (changed) await metaPut(env, "health:last", rec);
  return rec;
}

// ---------- Admin panel ----------
const kbBtn = (text, data, style) => ({ text, callback_data: data, ...(style ? { style } : {}) });

async function adminPending(env, uid) {
  const p = await metaGet(env, "adm:p:" + uid);
  if (!p || Date.now() - p.t > 10 * 60000) return null;
  return p;
}

async function setPending(env, uid, a) {
  await metaPut(env, "adm:p:" + uid, { a, t: Date.now() }, 600);
}

async function clearPending(env, uid) {
  await metaDel(env, "adm:p:" + uid).catch(() => {});
}

const navRow = (parent) => (parent && parent !== "m" ? [kbBtn("Back", "ad:" + parent), kbBtn("Home", "ad:m")] : [kbBtn("Home", "ad:m")]);
const section = (title, lines) => [`<b>${title}</b>`, ...lines].join("\n");
const joinSections = (...parts) => parts.filter(Boolean).join("\n\n");

function runnerLine(st, lim) {
  const r = st.runners || { busy: 0, idle: 0, oldestIdleMs: 0 };
  if (!lim.keepWarm) return "Warm runners: off";
  return `Warm runners: ${r.busy} busy, ${r.idle} idle` + (r.idle ? ` (longest idle ${ago(r.oldestIdleMs)})` : "");
}

const RECENT_PAGE = 8;

// Times in the panel: UTC unless the PANEL_TZ variable holds a time zone name such as Asia/Tehran.
function panelTz(env) {
  const z = String((env && env.PANEL_TZ) || "UTC").trim() || "UTC";
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: z });
    return z;
  } catch {
    return "UTC";
  }
}

function clockOf(ms, tz) {
  return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: tz }).format(new Date(ms));
}

function recentText(info, pg, nowMs, tz) {
  let head = `<b>Jobs, last hour</b> (${info.total})`;
  if (!info.total) return head + "\nNothing was asked for in the last hour.";
  const c = info.counts || {};
  head += "\n" + [`${info.users || 0} user(s)`, ...["done", "failed", "cancelled", "running", "queued", "asked", "picked"].filter((k) => c[k]).map((k) => `${c[k]} ${k}`)].join(", ");
  const lines = info.rows.map((r, i) => {
    const url = r.u.length > 110 ? r.u.slice(0, 109) + "\u2026" : r.u;
    const tags = [r.link ? "link" : "", r.gf ? "gif" : "", r.imp ? "PRIXT" : ""].filter(Boolean).join(", ");
    const also = r.also.length ? `\n   also asked: ${r.also.slice(0, 5).join(", ")}${r.also.length > 5 ? ` +${r.also.length - 5}` : ""}` : "";
    return `${info.off + i + 1}. ${clockOf(r.t, tz)} (${ago(nowMs - r.t)} ago) | user ${r.user} | ${r.st}${tags ? " | " + tags : ""}\n   ${url}${also}`;
  });
  const pages = Math.max(1, Math.ceil(info.total / info.n));
  return joinSections(
    head,
    lines.map(escHtml).join("\n"),
    `Times are in ${tz}. Page ${pg + 1} of ${pages}.`,
    "Not listed: links answered from the cache, and requests that were refused (rate limit, full queue)."
  );
}

async function adminPage(env, page, arg, user, notice) {
  const g = await getGCfg(env);
  const owner = isOwner(env, user.id);
  const lim = limitsOf(env, g);
  const co = coordOf(env);
  const note = notice ? notice + "\n\n" : "";
  const fetchStats = () => (co ? co.call("stats", {}).catch(() => null) : Promise.resolve(null));

  if (page === "s") {
    const [h, st] = await Promise.all([liveHealth(env), fetchStats()]);
    const parts = [];
    if (st) {
      const d = st.st || {};
      parts.push(section("Queue", [
        `Running: ${st.run} of ${st.lim.maxRun}`,
        `Waiting: ${st.queued}`,
        ...(st.waitMs ? [`Average wait before start: ${Math.round(st.waitMs / 1000)}s`] : []),
        `Today: ${d.ok || 0} done, ${d.fail || 0} failed, ${d.cancel || 0} cancelled, ${d.cached || 0} from cache`,
        `Starts: ${d.dok || 0} ok, ${d.dfail || 0} failed`,
      ]));
      parts.push(section("Runners", [
        runnerLine(st, lim),
        `Keep warm: ${lim.keepWarm} min, up to ${lim.maxIdle} idle, life ${lim.life} min`,
        ...(st.warm && st.warm.n ? [`Start on a warm runner: ${(st.warm.ms / 1000).toFixed(1)}s (average of ${st.warm.n} jobs)`] : []),
      ]));
      if (st.tm && st.tm.n) {
        parts.push(section(`Start-up (average of ${st.tm.n} jobs, GitHub times are whole seconds)`, [
          ...st.tm.order.map((k) => `- ${escHtml(k)}: ${st.tm.avg[k].toFixed(1)}s`),
          `- Total to first heartbeat: ${st.tm.total.toFixed(1)}s`,
        ]));
      }
    } else parts.push(section("Queue", ["Queue and Cancel/Retry: off (no Durable Object bound)"]));
    parts.push(section("Health", healthLines(h).map(escHtml)));
    if (st && st.errs && st.errs.length) parts.push(section("Recent problems", st.errs.map((e) => `- ${escHtml(e.r)} (${ago(st.now - e.t)} ago)`)));
    parts.push(`Version: ${VERSION}`);
    return { text: note + joinSections(`<b>Status</b>`, ...parts), kb: [[kbBtn("Refresh", "ad:s", "primary"), kbBtn("Jobs", "ad:j")], navRow("m")] };
  }
  if (page === "j") {
    const info = co ? await co.call("jobs", {}).catch(() => null) : null;
    if (!info) return { text: note + "<b>Jobs</b>\nNo queue is available (no Durable Object bound).", kb: [navRow("m")] };
    const lines = info.run.map((j, i) => {
      const stuck = j.seen > 60000;
      return `${i + 1}. ${j.id.slice(0, 8)} | user ${j.user} | ${ago(j.age)} | last signal ${ago(j.seen)} ago${j.warm ? " | warm" : ""}${stuck ? " | STUCK?" : ""}`;
    });
    const rl = info.runners.map((r) => `- ${r.id.slice(0, 6)} ${r.st}, age ${ago(r.age)}${r.st === "idle" ? `, idle ${ago(r.idle)}` : ""}`);
    const stuckJobs = info.run.filter((x) => x.seen > 60000);
    const kb = [[kbBtn("Refresh", "ad:j", "primary"), kbBtn("Last hour", "ad:jl:0")]];
    if (stuckJobs.length) kb.push([kbBtn(`Clear stuck jobs (${stuckJobs.length})`, "ad:jc", "danger")]);
    for (const j of stuckJobs.slice(0, 5)) kb.push([kbBtn(`Release ${j.id.slice(0, 8)}`, "ad:jr:" + j.id, "danger")]);
    kb.push(navRow("m"));
    return {
      text: note + joinSections("<b>Jobs</b>", section(`Running (${info.run.length})`, lines.length ? lines.map(escHtml) : ["none"]), `Waiting: ${info.queued}`, rl.length ? section("Runners", rl) : "", "A job with no signal for over a minute is probably stuck. Release frees its place; Clear stuck jobs does it for all of them."),
      kb,
    };
  }
  if (page === "jl") {
    const pg = Math.max(0, parseInt(arg, 10) || 0);
    const info = co ? await co.call("recent", { off: pg * RECENT_PAGE, n: RECENT_PAGE }).catch(() => null) : null;
    if (!info) return { text: note + "<b>Jobs, last hour</b>\nNo queue is available (no Durable Object bound).", kb: [navRow("j")] };
    const nav = [kbBtn("Refresh", "ad:jl:" + pg, "primary")];
    if (pg > 0) nav.unshift(kbBtn("Newer", "ad:jl:" + (pg - 1)));
    if ((pg + 1) * RECENT_PAGE < info.total) nav.push(kbBtn("Older", "ad:jl:" + (pg + 1)));
    return { text: note + recentText(info, pg, Date.now(), panelTz(env)), kb: [nav, navRow("j")] };
  }
  if (page === "c") {
    const rows = await loadCookies(env);
    const kb = [
      [kbBtn("Add or update", "ad:ca", "success"), kbBtn("Replace per site", "ad:cr")],
      ...(rows.length ? [[kbBtn("Remove a site", "ad:cd"), kbBtn("Clear all", "ad:cx", "danger")]] : []),
      navRow("m"),
    ];
    return {
      text: note + joinSections("<b>Cookies</b>", "Used for sites that block this server. Stored encrypted and merged with the YTDLP_COOKIES secret.", section("Saved", rows.length ? cookieSummaryLines(rows).map(escHtml) : ["No cookies saved."])),
      kb,
    };
  }
  if (page === "ca" || page === "cr") {
    await setPending(env, user.id, page === "ca" ? "ck-merge" : "ck-replace");
    const how = page === "ca"
      ? "Cookies with the same domain, path and name are updated; everything else is kept."
      : "For every site in the file, all saved cookies of that site are replaced.";
    return {
      text: joinSections(`<b>${page === "ca" ? "Add or update cookies" : "Replace cookies per site"}</b>`, `Send a cookies.txt file (Netscape format) or paste its text in this chat.\n${how}\nThe message is deleted after it is saved.`, "Send /cancel to stop."),
      kb: [[kbBtn("Cancel", "ad:c")]],
    };
  }
  if (page === "cd") {
    const rows = await loadCookies(env);
    const doms = [...new Set(rows.map((r) => normDomain(r[0])))].sort().slice(0, 20);
    return { text: note + joinSections("<b>Remove a site</b>", "Choose the site whose cookies should be deleted."), kb: [...doms.map((d) => [kbBtn(d, "ad:cdd:" + d)]), navRow("c")] };
  }
  if (page === "cx") {
    return { text: joinSections("<b>Clear all cookies?</b>", "This removes every saved cookie."), kb: [[kbBtn("Yes, clear all", "ad:cxy", "danger"), kbBtn("No", "ad:c")]] };
  }
  if (page === "l") {
    const row = (k) => [kbBtn("-", `ad:lm:${k}`), kbBtn(`${LIMIT_NAMES[k]}: ${lim[k]}`, "ad:l", lim[k] !== LIMIT_DEFAULTS[k] ? "primary" : undefined), kbBtn("+", `ad:lp:${k}`)];
    const groups = [
      ["Capacity", ["maxRun", "qCap"]],
      ["Waiting (admins are exempt)", ["waitUser", "waitChat"]],
      ["Rate, links per minute", ["rateUser", "rateChat", "rateGlobal"]],
      ["Warm runners (0 minutes = off)", ["keepWarm", "maxIdle", "life"]],
      ["Large uploads (1 = no parallel upload)", ["mtConns"]],
    ];
    const text = joinSections("<b>Limits</b>\nChanges apply immediately. A blue value differs from the default.", ...groups.map(([t, ks]) => section(t, ks.map((k) => `${LIMIT_NAMES[k]}: ${lim[k]}`))));
    return { text: note + text, kb: [...groups.flatMap(([, ks]) => ks.map(row)), [kbBtn("Reset to defaults", "ad:lr", "danger")], navRow("m")] };
  }
  if (page === "amc") {
    const back = arg === "m" ? "m" : "a";
    return { text: joinSections("<b>Turn maintenance ON?</b>", "Only admins will be able to use the bot until you turn it off."), kb: [[kbBtn("Yes, turn it on", "ad:am:" + back, "danger"), kbBtn("No", "ad:" + back)]] };
  }
  if (page === "a") {
    const mode = accessMode(env, g);
    const fixedB = idList(env.BLOCKED_IDS).length;
    const fixedA = idList(env.ALLOWED_CHAT_IDS).length;
    const text = joinSections("<b>Access</b>", section("Current", [
      `Maintenance mode: ${g.maint ? "ON (only admins can use the bot)" : "OFF"}`,
      `Who can use the bot: ${mode === "open" ? "everyone" : "allowlist only"}`,
      `Inline mode: ${inlineOn(env, g) ? "ON" : g.inl && String(env.INLINE_MODE) !== "0" ? "OFF (VAULT_CHAT or the queue is missing)" : "OFF"}`,
      `Blocked IDs: ${g.blocked.length}` + (fixedB ? ` (+${fixedB} fixed in BLOCKED_IDS)` : ""),
      `Allowlist IDs: ${g.allow.length}` + (fixedA ? ` (+${fixedA} fixed in ALLOWED_CHAT_IDS)` : ""),
    ]));
    return {
      text: note + text,
      kb: [
        [kbBtn(`Maintenance: ${g.maint ? "ON" : "OFF"}`, g.maint ? "ad:am" : "ad:amc", g.maint ? "danger" : "success"), kbBtn(mode === "open" ? "Switch to allowlist" : "Switch to open", "ad:ax", "primary")],
        [kbBtn(`Inline: ${g.inl ? "ON" : "OFF"}`, "ad:ai", g.inl ? "success" : undefined)],
        [kbBtn("Block an ID", "ad:ab", "danger"), ...(g.blocked.length ? [kbBtn(`Unblock (${g.blocked.length})`, "ad:au")] : [])],
        [kbBtn("Allow an ID", "ad:aw", "success"), ...(g.allow.length ? [kbBtn(`Remove from allowlist (${g.allow.length})`, "ad:ar")] : [])],
        navRow("m"),
      ],
    };
  }
  if (page === "ab" || page === "aw" || page === "oa") {
    if (page === "oa" && !owner) return { text: "Only owners can add admins.", kb: [navRow("o")] };
    await setPending(env, user.id, page === "ab" ? "block" : page === "aw" ? "allow" : "admin");
    const what = page === "ab" ? "block" : page === "aw" ? "allow" : "make an admin";
    return {
      text: joinSections(`<b>${page === "ab" ? "Block an ID" : page === "aw" ? "Allow an ID" : "Add an admin"}</b>`, `Send the numeric Telegram ID (user or chat) you want to ${what}. You can send several IDs separated by spaces.\nA user can find their ID with /id.`, "Send /cancel to stop."),
      kb: [[kbBtn("Cancel", page === "oa" ? "ad:o" : "ad:a")]],
    };
  }
  if (page === "au" || page === "ar") {
    const list = page === "au" ? g.blocked : g.allow;
    return {
      text: note + joinSections(`<b>${page === "au" ? "Unblock" : "Remove from allowlist"}</b>`, list.length ? "Choose an ID." : "The list is empty."),
      kb: [...list.slice(0, 20).map((id) => [kbBtn(id, `ad:${page === "au" ? "auu" : "arr"}:${id}`)]), navRow("a")],
    };
  }
  if (page === "o") {
    const owners = idList(env.ADMIN_IDS);
    const kb = [];
    if (owner) {
      kb.push([kbBtn("Add an admin", "ad:oa", "success")]);
      for (const id of g.admins.slice(0, 15)) kb.push([kbBtn("Remove " + id, "ad:od:" + id, "danger")]);
    }
    kb.push(navRow("m"));
    return {
      text: note + joinSections("<b>Admins</b>", section("Who", [`Owners (set in ADMIN_IDS): ${owners.length ? owners.join(", ") : "none"}`, `Other admins: ${g.admins.length ? g.admins.join(", ") : "none"}`]), owner ? "" : "Only owners can change this list."),
      kb,
    };
  }
  // home
  const [rows, st, recent, jobsInfo] = await Promise.all([
    loadCookies(env),
    fetchStats(),
    co ? co.call("recent", { off: 0, n: 1 }).catch(() => null) : Promise.resolve(null),
    co ? co.call("jobs", {}).catch(() => null) : Promise.resolve(null),
  ]);
  const stuck = jobsInfo ? jobsInfo.run.filter((j) => j.seen > 60000).length : 0;
  const parts = [];
  if (st) {
    const d = st.st || {};
    parts.push(section("Now", [
      `Running ${st.run} of ${st.lim.maxRun}, waiting ${st.queued}`,
      runnerLine(st, lim),
      stuck ? `Stuck jobs: ${stuck} (open Jobs to release them)` : "Stuck jobs: none",
    ]));
    parts.push(section("Today", [
      `${d.ok || 0} done, ${d.fail || 0} failed, ${d.cached || 0} from cache`,
      ...(recent ? [`Last hour: ${recent.total} job(s) from ${recent.users} user(s)`] : []),
    ]));
  } else parts.push("Queue and Cancel/Retry: off (no Durable Object bound)");
  const cookieSites = new Set(rows.map((r) => normDomain(r[0]))).size;
  parts.push(section("Setup", [
    `Maintenance: ${g.maint ? "ON (only admins can use the bot)" : "off"}`,
    `Access: ${accessMode(env, g) === "open" ? "open" : "allowlist"}, inline mode ${inlineOn(env, g) ? "on" : "off"}`,
    `Cookies: ${cookieSites ? cookieSites + " site(s)" : "none"}`,
  ]));
  const active = st ? st.run + st.queued : 0;
  return {
    text: note + joinSections(`<b>PRIXT admin</b> (v${VERSION})`, ...parts),
    kb: [
      [kbBtn("Status", "ad:s", "primary"), kbBtn(active ? `Jobs (${active})` : "Jobs", "ad:j", stuck ? "danger" : undefined)],
      [kbBtn(recent ? `Last hour (${recent.total})` : "Last hour", "ad:jl:0"), kbBtn("Limits", "ad:l")],
      [kbBtn(cookieSites ? `Cookies (${cookieSites})` : "Cookies", "ad:c"), kbBtn("Access", "ad:a")],
      [kbBtn("Admins", "ad:o"), kbBtn(`Maintenance: ${g.maint ? "ON" : "OFF"}`, g.maint ? "ad:am:m" : "ad:amc:m", g.maint ? "danger" : "success")],
      [kbBtn("Close", "ad:x")],
    ],
  };
}

async function showAdmin(env, chatId, messageId, page, arg, user, notice) {
  const p = await adminPage(env, page, arg, user, notice);
  const body = { chat_id: chatId, text: p.text, parse_mode: "HTML", reply_markup: { inline_keyboard: p.kb }, disable_web_page_preview: true };
  if (messageId) {
    const r = await tg(env, "editMessageText", { ...body, message_id: messageId });
    if (r.ok || String(r.description || "").includes("not modified")) return;
  }
  await tg(env, "sendMessage", body);
}

// Button presses of the panel. Admins only, private chat only; every press re-checks that.
async function adminCallback(cq, env, parts, base) {
  const m = cq.message;
  const ack = (text, alert = false) => tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: text || "", show_alert: alert });
  const g = await getGCfg(env);
  if (!m || !m.chat || m.chat.type !== "private" || !isAdmin(env, g, cq.from && cq.from.id)) {
    await ack();
    return;
  }
  const user = cq.from;
  const owner = isOwner(env, user.id);
  const page = parts[1] || "m";
  const arg = parts.slice(2).join(":");
  let notice = "";
  let target = page;
  try {
    if (page === "x") {
      await tg(env, "deleteMessage", { chat_id: m.chat.id, message_id: m.message_id });
      await ack();
      return;
    }
    if (page !== "ca" && page !== "cr" && page !== "ab" && page !== "aw" && page !== "oa") await clearPending(env, user.id);
    if (page === "cdd") {
      const rows = await loadCookies(env);
      const left = rows.filter((r) => normDomain(r[0]) !== arg);
      await saveCookies(env, left);
      notice = `Removed the cookies of ${escHtml(arg)}.`;
      target = "c";
    } else if (page === "cxy") {
      await saveCookies(env, []);
      notice = "All cookies were removed.";
      target = "c";
    } else if (page === "lm" || page === "lp") {
      if (LIMIT_RANGE[arg]) {
        const lim = limitsOf(env, g);
        g.lim = { ...g.lim, [arg]: clampLimit(arg, lim[arg] + (page === "lp" ? 1 : -1) * LIMIT_STEP[arg]) };
        await saveGCfg(env, g);
      }
      target = "l";
    } else if (page === "lr") {
      g.lim = {};
      await saveGCfg(env, g);
      notice = "Limits are back to their defaults.";
      target = "l";
    } else if (page === "am") {
      g.maint = g.maint ? 0 : 1;
      await saveGCfg(env, g);
      notice = g.maint ? "Maintenance is ON. Only admins can use the bot." : "Maintenance is OFF. Everyone can use the bot again.";
      target = arg === "m" ? "m" : "a"; // the Home page has its own Maintenance button
    } else if (page === "ai") {
      g.inl = g.inl ? 0 : 1;
      await saveGCfg(env, g);
      notice = g.inl ? "Inline mode is ON." : "Inline mode is OFF.";
      target = "a";
    } else if (page === "ax") {
      g.access = accessMode(env, g) === "open" ? "allowlist" : "open";
      await saveGCfg(env, g);
      notice = g.access === "open" ? "Everyone can use the bot." : "Only allowed IDs can use the bot.";
      target = "a";
    } else if (page === "auu") {
      g.blocked = g.blocked.filter((x) => x !== arg);
      await saveGCfg(env, g);
      notice = `Unblocked ${arg}.`;
      target = "a";
    } else if (page === "arr") {
      g.allow = g.allow.filter((x) => x !== arg);
      await saveGCfg(env, g);
      notice = `Removed ${arg} from the allowlist.`;
      target = "a";
    } else if (page === "jr" || page === "jc") {
      const co = coordOf(env);
      if (!co) {
        notice = "No queue is available.";
      } else {
        const r = await co.call(page === "jr" ? "release" : "clearStuck", { id: arg, base, lim: limitsOf(env, g) });
        await runFx(env, co, r.fx, base, 0);
        notice = page === "jr" ? (r.ok ? "Job released." : "That job is no longer running.") : `Freed ${r.n || 0} stuck job(s).`;
      }
      target = "j";
    } else if (page === "od") {
      if (!owner) {
        await ack("Only owners can do this.", true);
        return;
      }
      g.admins = g.admins.filter((x) => x !== arg);
      await saveGCfg(env, g);
      notice = `Removed admin ${arg}.`;
      target = "o";
    }
  } catch {
    console.log("admin action failed");
    notice = "That didn't work. Please try again.";
  }
  await showAdmin(env, m.chat.id, m.message_id, target, arg, user, notice);
  await ack();
}

async function downloadTelegramFile(env, fileId, maxBytes) {
  const f = await tg(env, "getFile", { file_id: fileId });
  if (!f.ok || !f.result || !f.result.file_path || (f.result.file_size && f.result.file_size > maxBytes)) return null;
  try {
    const res = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`);
    if (!res.ok) return null;
    const text = await res.text();
    return text.length > maxBytes ? null : text;
  } catch {
    return null;
  }
}

// What an admin sends while the panel is waiting for input (a cookies file/text or numeric IDs).
async function adminInput(msg, env, pending) {
  const uid = msg.from.id;
  const chat = msg.chat.id;
  const say = (text, kb) => tg(env, "sendMessage", { chat_id: chat, text, parse_mode: "HTML", reply_markup: { inline_keyboard: kb || [[kbBtn("Admin menu", "ad:m")]] } });
  const text = msg.text || "";
  if (/^\/cancel\b/i.test(text)) {
    await clearPending(env, uid);
    await say("Cancelled.");
    return;
  }
  const g = await getGCfg(env);
  try {
    if (pending.a === "ck-merge" || pending.a === "ck-replace") {
      let raw = text;
      if (msg.document) raw = await downloadTelegramFile(env, msg.document.file_id, 512 * 1024);
      if (!raw) {
        await say("I couldn't read that. Send a cookies.txt file under 512 KB, or paste its text.", [[kbBtn("Cancel", "ad:c")]]);
        return;
      }
      const { rows, skipped } = parseNetscape(raw);
      if (!rows.length) {
        await say("No valid cookies found. The file must be in Netscape cookies.txt format (7 tab-separated columns). Send it again or /cancel.", [[kbBtn("Cancel", "ad:c")]]);
        return;
      }
      const merged = mergeCookies(await loadCookies(env), rows, pending.a === "ck-replace" ? "replace" : "merge");
      const saved = await saveCookies(env, merged);
      // the message holds secrets: remove it from the chat
      await tg(env, "deleteMessage", { chat_id: chat, message_id: msg.message_id });
      if (!saved.ok) {
        await say(`Not saved: ${saved.why}. Remove unneeded sites or cookies and try again.`, [[kbBtn("Cookies", "ad:c")]]);
        return;
      }
      await clearPending(env, uid);
      const doms = [...new Set(rows.map((r) => normDomain(r[0])))];
      await say(`Cookies saved\nSites in this upload: ${escHtml(doms.join(", "))}\nCookies read: ${rows.length}` + (skipped ? `\nSkipped lines: ${skipped}` : ""), [[kbBtn("Cookies", "ad:c"), kbBtn("Admin menu", "ad:m")]]);
      return;
    }
    const ids = [...new Set((text.match(/-?\d{5,15}/g) || []))];
    if (!ids.length) {
      await say("I need a numeric ID. Send it again or /cancel.");
      return;
    }
    if (pending.a === "block") {
      const toBlock = ids.filter((i) => !isOwner(env, i));
      const skipped = ids.filter((i) => isOwner(env, i));
      g.blocked = [...new Set([...g.blocked, ...toBlock])];
      await saveGCfg(env, g);
      await say(`Blocked: ${toBlock.join(", ") || "none"}` + (skipped.length ? `\nOwners can't be blocked: ${skipped.join(", ")}` : ""), [[kbBtn("Access", "ad:a")]]);
    } else if (pending.a === "allow") {
      g.allow = [...new Set([...g.allow, ...ids])];
      await saveGCfg(env, g);
      await say(`Added to the allowlist: ${ids.join(", ")}`, [[kbBtn("Access", "ad:a")]]);
    } else if (pending.a === "admin") {
      if (!isOwner(env, uid)) {
        await say("Only owners can add admins.");
        await clearPending(env, uid);
        return;
      }
      g.admins = [...new Set([...g.admins, ...ids.filter((i) => Number(i) > 0)])];
      await saveGCfg(env, g);
      await say(`Admins: ${g.admins.join(", ") || "none"}`, [[kbBtn("Admins", "ad:o")]]);
    }
    await clearPending(env, uid);
  } catch {
    console.log("admin input failed");
    await say("That didn't work. Please try again.");
  }
}

// ============================================================================
//  Links, settings, buttons and the update handler
// ============================================================================
// Only for PRIXT links: a normal public host name. Never an IP address, "localhost" or an internal name.
function openHostOk(host) {
  const h = String(host || "").toLowerCase();
  if (h.length > 253 || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(h)) return false;
  const tld = h.slice(h.lastIndexOf(".") + 1);
  return /^(?:[a-z]{2,24}|xn--[a-z0-9-]{2,20})$/.test(tld) && !OPEN_BLOCKED_TLD.test(tld);
}

function cleanUrl(raw, open) {
  const trimmed = String(raw).replace(/[).,;!?]+$/, "");
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  if (u.port && u.port !== "80" && u.port !== "443") return null;
  // Link-preview mirrors of X/Twitter are turned back into normal x.com links
  if (TW_MIRROR_RE.test(u.hostname)) u.hostname = "x.com";
  if (!HOST_RE.test(u.hostname) && !(open && openHostOk(u.hostname))) return null;
  return u.href;
}

function extractUrls(msg) {
  const candidates = [];
  const text = msg.text || msg.caption || "";
  for (const m of text.match(URL_RE) || []) candidates.push(m);
  for (const e of msg.entities || msg.caption_entities || []) {
    if (e.type === "text_link" && e.url) candidates.push(e.url);
  }
  const out = [];
  for (const c of candidates) {
    const href = cleanUrl(c);
    if (href && !out.includes(href)) out.push(href);
  }
  return out;
}

// Links written right after PRIXT. Only these may point at sites that are not on the supported list.
function extractOpenUrls(msg) {
  const text = msg.text || msg.caption || "";
  const out = [];
  for (const m of text.matchAll(PRIXT_RE)) {
    const href = cleanUrl(m[1], true);
    if (href && !out.includes(href)) out.push(href);
  }
  return out;
}

// "caption: <text>": everything after it is the user's caption, not options or links. Returns the message without that
// part (for parsing) and the caption. When the link comes after the caption, the caption ends where the link starts.
const CAPTION_RE = /(^|\s)caption:/i;
const CAPTION_MAX = 1000; // Telegram allows 1024, and "Source" and "Part 1/3" share it

function splitCaption(msg) {
  const text = msg.text || msg.caption || "";
  const m = CAPTION_RE.exec(text);
  if (!m) return { msg, cap: "" };
  const start = m.index + m[1].length;
  const after = start + "caption:".length;
  const entities = msg.entities || msg.caption_entities || [];
  const linkBefore =
    /https?:\/\//i.test(text.slice(0, start)) ||
    entities.some((e) => e.type === "text_link" && e.offset < start) ||
    !!(msg.reply_to_message && extractUrls(msg.reply_to_message).length);
  let end = text.length;
  if (!linkBefore) {
    const link = /(?:PRIXT[ \t]*<?)?https?:\/\//i.exec(text.slice(after));
    if (link) end = after + link.index;
  }
  let cap = text.slice(after, end).trim().slice(0, CAPTION_MAX);
  if (/[\uD800-\uDBFF]$/.test(cap)) cap = cap.slice(0, -1); // never cut an emoji in half
  const rest = text.slice(0, start) + " " + text.slice(end);
  const kept = entities.filter((e) => e.offset < start);
  return { msg: { ...msg, text: rest.trim(), caption: undefined, entities: kept, caption_entities: undefined }, cap };
}

const sourceLink = (u) => `<a href="${escHtml(u).replace(/"/g, "&quot;")}">Source</a>`;
// The caption under a delivered file: the user's text, then an empty line, then Source (when it is switched on).
const captionHtml = (cap, showSource, u) =>
  [cap ? escHtml(cap) : "", showSource && u ? sourceLink(u) : ""].filter(Boolean).join("\n\n");

function parseQuality(msg) {
  const m = (msg.text || msg.caption || "").match(Q_RE);
  return m ? m[1].toUpperCase() : null;
}

// ---------- Duplicate detection: a stable id of the content, not the raw link ----------
const TRACKING = /^(utm_.*|fbclid|igsh|igshid|si|feature|ref|ref_src|ref_url|s|t|share_id|share|xmt|gclid|mc_cid|mc_eid)$/i;

function contentId(href) {
  let u;
  try {
    u = new URL(href);
  } catch {
    return null;
  }
  const h = u.hostname.toLowerCase().replace(/^(www|m|mobile)\./, "");
  const path = u.pathname.replace(/\/+$/, "");
  let m;
  if (/(^|\.)instagram\.com$/.test(h)) {
    m = path.match(/\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/);
    return m ? "ig:" + m[1] : null; // stories and profiles change: never cached
  }
  if (/(^|\.)tiktok\.com$/.test(h)) {
    m = path.match(/\/(?:video|photo)\/(\d+)/);
    if (m) return "tt:" + m[1];
  } else if (/(^|\.)(x|twitter)\.com$/.test(h)) {
    m = path.match(/\/status(?:es)?\/(\d+)/);
    if (m) return "x:" + m[1];
  } else if (/(^|\.)reddit\.com$/.test(h)) {
    m = path.match(/\/comments\/([a-z0-9]+)/i);
    if (m) return "rd:" + m[1].toLowerCase();
  } else if (h === "redd.it") {
    m = path.match(/^\/([a-z0-9]+)/i);
    if (m) return "rd:" + m[1].toLowerCase();
  } else if (/(^|\.)youtube\.com$/.test(h) || h === "youtu.be") {
    if (h === "youtu.be") m = path.match(/^\/([\w-]{6,})/);
    else m = path.match(/\/(?:shorts|live|embed)\/([\w-]{6,})/) || (u.searchParams.get("v") ? [null, u.searchParams.get("v")] : null);
    if (m) return "yt:" + m[1];
  } else if (/(^|\.)pinterest\./.test(h)) {
    m = path.match(/\/pin\/(\d+)/);
    if (m) return "pin:" + m[1];
  } else if (h === "pin.it") {
    m = path.match(/^\/([\w-]+)/);
    if (m) return "pin:" + m[1];
  }
  // anything else: host + path + the query without tracking parameters
  const q = [...u.searchParams.entries()].filter(([k]) => !TRACKING.test(k)).sort(([a], [b]) => a.localeCompare(b));
  return "u:" + h + path + (q.length ? "?" + q.map(([k, v]) => k + "=" + v).join("&") : "");
}

// Bumped for the links that could be cached with wrong or incomplete files before 4.6: their old entries are not reused.
function cacheGen(href) {
  try {
    const u = new URL(href);
    const h = u.hostname.toLowerCase();
    if (/(^|\.)tiktok\.com$/.test(h)) return "3~";
    if (/(^|\.)(instagram\.com|pin\.it)$/.test(h) || /(^|\.)pinterest\.[a-z.]+$/.test(h)) return "2~";
    if (/(^|\.)(youtube\.com|youtu\.be)$/.test(h) && u.searchParams.has("list")) return "2~";
  } catch {}
  return "";
}

// The same content with different options (quality, spoiler, source caption) is a different result.
const dedupeKey = (href, quality, s) => {
  const id = contentId(href);
  return id ? `${cacheGen(href)}${id}|${quality}|${s.sp}|${s.n}` : "";
};

// The cache key of a choice in the quality menu: "R720", or "a" for audio only. s = { q, sp, n }.
const pickKey = (p, choice, s = p) => {
  const key = dedupeKey(p.u, choice === "a" ? s.q : choice, s);
  return key && choice === "a" ? key + "|mp3" : key;
};

// ---------- Access control and per-user brake (in memory: a brake against bursts, the exact limits live in the coordinator) ----------
const RATE = new Map();
function rateCheck(key, cost, limit) {
  const now = Date.now();
  const e = RATE.get(key) || { t: [], warned: 0 };
  e.t = e.t.filter((x) => now - x < 60000);
  const c = Math.min(cost, limit);
  if (e.t.length + c > limit) {
    const wait = Math.max(1, Math.ceil((60000 - (now - e.t[0])) / 1000));
    const warn = now - e.warned > 30000; // answer at most once per 30 s so spam can't make us spam back
    if (warn) e.warned = now;
    RATE.set(key, e);
    return { ok: false, wait, warn };
  }
  for (let i = 0; i < c; i++) e.t.push(now);
  RATE.set(key, e);
  if (RATE.size > 5000) {
    for (const [k, v] of RATE) if (!v.t.length || now - v.t[v.t.length - 1] > 60000) RATE.delete(k);
  }
  return { ok: true };
}

const rateKey = (msg) =>
  msg.sender_chat ? `c:${msg.chat.id}` : `u:${(msg.from && msg.from.id) || msg.chat.id}`;

function threadOf(msg) {
  // Real forum topics only (the General topic and ordinary groups have no thread id)
  return msg.is_topic_message && msg.message_thread_id ? msg.message_thread_id : 0;
}

// Returns "start" | "help" | "id" | "setting" | "admin" | null. Commands addressed to another bot are ignored.
async function commandOf(text, env) {
  const m = String(text).match(CMD_RE);
  if (!m) return null;
  if (m[2] && m[2].toLowerCase() !== (await getBotUsername(env))) return null;
  const c = m[1].toLowerCase();
  if (c === "settings") return "setting";
  return ["start", "help", "id", "setting", "admin"].includes(c) ? c : null;
}

// True when the message contains /link (optionally /link@thisbot)
async function linkRequested(text, env) {
  const m = String(text).match(LINK_RE);
  if (!m) return false;
  if (m[1] && m[1].toLowerCase() !== (await getBotUsername(env))) return false;
  return true;
}

// True when the message contains /mp3 (optionally /mp3@thisbot)
async function mp3Requested(text, env) {
  const m = String(text).match(MP3_RE);
  if (!m) return false;
  if (m[1] && m[1].toLowerCase() !== (await getBotUsername(env))) return false;
  return true;
}

// The link a message of this bot came from (so /mp3 works as a reply to a video the bot sent).
async function sourceOfBotMessage(env, msg) {
  const rm = msg.reply_to_message;
  const co = coordOf(env);
  if (!rm || !rm.from || !rm.from.is_bot || !co) return "";
  try {
    const r = await co.call("src", { chat: String(msg.chat.id), id: rm.message_id });
    return (r && r.u && cleanUrl(r.u, true)) || "";
  } catch {
    return "";
  }
}

// True when the message contains /gif (optionally /gif@thisbot)
async function gifRequested(text, env) {
  const m = String(text).match(GIF_RE);
  if (!m) return false;
  if (m[1] && m[1].toLowerCase() !== (await getBotUsername(env))) return false;
  return true;
}

async function reply(env, msg, text, extra = {}) {
  const threadId = threadOf(msg);
  const body = { chat_id: msg.chat.id, text, parse_mode: "HTML", ...extra, ...(threadId ? { message_thread_id: threadId } : {}) };
  return tg(env, "sendMessage", body);
}

// ---------- Settings (one record per chat AND per topic) ----------
function defaultSettings(env) {
  const src = !["0", "false", "off"].includes(String(env.SHOW_SOURCE || "").toLowerCase());
  return { sp: 1, q: "H", up: "a", n: src ? 1 : 0, d: 1, qc: "" };
}

function sanitize(s) {
  return {
    sp: s.sp ? 1 : 0,
    q: ["H", "M", "L"].includes(s.q) ? s.q : "H",
    up: ["a", "b", "m"].includes(s.up) ? s.up : "a",
    n: s.n ? 1 : 0,
    d: s.d ? 1 : 0,
    qc: cleanQc(s.qc),
  };
}

// Quality Control is stored as one string:
//   ""                 off
//   "ig,x"             on for Instagram and X
//   "*"                on for every link, even sites that have no button
//   "*,-yt"            on for every link except YouTube
function qcParse(v) {
  const toks = String(v || "").split(",").map((x) => x.trim());
  const keys = new Set(PLATFORMS.map((p) => p.k));
  const all = toks.includes("*");
  const set = new Set(toks.filter((t) => (all ? t.startsWith("-") && keys.has(t.slice(1)) : keys.has(t))).map((t) => (all ? t.slice(1) : t)));
  return { all, set };
}
function qcStore({ all, set }) {
  const ks = PLATFORMS.map((p) => p.k).filter((k) => set.has(k));
  return all ? ["*", ...ks.map((k) => "-" + k)].join(",") : ks.join(",");
}
const cleanQc = (v) => qcStore(qcParse(v));
// Does Quality Control apply to a link of this site (a key of PLATFORMS)?
function qcApplies(v, key) {
  const { all, set } = qcParse(v);
  return all ? !set.has(key) : set.has(key);
}
function toggleQc(v, key) {
  const q = qcParse(v);
  if (key === "all") return q.all ? "" : "*"; // All on: everything, nothing left out. All off: nothing.
  if (!PLATFORMS.some((p) => p.k === key)) return cleanQc(v);
  if (q.set.has(key)) q.set.delete(key); // with All on this puts the site back, otherwise it switches the site off
  else q.set.add(key);
  return qcStore(q);
}
function qcLabel(s) {
  const { all, set } = qcParse(s.qc);
  const names = PLATFORMS.filter((p) => set.has(p.k)).map((p) => p.name).join(", ");
  if (all) return set.size ? `ON for all sites except ${names}` : "ON for all sites";
  return set.size ? `ON for ${names}` : "OFF";
}

const settingsKey = (chatId, thread) => `cfg:${chatId}:${thread || 0}`;

async function loadSettings(env, key) {
  const base = defaultSettings(env);
  if (!hasStorage(env)) return base;
  const v = await metaGet(env, key);
  if (v && typeof v === "object") return sanitize({ ...base, ...v });
  return base;
}

const onOff = (v) => (v ? "ON" : "OFF");
const nextOf = (list, cur) => list[(list.indexOf(cur) + 1) % list.length];

function scopeName(chat, thread) {
  if (chat.type === "private") return "This private chat";
  return thread ? "This topic" : "This chat";
}

function settingsText(s, chat, thread) {
  return [
    "<b>Settings</b>",
    `Applies to: ${scopeName(chat, thread)}`,
    "",
    `Spoiler: ${onOff(s.sp)}`,
    `Default quality: ${QUALITY_NAMES[s.q]}`,
    `Upload method: ${UPLOAD_NAMES[s.up]}`,
    `Quality Control: ${qcLabel(s)}`,
    `Source link: ${onOff(s.n)}`,
    `Delete my link message: ${onOff(s.d)}`,
  ].join("\n");
}

function settingsKeyboard(s, thread) {
  const cb = (action) => `cfg:${thread || 0}:${action}`;
  const toggle = (label, on, action) => ({ text: `${label}: ${onOff(on)}`, callback_data: cb(action), ...(on ? { style: "success" } : {}) });
  const qcOn = qcLabel(s) !== "OFF";
  return {
    inline_keyboard: [
      [toggle("Spoiler", s.sp, "sp")],
      // one button each: every press moves to the next option
      [{ text: `Default quality: ${QUALITY_NAMES[s.q]}`, callback_data: cb("q"), style: "primary" }],
      [{ text: `Upload method: ${UPLOAD_NAMES[s.up]}`, callback_data: cb("up"), style: "primary" }],
      [{ text: `Quality Control: ${qcOn ? "ON" : "OFF"}`, callback_data: cb("qcp"), ...(qcOn ? { style: "success" } : {}) }],
      [toggle("Source", s.n, "n"), toggle("Delete link", s.d, "d")],
      [
        { text: "Reset", callback_data: cb("reset"), style: "danger" },
        { text: "Close", callback_data: cb("close") },
      ],
    ],
  };
}

function qcPanelText(s, chat, thread) {
  return [
    "<b>Quality Control</b>",
    `Applies to: ${scopeName(chat, thread)}`,
    "",
    "When enabled for a site, I'll show you the available quality options before sending the media. Just pick one, and I'll send it.",
    "",
    "When All is ON, turn individual sites OFF to exclude them.",
    "",
    `Now: ${qcLabel(s)}`,
  ].join("\n");
}

function qcPanelKeyboard(s, thread) {
  const cb = (a) => `cfg:${thread || 0}:${a}`;
  const btn = (label, on, action) => ({ text: `${label}: ${onOff(on)}`, callback_data: cb(action), ...(on ? { style: "success" } : {}) });
  const rows = [[btn("All", qcParse(s.qc).all, "qc:all")]];
  for (let i = 0; i < PLATFORMS.length; i += 2) rows.push(PLATFORMS.slice(i, i + 2).map((p) => btn(p.name, qcApplies(s.qc, p.k), `qc:${p.k}`)));
  rows.push([{ text: "Back", callback_data: cb("back") }]);
  return { inline_keyboard: rows };
}

// Private chats: always allowed. Groups: creator/administrators only.
async function canChangeSettings(env, chat, user) {
  if (chat.type === "private") return true;
  if (!user) return false;
  const r = await tg(env, "getChatMember", { chat_id: chat.id, user_id: user.id });
  return !!(r.ok && r.result && ["creator", "administrator"].includes(r.result.status));
}

async function openSettings(msg, env) {
  if (!hasStorage(env)) {
    await reply(env, msg, T.noStorage);
    return;
  }
  const isAnonAdmin = msg.sender_chat && msg.sender_chat.id === msg.chat.id;
  if (!isAnonAdmin && !(await canChangeSettings(env, msg.chat, msg.from))) {
    await reply(env, msg, T.adminOnly);
    return;
  }
  const thread = threadOf(msg);
  const s = await loadSettings(env, settingsKey(msg.chat.id, thread));
  await reply(env, msg, settingsText(s, msg.chat, thread), { reply_markup: settingsKeyboard(s, thread) });
  // keep the chat tidy: remove the /setting command (needs the delete permission; ignored if missing)
  await tg(env, "deleteMessage", { chat_id: msg.chat.id, message_id: msg.message_id });
}

async function settingsCallback(cq, env, parts, g) {
  const ack = (text, alert = false) =>
    tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: text || "", show_alert: alert });
  const m = cq.message;
  const thread = /^\d+$/.test(parts[1] || "") ? parseInt(parts[1], 10) : 0;
  const action = parts[2];
  const value = parts[3];

  if (!m.date) {
    // inaccessible (very old) message: no way to edit it, just clean up
    await tg(env, "deleteMessage", { chat_id: m.chat.id, message_id: m.message_id });
    await ack(T.tooOld, true);
    return;
  }
  if (action === "noop") {
    await ack();
    return;
  }
  if (!(await canChangeSettings(env, m.chat, cq.from))) {
    await ack(T.adminOnly, true);
    return;
  }
  if (action === "close") {
    const del = await tg(env, "deleteMessage", { chat_id: m.chat.id, message_id: m.message_id });
    if (!del.ok) {
      await tg(env, "editMessageText", { chat_id: m.chat.id, message_id: m.message_id, text: T.closed });
    }
    await ack();
    return;
  }
  if (!hasStorage(env)) {
    await ack(T.noStorage, true);
    return;
  }

  const key = settingsKey(m.chat.id, thread);
  let s = await loadSettings(env, key);
  try {
    if (action === "reset") {
      await metaDel(env, key);
      s = defaultSettings(env);
    } else {
      if (action === "sp") s.sp = s.sp ? 0 : 1;
      else if (action === "n") s.n = s.n ? 0 : 1;
      else if (action === "d") s.d = s.d ? 0 : 1;
      else if (action === "q") s.q = ["H", "M", "L"].includes(value) ? value : nextOf(["H", "M", "L"], s.q);
      else if (action === "up") s.up = ["a", "b", "m"].includes(value) ? value : nextOf(["a", "b", "m"], s.up);
      else if (action === "qc") s.qc = toggleQc(s.qc, value);
      else if (action !== "qcp" && action !== "back") {
        await ack();
        return;
      }
      if (action !== "qcp" && action !== "back") await metaPut(env, key, s);
    }
  } catch {
    console.log("settings write failed");
    await ack(T.failedSave, true);
    return;
  }

  const inQc = action === "qcp" || action === "qc";
  const res = await tg(env, "editMessageText", {
    chat_id: m.chat.id,
    message_id: m.message_id,
    text: inQc ? qcPanelText(s, m.chat, thread) : settingsText(s, m.chat, thread),
    parse_mode: "HTML",
    reply_markup: inQc ? qcPanelKeyboard(s, thread) : settingsKeyboard(s, thread),
  });
  if (!res.ok && !String((res && res.description) || "").includes("not modified")) {
    console.log("settings menu edit failed:", String((res && res.description) || "").slice(0, 120));
  }
  await ack(action === "qcp" || action === "back" ? "" : T.saved);
}

// ---------- Inline mode ----------
const inlineOn = (env, g) => !!(env.VAULT_CHAT && env.COORD && g.inl && String(env.INLINE_MODE) !== "0");

const SITE_HOST = (u) => {
  try {
    return new URL(u).hostname.replace(/^(www|m|mobile)\./, "");
  } catch {
    return "";
  }
};

// Results for a link whose files are already on Telegram: picking one sends it at once.
function cachedResults(f, url, caption) {
  const n = f.length;
  const host = SITE_HOST(url);
  const results = f.slice(0, 10).map((r, i) => {
    const id = "c" + i;
    const tag = n > 1 ? ` ${i + 1}/${n}` : "";
    if (r.t === "photo") return { type: "photo", id, photo_file_id: r.i, title: "Photo" + tag, description: host };
    if (r.t === "animation") return { type: "mpeg4_gif", id, mpeg4_file_id: r.i, title: "Animation" + tag };
    if (r.t === "audio") return { type: "audio", id, audio_file_id: r.i };
    if (r.t === "document") return { type: "document", id, document_file_id: r.i, title: "File" + tag, description: host };
    return { type: "video", id, video_file_id: r.i, title: "Video" + tag, description: host };
  });
  return caption ? results.map((r) => ({ ...r, caption, parse_mode: "HTML" })) : results;
}

async function handleInlineQuery(iq, env, base) {
  const answer = (results, extra) =>
    tg(env, "answerInlineQuery", { inline_query_id: iq.id, results, is_personal: true, cache_time: 5, ...(extra || {}) });
  const g = await getGCfg(env);
  const uid = iq.from && iq.from.id;
  if (!inlineOn(env, g) || !uid || isBlocked(env, g, uid, uid) || !isAllowed(env, g, uid, uid) || (g.maint && !isAdmin(env, g, uid))) {
    await answer([]);
    return;
  }
  const parsed = splitCaption({ text: String(iq.query || "") });
  const text = parsed.msg.text;
  const cap = parsed.cap;
  const url = extractUrls({ text })[0];
  if (!url) {
    await answer([], { button: { text: T.inButton, start_parameter: "inline" } });
    return;
  }
  const co = coordOf(env);
  const s = await loadSettings(env, settingsKey(uid, 0));
  const qm = text.match(Q_RE);
  const quality = qm ? qm[1].toUpperCase() : s.q;
  const am = MP3_RE.test(text); // "/mp3" in the query: the audio of the link
  const gf = !am && GIF_RE.test(text); // "/gif": the video as a GIF (/mp3 wins, as in chats)
  let key = dedupeKey(url, quality, s);
  if (key && gf) key += "|gif";
  if (key && am) key += "|mp3";
  const id = newId();
  let r = { f: null };
  try {
    r = await co.call("inq", { key, id, u: url, q: quality, user: String(uid), am, gf, cap });
  } catch (e) {
    console.log("inline lookup failed:", e && e.message);
    await answer([]);
    return;
  }
  if (r.f) {
    await answer(cachedResults(r.f, url, captionHtml(cap) /* inline results never carry Source */), { cache_time: 60 });
    return;
  }
  const host = SITE_HOST(url);
  await answer([
    {
      type: "article",
      id,
      title: am ? "Download audio (MP3)" : gf ? "Download GIF" : "Download",
      description: am ? `${host}  -  MP3` : gf ? `${host}  -  GIF` : `${host}  -  ${QUALITY_NAMES[quality] || ""}`.trim(),
      thumbnail_url: `${base}/i/dl.png?v=2`,
      thumbnail_width: 96,
      thumbnail_height: 96,
      input_message_content: { message_text: T.inPrep, parse_mode: "HTML", link_preview_options: { is_disabled: true } },
      reply_markup: {
        inline_keyboard: [[{ text: "Cancel", callback_data: "x:" + id }, { text: "Start", callback_data: "s:" + id }]],
      },
    },
  ]);
}

// What the inline message shows for each answer of the coordinator (the media itself comes later, from "ifin").
async function applyInlineResult(env, co, r, im, id, base) {
  if (r.state === "started" || r.state === "queued") {
    const m = r.state === "queued" ? { text: T.queued(r.pos), kb: cancelKb(r.id || id) } : { text: T.starting, kb: cancelKb(r.id || id) };
    await editStatusIm(env, im, m);
  } else if (r.state === "follow") {
    await editStatusIm(env, im, { text: T.follow });
  } else if (r.state === "rate") {
    await editStatusIm(env, im, { text: T.rate(r.wait) });
  } else if (r.state === "busy") {
    await editStatusIm(env, im, { text: r.scope === "user" ? T.busyUser : T.busyChat });
  } else if (r.state === "full") {
    await editStatusIm(env, im, { text: T.full });
  } else {
    await editStatusIm(env, im, { text: T.startFailed });
  }
  await runFx(env, co, r.fx, base, 0);
}

// The person chose the placeholder (or pressed Start). Returns "ok" | "used" | "denied" | "gone" | "off".
async function startInline(env, id, im, uid, base) {
  const g = await getGCfg(env);
  const co = coordOf(env);
  if (!co || !inlineOn(env, g) || isBlocked(env, g, uid, uid) || !isAllowed(env, g, uid, uid)) return "off";
  let t;
  try {
    t = await co.call("iqTake", { id, user: String(uid) });
  } catch {
    await editStatusIm(env, im, { text: T.startFailed });
    return "gone";
  }
  if (t.denied) return "denied";
  if (t.used) return "used";
  if (!t.rec) {
    await editStatusIm(env, im, { text: T.jobGone });
    return "gone";
  }
  const s = await loadSettings(env, settingsKey(uid, 0));
  const am = !!t.rec.am;
  const gf = !!t.rec.gf;
  let key = dedupeKey(t.rec.u, t.rec.q, s);
  if (key && gf) key += "|gif";
  if (key && am) key += "|mp3";
  try {
    const known = key ? await co.call("fidGet", { key, u: t.rec.u }) : { f: null };
    if (known.f) {
      await finishInline(env, im, known.f[0], captionHtml(t.rec.cap));
      return "ok";
    }
    const lim = limitsOf(env, g);
    const p = { u: t.rec.u, c: String(env.VAULT_CHAT), t: "", s: "", q: t.rec.q, n: s.n, sp: s.sp, up: s.up, m: "", im, ...(am ? { am: 1 } : {}), ...(gf ? { gf: 1 } : {}), ...(t.rec.cap ? { cap: t.rec.cap } : {}) };
    const r = await co.call("submit", {
      id, user: String(uid), chat: String(env.VAULT_CHAT), cs: "i:" + uid, thread: "", sid: "", key, mode: "download", p,
      noCache: true, adm: isAdmin(env, g, uid), base, lim, im,
    });
    await applyInlineResult(env, co, r, im, id, base);
  } catch (e) {
    console.log("inline start failed:", e && e.message);
    await editStatusIm(env, im, { text: T.startFailed });
  }
  return "ok";
}

async function inlineStartButton(cq, env, parts, base) {
  const ack = (text, alert = false) => tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: text || "", show_alert: alert });
  const id = parts[1] || "";
  if (!cq.inline_message_id || !/^[A-Za-z0-9_-]{6,24}$/.test(id)) {
    await ack();
    return;
  }
  const r = await startInline(env, id, cq.inline_message_id, cq.from && cq.from.id, base);
  if (r === "used") await ack(T.inUsed);
  else if (r === "denied") await ack(T.inOwner, true);
  else if (r === "off" || r === "gone") await ack(T.jobGone, true);
  else await ack("Starting...");
}

async function handleChosenInline(ch, env, base) {
  const id = String(ch.result_id || "");
  if (!ch.inline_message_id || !ch.from || !/^[A-Za-z0-9_-]{6,24}$/.test(id) || /^c\d$/.test(id)) return;
  await startInline(env, id, ch.inline_message_id, ch.from.id, base);
}

// ---------- Tiny icon for the inline result (a PNG made on the fly: no hosting needed) ----------
const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (u8) => {
  let c = 0xffffffff;
  for (let i = 0; i < u8.length; i++) c = crcTable[(c ^ u8[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

function pngEncode(w, h, rgba) {
  const raw = new Uint8Array((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) raw.set(rgba.subarray(y * w * 4, (y + 1) * w * 4), y * (w * 4 + 1) + 1);
  // zlib stream made of "stored" blocks (no compression needed for a tiny icon)
  const blocks = Math.ceil(raw.length / 65535);
  const z = new Uint8Array(2 + raw.length + blocks * 5 + 4);
  let p = 0;
  z[p++] = 0x78;
  z[p++] = 0x01;
  for (let b = 0; b < blocks; b++) {
    const part = raw.subarray(b * 65535, Math.min(raw.length, (b + 1) * 65535));
    z[p++] = b === blocks - 1 ? 1 : 0;
    z[p++] = part.length & 255;
    z[p++] = part.length >> 8;
    z[p++] = ~part.length & 255;
    z[p++] = (~part.length >> 8) & 255;
    z.set(part, p);
    p += part.length;
  }
  let a = 1;
  let bb = 0;
  for (let i = 0; i < raw.length; i++) {
    a = (a + raw[i]) % 65521;
    bb = (bb + a) % 65521;
  }
  const ad = ((bb << 16) | a) >>> 0;
  z[p++] = ad >>> 24;
  z[p++] = (ad >>> 16) & 255;
  z[p++] = (ad >>> 8) & 255;
  z[p++] = ad & 255;
  const chunk = (type, data) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const idv = new DataView(ihdr.buffer);
  idv.setUint32(0, w);
  idv.setUint32(4, h);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", z), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of parts) {
    out.set(x, o);
    o += x.length;
  }
  return out;
}

// A deep violet rounded square with a lavender "download" arrow (round line ends), drawn with 4x4 anti-aliasing.
// The shapes are measured on a 144 x 144 grid. After changing the look, raise ?v= on thumbnail_url:
// Telegram and browsers keep the old picture for the same address.
const ICON_LINES = [
  [72, 39, 72, 86], // shaft
  [51, 65, 72, 86], // head, left
  [93, 65, 72, 86], // head, right
  [45, 107, 99, 107], // tray
];

function downloadIcon(size) {
  const px = new Uint8Array(size * size * 4);
  const G = 144;
  const R = 42; // corner radius
  const inRound = (x, y) => {
    const cx = Math.min(Math.max(x, R), G - R);
    const cy = Math.min(Math.max(y, R), G - R);
    return (x - cx) * (x - cx) + (y - cy) * (y - cy) <= R * R;
  };
  const onLine = (x, y) =>
    ICON_LINES.some(([x1, y1, x2, y2]) => {
      const dx = x2 - x1;
      const dy = y2 - y1;
      const k = Math.min(1, Math.max(0, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)));
      return Math.hypot(x - x1 - k * dx, y - y1 - k * dy) <= 6; // half the line width
    });
  const from = [76, 29, 149]; // top left, #4c1d95
  const to = [46, 16, 101]; // bottom right, #2e1065
  const ink = [221, 214, 254]; // #ddd6fe
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let bg = 0;
      let fg = 0;
      for (let sy = 0; sy < 4; sy++) {
        for (let sx = 0; sx < 4; sx++) {
          const gx = ((x + (sx + 0.5) / 4) * G) / size;
          const gy = ((y + (sy + 0.5) / 4) * G) / size;
          if (inRound(gx, gy)) {
            bg++;
            if (onLine(gx, gy)) fg++;
          }
        }
      }
      const t = (x + y + 1) / (2 * size);
      const w = bg ? fg / bg : 0;
      const i = (y * size + x) * 4;
      for (let c = 0; c < 3; c++) px[i + c] = Math.round((from[c] + (to[c] - from[c]) * t) * (1 - w) + ink[c] * w);
      px[i + 3] = Math.round((255 * bg) / 16);
    }
  }
  return pngEncode(size, size, px);
}

// ---------- Starting jobs ----------
// Turns the answer of the coordinator into what the user sees. `redo(noCache)` asks the coordinator again.
async function applySubmitResult(env, co, r, t, base) {
  let ok = false;
  const where = { chat: t.chat, msg: t.sid };
  if (r.state === "started") ok = true;
  else if (r.state === "queued") {
    ok = true;
    await editStatus(env, t.chat, t.sid, { text: T.queued(r.pos), kb: cancelKb(r.id) });
  } else if (r.state === "follow") {
    ok = true;
    await editStatus(env, t.chat, t.sid, { text: T.follow });
  } else if (r.state === "cached") {
    const to = { chat: t.chat, thread: t.thread };
    let partial = false;
    let done = false;
    if (r.media) {
      const s = await sendCachedMedia(env, to, r.media);
      if (s.dead) await co.call("dropCache", { key: r.key, media: true });
      done = s.ok;
      partial = !s.ok && s.sent > 0;
    }
    if (!done && !partial && r.ref) {
      const n = await copyDelivered(env, to, r.ref);
      done = n === r.ref.ids.length;
      partial = !done && n > 0;
    }
    if (partial) {
      // some files already arrived: starting over would send them twice
      await co.call("dropCache", { key: r.key });
      await editStatus(env, t.chat, t.sid, { text: T.cachePartial });
      return true;
    }
    if (done) {
      await tg(env, "deleteMessage", { chat_id: t.chat, message_id: Number(t.sid) });
      return true;
    }
    // the delivered message is gone (deleted): forget it and download again
    const again = await t.redo(true);
    if (again && again.state !== "cached") return applySubmitResult(env, co, again, t, base);
    await editStatus(env, t.chat, t.sid, { text: T.startFailed });
    return false;
  } else if (r.state === "rate") {
    await editStatus(env, t.chat, t.sid, { text: T.rate(r.wait) });
  } else if (r.state === "busy") {
    await editStatus(env, t.chat, t.sid, { text: r.scope === "user" ? T.busyUser : T.busyChat });
  } else if (r.state === "full") {
    await editStatus(env, t.chat, t.sid, { text: T.full });
  } else {
    await editStatus(env, t.chat, t.sid, { text: T.startFailed });
  }
  await runFx(env, co, r.fx, base, 0);
  return ok;
}

// The quality buttons, laid out like the ones the runner shows (ask_quality in download.yml).
// "ready" = that quality was sent before and arrives at once.
function qualityKeyboard(id, opts, audioReady) {
  const rows = [];
  opts.forEach((o, i) => {
    const info = o.ready ? "ready" : o.size ? `${Math.max(1, Math.round(o.size / 1048576))} MB` : "";
    if (i % 2 === 0) rows.push([]);
    rows[rows.length - 1].push({ text: `${o.h}p` + (info ? ` - ${info}` : ""), callback_data: `qp:${id}:${o.h}` });
  });
  rows.push([{ text: "Audio only" + (audioReady ? " - ready" : ""), callback_data: `qp:${id}:a`, style: "primary" }]);
  rows.push([{ text: "Cancel", callback_data: `qx:${id}`, style: "danger" }]);
  return { inline_keyboard: rows };
}

// Without the coordinator (no Durable Object bound): start the job right away, no queue, no buttons.
async function legacyStart(env, p, id, base) {
  const payload = { ...p, id, cb: base, jt: await jobToken(env, id), at: 0, pi: 7, hi: 5, nb: 1, mc: await uploadConns(env), ...vaultOf(env) };
  const r = await ghDispatch(env, await sealJob(env, payload));
  return r.ok;
}

async function startJobs(msg, env, urls, wantsLink, s, quality, g, base, openSet = new Set(), wantsGif = false, wantsMp3 = false, askSet = new Set(), cap = "") {
  const thread = threadOf(msg);
  const lim = limitsOf(env, g);
  const co = coordOf(env);
  const user = String((msg.from && msg.from.id) || msg.chat.id);
  const adm = isAdmin(env, g, msg.from && msg.from.id); // admins have no per-person waiting cap
  const where = thread ? { message_thread_id: thread } : {};
  let started = 0;
  for (const url of urls) {
    const id = newId();
    // When the user's own message stays in the chat (Delete link is OFF), the answers are replies to it
    const replyTo = !s.d ? { reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true } } : {};
    const sent = await tg(env, "sendMessage", {
      chat_id: msg.chat.id,
      text: T.starting,
      disable_notification: true,
      ...(co ? { reply_markup: cancelKb(id) } : {}),
      ...where,
      ...replyTo,
    });
    if (!sent.ok) continue;
    const sid = sent.result.message_id;
    const p = {
      u: url, c: String(msg.chat.id), t: thread ? String(thread) : "", s: String(sid),
      q: quality, n: s.n, sp: s.sp, up: s.up, m: wantsLink ? "link" : "",
      ...(!s.d ? { rp: String(msg.message_id) } : {}),
      ...(openSet.has(url) ? { imp: 1 } : {}),
      ...(wantsGif && !wantsLink ? { gf: 1 } : {}),
      ...(wantsMp3 && !wantsLink ? { am: 1 } : {}),
      ...(askSet.has(url) ? { ask: 1 } : {}),
      ...(cap && !wantsLink ? { cap } : {}),
    };
    let key = wantsLink ? "" : dedupeKey(url, quality, s);
    if (key && p.imp) key += "|imp"; // a PRIXT run never joins (or reuses) a normal run of the same link
    if (key && p.gf) key += "|gif"; // a GIF is a different file from the video, so the two never share a result
    if (key && p.am) key += "|mp3";
    if (p.ask) key = ""; // this job only shows the menu: nothing to share or reuse
    let r = null;
    if (co && p.ask) {
      let menu = null;
      try {
        menu = await co.call("menu", { id, user, chat: String(msg.chat.id), thread: p.t, sid: String(sid), p, lim });
      } catch (e) {
        console.log("menu lookup failed:", e && e.message);
      }
      if (menu && menu.state === "menu") {
        const shown = await editStatus(env, msg.chat.id, sid, { text: T.pickQuality, kb: qualityKeyboard(id, menu.opts, menu.audio) });
        if (shown.ok) {
          started++;
          continue;
        }
      } else if (menu && menu.state === "rate") {
        await editStatus(env, msg.chat.id, sid, { text: T.rate(menu.wait) });
        continue;
      }
      // nothing stored for this link: a runner reads the qualities
    }
    if (co) {
      const submit = (noCache) =>
        co.call("submit", { id, user, chat: String(msg.chat.id), thread: thread ? String(thread) : "", sid: String(sid), key, mode: wantsLink ? "link" : "download", p, noCache, adm, base, lim });
      try {
        r = await submit(false);
      } catch (e) {
        console.log("coordinator unavailable, starting directly:", e && e.message);
      }
      if (r) {
        // The coordinator has accepted the job: from here on there is never a second, direct start.
        const t = { chat: msg.chat.id, thread, sid, redo: async (noCache) => { if (noCache) await co.call("dropCache", { key }); return submit(true); } };
        try {
          if (await applySubmitResult(env, co, r, t, base)) started++;
        } catch (e) {
          console.log("could not report the job state:", e && e.message);
          started++;
        }
        continue;
      }
    }
    // direct start (no coordinator, or it did not answer)
    const ok = await legacyStart(env, p, id, base);
    if (ok) {
      started++;
      if (co) await tg(env, "editMessageText", { chat_id: msg.chat.id, message_id: sid, text: T.starting, reply_markup: { inline_keyboard: [] } });
    } else {
      await tg(env, "editMessageText", { chat_id: msg.chat.id, message_id: sid, text: T.startFailed, reply_markup: { inline_keyboard: [] } });
    }
  }
  return started;
}

// ---------- Cancel / Retry buttons ----------
async function jobButton(cq, env, parts, base) {
  const ack = (text, alert = false) => tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: text || "", show_alert: alert });
  const m = cq.message;
  const im = !m ? cq.inline_message_id || "" : ""; // a button on an inline message has no "message", only its id
  const kind = parts[0];
  const id = parts[1] || "";
  if ((!im && (!m || !m.chat)) || !/^[A-Za-z0-9_-]{6,24}$/.test(id)) {
    await ack();
    return;
  }
  const g = await getGCfg(env);
  const uid = cq.from && cq.from.id;
  const where = im ? uid : m.chat.id;
  if (isBlocked(env, g, where, uid)) {
    await ack();
    return;
  }
  if (!isAllowed(env, g, where, uid)) {
    await ack(T.notAllowed, true);
    return;
  }
  const co = coordOf(env);
  if (!co) {
    await ack(T.noCancel, true);
    return;
  }
  const lim = limitsOf(env, g);
  const thread = m && m.is_topic_message && m.message_thread_id ? m.message_thread_id : 0;
  const call = (force) => co.call(kind === "x" ? "cancel" : "retry", { id, user: String(uid), force, adm: isAdmin(env, g, uid), base, lim });
  let r;
  try {
    r = await call(isAdmin(env, g, uid));
    if (r.state === "denied" && m && (await canChangeSettings(env, m.chat, cq.from))) r = await call(true); // group admins may manage any job of their group
  } catch {
    await ack("Please try again.", true);
    return;
  }
  let s = r.state;
  if (kind === "x" && im && s === "gone") {
    // Cancel before Telegram ever reported the pick: make sure the pick starts nothing
    try {
      const k = await co.call("iqKill", { id, user: String(uid) });
      if (k.killed) {
        await editStatusIm(env, im, { text: T.cancelled });
        await ack("Cancelled");
        return;
      }
    } catch {}
  }
  if (kind === "x") {
    await runFx(env, co, r.fx, base, 0);
    if (s === "cancelled" || s === "cancelling") await ack(s === "cancelled" ? "Cancelled" : "Cancelling...");
    else if (s === "finished") await ack("Already finished");
    else if (s === "denied") await ack("Only the person who sent the link can cancel this.", true);
    else await ack(T.jobGone, true);
    return;
  }
  // retry
  if (["started", "queued", "follow", "cached", "rate", "busy", "full"].includes(s) && (r.id || s === "follow" || s === "cached" || s === "rate" || s === "busy" || s === "full")) {
    if (s === "busy" && !r.scope) {
      await ack("This download is still running.", true);
      return;
    }
    if (im) {
      await applyInlineResult(env, co, r, im, r.id || id, base);
      await ack(s === "rate" || s === "busy" || s === "full" ? "Not started" : "Retrying");
      return;
    }
    const t = { chat: m.chat.id, thread, sid: m.message_id, redo: async (noCache) => co.call("retry", { id, user: String(uid), force: true, noCache: !!noCache, base, lim }) };
    if (s === "started") {
      await editStatus(env, t.chat, t.sid, { text: T.starting, kb: cancelKb(r.id) });
    }
    await applySubmitResult(env, co, r, t, base);
    await ack(s === "rate" || s === "busy" || s === "full" ? "Not started" : "Retrying");
    return;
  }
  if (s === "done") await ack("This download already finished.", true);
  else if (s === "no") await ack("This can't be retried. Send the link again.", true);
  else if (s === "limit") await ack("Too many retries. Send the link again.", true);
  else if (s === "wait") await ack(`Wait ${r.s}s before retrying.`, true);
  else if (s === "denied") await ack("Only the person who sent the link can retry this.", true);
  else await ack(T.jobGone, true);
}

// ---------- Quality menu buttons: qp:<job>:<height|a> (pick) and qx:<job> (cancel) ----------
async function pickButton(cq, env, parts, base) {
  const ack = (text, alert = false) => tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: text || "", show_alert: alert });
  const m = cq.message;
  const id = parts[1] || "";
  const choice = parts[2] || "";
  if (!m || !m.chat || !/^[A-Za-z0-9_-]{6,24}$/.test(id)) {
    await ack();
    return;
  }
  const g = await getGCfg(env);
  const uid = cq.from && cq.from.id;
  if (isBlocked(env, g, m.chat.id, uid)) {
    await ack();
    return;
  }
  if (!isAllowed(env, g, m.chat.id, uid)) {
    await ack(T.notAllowed, true);
    return;
  }
  const co = coordOf(env);
  if (!co) {
    await ack(T.pickGone, true);
    return;
  }
  let info = null;
  try {
    info = await co.call("askinfo", { id });
  } catch {}
  if (!info || info.state === "gone") {
    await ack(T.pickGone, true);
    return;
  }
  const mine = String(info.user) === String(uid);
  const adm = isAdmin(env, g, uid);
  if (!mine && !adm && !(await canChangeSettings(env, m.chat, cq.from))) {
    await ack("Only the person who sent the link can choose.", true);
    return;
  }
  if (parts[0] === "qx") {
    const del = await tg(env, "deleteMessage", { chat_id: m.chat.id, message_id: m.message_id });
    if (!del.ok) await tg(env, "editMessageText", { chat_id: m.chat.id, message_id: m.message_id, text: T.cancelled, parse_mode: "HTML", reply_markup: { inline_keyboard: [] } });
    await ack("Cancelled");
    return;
  }
  if (info.state === "queued" || info.state === "running" || info.state === "picked") {
    await ack("Already started.", true);
    return;
  }
  if (info.state !== "asked") {
    await ack(T.pickGone, true);
    return;
  }
  const audio = choice === "a";
  if (!audio && !/^\d{3,4}$/.test(choice)) {
    await ack();
    return;
  }
  const q = audio ? "" : "R" + choice;
  const thread = info.thread ? parseInt(info.thread, 10) || 0 : 0;
  const s = await loadSettings(env, settingsKey(info.chat, thread));
  const key = pickKey({ u: info.u }, audio ? "a" : q, s);
  const lim = limitsOf(env, g);
  const call = (noCache) => co.call("pick", { id, user: String(uid), q, audio, key, force: !mine, noCache: !!noCache, adm, base, lim });
  let r;
  try {
    r = await call(false);
  } catch {
    await ack("Please try again.", true);
    return;
  }
  const s2 = r.state;
  if (["started", "queued", "follow", "cached", "rate", "busy", "full"].includes(s2)) {
    const t = { chat: m.chat.id, thread, sid: m.message_id, redo: async (noCache) => call(noCache) };
    if (s2 === "started") await editStatus(env, t.chat, t.sid, { text: T.starting, kb: cancelKb(r.id) });
    await applySubmitResult(env, co, r, t, base);
    await ack(s2 === "rate" || s2 === "busy" || s2 === "full" ? "Not started" : "Starting");
    return;
  }
  if (s2 === "denied") await ack("Only the person who sent the link can choose.", true);
  else await ack(T.pickGone, true);
}

async function handleCallback(cq, env, base) {
  const parts = String(cq.data || "").split(":");
  const m = cq.message;
  const ack = (text, alert = false) =>
    tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: text || "", show_alert: alert });
  if (parts[0] === "ad") return adminCallback(cq, env, parts, base);
  if (parts[0] === "x" || parts[0] === "r") return jobButton(cq, env, parts, base);
  if (parts[0] === "qp" || parts[0] === "qx") return pickButton(cq, env, parts, base);
  if (parts[0] === "hp") {
    // the Help button under the welcome message
    const gh = await getGCfg(env);
    if (m && m.chat && !isBlocked(env, gh, m.chat.id, cq.from && cq.from.id) && isAllowed(env, gh, m.chat.id, cq.from && cq.from.id)) await sendHelp({ chat: m.chat }, env);
    await ack();
    return;
  }
  if (parts[0] === "s") return inlineStartButton(cq, env, parts, base);
  if (parts[0] !== "cfg" || !m || !m.chat) {
    await ack();
    return;
  }
  const g = await getGCfg(env);
  if (isBlocked(env, g, m.chat.id, cq.from && cq.from.id)) {
    await ack();
    return;
  }
  if (!isAllowed(env, g, m.chat.id, cq.from && cq.from.id)) {
    await ack(T.notAllowed, true);
    return;
  }
  return settingsCallback(cq, env, parts, g);
}

// The keyboard that stays at the bottom of the private chat. Its buttons send these words as messages.
const MENU_KB = {
  keyboard: [[{ text: "Settings" }, { text: "Help" }, { text: "Contact" }]],
  resize_keyboard: true,
  is_persistent: true,
};
const MENU_WORDS = new Set(["settings", "help", "sites", "contact"]);

async function sendStart(msg, env) {
  const username = await getBotUsername(env);
  const rows = [[{ text: "Help", callback_data: "hp:help", style: "primary" }]];
  if (username) rows.push([{ text: "Add to group", style: "primary", url: `https://t.me/${username}?startgroup=start&admin=delete_messages` }]);
  await reply(env, msg, T.start, { parse_mode: "HTML", reply_markup: { inline_keyboard: rows } });
  await reply(env, msg, T.menuReady, { reply_markup: MENU_KB, disable_notification: true });
}

async function sendContact(msg, env) {
  const url = String(env.CONTACT_URL || CONTACT_URL_DEFAULT);
  await reply(env, msg, T.contact, { reply_markup: { inline_keyboard: [[{ text: "Open chat", url, style: "primary" }]] } });
}

async function sendHelp(msg, env) {
  const isPrivate = msg.chat.type === "private";
  const username = isPrivate ? await getBotUsername(env) : null;
  const extra = { parse_mode: "HTML" };
  if (username) {
    extra.reply_markup = {
      inline_keyboard: [[{ text: "Add to a group", url: `https://t.me/${username}?startgroup=start&admin=delete_messages` }]],
    };
  }
  await reply(env, msg, isPrivate ? `${T.help}\n\n${T.setup}` : T.help, extra);
}

async function handleUpdate(update, env, base) {
  if (update.inline_query) {
    await handleInlineQuery(update.inline_query, env, base);
    return;
  }
  if (update.chosen_inline_result) {
    await handleChosenInline(update.chosen_inline_result, env, base);
    return;
  }
  if (update.callback_query) {
    await handleCallback(update.callback_query, env, base);
    return;
  }
  const msg = update.message;
  if (!msg || !msg.chat || (msg.from && msg.from.is_bot)) return;
  const g = await getGCfg(env);
  const uid = msg.from && msg.from.id;
  if (isBlocked(env, g, msg.chat.id, uid)) return;
  const lim = limitsOf(env, g);

  const text = msg.text || msg.caption || "";
  const isPrivate = msg.chat.type === "private";
  const cmd = await commandOf(text, env);
  const admin = isAdmin(env, g, uid);

  // An admin who is in the middle of a panel action (sending cookies, an ID...)
  if (isPrivate && admin && !cmd && (msg.document || text)) {
    const pend = await adminPending(env, uid);
    if (pend) {
      await adminInput(msg, env, pend);
      return;
    }
  }

  // /id works everywhere: handy for allowlists and bug reports
  if (cmd === "id") {
    if (rateCheck(rateKey(msg), 1, lim.rateUser).ok) {
      await reply(env, msg, T.chatId(msg.chat.id, threadOf(msg)), { parse_mode: "HTML" });
    }
    return;
  }

  // Admin panel: private chat, admins only (everyone else gets no reaction at all)
  if (cmd === "admin") {
    if (isPrivate && admin) {
      await clearPending(env, uid);
      await showAdmin(env, msg.chat.id, null, "m", "", msg.from);
    }
    return;
  }

  // Only in allowlist mode: stay silent in groups, explain (and show the ID) in private chat
  if (!isAllowed(env, g, msg.chat.id, uid)) {
    if (isPrivate) await reply(env, msg, T.privateOnly(msg.chat.id), { parse_mode: "HTML" });
    return;
  }

  if (cmd === "start" || cmd === "help") {
    if (rateCheck(rateKey(msg), 1, lim.rateUser).ok) await (cmd === "start" && isPrivate ? sendStart(msg, env) : sendHelp(msg, env));
    return;
  }
  // The buttons of the menu keyboard (private chat): they arrive as plain words
  if (isPrivate && !msg.reply_to_message && MENU_WORDS.has(text.trim().toLowerCase())) {
    if (rateCheck(rateKey(msg), 1, lim.rateUser).ok) {
      const word = text.trim().toLowerCase();
      if (word === "settings") await openSettings(msg, env);
      else if (word === "help") await sendHelp(msg, env);
      else if (word === "sites") await reply(env, msg, T.menuUpdated, { reply_markup: MENU_KB, disable_notification: true }); // the old keyboard had this button
      else await sendContact(msg, env);
    }
    return;
  }
  if (cmd === "setting") {
    if (rateCheck(rateKey(msg), 1, lim.rateUser).ok) await openSettings(msg, env);
    return;
  }

  const { msg: bare, cap } = splitCaption(msg);
  const words = bare.text || bare.caption || ""; // links and options are read from this; the caption is not searched
  const replied = msg.reply_to_message ? splitCaption(msg.reply_to_message).msg : null;
  const wantsLink = await linkRequested(words, env);
  const wantsMp3 = !wantsLink && (await mp3Requested(words, env));
  const wantsGif = !wantsLink && !wantsMp3 && (await gifRequested(words, env)); // /link wins, then /mp3
  const openUrls = extractOpenUrls(bare);
  const openSet = new Set(openUrls);
  let all = extractUrls(bare);
  for (const h of openUrls) if (!all.includes(h)) all.push(h);
  if ((wantsLink || wantsGif || wantsMp3) && all.length === 0 && msg.reply_to_message) all = extractUrls(replied);
  if (wantsMp3 && all.length === 0 && msg.reply_to_message && !text.includes(SKIP_MARK)) {
    // a reply to a video the bot sent: its link is remembered
    const src = await sourceOfBotMessage(env, msg);
    if (src) all = [src];
    else if (msg.reply_to_message.from && msg.reply_to_message.from.is_bot) {
      await reply(env, msg, T.mp3NoSource);
      return;
    }
  }

  // "××" in a message that has a link: no answer, nothing started, nothing deleted
  if (text.includes(SKIP_MARK) && (all.length > 0 || /https?:\/\//i.test(text))) return;

  if (all.length === 0) {
    if (!isPrivate && PRIXT_WORD.test(words) && !/https?:\/\//i.test(words)) return; // groups: the word PRIXT without a link gets no answer
    if (wantsLink) {
      await reply(env, msg, T.linkUsage);
    } else if (wantsGif) {
      await reply(env, msg, T.gifUsage);
    } else if (wantsMp3) {
      await reply(env, msg, T.mp3Usage);
    } else if (isPrivate && text && !text.startsWith("/")) {
      // In groups, ordinary chat is ignored. In private chat the user deserves an answer.
      await reply(env, msg, /https?:\/\//i.test(words) ? T.unsupported : T.sendLink);
    }
    return;
  }
  const urls = all.slice(0, MAX_LINKS);

  if (g.maint && !admin) {
    if (rateCheck(rateKey(msg), 1, 1).warn !== false) await reply(env, msg, T.maintenance, { disable_notification: true });
    return;
  }

  const rl = rateCheck(rateKey(msg), urls.length, lim.rateUser);
  if (!rl.ok) {
    if (rl.warn) await reply(env, msg, T.rate(rl.wait), { disable_notification: true });
    return;
  }

  const thread = threadOf(msg);
  const s = await loadSettings(env, settingsKey(msg.chat.id, thread));
  const quality = parseQuality(bare) || s.q;
  // Quality Control: for the sites the chat switched on (or every link when All is on), the runner shows the quality
  // buttons first. Not when the message already says Q:H / Q:M / Q:L, or asks for /link, /gif or /mp3.
  const askSet = new Set();
  if (!wantsLink && !wantsGif && !wantsMp3 && !parseQuality(bare) && coordOf(env) && s.qc) {
    for (const u of urls) if (qcApplies(s.qc, platformOf(u))) askSet.add(u);
  }
  const started = await startJobs(msg, env, urls, wantsLink, s, quality, g, base, openSet, wantsGif, wantsMp3, askSet, cap);

  if (all.length > MAX_LINKS) await reply(env, msg, T.tooMany, { disable_notification: true });

  // Delete the user's link only if at least one job really started (and the setting allows it)
  if (started > 0 && s.d) {
    const del = await tg(env, "deleteMessage", {
      chat_id: msg.chat.id,
      message_id: msg.message_id,
    });
    if (!del.ok) console.log("could not delete user message:", JSON.stringify(del).slice(0, 200));
  }
}

// ============================================================================
//  Endpoints: Telegram webhook, job callbacks (/cb), health (/health), optional cron
// ============================================================================
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });

const later = (ctx, p) => (ctx && ctx.waitUntil ? ctx.waitUntil(p.catch(() => {})) : p);

// Where do the seconds before a download starts go? Reads the step times of the run that just finished from the
// GitHub API (one call per job) and feeds the rolling average that the admin panel shows. Never affects the job.
async function recordTimings(env, co, tm) {
  const data = await ghRunJobs(env, tm.run);
  const job = data && data.jobs && data.jobs[0];
  if (!job || !job.created_at || !job.started_at) return;
  const secs = (a, b) => Math.max(0, (Date.parse(b) - Date.parse(a)) / 1000);
  const sample = [];
  if (tm.t0 && tm.td) sample.push(["Queue wait", Math.max(0, (tm.td - tm.t0) / 1000)]);
  sample.push(["Dispatch to job created", Math.max(0, (Date.parse(job.created_at) - tm.td) / 1000)]);
  sample.push(["Waiting for a runner", secs(job.created_at, job.started_at)]);
  let main = null;
  for (const s of job.steps || []) {
    if (!s.started_at) continue;
    if (s.name === "Download and send") {
      main = s;
      continue;
    }
    if (!s.completed_at || s.conclusion === "skipped" || /^(Post |Complete job|Report unexpected failure)/.test(s.name)) continue;
    sample.push([String(s.name).slice(0, 40), secs(s.started_at, s.completed_at)]);
  }
  if (main) sample.push(["Python start to first heartbeat", Math.max(0, (tm.h1 - Date.parse(main.started_at)) / 1000)]);
  await co.call("timing", { sample, total: Math.max(0, (tm.h1 - tm.t0) / 1000) });
}

// Callbacks from the running download job (authenticated with the per-job token).
async function handleCb(request, env, ctx, base) {
  if (request.method !== "POST") return json({ error: "method" }, 405);
  let b;
  try {
    b = await request.json();
  } catch {
    return json({ error: "bad request" }, 400);
  }
  const co = coordOf(env);
  let lim = LIMIT_DEFAULTS;
  try {
    lim = limitsOf(env, await getGCfg(env));
  } catch {}

  // A warm runner asking for its next job (or saying goodbye). It proves itself with its own runner token.
  if (b.op === "next" || b.op === "bye") {
    const rid = String(b.rid || "");
    if (!/^[A-Za-z0-9_-]{6,24}$/.test(rid) || !(await verifyJobToken(env, "rn:" + rid, String(b.rt || "")))) {
      return json({ error: "forbidden" }, 403);
    }
    if (!co) return json({ exit: true });
    try {
      if (b.op === "bye") {
        const r = await co.call("bye", { rid, base, lim });
        if (r.fx && r.fx.length) later(ctx, runFx(env, co, r.fx, base, 0));
        return json({ ok: true });
      }
      // the coordinator holds this request open for a while when there is no job yet
      const r = await co.call("next", { rid, run: String(b.run || "").replace(/\D/g, "").slice(0, 20), base, lim });
      if (r.job) {
        const j = r.job;
        const payload = { ...j.p, id: j.id, cb: base, jt: await jobToken(env, j.id), at: j.at, pi: j.pi, hi: 5, mc: await uploadConns(env), ...vaultOf(env) };
        return json({ job: await sealJob(env, payload) });
      }
      return json(r.exit ? { exit: true } : { wait: true });
    } catch (e) {
      console.log("runner poll failed:", e && e.message);
      return json({ wait: true });
    }
  }

  const id = String(b.id || "");
  if (!/^[A-Za-z0-9_-]{6,24}$/.test(id) || !(await verifyJobToken(env, id, String(b.jt || "")))) {
    return json({ error: "forbidden" }, 403);
  }
  try {
    if (b.op === "hb") {
      if (!co) return json({ cancel: false });
      const r = await co.call("hb", { id, run: String(b.run || "").replace(/\D/g, "").slice(0, 20), sv: !!b.sv, base, lim });
      if (r.fx && r.fx.length) later(ctx, runFx(env, co, r.fx, base, 0));
      return json({ cancel: !!r.cancel });
    }
    if (b.op === "done") {
      if (!co) return json({});
      const r = await co.call("done", {
        id, ok: !!b.ok, retryable: !!b.retryable, cancelled: !!b.cancelled, reason: String(b.reason || "").slice(0, 40), ids: b.ids, fids: b.fids, opts: b.opts, sv: !!b.sv, retire: !!b.retire, base, lim,
      });
      if (r.fx && r.fx.length) later(ctx, runFx(env, co, r.fx, base, 0));
      if (r.tm) later(ctx, recordTimings(env, co, r.tm));
      return json({ cancelled: !!r.cancelled });
    }
    if (b.op === "ck") {
      if (co) {
        const c = await co.call("chk", { id });
        if (!c.ok) return json({ text: "" }); // cookies only go to a job that is currently running
      }
      return json({ text: renderCookies(await loadCookies(env), String(b.h || "").slice(0, 100)) });
    }
  } catch (e) {
    console.log("callback failed:", b.op, e && e.message);
    return json(b.op === "hb" ? { cancel: false } : {}, 200);
  }
  return json({ error: "unknown op" }, 400);
}

async function handleHealth(request, env, url) {
  const out = { ok: true, v: VERSION, t: Date.now(), queue: !!env.COORD };
  if (env.HEALTH_KEY && url.searchParams.get("key") === env.HEALTH_KEY) {
    const co = coordOf(env);
    if (co) {
      try {
        const st = await co.call("stats", {});
        out.run = st.run;
        out.queued = st.queued;
        out.today = st.st;
        out.waitMs = st.waitMs;
      } catch {
        out.coordinator = "unreachable";
      }
    }
    out.lastCheck = await metaGet(env, "health:last");
  }
  return json(out);
}

export { Coordinator };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/cb") return handleCb(request, env, ctx, url.origin);
    if (url.pathname === "/health") return handleHealth(request, env, url);
    if (request.method === "GET" && url.pathname === "/i/dl.png") {
      return new Response(downloadIcon(96), { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=604800" } });
    }
    if (request.method !== "POST") return new Response("ok");
    if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
      return new Response("forbidden", { status: 403 });
    }
    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("bad request", { status: 400 });
    }
    ctx.waitUntil(handleUpdate(update, env, url.origin).catch((e) => console.log("handler error:", e && e.message)));
    return new Response("ok");
  },

  // Optional cron trigger (for example every 5 minutes): health check + queue maintenance.
  async scheduled(event, env, ctx) {
    const work = async () => {
      try {
        await runHealthCheck(env);
      } catch (e) {
        console.log("health check failed:", e && e.message);
      }
      const co = coordOf(env);
      if (co) {
        try {
          const r = await co.call("sweep", {});
          const st = await co.call("stats", {});
          await runFx(env, co, r.fx || [], st.base, 0);
        } catch (e) {
          console.log("sweep failed:", e && e.message);
        }
      }
    };
    ctx.waitUntil(work());
  },
};
