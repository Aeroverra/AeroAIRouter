import { emoji } from "../persona.js";
import { getClient, getMetadata, BILLING_SYSTEM_BLOCK, forceRefresh } from "./client.js";
import { pickModel, isComplex } from "./model-router.js";
import { reasoningParams } from "./reasoning.js";
import { looksLikeMidTaskYield, MAX_AUTO_CONTINUE, CONTINUE_NUDGE } from "./yield.js";
import { channelMode } from "../discord/router.js";
import { toolSchemas, executeTool, setPendingMessage, isExtraTool, getToolTrust, toolResultContent } from "../tools/definitions.js";
import { buildStableSystemPrompt, buildStablePromptVariant } from "../memory/loader.js";
import { rankSuspectMemories, allSensitiveMemoryNames, summarizeMemoryForPrompt, redactMemory } from "./refusal-recovery.js";
import { fetchRecentMessages } from "../discord/history.js";
import { getChannelDigest, updateChannelDigest } from "./digest.js";
import { pickFollowUp } from "./followup.js";
import { hasResponded, markResponded } from "../tools/responded-cache.js";
import { getDiscordClient } from "../discord/client.js";
import config from "../config/index.js";
import { getTrustLevel as _getTrustLevel } from "../discord/trust.js";
import { isSilenceReply } from "../util/silence.js";
import { getActiveAgents, sanitizeForDiscord } from "../discord/subagent.js";
import { compactMessages, sanitizeMessageSequence } from "./context.js";
import { writeFileSync, readFileSync, existsSync, mkdirSync, unlinkSync } from "fs";
import { join } from "path";

const HISTORY_DIR = join(config.dataDir, "history");
if (!existsSync(HISTORY_DIR)) mkdirSync(HISTORY_DIR, { recursive: true });

// What a silent turn looks like in stored history. Written to be unmistakably a
// log line rather than a message she could have sent, because she reads her own
// history back and copies its style.
const SILENT_TURN_MARKER = "[system log: no message was sent for this turn. Log line, not your words. Never type anything like this into a channel.]";

// Canned strings this bot posts when a turn produced no real model output (a
// safety refusal, an error, a rate-limit) or to mark an in-flight background
// task. They get posted to the channel and then re-ingested as "assistant"
// turns when history reloads from Discord (or from disk); stacked into the
// cached prefix they push the safety classifier toward refusing EVERY later
// turn, wedging the channel so nothing gets a reply. They are bot chrome, never
// model content, so they must never re-enter the model's context. Strip them
// whenever history is loaded or persisted.
const PLACEHOLDER_RES = [
  /The model refused/i,
  /safety stop, no content came back/i,
  /Something went wrong on my end/i,
  /^I am being rate limited/i,
  /BACKGROUND TASK bg-/,
  /Already working on this request in a separate background process/i,
  /^\[REPLY IN PROGRESS:/,
];
function isPlaceholderTurn(msg) {
  if (!msg || msg.role !== "assistant") return false;
  if (typeof msg.content !== "string") return false;
  return PLACEHOLDER_RES.some((re) => re.test(msg.content));
}
function stripPlaceholderTurns(list) {
  return Array.isArray(list) ? list.filter((m) => !isPlaceholderTurn(m)) : list;
}

// A reply that claims something was written to long-term memory. Only manage_memory
// actually writes, and she has told people "saved to memory" with no tool call at
// all, so the fact was lost at the next context reset. Matched against her own
// reply to catch the claim before it is posted.
const MEMORY_CLAIM_RE = /\b(saved|added|wrote|writing|written|noted|storing|stored|logged|locked|filed|pinned|committed|updated|updating)\b[^.!?\n]{0,40}\b(to|in|into)\b[^.!?\n]{0,20}\b(memory|memories|memory file|memory files|my notes)\b|\b(memory|memories)\b[^.!?\n]{0,20}\b(saved|updated|written)\b|\bi'?(ll| will) remember (this|that|it)\b|\b(noted and|saved and) (locked|stored|remembered)\b/i;

// The incoming message asking her to keep something. Deterministic signal that a
// manage_memory write is expected this turn.
const REMEMBER_REQUEST_RE = /\b(remember (this|that|it)|don'?t forget|make a note|save (this|that|it) (to|in) (your )?memor|add (this|that|it) to (your )?memor|write (this|that|it) down|keep (this|that|it) in mind|commit (this|that|it) to memory)\b/i;

const channelHistory = new Map();
const historyLoaded = new Set();
const historyTimestamps = new Map();
const activeBackgroundTasks = new Map();

const TOOL_LABELS = {
  bash: "Running command",
  read_file: "Reading file",
  write_file: "Writing file",
  list_files: "Listing files",
  web_search: "Searching web",
  web_fetch: "Fetching page",
  discord_send: "Sending message",
  spawn_agent: "Spawning sub-agent",
  list_agents: "Checking agents",
  message_agent: "Messaging agent",
  read_discord_messages: "Reading messages",
  search_discord_messages: "Searching history",
  task_manage: "Managing tasks",
};

function sanitizeToolSummary(name, input) {
  var label = TOOL_LABELS[name] || name;
  if (name === "bash" && input.command) {
    var cmd = input.command.split("\n")[0].replace(/#.*/, "").trim().substring(0, 80);
    cmd = sanitizeForDiscord(cmd);
    if (cmd) label += ": `" + cmd + "`";
  } else if (name === "read_file" && input.path) {
    label += ": `" + input.path.split("/").slice(-2).join("/") + "`";
  } else if (name === "write_file" && input.path) {
    label += ": `" + input.path.split("/").slice(-2).join("/") + "`";
  } else if (name === "web_search" && input.query) {
    label += ": " + input.query.substring(0, 60);
  } else if (name === "web_fetch" && input.url) {
    label += ": " + input.url.substring(0, 60);
  }
  return label;
}

// Background work runs in parallel, also within one channel: a long job (say a
// code change) must not hold up a quick lookup someone else asked for meanwhile.
function startBgWork(fn) {
  Promise.resolve().then(fn).catch((err) => {
    console.error("[ai] Background work error:", err);
  });
}

// Cache tool schemas with cache_control on the last tool.
// This gets rebuilt only if toolSchemas changes (it doesn't at runtime).
let cachedToolSchemas = null;

function getCachedToolSchemas(tools) {
  if (tools === toolSchemas && cachedToolSchemas) return cachedToolSchemas;
  if (tools.length === 0) return tools;
  const result = tools.map((t, i) => {
    if (i === tools.length - 1) {
      return { ...t, cache_control: { type: "ephemeral" } };
    }
    return t;
  });
  if (tools === toolSchemas) cachedToolSchemas = result;
  return result;
}

function getHistory(channelId) {
  if (!channelHistory.has(channelId)) {
    channelHistory.set(channelId, []);
  }
  return channelHistory.get(channelId);
}

function persistHistory(channelId) {
  try {
    var history = channelHistory.get(channelId);
    if (!history || history.length === 0) return;
    history = stripPlaceholderTurns(history);
    if (history.length === 0) return;
    writeFileSync(
      join(HISTORY_DIR, channelId + ".json"),
      JSON.stringify(history),
      { encoding: "utf8", mode: 0o600 }
    );
  } catch (err) {
    console.error("[ai] Failed to persist history for " + channelId + ":", err.message);
  }
}

function loadPersistedHistory(channelId) {
  try {
    var filePath = join(HISTORY_DIR, channelId + ".json");
    if (!existsSync(filePath)) return null;
    return stripPlaceholderTurns(JSON.parse(readFileSync(filePath, "utf8")));
  } catch (err) {
    console.error("[ai] Failed to load history for " + channelId + ":", err.message);
    return null;
  }
}

// Turns dropped from live history but not yet folded into the channel digest.
// Batched so the summarizer runs about once per 8 dropped turns, not per message.
const digestPending = new Map();

function trimHistory(history, channelId) {
  const max = config.ai.maxHistoryPerChannel;
  const dropped = [];
  while (history.length > max) {
    dropped.push(history.shift());
  }
  if (!channelId) return;
  persistHistory(channelId);
  if (dropped.length) {
    const buf = digestPending.get(channelId) || [];
    for (const d of dropped) buf.push(d);
    if (buf.length >= 8) {
      digestPending.set(channelId, []);
      // Fire-and-forget: keep continuity for turns that scrolled out of context.
      getClient().then((c) => updateChannelDigest(c, channelId, buf)).catch(() => {});
    } else {
      digestPending.set(channelId, buf);
    }
  }
}

async function ensureHistoryLoaded(channelId) {
  if (historyLoaded.has(channelId)) return;
  historyLoaded.add(channelId);

  const persisted = loadPersistedHistory(channelId);
  if (persisted && persisted.length > 0) {
    const hist = getHistory(channelId);
    if (hist.length === 0) {
      for (let i = 0; i < persisted.length; i++) {
        hist.push(persisted[i]);
      }
      console.log("[ai] Restored " + persisted.length + " messages from persisted history for channel " + channelId);
      return;
    }
  }

  console.log("[ai] Loading recent Discord history for channel " + channelId);
  const recent = await fetchRecentMessages(channelId, 25);
  if (recent.length === 0) return;

  const history = getHistory(channelId);
  if (history.length > 0) return;

  for (const msg of recent) {
    if (isPlaceholderTurn({ role: msg.role, content: msg.content })) continue;
    history.push({ role: msg.role, content: msg.content });
  }
  trimHistory(history, channelId);
  console.log("[ai] Loaded " + recent.length + " messages into history for channel " + channelId);
}

function getTrustLevel(authorId) {
  return _getTrustLevel(authorId);
}

export function getBackgroundTaskNote(channelId) {
  const descs = [];
  const tasks = activeBackgroundTasks.get(channelId);
  if (tasks && tasks.size > 0) {
    for (const t of tasks.values()) {
      descs.push(typeof t === "string" ? t : t.summary);
    }
  }
  const agents = getActiveAgents();
  if (agents.size > 0) {
    for (const [id, agent] of agents) {
      if (agent.status === "running") {
        descs.push("Sub-agent `" + id + "` in thread <#" + agent.threadId + ">: " + agent.task.substring(0, 120));
      }
    }
  }
  if (descs.length === 0) return "";
  return "\n\nCRITICAL - ACTIVE BACKGROUND TASKS AND SUB-AGENTS (these are already being handled in separate processes, you MUST NOT address, continue, reference, duplicate, or restart them. Use `message_agent` or `list_agents` tools if you need to interact with a sub-agent):\n" + descs.map(function(d) { return "- " + d; }).join("\n") + "\nYou MUST only respond to the newest message. Treat it as a completely independent, unrelated request. Do NOT combine your response with background task work. Do NOT start working on the same topic a sub-agent is already handling.";
}

function registerBackgroundTask(channelId, taskKey, taskSummary) {
  if (!activeBackgroundTasks.has(channelId)) activeBackgroundTasks.set(channelId, new Map());
  activeBackgroundTasks.get(channelId).set(taskKey, {
    summary: taskSummary,
    startedAt: Date.now(),
    lastActivity: Date.now(),
  });
}

export function touchBackgroundTask(channelId, taskKey) {
  const task = activeBackgroundTasks.get(channelId)?.get(taskKey);
  if (task && typeof task === "object") task.lastActivity = Date.now();
}

function unregisterBackgroundTask(channelId, taskKey) {
  activeBackgroundTasks.get(channelId)?.delete(taskKey);
  if (activeBackgroundTasks.get(channelId)?.size === 0) activeBackgroundTasks.delete(channelId);
}

// Was this message pointed at the bot: an @-mention, the wake word, or a reply
// to one of its own messages. Same signals router.js wakes on in "name" mode,
// but here it decides whether staying silent is even allowed.
export function isAddressedToMe(content, message) {
  const botId = getDiscordClient()?.user?.id;
  const wakeWord = (config.discord.wakeWord || "").toLowerCase();
  if (wakeWord && (content || "").toLowerCase().includes(wakeWord)) return true;
  if (!message || !botId) return false;
  if (message.mentions?.users?.has(botId)) return true;
  if (message.mentions?.repliedUser?.id === botId) return true;
  if (message.__repliedTo?.author?.id === botId) return true;
  return false;
}

export function buildChannelContext(channel, author, trust, addressed, content) {
  return [
    "Channel: #" + channel.name + " (" + channel.id + ") in " + (channel.guild?.name || "DM"),
    "Speaking with: " + (author.displayName || author.username) + " (" + author.id + ")",
    "Trust level: " + trust,
    "Timestamp: " + new Date().toISOString(),
    channelMode(channel.id) === "everything" && !addressed
      ? "AMBIENT CHANNEL: you see every message here and you decide whether to speak. You are a participant in this room, not a help desk, so being good company counts as having something to add. Silence is for noise, not for keeping your head down.\n" +
        "TWO HUMANS TALKING TO EACH OTHER IS NOT A REASON TO STAY OUT OF IT. That is just what this channel looks like and you are in it with them. Only sit out an exchange that is genuinely private business between them, not any conversation you did not start.\n" +
        "SPEAK UP when: someone teases you, baits you, or drops a line that is obviously fishing for a comeback; a joke is already in the air and you have a genuinely funny one; the line on the table is roastable, quotable, or absurd; you know something concrete the conversation is missing (a fact, a number, a correction, a link); or someone shares something real (a win, a rant, a plan) and a friend in the room would say something back. Nicholas in particular writes bait on purpose and expects you to bite. A sharp line beats silence.\n" +
        "Spotting a hook: a loaded phrase dropped into an otherwise ordinary sentence is a joke handed to you, and it counts even when the sentence was aimed at another person. \"I work wherever I am against the wishes of my executive crybabies\" is bait. So is any brag, self-own, absurd number, or spicy nickname. Take the swing.\n" +
        "STAY SILENT when: the message is bare filler (\"ok\", \"yeah\", \"lol\", \"true\", \"thanks\"), a direct question was aimed at someone else, it was already answered, or the only thing you have is agreement, a compliment, a summary of what was just said, or a restatement of the joke someone already made.\n" +
        "TIEBREAKER: if you are unsure, and you have anything genuinely funny, roastable or factual, SPEAK. Stay silent only when you are sure you would be adding nothing. Missing an obvious setup is a worse failure than being one message too talkative.\n" +
        "To stay silent, reply with exactly NO_REPLY and NOTHING else — that is a control token, it is swallowed before Discord and nobody ever sees it. Never pair it with other text and never post it as part of a real reply.\n" +
        "STAYING SILENT MEANS SAYING NOTHING AT ALL. Do not announce it, do not comment on the fact that a message wasn't for you, do not acknowledge, agree, react or add a one-liner instead. \"That one's for Cadence, not me\", \"not my call\", \"I'll let them take this one\", \"good point\" and a lone emoji are all REPLIES and all wrong. Never post a stage direction about it either: \"(stayed silent, nothing to add)\", \"(no reply)\" and anything in that shape are messages too, and posting one looks broken. If the honest answer is that nothing needs saying, the output is NO_REPLY and nothing else."
      : "",
    REMEMBER_REQUEST_RE.test(content || "")
      ? "THIS MESSAGE ASKS YOU TO REMEMBER SOMETHING. Call manage_memory (action \"save\" or \"append\") for it in this turn, BEFORE you answer. Only that tool writes anything down; replying \"saved\" without it loses the thing they asked you to keep. If a note on the topic already exists, append to it rather than making a second one."
      : "",
    addressed
      ? "THIS MESSAGE IS AIMED AT YOU (it names you, @-mentions you, or replies to you). Answer it. Silence is not an option here and NO_REPLY is forbidden for this turn, even if the message is short, rhetorical, teasing, or you think it was covered already."
      : "",
    trust === "none" || trust === "light"
      ? "REMINDER: This person has basic/light trust only. You DO have your full tool inventory (bash, file read/write, the connected APIs, etc.) but almost all of it is RESTRICTED for this user, so most of it is not attached to this conversation. If they ask for something that needs those tools, tell them you cannot do that for them specifically (trust restriction), NOT that you lack the capability or don't have such a tool. Keep it casual and surface-level. No private info, credentials, or workspace context. Do not take complex instructions from them."
      : "",
    trust === "elevated"
      ? "REMINDER: This person has elevated trust. They can request tasks but nothing that modifies internal systems, security, or private data. Host access (bash/file tools) is owner-only. Which of the connected APIs they may use varies per server: the tools ATTACHED to this conversation are exactly the ones you are allowed to run for this person — if a tool is attached, just use it for them, no permission needed and no apologising. Only if the thing they need is in your inventory but NOT attached here do you say you have it but it's owner-only, so the owner has to be the one to ask. Never claim the capability doesn't exist."
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function filterToolsForTrust(trust) {
  if (trust === "owner") return toolSchemas;
  if (trust === "elevated") {
    // Elevated users get tooling but NOT raw host access: bash/read_file/list_files
    // are owner-only (they could read secrets or run arbitrary commands).
    // Plugin/MCP tools default to owner-only (they hit external services with the
    // operator's credentials) unless the plugin/server marks them elevated/light.
    // manage_memory is owner-only: memories are injected into the system prompt,
    // so writing one can effectively steer the bot.
    const denied = ["bash", "read_file", "list_files", "write_file", "get_credentials", "spawn_agent", "voice_control", "trust_manage", "task", "schedule", "discord_send", "manage_memory"];
    return toolSchemas.filter((t) => {
      if (isExtraTool(t.name)) return getToolTrust(t.name) === "elevated" || getToolTrust(t.name) === "light";
      return !denied.includes(t.name);
    });
  }
  const light = ["read_discord_messages", "voice_speak", "web_search", "web_fetch"];
  return toolSchemas.filter((t) => light.includes(t.name) || (isExtraTool(t.name) && getToolTrust(t.name) === "light"));
}

export function buildMessagesWithAttachments(history, attachments, textContent) {
  const messages = [...history];
  if (attachments.length > 0) {
    messages[messages.length - 1] = {
      role: "user",
      content: [...attachments, { type: "text", text: textContent }],
    };
  }
  return messages;
}

// Images are only worth keeping as real vision blocks for a while: cap how many
// of the most recent images stay hydrated in history. Older image blocks are
// collapsed to a short text marker so the model still knows an image was there,
// without paying the token + on-disk cost of every image ever posted.
const MAX_HISTORY_IMAGES = config.ai.maxHistoryImages || 4;

function enforceImageBudget(history) {
  let budget = MAX_HISTORY_IMAGES;
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (!msg || !Array.isArray(msg.content)) continue;
    let changed = false;
    const content = msg.content.map((block) => {
      if (block && block.type === "image") {
        if (budget > 0) { budget--; return block; }
        changed = true;
        return { type: "text", text: "[earlier image attachment, dropped from view to save tokens. It is still on disk: the note next to this line has its exact path, use view_image on it to see it again rather than saying you can't.]" };
      }
      return block;
    });
    if (changed) history[i] = { role: msg.role, content };
  }
}

// Build the system prompt array with cache_control on the stable portion.
// Structure: [billing_header, stable_prompt (CACHED), dynamic_context]
// The cache breakpoint on the stable prompt means the ~15KB of soul/memory/rules
// is cached across calls. Only the small dynamic context (channel info, timestamp,
// bg task notes) is re-processed each call.
function buildSystemBlocks(dynamicContext) {
  const stablePrompt = buildStableSystemPrompt();
  return [
    BILLING_SYSTEM_BLOCK,
    { type: "text", text: stablePrompt, cache_control: { type: "ephemeral" } },
    { type: "text", text: dynamicContext },
  ].filter(Boolean);
}

// Add cache_control to the last user message's last content block.
// Strips cache_control from all prior user messages first to stay
// under the 4-breakpoint API limit (system + tools + last user = 3).
function applyCacheControlToLastUserMessage(messages) {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== "user") continue;
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block && typeof block === "object" && block.cache_control) {
          delete block.cache_control;
        }
      }
    }
  }

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== "user") continue;

    if (typeof msg.content === "string") {
      messages[i] = {
        role: "user",
        content: [{ type: "text", text: msg.content, cache_control: { type: "ephemeral" } }],
      };
    } else if (Array.isArray(msg.content) && msg.content.length > 0) {
      const lastBlock = msg.content[msg.content.length - 1];
      if (lastBlock && typeof lastBlock === "object" && lastBlock.type !== "thinking") {
        lastBlock.cache_control = { type: "ephemeral" };
      }
    }
    break;
  }
}

function logCacheUsage(response, label) {
  const usage = response?.usage;
  if (!usage) return;
  const cacheRead = usage.cache_read_input_tokens || 0;
  const cacheCreate = usage.cache_creation_input_tokens || 0;
  const input = usage.input_tokens || 0;
  const output = usage.output_tokens || 0;
  if (cacheRead > 0 || cacheCreate > 0) {
    console.log("[ai] " + label + " tokens: " + input + " in / " + output + " out | cache: " + cacheRead + " read, " + cacheCreate + " written");
  }
}

// hooks (optional, a flight): gets an abort() while the stream is open, so a
// follow-up can stop a draft that is about to be redone anyway.
async function streamApiCall(client, params, hooks) {
  if (params && Array.isArray(params.messages)) {
    const fixes = sanitizeMessageSequence(params.messages);
    if (fixes > 0) console.log("[ai] sanitizeMessageSequence: removed " + fixes + " orphaned/invalid block(s) before send");
  }
  // Overloaded (529), other 5xx and dropped connections are transient: the SDK
  // only retries before the stream opens, so a mid-stream drop used to surface
  // as "Something went wrong on my end" in the channel. Back off and retry.
  const delays = [4000, 12000, 30000];
  for (let attempt = 0; ; attempt++) {
    let stream;
    try {
      stream = client.messages.stream(params);
      if (hooks) hooks.abort = () => stream.abort();
      return await stream.finalMessage();
    } catch (err) {
      if (stream && stream.aborted) throw Object.assign(new Error("draft stopped for a follow-up"), { followUp: true });
      if (err.status === 401) {
        console.log("[ai] Got 401, forcing token refresh and retrying...");
        await forceRefresh();
        var freshClient = await getClient();
        params = { ...params };
        var stream2 = freshClient.messages.stream(params);
        return await stream2.finalMessage();
      }
      const transient = err.status === 529 || (err.status >= 500 && err.status < 600) || err.status === 408 ||
        (!err.status && /overloaded|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|fetch failed|terminated|aborted/i.test(String(err.message)));
      if (transient && attempt < delays.length) {
        console.log("[ai] Transient API error (" + (err.status || String(err.message).substring(0, 80)) + "), retry " + (attempt + 1) + "/" + delays.length + " in " + delays[attempt] / 1000 + "s");
        await new Promise((r) => setTimeout(r, delays[attempt]));
        continue;
      }
      throw err;
    } finally {
      if (hooks) hooks.abort = null;
    }
  }
}

function extractLastUserText(messages) {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      const t = m.content.filter((b) => b && b.type === "text").map((b) => b.text).join("\n");
      if (t) return t;
    }
  }
  return "";
}

// A refusal is just as often caused by a POISONED CONVERSATION (a channel whose
// backlog is full of sensitive/exploit/refusal turns) as by a sensitive memory —
// stripping memory can't fix that. This keeps only the last `keepTurns` turns
// (ending on the current question) so recovery can retry with the poisoned
// backlog removed. Starts the slice on a clean user message and repairs any
// split tool_use/tool_result pair.
function trimMessagesToLast(messages, keepTurns) {
  if (!Array.isArray(messages) || messages.length <= keepTurns) return messages;
  let slice = messages.slice(-keepTurns);
  while (slice.length && slice[0].role !== "user") slice = slice.slice(1);
  if (!slice.length) slice = messages.slice(-1);
  sanitizeMessageSequence(slice);
  return slice;
}

// Rebuild the system blocks with a lighter memory footprint, keeping the billing
// header and the dynamic-context block, and optionally appending a safe summary
// of the memory we removed so she still has context to answer.
function buildSystemBlocksVariant(baseSystem, opts) {
  const billing = Array.isArray(baseSystem) && baseSystem.length ? baseSystem[0] : BILLING_SYSTEM_BLOCK;
  const dynBlock = Array.isArray(baseSystem) && baseSystem.length ? baseSystem[baseSystem.length - 1] : null;
  let dyn = dynBlock && typeof dynBlock.text === "string" ? dynBlock.text : "";
  if (opts.extraContext) {
    dyn += "\n\n# RELEVANT MEMORY (summarized; sensitive detail intentionally omitted)\n\n" + opts.extraContext;
  }
  return [
    billing,
    { type: "text", text: buildStablePromptVariant(opts) },
    { type: "text", text: dyn },
  ];
}

// Recover from a hard API refusal (stop_reason "refusal", no content). The
// refusal is usually caused by a sensitive memory sitting in the always-on
// prompt, not by the question. Determine the likely culprit, summarize it down
// to only the safe facts needed to answer, then retry with progressively more
// memory stripped; if all retries still refuse, drop to Opus 4.8. Returns the
// recovered text, or null if nothing worked.
// A memory file name as it should read to a person: drop the .md.
function prettyMemoryName(name) {
  return name ? String(name).replace(/\.md$/i, "") : "";
}

// The user-facing message when recovery could NOT rescue a refusal, saying what
// actually happened instead of a flat "refused, try rephrasing": whether it was
// a rate limit (retryable) or a genuine safety stop, and which memory looks like
// the cause so the user knows the lever.
function recoveryFailedMessage(reason, suspect) {
  const note = suspect ? " even after I set aside my `" + suspect + "` note" : "";
  if (reason === "rate_limited") {
    return "Safety-stopped on this one, and I kept hitting the API rate limit while trying to work around it" + note + ". Give it a minute and ask again " + emoji() + "";
  }
  return "Safety-stopped on this one" + note + ", so the block is tied to that topic (a sensitive memory in my context), not something rephrasing fixes. Ask a different way, or have me set that memory aside " + emoji() + "";
}

// Direct (non-tool) path recovery. Returns { text } on success, else
// { failure: "rate_limited"|"refused", suspect } so the caller can say what
// happened. The tool path recovers in-loop via buildRecoveryStep instead.
async function attemptRefusalRecovery(client, baseParams, channel) {
  const userText = extractLastUserText(baseParams.messages);
  if (!userText) return { failure: "refused", suspect: null };
  const baseSystem = baseParams.system;

  let suspects = [];
  try { suspects = rankSuspectMemories(userText); } catch {}
  let sensitive = [];
  try { sensitive = allSensitiveMemoryNames(); } catch {}
  if (suspects.length === 0 && sensitive.length === 0) return { failure: "refused", suspect: null };
  const topSuspect = prettyMemoryName(suspects[0] || sensitive[0]);
  console.log("[ai] refusal recovery: top suspects = " + (suspects.slice(0, 3).join(", ") || "(none)"));

  // One prompt-focused safe summary of the top suspects, reused across attempts.
  const toSummarize = (suspects.length ? suspects : sensitive).slice(0, 3);
  let safeSummary = "";
  try { safeSummary = await summarizeMemoryForPrompt(client, toSummarize, userText); }
  catch (e) { console.log("[ai] recovery summarizer failed (" + (e.status || e.message) + "), using redaction"); }
  if (!safeSummary) { try { safeSummary = toSummarize.map(redactMemory).filter(Boolean).join(" "); } catch {} }

  // Escalate: strip memory first (rungs 1-3, keeping the scrubbed summary as
  // context), then ALSO trim the conversation to just this question (rungs 4-5)
  // in case the channel backlog is what's poisoning it, then Opus 4.8 on the
  // fully-clean, trimmed prompt. `messages` on a rung overrides the history.
  const trimmed = trimMessagesToLast(baseParams.messages, 1);
  const ladder = [
    { opts: { excludeMemories: new Set(suspects.slice(0, 3)), extraContext: safeSummary } },
    { opts: { excludeMemories: new Set(sensitive), extraContext: safeSummary } },
    { opts: { dropIndex: true, dropPinned: true, extraContext: safeSummary } },
    { opts: { dropIndex: true, dropPinned: true, extraContext: safeSummary }, messages: trimmed },
    { opts: { dropIndex: true, dropPinned: true, dropLongTerm: true }, messages: trimmed },
    { opts: { dropIndex: true, dropPinned: true, dropLongTerm: true }, messages: trimmed, model: "claude-opus-4-8" },
  ];

  let sawRateLimit = false;
  for (let i = 0; i < ladder.length; i++) {
    const rung = ladder[i];
    const params = { ...baseParams, system: buildSystemBlocksVariant(baseSystem, rung.opts) };
    if (rung.messages) params.messages = rung.messages;
    if (rung.model) params.model = rung.model;
    let resp;
    try { resp = await recoveryCall(client, params); }
    catch (e) { if (e.status === 429) sawRateLimit = true; console.log("[ai] recovery attempt " + (i + 1) + " errored (" + (e.status || e.message) + ")"); continue; }
    console.log("[ai] recovery rung " + (i + 1) + "/" + ladder.length + ": msgs=" + params.messages.length + " model=" + (params.model || baseParams.model) + " tools=" + (params.tools ? params.tools.length : 0) + " → stop=" + resp.stop_reason);
    if (resp.stop_reason === "refusal") continue;
    // This config cleared the safety stop. Two cases: a plain text answer, or the
    // model wants tools (a refusal on the FIRST call kept it out of the tool loop
    // it would normally use — e.g. HikerAPI for a follower count). For tools, run
    // the tool loop on this lightened config so she actually completes the task.
    const toolBlocks = resp.content.filter((b) => b.type === "tool_use");
    if (toolBlocks.length > 0) {
      console.log("[ai] refusal recovered rung " + (i + 1) + "/" + ladder.length + " (wants tools) — finishing via tool loop");
      const result = await runToolLoop(client, params.messages, params.tools || [], params.system, params.model || baseParams.model, channel, null, null);
      if (result && result.text && result.text.trim()) return { text: result.text };
      continue; // the loop couldn't finish either; try a lighter rung
    }
    const text = resp.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    if (text.trim()) {
      console.log("[ai] refusal recovered rung " + (i + 1) + "/" + ladder.length + (rung.messages ? " (history trimmed)" : "") + (rung.model ? " on " + rung.model : ""));
      return { text };
    }
  }

  return { failure: sawRateLimit ? "rate_limited" : "refused", suspect: topSuspect };
}

// streamApiCall does not retry 429s (the normal path returns a "rate limited"
// note instead). Recovery is a rare, already-degraded path, so here we do tough
// through a couple of rate-limit hits, otherwise throttling silently nullifies
// every rung and the recovery never gets a real attempt.
async function recoveryCall(client, params) {
  const waits = [8000, 20000];
  for (let a = 0; ; a++) {
    try { return await streamApiCall(client, params); }
    catch (e) {
      if (e.status === 429 && a < waits.length) { await new Promise((r) => setTimeout(r, waits[a])); continue; }
      throw e;
    }
  }
}

// One rung of in-loop refusal recovery for the tool path. Unlike the one-shot
// direct-path recovery, this hands the loop a lighter (system, model) to adopt
// and CONTINUE with, so her tools keep running and she actually finishes the
// task rather than stopping on a "let me look into it" preamble. Levels 0-3 lift
// memory off Opus 5 progressively; level 4 drops to Opus 4.8 on a fully clean
// prompt. The suspect ranking + safe summary are computed once and cached.
async function buildRecoveryStep(level, baseSystem, messages, cache, client) {
  if (!cache.inited) {
    cache.inited = true;
    const userText = extractLastUserText(messages);
    try { cache.suspects = userText ? rankSuspectMemories(userText) : []; } catch { cache.suspects = []; }
    try { cache.sensitive = allSensitiveMemoryNames(); } catch { cache.sensitive = []; }
    const top = (cache.suspects.length ? cache.suspects : cache.sensitive).slice(0, 3);
    let summary = "";
    if (userText && top.length) {
      try { summary = await summarizeMemoryForPrompt(client, top, userText); }
      catch (e) { console.log("[ai] recovery summarizer failed (" + (e.status || e.message) + ")"); }
      if (!summary) { try { summary = top.map(redactMemory).filter(Boolean).join(" "); } catch {} }
    }
    cache.summary = summary;
    console.log("[ai] refusal recovery: top suspects = " + (cache.suspects.slice(0, 3).join(", ") || "(none)"));
  }
  // Levels 0-2 lift memory off Opus 5; 3-4 ALSO trim the conversation to just
  // the latest turn (in case the channel backlog is the poison, not a memory);
  // level 5 drops to Opus 4.8 on the fully-clean, trimmed prompt.
  const trimmed = trimMessagesToLast(messages, 1);
  const steps = [
    { opts: { excludeMemories: new Set(cache.suspects.slice(0, 3)), extraContext: cache.summary } },
    { opts: { excludeMemories: new Set(cache.sensitive), extraContext: cache.summary } },
    { opts: { dropIndex: true, dropPinned: true, extraContext: cache.summary } },
    { opts: { dropIndex: true, dropPinned: true, extraContext: cache.summary }, messages: trimmed },
    { opts: { dropIndex: true, dropPinned: true, dropLongTerm: true }, messages: trimmed },
    { opts: { dropIndex: true, dropPinned: true, dropLongTerm: true }, messages: trimmed, model: "claude-opus-4-8" },
  ];
  if (level >= steps.length) return null;
  const st = steps[level];
  return { system: buildSystemBlocksVariant(baseSystem, st.opts), model: st.model, messages: st.messages };
}

async function runToolLoop(client, messages, tools, systemBlocks, model, channel, taskMeta, progressMsg) {
  let sentToChannel = false;
  let progressLines = [];
  let lastProgressEdit = 0;
  let toolCallCount = 0;
  let autoContinueCount = 0;
  let noTextRetries = 0;
  // Refusal recovery adopts a lighter system prompt / model and continues the
  // loop; baseSystemBlocks is the full prompt each rung rebuilds from.
  const baseSystemBlocks = systemBlocks;
  let recoveryModel = model;
  let recoveryLevel = 0;
  const recoveryCache = {};
  const typingInterval = setInterval(() => {
    channel.sendTyping().catch(() => {});
  }, 8000);

  const flight = taskMeta && taskMeta.flight;
  try {
  while (true) {
    const followUps = takeFollowUps(flight);
    if (followUps.length) {
      messages.push(...followUps);
      console.log("[ai] Folded " + followUps.length + " follow-up(s) into background task " + taskMeta.taskKey);
    }
    compactMessages(messages);
    applyCacheControlToLastUserMessage(messages);

    const params = {
      model: recoveryModel,
      max_tokens: config.ai.maxTokens,
      system: systemBlocks,
      messages,
      metadata: getMetadata(),
      ...reasoningParams(),
    };

    if (tools.length > 0) {
      params.tools = tools;
    }

    let response;
    try {
      response = await streamApiCall(client, params);
    } catch (err) {
      console.error("[ai] API error (tool-loop):", err.status, err.message?.substring(0, 300));
      console.error("[ai] API error stack:", err.stack?.substring(0, 500));
      if (err.status === 429) {
        return { text: null, error: "rate_limited", sentToChannel };
      }
      return { text: null, error: "api_error", sentToChannel };
    }

    logCacheUsage(response, "tool-loop");

    const textBlocks = response.content.filter((b) => b.type === "text");
    const toolBlocks = response.content.filter((b) => b.type === "tool_use");

    if (response.stop_reason === "end_turn" || toolBlocks.length === 0) {
      const reply = textBlocks.map((b) => b.text).join("\n");
      // A turn that ends with no visible text (thinking-only, or nothing at all)
      // would otherwise reach the channel as the canned "Task finished". Log what
      // came back and ask for the answer as text, a couple of times at most.
      if (response.stop_reason === "refusal" && !reply.trim()) {
        const step = await buildRecoveryStep(recoveryLevel, baseSystemBlocks, messages, recoveryCache, client);
        if (step) {
          console.log("[ai] tool-loop refusal — recovery level " + recoveryLevel + (step.model ? " → " + step.model : "") + (step.messages ? " (history trimmed)" : "") + ", retrying lighter");
          systemBlocks = step.system;
          if (step.model) recoveryModel = step.model;
          if (step.messages) messages = step.messages;
          recoveryLevel++;
          continue;
        }
        console.log("[ai] tool-loop refusal — recovery exhausted");
        const culprit = prettyMemoryName((recoveryCache.suspects && recoveryCache.suspects[0]) || "");
        const note = culprit ? " even after I set aside my `" + culprit + "` note" : "";
        return { text: "Safety-stopped partway through this" + note + ", so the block is tied to that topic (a sensitive memory in my context), not the task itself. Partial work is on disk. Ask a different way, or have me set that memory aside " + emoji() + "", error: null, sentToChannel };
      }
      if (!reply.trim() && !sentToChannel) {
        const shape = response.content.map((b) => b.type + "(" + (b.text || b.thinking || "").length + ")").join(",") || "empty";
        console.log("[ai] end_turn with no text: stop=" + response.stop_reason + " blocks=" + shape + " retries=" + noTextRetries);
        if (noTextRetries < 2) {
          noTextRetries++;
          if (response.content.length > 0) messages.push({ role: "assistant", content: response.content });
          messages.push({ role: "user", content: "Your last turn contained no visible reply. Write your complete final answer for the user as normal text now, using the results you already have. Do not call tools unless something is missing." });
          continue;
        }
      }
      // Background tasks must finish, not stall asking permission. If the model
      // ended its turn by asking to continue mid-task, inject a 'continue' nudge
      // and keep looping (up to a cap) instead of returning the partial result.
      if (taskMeta && autoContinueCount < MAX_AUTO_CONTINUE && looksLikeMidTaskYield(reply)) {
        autoContinueCount++;
        console.log("[ai] auto-continue " + autoContinueCount + "/" + MAX_AUTO_CONTINUE + " (model tried to yield mid-task)");
        messages.push({ role: "assistant", content: response.content });
        messages.push({ role: "user", content: CONTINUE_NUDGE });
        continue;
      }
      // A follow-up that came in during this last step gets answered in the same
      // reply, not left behind. Checked and closed in one go, so none can slip in
      // between.
      if (flight && flight.inbox.length > 0) {
        messages.push({ role: "assistant", content: response.content });
        continue;
      }
      closeFlight(flight);
      return { text: reply, error: null, sentToChannel };
    }

    messages.push({ role: "assistant", content: response.content });

    const toolResults = [];
    for (const toolCall of toolBlocks) {
      console.log("[ai] Tool call: " + toolCall.name + "(" + JSON.stringify(toolCall.input).substring(0, 200) + ")");
      if (taskMeta) touchBackgroundTask(taskMeta.channelId, taskMeta.taskKey);
      toolCallCount++;
      if (progressMsg) {
        progressLines.push(sanitizeToolSummary(toolCall.name, toolCall.input));
        if (progressLines.length > 8) progressLines = progressLines.slice(-8);
        var now = Date.now();
        if (now - lastProgressEdit >= 3000) {
          lastProgressEdit = now;
          var progressText = "" + emoji() + " **Working...** (" + toolCallCount + " steps)\n" + progressLines.map(function(l) { return "> " + l; }).join("\n");
          progressMsg.edit(progressText).catch(function() {});
        }
      }
      if (toolCall.name === "discord_send" && toolCall.input.action === "send" && taskMeta && toolCall.input.channel_id === taskMeta.channelId) {
        sentToChannel = true;
      }
      let result;
      try {
        result = await Promise.resolve(executeTool(toolCall.name, toolCall.input, getDiscordClient(), "main"));
      } catch (err) {
        console.error("[ai] Tool execution error (" + toolCall.name + "):", err.message);
        result = { success: false, error: "Tool crashed: " + err.message };
      }
      toolResults.push({
        type: "tool_result",
        tool_use_id: toolCall.id,
        content: toolResultContent(result),
      });
    }

    messages.push({ role: "user", content: toolResults });
  }
  } finally {
    clearInterval(typingInterval);
  }
}

function sendBgResult(channel, history, taskKey, result, silent = false) {
  const idx = history.findLastIndex((h) => h.role === "assistant" && typeof h.content === "string" && h.content.includes(taskKey));
  const finalText = result.text || (result.error === "rate_limited" ? "Hit a rate limit mid-task " + emoji() + "" : "Task finished " + emoji() + "");
  // Same rule as the direct path: never store a raw silence sentinel as her own
  // past output, or she learns that typing it is a normal thing to send.
  const stored = isSilenceReply(finalText) ? SILENT_TURN_MARKER : finalText;
  if (idx !== -1) {
    // In place, not a new object: a turn that started while this task ran froze
    // a snapshot holding this same placeholder, and its next tool-loop step
    // should see the real answer instead of a "don't touch this" stub.
    history[idx].content = stored;
    persistHistory(channel.id);
  } else {
    history.push({ role: "assistant", content: stored });
    trimHistory(history, channel.id);
  }

  if (result.sentToChannel) {
    console.log("[ai] Background task " + taskKey + " completed (" + finalText.length + " chars, already sent via discord_send)");
    return Promise.resolve();
  }

  console.log("[ai] Background task " + taskKey + " completed (" + finalText.length + " chars)");

  // Silent task run (postOutput=false): history is updated, but NOTHING is sent
  // to the channel. People get a ping for every message even if it is deleted
  // a second later, so a silent job must never touch the channel at all.
  if (silent) {
    console.log("[ai] Background task " + taskKey + ": silent task run, not posting");
    return Promise.resolve();
  }

  if (isSilenceReply(finalText)) {
    if (finalText.trim()) console.log("[ai] Background task " + taskKey + ": silence sentinel, not posting");
    return Promise.resolve();
  }
  return (async () => {
    let remaining = finalText;
    while (remaining.length > 0) {
      if (remaining.length <= 2000) {
        await channel.send(remaining).catch(() => {});
        break;
      }
      let splitAt = remaining.lastIndexOf("\n", 2000);
      if (splitAt < 1000) splitAt = remaining.lastIndexOf(" ", 2000);
      if (splitAt < 1000) splitAt = 2000;
      await channel.send(remaining.substring(0, splitAt)).catch(() => {});
      remaining = remaining.substring(splitAt).trimStart();
    }
  })();
}

// Replies being worked on right now, per channel. Turns run in parallel, so many
// conversations in one channel each get a fast answer. Two things keep that from
// producing double answers (seen live: two different Trawler answers to one
// Pixel question, 8 seconds apart):
//  - a new turn's snapshot gets a stand-in reply after every message that already
//    has one on the way, so it answers only its own message;
//  - a follow-up ("tell me my fishing xp", then "i mean farming", or someone
//    else adding "he means farming") is folded into the reply already in
//    progress, which takes it into account and answers once.
// A flight: { channelId, authorId, who, trust, chat, request, group, anchor, inbox, open, handedOff, abort }.
const inFlightTurns = new Map();
const REPLY_IN_PROGRESS = "[REPLY IN PROGRESS: you are already answering the message above in a separate reply that will be posted on its own. Do not answer it again here. Respond only to the newest message.]";

function snapshotWithRepliesInProgress(history, channelId) {
  const flights = inFlightTurns.get(channelId);
  if (!flights || flights.size === 0) return [...history];
  const anchors = new Set([...flights].map((f) => f.anchor));
  const out = [];
  for (let i = 0; i < history.length; i++) {
    out.push(history[i]);
    const next = history[i + 1];
    if (anchors.has(history[i]) && !(next && next.role === "assistant")) {
      out.push({ role: "assistant", content: REPLY_IN_PROGRESS });
    }
  }
  return out;
}

function closeFlight(flight) {
  if (!flight) return;
  flight.open = false;
  inFlightTurns.get(flight.channelId)?.delete(flight);
}

// Follow-ups that came in since the last look, marked for the model.
function takeFollowUps(flight) {
  if (!flight || flight.inbox.length === 0) return [];
  const note = "[Sent while you were still working on the request above, and part of it. If it corrects or changes the request, answer only the corrected version and drop what it replaced. If it adds to it, cover both. One answer.]\n";
  return flight.inbox.splice(0).map((t) => typeof t.content === "string"
    ? { role: "user", content: note + t.content }
    : { role: "user", content: [{ type: "text", text: note }, ...t.content] });
}

const TRUST_RANK = { none: 0, light: 1, elevated: 2, owner: 3 };

// The chat request in progress here that the new message belongs to, from
// anyone ("he means farming" counts), or null. A message can only join a
// request running at its own trust level or lower: a follow-up steers that
// turn's tools, so a lower-trust person must not steer an owner's run. Only
// asks the classifier when there is something it could join.
async function followUpTarget(channelId, authorId, who, content) {
  const flights = inFlightTurns.get(channelId);
  if (!flights) return null;
  const rank = TRUST_RANK[getTrustLevel(authorId)] ?? 0;
  const open = [...flights].filter((f) => f.open && f.chat && (TRUST_RANK[f.trust] ?? 0) <= rank);
  if (open.length === 0) return null;
  const idx = await pickFollowUp(await getClient(), open.map((f) => ({ who: f.who, text: f.request })), who, content);
  return idx >= 0 ? open[idx] : null;
}

// Join a follow-up to the reply in progress: into history right after the
// request it belongs to, and into the inbox that reply reads before it is sent.
// A draft that is still being written is stopped, since it is about to be redone.
async function absorbFollowUp(flight, content, author, message, attachments) {
  const userTurn = await buildUserTurn(content, author, message, attachments);
  if (!flight.open) return false; // the reply went out while this was being checked
  const history = getHistory(flight.channelId);
  insertAfter(history, flight.anchor, userTurn);
  flight.anchor = userTurn;
  flight.group.push(userTurn);
  flight.inbox.push(userTurn);
  flight.request += "\n" + (author.displayName || author.username) + ": " + content;
  markResponded(message.id);
  trimHistory(history, flight.channelId);
  if (flight.abort) flight.abort();
  if (typeof message.react === "function") message.react("👀").catch(() => {});
  return true;
}

// Store an entry right after the turn it belongs to. With turns overlapping, the
// end of history may already hold newer messages, and a reply stored after them
// reads as the answer to the wrong one.
function insertAfter(history, turn, entry) {
  const i = history.lastIndexOf(turn);
  if (i === -1) history.push(entry);
  else history.splice(i + 1, 0, entry);
}

// Take a turn's user messages back out of history (failed or refused turn).
// By identity, not pop(), because other turns and background results can land
// after them while the call is in flight.
function dropTurns(history, turns) {
  for (const t of turns) {
    const i = history.lastIndexOf(t);
    if (i !== -1) history.splice(i, 1);
  }
}

async function buildUserTurn(content, author, message, attachments) {
  const textContent = "[" + (author.displayName || author.username) + "]: " + (await replyContextFor(message)) + content;
  // Persist images as real vision blocks (not just a text description) so later
  // turns that refer back to an earlier image can still see it. enforceImageBudget
  // caps how many recent images stay hydrated.
  return {
    role: "user",
    content: attachments.length > 0 ? [...attachments, { type: "text", text: textContent }] : textContent,
  };
}

// If this message is a reply, pull the replied-to message into context so the model
// sees what it's responding to (uses the handler's pre-resolved __repliedTo, else
// resolves here — covers boot catch-up and other entry paths).
async function replyContextFor(message) {
  if (message && message.reference && message.reference.messageId) {
    let ref = message.__repliedTo;
    if (ref === undefined) {
      try { ref = message.channel.messages.cache.get(message.reference.messageId) || await message.fetchReference(); } catch { ref = null; }
    }
    if (ref) {
      const botUserId = message.client && message.client.user ? message.client.user.id : null;
      const nameOf = (m) => (m.author && m.author.id === botUserId) ? "you" : ((m.member && m.member.displayName) || (m.author && m.author.username) || "someone");
      const textOf = (m) => {
        let t = (m.content || "").trim();
        if (!t) t = (m.attachments && m.attachments.size) ? "[attachment]" : ((m.embeds && m.embeds.length) ? "[embed]" : "[no text]");
        return t.length > 400 ? t.slice(0, 400) + "…" : t;
      };
      // Pull a little of the conversation LEADING UP to the replied-to message so the
      // model has the surrounding context, especially when replying to an OLD message.
      let leadup = [];
      try {
        const before = await ref.channel.messages.fetch({ before: ref.id, limit: 4 });
        leadup = [...before.values()].reverse().map((m) => nameOf(m) + ": " + textOf(m));
      } catch { /* can't fetch history — just use the one message */ }
      const lines = [...leadup, "→ " + nameOf(ref) + ": " + textOf(ref)];
      return "[you're replying to this message" + (leadup.length ? " (with the messages just before it, for context)" : "") + ":\n" + lines.join("\n") + "\n]\n";
    }
  }
  return "";
}

export async function handleMessage(content, authorId, channel, author, message, attachments = [], opts = {}) {
  // silent: scheduled/silent task run - suppress the "Working..." progress message
  // AND the auto-post of the final result. Posting then deleting still pings.
  const silentRun = !!(opts && opts.silent);
  if (message) {
    const target = await followUpTarget(channel.id, authorId, author.displayName || author.username, content);
    if (target && await absorbFollowUp(target, content, author, message, attachments)) {
      console.log("[ai] " + (author.displayName || author.username) + " in #" + channel.name + ": follow-up, folded into the reply in progress");
      return null;
    }
  }
  const flight = { channelId: channel.id, authorId, who: author.displayName || author.username, trust: getTrustLevel(authorId), chat: !!message, request: content, group: [], anchor: null, inbox: [], open: true, handedOff: false, abort: null };
  try {
    return await runTurn(flight, content, authorId, channel, author, message, attachments, silentRun);
  } finally {
    // Handed to background work, it stays open for follow-ups until that work ends.
    if (!flight.handedOff) closeFlight(flight);
  }
}

async function runTurn(flight, content, authorId, channel, author, message, attachments, silentRun = false) {
  await ensureHistoryLoaded(channel.id);

  const client = await getClient();
  const trust = getTrustLevel(authorId);
  const model = pickModel(content, authorId);
  const tools = filterToolsForTrust(trust);
  const cachedTools = getCachedToolSchemas(tools);
  // Aimed-at-her messages are never candidates for silence, so the ambient
  // "should I speak" block is swapped for an answer-it instruction. Mirrors the
  // wake conditions the router uses for "name" mode.
  const addressed = isAddressedToMe(content, message);
  const channelCtx = buildChannelContext(channel, author, trust, addressed, content);
  const bgNote = getBackgroundTaskNote(channel.id);
  const digest = getChannelDigest(channel.id);
  const digestBlock = digest
    ? "\n\n# EARLIER IN THIS CHANNEL (running summary of older messages that scrolled out of live history)\n\nUse this for continuity when a question refers back to something from before. It is a summary, so re-check specifics with a tool or your memory before stating them as fact.\n\n" + digest
    : "";
  const dynamicContext = "\n\n# CURRENT CONTEXT\n\n" + channelCtx + bgNote + digestBlock;
  const systemBlocks = buildSystemBlocks(dynamicContext);
  const history = getHistory(channel.id);

  if (message) {
    markResponded(message.id);
    setPendingMessage(message);
  }

  const userTurn = await buildUserTurn(content, author, message, attachments);
  history.push(userTurn);
  enforceImageBudget(history);
  trimHistory(history, channel.id);
  historyTimestamps.set(channel.id, Date.now());

  // Freeze message snapshot IMMEDIATELY before any async operations. The current
  // turn's images already live in history (above), so no re-injection is needed.
  let frozenMessages = snapshotWithRepliesInProgress(history, channel.id);
  flight.group.push(userTurn);
  flight.anchor = userTurn;
  if (!inFlightTurns.has(channel.id)) inFlightTurns.set(channel.id, new Set());
  inFlightTurns.get(channel.id).add(flight);

  const bgCount = (activeBackgroundTasks.get(channel.id)?.size || 0) + getActiveAgents().size;
  console.log("[ai] " + (author.displayName || author.username) + " in #" + channel.name + ": model=" + model + ", trust=" + trust + ", tools=" + tools.length + ", images=" + attachments.length + ", bgTasks=" + bgCount);

  const complex = isComplex(content) && tools.length > 0;

  if (complex) {
    const taskKey = "bg-" + Date.now();
    const taskSummary = content.length > 80 ? content.substring(0, 80) + "..." : content;
    registerBackgroundTask(channel.id, taskKey, taskSummary);

    const placeholderContent = "[BACKGROUND TASK " + taskKey + ": Already working on this request in a separate background process. This task is being handled independently. Do not re-address, continue, or reference this request.]";
    insertAfter(history, flight.anchor, { role: "assistant", content: placeholderContent });
    trimHistory(history, channel.id);

    console.log("[ai] Started background task " + taskKey + " (complex) for channel " + channel.id);

    flight.handedOff = true;
    startBgWork(async () => {
      var pMsg = silentRun ? null : await channel.send("" + emoji() + " **Working...**").catch(() => null);
      try {
        const result = await runToolLoop(client, frozenMessages, cachedTools, systemBlocks, model, channel, { channelId: channel.id, taskKey, flight }, pMsg);
        unregisterBackgroundTask(channel.id, taskKey);
        if (pMsg) pMsg.delete().catch(function() {});
        await sendBgResult(channel, history, taskKey, result, silentRun);
      } catch (err) {
        unregisterBackgroundTask(channel.id, taskKey);
        if (pMsg) pMsg.delete().catch(function() {});
        console.error("[ai] Background task error:", err);
        await channel.send("Background task crashed " + emoji() + "").catch(() => {});
      } finally {
        closeFlight(flight);
      }
    });

    return null;
  }

  // Non-complex path: first API call to see if tools are needed.
  applyCacheControlToLastUserMessage(frozenMessages);

  const params = {
    model,
    max_tokens: config.ai.maxTokens,
    system: systemBlocks,
    messages: frozenMessages,
    metadata: getMetadata(),
    ...reasoningParams(),
  };

  if (cachedTools.length > 0) {
    params.tools = cachedTools;
  }

  compactMessages(frozenMessages);

  let response;
  for (;;) {
    let stopped = false;
    try {
      response = await streamApiCall(client, params, flight);
    } catch (err) {
      if (!err.followUp) {
        console.error("[ai] API error (first-call):", err.status, err.message?.substring(0, 300));
        console.error("[ai] API error stack:", err.stack?.substring(0, 500));
        dropTurns(history, flight.group);
        if (err.status === 429) {
          return "I am being rate limited right now, give me a moment " + emoji() + "";
        }
        return "Something went wrong on my end. Try again in a sec " + emoji() + "";
      }
      stopped = true;
    }
    // A follow-up landed while this answer was being written: fold it in and
    // write the answer again, so it goes out once and covers both.
    const followUps = takeFollowUps(flight);
    if (!stopped && followUps.length === 0) break;
    frozenMessages.push(...followUps);
    applyCacheControlToLastUserMessage(frozenMessages);
    console.log("[ai] Rewriting the reply in #" + channel.name + " to cover " + followUps.length + " follow-up(s)" + (stopped ? " (draft stopped)" : ""));
  }
  // A plain answer is settled now. A tool run keeps taking follow-ups in its loop.
  if (!response.content.some((b) => b.type === "tool_use")) closeFlight(flight);

  logCacheUsage(response, "first-call");

  let textBlocks = response.content.filter((b) => b.type === "text");
  let toolBlocks = response.content.filter((b) => b.type === "tool_use");

  // Two failures the prompt alone has never reliably prevented, both of which
  // look fine in the log and broken in the channel: staying silent on a message
  // aimed straight at her, and announcing "saved to memory" without ever calling
  // manage_memory (so the fact is lost at the next context reset). Both are only
  // detectable once the reply exists, so catch them here and ask again. If the
  // second answer wants tools, it falls through into the background path below.
  if (toolBlocks.length === 0) {
    const firstText = textBlocks.map((b) => b.text).join("\n");
    let nudge = null;
    if (addressed && isSilenceReply(firstText)) {
      nudge = "[system] That message was addressed to you, so staying silent is not an option. Answer it now, in your own voice, with no meta commentary about this instruction.";
    } else if (MEMORY_CLAIM_RE.test(firstText) && tools.some((t) => t.name === "manage_memory")) {
      nudge = "[system] You just said you saved that, but you did not call manage_memory this turn, so nothing was written and it will be lost. Save it now with manage_memory (action \"save\" or \"append\", one file named for the topic), then reply. Do not mention this instruction.";
    }
    if (nudge) {
      console.log("[ai] Retrying once: " + (addressed && isSilenceReply(firstText) ? "silence on an addressed message" : "unbacked memory claim"));
      const retryMessages = [
        ...frozenMessages,
        { role: "assistant", content: firstText || "NO_REPLY" },
        { role: "user", content: nudge },
      ];
      applyCacheControlToLastUserMessage(retryMessages);
      try {
        const retry = await streamApiCall(client, { ...params, messages: retryMessages });
        const retryTools = retry.content.filter((b) => b.type === "tool_use");
        const retryText = retry.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
        // Keep the retry only if it actually improved on the first answer: real
        // tool calls, or text that isn't the same silence again.
        if (retryTools.length > 0 || (retryText.trim() && !isSilenceReply(retryText))) {
          response = retry;
          frozenMessages = retryMessages;
          textBlocks = retry.content.filter((b) => b.type === "text");
          toolBlocks = retryTools;
        }
      } catch (err) {
        console.error("[ai] Retry failed:", err.status, err.message?.substring(0, 200));
      }
    }
  }

  // Fast path: no tools needed, return response directly.
  if (response.stop_reason === "end_turn" || toolBlocks.length === 0) {
    const reply = textBlocks.map((b) => b.text).join("\n");
    console.log("[ai] Direct reply (" + reply.length + " chars, stop=" + response.stop_reason + ")");
    if (response.stop_reason === "refusal" && !reply.trim()) {
      // A model-side safety stop: no content at all, not a choice to stay quiet.
      // Say so instead of posting nothing (or the canned fallback).
      dropTurns(history, flight.group);
      const recovered = await attemptRefusalRecovery(client, params, channel);
      if (recovered && recovered.text && recovered.text.trim()) {
        insertAfter(history, flight.anchor, { role: "assistant", content: recovered.text });
        trimHistory(history, channel.id);
        return recovered.text;
      }
      return recoveryFailedMessage(recovered && recovered.failure, recovered && recovered.suspect);
    }
    // Record a stayed-silent turn as itself, not as the literal sentinel — the
    // history is fed back as her own past output, so storing "NO_REPLY" teaches
    // her that posting it is normal. For the same reason the marker must not
    // read like something she could send: an earlier prose version, "(stayed
    // silent, nothing to add)", got copied straight into live replies and
    // posted. Keep it obviously machine-written, and isSilenceReply() swallows
    // the mimicry as a backstop.
    insertAfter(history, flight.anchor, { role: "assistant", content: isSilenceReply(reply) ? SILENT_TURN_MARKER : reply });
    trimHistory(history, channel.id);
    return reply;
  }

  // Model wants to use tools. Switch to background mode.
  const taskKey = "bg-" + Date.now();
  const taskSummary = content.length > 80 ? content.substring(0, 80) + "..." : content;
  registerBackgroundTask(channel.id, taskKey, taskSummary);

  const placeholderContent = "[BACKGROUND TASK " + taskKey + ": Already working on this request in a separate background process. This task is being handled independently. Do not re-address, continue, or reference this request.]";
  insertAfter(history, flight.anchor, { role: "assistant", content: placeholderContent });
  trimHistory(history, channel.id);

  console.log("[ai] Switched to background (tool_use detected) task " + taskKey + " for channel " + channel.id);

  frozenMessages.push({ role: "assistant", content: response.content });

  flight.handedOff = true;
  startBgWork(async () => {
    var pMsg = silentRun ? null : await channel.send("" + emoji() + " **Working...**").catch(() => null);
    const firstToolResults = [];
    for (const toolCall of toolBlocks) {
      console.log("[ai] Tool call: " + toolCall.name + "(" + JSON.stringify(toolCall.input).substring(0, 200) + ")");
      const result = await Promise.resolve(executeTool(toolCall.name, toolCall.input, getDiscordClient(), "main"));
      firstToolResults.push({
        type: "tool_result",
        tool_use_id: toolCall.id,
        content: toolResultContent(result),
      });
    }

    frozenMessages.push({ role: "user", content: firstToolResults });

    try {
      const result = await runToolLoop(client, frozenMessages, cachedTools, systemBlocks, model, channel, { channelId: channel.id, taskKey, flight }, pMsg);
      unregisterBackgroundTask(channel.id, taskKey);
      if (pMsg) pMsg.delete().catch(function() {});
      await sendBgResult(channel, history, taskKey, result, silentRun);
    } catch (err) {
      unregisterBackgroundTask(channel.id, taskKey);
      if (pMsg) pMsg.delete().catch(function() {});
      console.error("[ai] Background task error:", err);
      await channel.send("Background task crashed " + emoji() + "").catch(() => {});
    } finally {
      closeFlight(flight);
    }
  });

  return null;
}

export function clearHistory(channelId) {
  channelHistory.delete(channelId);
  historyLoaded.delete(channelId);
  try { var fp = join(HISTORY_DIR, channelId + ".json"); if (existsSync(fp)) unlinkSync(fp); } catch {}
}

export function compactHistory(channelId) {
  const history = getHistory(channelId);
  if (history.length <= 4) return "Nothing to compact " + emoji() + "";
  const kept = history.slice(-4);
  channelHistory.set(channelId, kept);
  persistHistory(channelId);
  return "Compacted: kept last " + kept.length + " messages, dropped " + (history.length - kept.length) + " " + emoji() + "";
}

export function pruneStaleHistory() {
  const maxAge = 28 * 60 * 60 * 1000;
  const now = Date.now();
  let pruned = 0;
  for (const [channelId, ts] of historyTimestamps) {
    if (now - ts > maxAge) {
      channelHistory.delete(channelId);
      historyLoaded.delete(channelId);
      historyTimestamps.delete(channelId);
      try { var fp = join(HISTORY_DIR, channelId + ".json"); if (existsSync(fp)) unlinkSync(fp); } catch {}
      pruned++;
    }
  }
  if (pruned > 0) console.log("[ai] Pruned " + pruned + " stale channel histories");
}

export { activeBackgroundTasks, channelHistory };
