// Permanent chat archive (SQLite + FTS5).
//
// WHY THIS EXISTS: live channel history is a rolling window of
// config.ai.maxHistoryPerChannel turns. Message N+1 does not get filed, it gets
// DELETED, and all that survives is a lossy prose digest. That means anything
// said more than ~100 messages ago is gone unless it was hand-written into a
// memory note. With `archive.enabled` in config.json the bot keeps a real local
// DB of every message and can search it before answering. Off by default.
//
// Design notes:
//  - ONE hook point: messageCreate, before every early return, so we capture
//    messages the bot ignores, other bots, and the bot's own replies (Discord
//    fires messageCreate for our own sends too).
//  - INSERT OR IGNORE on the Discord snowflake id => replaying a backfill is
//    idempotent and can never duplicate a row.
//  - FTS5 external-content index for ranked keyword search, with a LIKE
//    fallback for substrings FTS tokenization would miss ("aria" in "Maria").
//  - Append-only. Nothing in here ever deletes a message.

import { createRequire } from "module";
import { existsSync, mkdirSync } from "fs";
import { join } from "path";
import config from "../config/index.js";

const DB_PATH = join(config.dataDir, "archive.sqlite");

let db = null;

function initDb() {
  if (db) return db;
  if (!existsSync(config.dataDir)) mkdirSync(config.dataDir, { recursive: true });
  // Loaded here, not at the top: node:sqlite needs Node 22.13+, and an install
  // that leaves the archive off must still start on an older Node.
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  db = new DatabaseSync(DB_PATH);

  // WAL so a long read (a search) never blocks the write path, and a crash
  // mid-write cannot corrupt the archive.
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");

  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id           TEXT PRIMARY KEY,
      channel_id   TEXT NOT NULL,
      channel_name TEXT,
      guild_id     TEXT,
      author_id    TEXT NOT NULL,
      author_name  TEXT,
      is_bot       INTEGER NOT NULL DEFAULT 0,
      is_self      INTEGER NOT NULL DEFAULT 0,
      reply_to     TEXT,
      content      TEXT,
      attachments  TEXT,
      ts           INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_msg_channel_ts ON messages(channel_id, ts);
    CREATE INDEX IF NOT EXISTS idx_msg_author_ts  ON messages(author_id, ts);
    CREATE INDEX IF NOT EXISTS idx_msg_ts         ON messages(ts);
  `);

  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      content, author_name,
      content='messages', content_rowid='rowid', tokenize='unicode61'
    );
  `);

  db.exec(`
    CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, content, author_name)
      VALUES (new.rowid, new.content, new.author_name);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, content, author_name)
      VALUES ('delete', old.rowid, old.content, old.author_name);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, content, author_name)
      VALUES ('delete', old.rowid, old.content, old.author_name);
      INSERT INTO messages_fts(rowid, content, author_name)
      VALUES (new.rowid, new.content, new.author_name);
    END;
  `);

  return db;
}

export function getArchiveDb() {
  return initDb();
}

const INSERT_SQL = `
  INSERT OR IGNORE INTO messages
    (id, channel_id, channel_name, guild_id, author_id, author_name,
     is_bot, is_self, reply_to, content, attachments, ts)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

let insertStmt = null;
function getInsert() {
  if (!insertStmt) insertStmt = initDb().prepare(INSERT_SQL);
  return insertStmt;
}

// Insert one already-normalised row. Returns true if it was new.
export function archiveRow(row) {
  if (!row || !row.id || !row.channel_id) return false;
  try {
    const r = getInsert().run(
      String(row.id),
      String(row.channel_id),
      row.channel_name || null,
      row.guild_id || null,
      String(row.author_id || "unknown"),
      row.author_name || null,
      row.is_bot ? 1 : 0,
      row.is_self ? 1 : 0,
      row.reply_to || null,
      row.content == null ? "" : String(row.content),
      row.attachments ? (typeof row.attachments === "string" ? row.attachments : JSON.stringify(row.attachments)) : null,
      Number(row.ts) || Date.now()
    );
    return r.changes > 0;
  } catch (err) {
    console.error("[archive] insert failed:", err.message);
    return false;
  }
}

// Normalise a discord.js Message into a row and store it. Never throws — a
// broken archive must not be able to stop the bot from replying.
export function archiveMessage(message, selfId) {
  if (!config.archive.enabled) return false;
  try {
    if (!message || !message.id || !message.channel) return false;
    const atts = [];
    if (message.attachments && message.attachments.size) {
      for (const a of message.attachments.values()) {
        atts.push({ id: a.id, name: a.name || null, url: a.url || null, type: a.contentType || null });
      }
    }
    let content = message.content || "";
    if (!content && message.embeds && message.embeds.length) {
      const e = message.embeds[0];
      content = "[embed] " + [e.title, e.description].filter(Boolean).join(" — ");
    }
    return archiveRow({
      id: message.id,
      channel_id: message.channel.id,
      channel_name: message.channel.name || null,
      guild_id: message.guild ? message.guild.id : null,
      author_id: message.author ? message.author.id : "unknown",
      author_name: message.author ? (message.author.displayName || message.author.username) : null,
      is_bot: message.author ? !!message.author.bot : false,
      is_self: !!(selfId && message.author && message.author.id === selfId),
      reply_to: message.reference && message.reference.messageId ? message.reference.messageId : null,
      content,
      attachments: atts.length ? atts : null,
      ts: message.createdTimestamp || Date.now(),
    });
  } catch (err) {
    console.error("[archive] archiveMessage failed:", err.message);
    return false;
  }
}

// ---------------------------------------------------------------- search

const DISCORD_EPOCH = 1420070400000n;
function toMs(value) {
  if (value == null || value === "") return null;
  const s = String(value).trim();
  if (/^\d{16,20}$/.test(s)) return Number((BigInt(s) >> 22n) + DISCORD_EPOCH);
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? null : ms;
}

// FTS5 MATCH is picky about bare punctuation, so each word is quoted and the
// whole thing is treated as an AND of phrases.
function ftsQuery(query) {
  const words = String(query).match(/[\p{L}\p{N}_']+/gu);
  if (!words || !words.length) return null;
  return words.map((w) => '"' + w.replace(/"/g, '""') + '"').join(" AND ");
}

function fmtRow(r) {
  const when = new Date(r.ts).toISOString().replace("T", " ").slice(0, 16);
  const who = r.author_name || r.author_id;
  const where = r.channel_name ? "#" + r.channel_name : r.channel_id;
  let body = (r.content || "").replace(/\s+/g, " ").trim();
  if (r.attachments) {
    try {
      const a = JSON.parse(r.attachments);
      if (a.length) body += " [" + a.length + " attachment" + (a.length > 1 ? "s" : "") + ": " + a.map((x) => x.name).filter(Boolean).join(", ") + "]";
    } catch {}
  }
  return "[" + when + "] " + where + " " + who + " (id " + r.id + "): " + body;
}

/**
 * Search the permanent archive.
 * opts: query, author, channel_id, before, after (ISO or snowflake), limit,
 *       context (N messages either side of each hit)
 */
export function searchArchive(opts = {}) {
  const d = initDb();
  const query = (opts.query || "").trim();
  const author = (opts.author || "").trim();
  if (!query && !author && !opts.channel_id) {
    return "Give a query and/or author to search the archive for.";
  }

  const limit = Math.min(Math.max(Number(opts.limit) || 40, 1), 300);
  const where = [];
  const args = [];

  if (opts.channel_id) { where.push("m.channel_id = ?"); args.push(String(opts.channel_id)); }
  if (author) {
    where.push("(m.author_id = ? OR lower(m.author_name) LIKE ?)");
    args.push(author, "%" + author.toLowerCase() + "%");
  }
  const afterMs = toMs(opts.after);
  const beforeMs = toMs(opts.before);
  if (afterMs) { where.push("m.ts >= ?"); args.push(afterMs); }
  if (beforeMs) { where.push("m.ts <= ?"); args.push(beforeMs); }

  let rows = [];
  let mode = "all";

  if (query) {
    // 1. ranked full-text
    const fq = ftsQuery(query);
    if (fq) {
      mode = "fts";
      const sql =
        "SELECT m.* FROM messages_fts f JOIN messages m ON m.rowid = f.rowid " +
        "WHERE messages_fts MATCH ? " + (where.length ? "AND " + where.join(" AND ") + " " : "") +
        "ORDER BY m.ts DESC LIMIT ?";
      try { rows = d.prepare(sql).all(fq, ...args, limit); } catch (err) {
        console.error("[archive] fts search failed:", err.message);
        rows = [];
      }
    }
    // 2. substring fallback (catches partial words FTS can't tokenize to)
    if (rows.length === 0) {
      mode = "substring";
      const sql =
        "SELECT m.* FROM messages m WHERE lower(m.content) LIKE ? " +
        (where.length ? "AND " + where.join(" AND ") + " " : "") +
        "ORDER BY m.ts DESC LIMIT ?";
      try { rows = d.prepare(sql).all("%" + query.toLowerCase() + "%", ...args, limit); } catch (err) {
        console.error("[archive] like search failed:", err.message);
      }
    }
  } else {
    const sql = "SELECT m.* FROM messages m " + (where.length ? "WHERE " + where.join(" AND ") + " " : "") + "ORDER BY m.ts DESC LIMIT ?";
    rows = d.prepare(sql).all(...args, limit);
  }

  if (!rows.length) {
    const total = archiveStats().messages;
    return "No archive matches" + (query ? ' for "' + query + '"' : "") + " (searched " + total + " archived messages).";
  }

  rows.reverse(); // oldest first reads better

  // Optional context window around each hit, so a bare "yeah her name is X"
  // match is readable.
  const ctx = Math.min(Math.max(Number(opts.context) || 0, 0), 5);
  let lines;
  if (ctx > 0) {
    const seen = new Set();
    lines = [];
    const around = d.prepare(
      "SELECT * FROM (SELECT * FROM messages WHERE channel_id = ? AND ts <= ? ORDER BY ts DESC LIMIT ?) UNION " +
      "SELECT * FROM (SELECT * FROM messages WHERE channel_id = ? AND ts > ? ORDER BY ts ASC LIMIT ?) ORDER BY ts ASC"
    );
    for (const hit of rows) {
      const block = around.all(hit.channel_id, hit.ts, ctx + 1, hit.channel_id, hit.ts, ctx);
      let wrote = false;
      for (const r of block) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        lines.push((r.id === hit.id ? "> " : "  ") + fmtRow(r));
        wrote = true;
      }
      if (wrote) lines.push("");
    }
  } else {
    lines = rows.map(fmtRow);
  }

  const header =
    "Archive: " + rows.length + " match" + (rows.length === 1 ? "" : "es") +
    " (" + mode + ") out of " + archiveStats().messages + " archived messages:";
  return header + "\n" + lines.join("\n");
}

export function archiveStats() {
  try {
    const d = initDb();
    const m = d.prepare("SELECT COUNT(*) AS n, MIN(ts) AS first, MAX(ts) AS last FROM messages").get();
    const chans = d.prepare(
      "SELECT channel_id, channel_name, COUNT(*) AS n, MIN(ts) AS first, MAX(ts) AS last " +
      "FROM messages GROUP BY channel_id ORDER BY n DESC"
    ).all();
    const people = d.prepare(
      "SELECT author_name, COUNT(*) AS n FROM messages GROUP BY author_id ORDER BY n DESC LIMIT 15"
    ).all();
    return {
      path: DB_PATH,
      messages: m.n || 0,
      firstTs: m.first || null,
      lastTs: m.last || null,
      channels: chans,
      people,
    };
  } catch (err) {
    return { path: DB_PATH, messages: 0, error: err.message, channels: [], people: [] };
  }
}

export function formatArchiveStats() {
  const s = archiveStats();
  if (s.error) return "Archive error: " + s.error;
  const lines = [
    "Archive " + s.path,
    s.messages + " messages" +
      (s.firstTs ? " spanning " + new Date(s.firstTs).toISOString().slice(0, 10) + " to " + new Date(s.lastTs).toISOString().slice(0, 10) : ""),
    "",
  ];
  for (const c of s.channels) {
    lines.push(
      "  " + (c.channel_name ? "#" + c.channel_name : c.channel_id).padEnd(24) +
      String(c.n).padStart(7) + "  " +
      new Date(c.first).toISOString().slice(0, 10) + " → " + new Date(c.last).toISOString().slice(0, 10)
    );
  }
  lines.push("");
  for (const p of s.people) lines.push("  " + String(p.author_name || "?").padEnd(24) + String(p.n).padStart(7));
  return lines.join("\n");
}

export function closeArchive() {
  if (db) { try { db.close(); } catch {} db = null; insertStmt = null; }
}
