#!/usr/bin/env node
// Backfill the permanent SQLite chat archive from the Discord API.
//
// Pages backward through every configured channel (100 messages per request,
// the API maximum) all the way to the first message, and INSERT OR IGNOREs each
// one. Safe to re-run: existing rows are skipped by primary key, so running it
// again only picks up what is new.
//
//   node scripts/archive-backfill.mjs                 # all configured channels
//   node scripts/archive-backfill.mjs <channelId> ... # specific channels
//   node scripts/archive-backfill.mjs --stats         # just show coverage

import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { archiveRow, archiveStats, formatArchiveStats, closeArchive } from "../src/discord/archive.js";

const HOME = process.env.AIROUTER_HOME || join(homedir(), ".aeroairouter");

function loadSecrets() {
  const f = join(HOME, "secrets.env");
  const out = {};
  if (!existsSync(f)) return out;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    out[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

const secrets = loadSecrets();
const TOKEN = secrets.DISCORD_TOKEN;
if (!TOKEN) {
  console.error("No DISCORD_TOKEN in " + join(HOME, "secrets.env"));
  process.exit(1);
}

const cfg = JSON.parse(readFileSync(join(HOME, "config.json"), "utf8"));

const API = "https://discord.com/api/v10";
const headers = { Authorization: "Bot " + TOKEN, "User-Agent": "DiscordBot (https://github.com/Aeroverra/AeroAIRouter, 1.0)" };

async function api(path) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(API + path, { headers });
    if (res.status === 429) {
      const body = await res.json().catch(() => ({ retry_after: 2 }));
      const wait = Math.ceil((body.retry_after || 2) * 1000) + 250;
      console.log("    rate limited, waiting " + wait + "ms");
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    if (res.status >= 500) {
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      continue;
    }
    if (!res.ok) throw new Error(res.status + " " + (await res.text()).slice(0, 200));
    return res.json();
  }
  throw new Error("gave up after retries on " + path);
}

let selfId = null;
async function whoami() {
  const me = await api("/users/@me");
  selfId = me.id;
  return me;
}

async function backfillChannel(channelId, label) {
  let chanName = label || null;
  let guildId = null;
  try {
    const c = await api("/channels/" + channelId);
    chanName = c.name || chanName;
    guildId = c.guild_id || null;
  } catch (err) {
    console.log("  ! cannot read channel " + channelId + ": " + err.message);
    return { inserted: 0, scanned: 0 };
  }

  console.log("  " + (chanName ? "#" + chanName : channelId) + " (" + channelId + ")");

  let before = null;
  let scanned = 0;
  let inserted = 0;
  let pages = 0;

  for (;;) {
    const path = "/channels/" + channelId + "/messages?limit=100" + (before ? "&before=" + before : "");
    let batch;
    try { batch = await api(path); } catch (err) {
      console.log("    stopped: " + err.message);
      break;
    }
    if (!Array.isArray(batch) || batch.length === 0) break;

    for (const m of batch) {
      scanned++;
      const atts = (m.attachments || []).map((a) => ({ id: a.id, name: a.filename || null, url: a.url || null, type: a.content_type || null }));
      let content = m.content || "";
      if (!content && m.embeds && m.embeds.length) {
        const e = m.embeds[0];
        content = "[embed] " + [e.title, e.description].filter(Boolean).join(" - ");
      }
      const name = (m.author && (m.author.global_name || m.author.username)) || null;
      const isSelf = !!(m.author && (m.author.id === selfId));
      if (archiveRow({
        id: m.id,
        channel_id: channelId,
        channel_name: chanName,
        guild_id: guildId,
        author_id: m.author ? m.author.id : "unknown",
        author_name: name,
        is_bot: !!(m.author && m.author.bot),
        is_self: isSelf,
        reply_to: m.message_reference ? m.message_reference.message_id : null,
        content,
        attachments: atts.length ? atts : null,
        ts: Date.parse(m.timestamp) || Date.now(),
      })) inserted++;
    }

    before = batch[batch.length - 1].id;
    pages++;
    if (pages % 10 === 0) console.log("    ... " + scanned + " scanned, " + inserted + " new");
    if (batch.length < 100) break; // reached the start of the channel
    await new Promise((r) => setTimeout(r, 120)); // be polite to the API
  }

  console.log("    done: " + scanned + " scanned, " + inserted + " new rows");
  return { inserted, scanned };
}

async function main() {
  if (process.argv.includes("--stats")) {
    console.log(formatArchiveStats());
    closeArchive();
    return;
  }

  const me = await whoami();
  console.log("Authenticated as " + me.username + " (" + me.id + ")\n");

  const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  let targets;
  if (args.length) {
    targets = args.map((id) => ({ id, name: null }));
  } else {
    targets = (cfg.discord && cfg.discord.channels ? cfg.discord.channels : []).map((c) => ({ id: c.id, name: c.name }));
    // include any extra channels already in the archive (threads, etc.)
    for (const c of archiveStats().channels) {
      if (!targets.some((t) => t.id === c.channel_id)) targets.push({ id: c.channel_id, name: c.channel_name });
    }
  }

  console.log("Backfilling " + targets.length + " channel(s):");
  let totalNew = 0, totalSeen = 0;
  for (const t of targets) {
    const r = await backfillChannel(t.id, t.name);
    totalNew += r.inserted;
    totalSeen += r.scanned;
  }

  console.log("\n" + totalNew + " new rows from " + totalSeen + " messages scanned.\n");
  console.log(formatArchiveStats());
  closeArchive();
}

main().catch((err) => { console.error(err); closeArchive(); process.exit(1); });
