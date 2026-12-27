import { emoji } from "../persona.js";
import { Client, GatewayIntentBits, ActivityType } from "discord.js";
import config from "../config/index.js";
import { shouldRespond } from "./router.js";
import { tryCommand } from "./commands.js";
import { handleMessage } from "../ai/agent.js";
import { setupPresenceWatcher, setupJoinWatcher } from "./presence.js";
import { markResponded, hasResponded } from "../tools/responded-cache.js";
import { getThreadToAgent, injectThreadMessage, sanitizeForDiscord } from "./subagent.js";
import { archiveMessage } from "./archive.js";
import { isSilenceReply } from "../util/silence.js";

let discordClient = null;
const activeTasks = new Set();

function splitMessage(text, maxLen = 2000) {
  if (text.length <= maxLen) return [text];
  const chunks = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }
    let splitAt = remaining.lastIndexOf("\n", maxLen);
    if (splitAt < maxLen / 2) splitAt = remaining.lastIndexOf(" ", maxLen);
    if (splitAt < maxLen / 2) splitAt = maxLen;
    chunks.push(remaining.substring(0, splitAt));
    remaining = remaining.substring(splitAt).trimStart();
  }
  return chunks;
}

import { statSync } from "fs";
import { attachmentName, isSpoiler, isImageAttachment, isTextAttachment, saveAttachment, imageBlockFromAttachment } from "./attachments.js";

async function extractAttachments(message) {
  const blocks = [];
  if (message.attachments.size === 0) return blocks;

  for (const [, attachment] of message.attachments) {
    const name = attachmentName(attachment);
    const spoilerNote = isSpoiler(attachment) ? " (marked spoiler, you can still see it normally)" : "";

    try {
      if (isImageAttachment(attachment)) {
        const loaded = await imageBlockFromAttachment(attachment);
        if (!loaded) continue;
        blocks.push(loaded.block);
        // The image is right above this line, but the path lets the model re-view
        // the exact same file later with view_image instead of guessing.
        blocks.push({
          type: "text",
          text: "[IMAGE: " + name + spoilerNote + ", the picture above. Saved to " + loaded.path + ", attachment id " + attachment.id + ". Re-view it any time with view_image on that exact path.]",
        });
        console.log("[discord] Attached image: " + name + " -> " + loaded.path);
      } else {
        const savePath = await saveAttachment(attachment);
        const size = Math.round(statSync(savePath).size / 1024);
        const how = isTextAttachment(attachment) ? "use read_file tool to access contents" : "binary file, use bash to inspect";
        blocks.push({
          type: "text",
          text: "[UPLOADED FILE: " + name + spoilerNote + " (" + (attachment.contentType || "unknown type") + ", " + size + "KB) saved to " + savePath + " - " + how + "]",
        });
        console.log("[discord] Saved file: " + name + " (" + size + "KB) -> " + savePath);
      }
    } catch (err) {
      console.error("[discord] Failed to download attachment " + name + ":", err.message);
    }
  }
  return blocks;
}

async function processMessageInternal(message) {
  const taskId = message.channel.id + ":" + message.id;
  activeTasks.add(taskId);

  try {
    await message.channel.sendTyping();
    const typingInterval = setInterval(() => {
      message.channel.sendTyping().catch(() => {});
    }, 8000);

    const imageBlocks = await extractAttachments(message);

    const reply = await handleMessage(
      message.content,
      message.author.id,
      message.channel,
      message.author,
      message,
      imageBlocks
    );

    clearInterval(typingInterval);
    console.log("[discord] handleMessage returned: " + (reply === null ? "null" : reply === undefined ? "undefined" : "string(" + reply.length + " chars)") + " first50=" + (reply ? JSON.stringify(reply.substring(0, 50)) : "n/a"));
    if (isSilenceReply(reply)) {
      if (reply && reply.trim()) console.log("[discord] Silence sentinel — not posting: " + JSON.stringify(reply.trim().slice(0, 40)));
      return;
    }

    // Redact any leaked secrets / stored credential values before it hits Discord.
    const chunks = splitMessage(sanitizeForDiscord(reply));
    console.log("[discord] Sending " + chunks.length + " chunk(s) to Discord");
    for (let i = 0; i < chunks.length; i++) {
      if (i === 0) {
        await message.reply(chunks[i]).catch(console.error);
      } else {
        await message.channel.send(chunks[i]).catch(console.error);
      }
    }
  } catch (err) {
    console.error("[discord] Error handling message:", err);
    await message
      .reply("Something broke on my end " + emoji() + "")
      .catch(() => {});
  } finally {
    activeTasks.delete(taskId);
  }
}

export function processMessage(message) {
  processMessageInternal(message);
}

export function createDiscordClient() {
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildPresences,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildVoiceStates,
    ],
  });

  const ACTIVITY_TYPES = { Playing: ActivityType.Playing, Streaming: ActivityType.Streaming, Listening: ActivityType.Listening, Watching: ActivityType.Watching };
  function applyPresence() {
    // config.discord.presence = { status, activityType, text, url }. Falls back to
    // the legacy activity {text,url}. NB: bots can't set a true "Custom Status"
    // (the emoji line) via the API, so the text is shown as an activity; Streaming
    // only shows the live badge when a twitch/youtube url is set.
    const p = config.discord.presence || {};
    const legacy = config.discord.activity || {};
    const text = (p.text != null && p.text !== "") ? p.text : (legacy.text || "");
    const url = (p.url != null && p.url !== "") ? p.url : (legacy.url || "");
    const status = ["online", "idle", "dnd", "invisible"].includes(p.status) ? p.status : "online";
    const typeName = p.activityType || "Streaming";
    const type = ACTIVITY_TYPES[typeName] != null ? ACTIVITY_TYPES[typeName] : ActivityType.Streaming;
    const activity = { name: text || " ", type };
    if (type === ActivityType.Streaming && url) activity.url = url;
    try {
      client.user.setPresence({ activities: text ? [activity] : [], status });
      console.log("[discord] Presence: " + status + (text ? " / " + typeName + " " + text : ""));
    } catch (e) { console.error("[discord] Failed to set presence:", e.message); }
  }

  client.once("clientReady", () => {
    console.log("[discord] Logged in as " + client.user.tag);
    applyPresence();
    setupPresenceWatcher(client);
    setupJoinWatcher(client);
  });

  client.on("messageCreate", async (message) => {
    // Permanent archive FIRST, before every early return: we want our own
    // replies, other bots, and messages we deliberately ignore. The live
    // history window is only the last config.ai.maxHistoryPerChannel turns;
    // this is the copy that never gets trimmed.
    archiveMessage(message, client.user.id);

    if (message.author.id === client.user.id) return;
    if (message.author.bot && !config.discord.people[message.author.id]) return;
    // Ignore Discord SYSTEM messages (pins, joins, boosts, etc.) — they carry no
    // real content and must never trigger a reply. Only Default (0) and Reply (19).
    if (message.system || (message.type !== 0 && message.type !== 19)) return;

    if (message.channel.isThread && message.channel.isThread()) {
      var threadMap = getThreadToAgent();
      if (threadMap.has(message.channel.id)) {
        markResponded(message.id);
        var authorName = message.author.username || "User";
        extractAttachments(message).then(function(imageBlocks) {
          var injected = injectThreadMessage(message.channel.id, message.content, authorName, imageBlocks);
          if (injected) {
            message.channel.sendTyping().catch(function() {});
            console.log("[discord] Routed thread message from " + authorName + " to sub-agent (attachments: " + imageBlocks.length + ")");
          }
        }).catch(function(err) {
          console.error("[discord] Failed to extract thread attachments:", err.message);
          injectThreadMessage(message.channel.id, message.content, authorName, []);
        });
        return;
      }
    }

    // Resolve a reply's referenced message ONCE (from cache, else fetch — works for
    // old messages too). Used both to reliably detect a reply-to-the-bot and to pull
    // the replied-to text into context. Stashed on the message for the router + agent.
    if (message.reference && message.reference.messageId && message.__repliedTo === undefined) {
      try { message.__repliedTo = message.channel.messages.cache.get(message.reference.messageId) || await message.fetchReference(); }
      catch { message.__repliedTo = null; }
    }

    if (!shouldRespond(message, client.user.id)) return;
    if (hasResponded(message.id)) return;

    markResponded(message.id);

    const cmdResult = tryCommand(message, config.discord.ownerId);
    if (cmdResult !== null) {
      Promise.resolve(cmdResult).then((r) => {
        if (r) message.reply(r).catch(console.error);
      });
      return;
    }

    processMessage(message);
  });

  discordClient = client;
  return client;
}

export function getDiscordClient() {
  return discordClient;
}

export function getActiveTasks() {
  return activeTasks;
}

export async function startDiscord() {
  const client = createDiscordClient();
  await client.login(config.discord.token);
  return client;
}

export async function stopDiscord() {
  if (discordClient) {
    if (activeTasks.size > 0) {
      console.log("[discord] Waiting for " + activeTasks.size + " active task(s) to finish...");
      const start = Date.now();
      while (activeTasks.size > 0 && Date.now() - start < 60000) {
        await new Promise((r) => setTimeout(r, 500));
      }
      if (activeTasks.size > 0) {
        console.log("[discord] Task wait timeout, forcing shutdown");
      }
    }
    discordClient.destroy();
    discordClient = null;
  }
}
