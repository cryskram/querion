#!/usr/bin/env node
/**
 * Bulk-sync pi sessions to Querion from the command line.
 *
 *   npm run sync:sessions                      # sync all sessions
 *   npm run sync:sessions -- morphix           # only paths containing "morphix"
 *   npm run sync:sessions -- <session-id>      # a specific session id
 *   npm run sync:sessions -- ~/x/session.jsonl # a specific file
 *   QUERION_URL=… QUERION_SYNC_TOKEN=… node scripts/sync-sessions.mjs
 *
 * Configuration resolves from (in order): process env, ~/.config/querion/config.json,
 * then .env in this project. Reads sessions from ~/.pi/agent/sessions (or PI_SESSION_DIR).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const MAX_CHUNK_CHARS = 3_000_000;

function loadEnvFile(path) {
  const out = {};
  if (!existsSync(path)) return out;
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[match[1]] = value;
  }
  return out;
}

function resolveConfig() {
  const env = process.env;
  if (env.QUERION_URL && env.QUERION_SYNC_TOKEN) {
    return { url: env.QUERION_URL.replace(/\/+$/, ""), token: env.QUERION_SYNC_TOKEN };
  }

  const jsonPath =
    env.QUERION_CONFIG || join(homedir(), ".config", "querion", "config.json");
  if (existsSync(jsonPath)) {
    const parsed = JSON.parse(readFileSync(jsonPath, "utf8"));
    if (parsed.url && parsed.token) {
      return { url: String(parsed.url).replace(/\/+$/, ""), token: String(parsed.token) };
    }
  }

  const fileVars = {
    ...loadEnvFile(join(ROOT, ".env")),
    ...loadEnvFile(join(ROOT, ".env.local")),
  };
  const url = env.QUERION_URL || fileVars.QUERION_URL;
  const token = env.QUERION_SYNC_TOKEN || fileVars.QUERION_SYNC_TOKEN;
  if (url && token) return { url: url.replace(/\/+$/, ""), token };

  console.error(
    "Querion is not configured. Set QUERION_URL + QUERION_SYNC_TOKEN, or create ~/.config/querion/config.json.",
  );
  process.exit(1);
}

function walk(root, filter) {
  const files = [];
  const visit = (dir) => {
    let items;
    try {
      items = readdirSync(dir);
    } catch {
      return;
    }
    for (const item of items) {
      const path = join(dir, item);
      try {
        if (statSync(path).isDirectory()) visit(path);
        else if (item.endsWith(".jsonl")) files.push(path);
      } catch {
        // ignore
      }
    }
  };
  visit(root);
  if (!filter) return files;
  const needle = filter.toLowerCase();
  return files.filter((path) => path.toLowerCase().includes(needle));
}

function firstText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  for (const block of content) {
    if (block && block.type === "text" && typeof block.text === "string") return block.text;
  }
  return "";
}

function buildStats(entries) {
  let messageCount = 0;
  let userMessages = 0;
  let totalTokens = 0;
  let totalCost = 0;
  let lastActivity = "";
  let leafId = null;
  let model = null;
  let provider = null;
  let name = null;
  let title = null;

  for (const entry of entries) {
    if (typeof entry.timestamp === "string" && entry.timestamp > lastActivity) {
      lastActivity = entry.timestamp;
    }
    if (typeof entry.id === "string") leafId = entry.id;
    if (entry.type === "session_info" && typeof entry.name === "string") name = entry.name;
    if (entry.type === "model_change") {
      provider = typeof entry.provider === "string" ? entry.provider : provider;
      model = typeof entry.modelId === "string" ? entry.modelId : model;
    }
    if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
    const role = entry.message.role;
    if (role === "user" || role === "assistant") messageCount += 1;
    if (role === "user") {
      userMessages += 1;
      if (!title) {
        const text = firstText(entry.message.content).replace(/\s+/g, " ").trim();
        if (text) title = text.length > 160 ? `${text.slice(0, 159)}…` : text;
      }
    }
    if (role === "assistant") {
      if (typeof entry.message.model === "string") model = entry.message.model;
      if (typeof entry.message.provider === "string") provider = entry.message.provider;
      const usage = entry.message.usage;
      if (usage && typeof usage === "object") {
        if (typeof usage.totalTokens === "number") totalTokens += usage.totalTokens;
        if (usage.cost && typeof usage.cost.total === "number") totalCost += usage.cost.total;
      }
    }
  }

  return { messageCount, userMessages, totalTokens, totalCost, lastActivity, leafId, model, provider, name, title };
}

function readSessionFile(path) {
  let lines;
  try {
    lines = readFileSync(path, "utf8").split("\n");
  } catch {
    return null;
  }
  let header = null;
  const entries = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    if (parsed.type === "session") {
      if (!parsed.id) return null;
      header = {
        id: String(parsed.id),
        cwd: String(parsed.cwd ?? ""),
        version: typeof parsed.version === "number" ? parsed.version : 3,
        parentSession: parsed.parentSession,
        timestamp: parsed.timestamp ?? new Date().toISOString(),
      };
      continue;
    }
    entries.push(parsed);
  }
  if (!header) return null;
  return { header, entries };
}

function chunk(entries, startSeq = 0) {
  const chunks = [];
  let current = [];
  let size = 0;
  entries.forEach((entry, index) => {
    const serialized = JSON.stringify(entry);
    if (current.length > 0 && (size + serialized.length > MAX_CHUNK_CHARS || current.length >= 400)) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push({ ...entry, seq: startSeq + index });
    size += serialized.length;
  });
  if (current.length) chunks.push(current);
  return chunks.length ? chunks : [[]];
}

async function fetchServerStatus(config, sessionId) {
  try {
    const response = await fetch(
      `${config.url}/api/sync/status?session=${encodeURIComponent(sessionId)}`,
      { headers: { Authorization: `Bearer ${config.token}` } },
    );
    if (!response.ok) return null;
    const body = await response.json();
    return {
      exists: body.exists === true,
      entryCount: typeof body.entryCount === "number" ? body.entryCount : 0,
      lastEntryId: typeof body.lastEntryId === "string" ? body.lastEntryId : null,
    };
  } catch {
    return null;
  }
}

/** One batched status round-trip (chunked to stay URL-safe). */
async function fetchServerStatuses(config, ids) {
  const map = new Map();
  const unique = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < unique.length; i += 50) {
    const batch = unique.slice(i, i + 50);
    try {
      const response = await fetch(
        `${config.url}/api/sync/status?ids=${batch.map(encodeURIComponent).join(",")}`,
        { headers: { Authorization: `Bearer ${config.token}` } },
      );
      if (!response.ok) continue;
      const body = await response.json();
      for (const s of body.sessions ?? []) {
        if (!s.id) continue;
        map.set(s.id, {
          exists: s.exists === true,
          entryCount: typeof s.entryCount === "number" ? s.entryCount : 0,
          lastEntryId: typeof s.lastEntryId === "string" ? s.lastEntryId : null,
        });
      }
    } catch {
      // Missing entries mean "unknown" → callers full-upload (still correct).
    }
  }
  return map;
}

// Shared with the pi extension: ~/.cache/querion/sessions/<id>.json
function cachePath(sessionId) {
  return join(homedir(), ".cache", "querion", "sessions", `${sessionId}.json`);
}

function readCache(sessionId) {
  try {
    const parsed = JSON.parse(readFileSync(cachePath(sessionId), "utf8"));
    if (typeof parsed.count === "number" && typeof parsed.hash === "string") return parsed;
  } catch {
    // No cache yet.
  }
  return null;
}

function writeCache(sessionId, record) {
  try {
    mkdirSync(dirname(cachePath(sessionId)), { recursive: true });
    writeFileSync(cachePath(sessionId), JSON.stringify(record), "utf8");
  } catch {
    // Best-effort.
  }
}

function fingerprint(path) {
  try {
    const st = statSync(path);
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

function peekSessionId(path) {
  try {
    const text = readFileSync(path, "utf8");
    const nl = text.indexOf("\n");
    const parsed = JSON.parse(nl < 0 ? text : text.slice(0, nl));
    if (parsed && parsed.type === "session" && typeof parsed.id === "string") return parsed.id;
  } catch {
    // Fall through.
  }
  return null;
}

const CHUNK_CONCURRENCY = 3;
const SESSION_CONCURRENCY = 4;

async function postChunk(config, sessionMeta, total, entries, done) {
  const body = { session: sessionMeta, entries, totalEntries: total, done };
  const response = await fetch(`${config.url}/api/sync`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.token}`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText} ${(await response.text()).slice(0, 200)}`);
  }
  const result = await response.json().catch(() => null);
  return result?.redactions ?? 0;
}

async function push(config, envelope, sourceFile, opts = {}) {
  const stats = buildStats(envelope.entries);
  const contentHash = createHash("sha256")
    .update(JSON.stringify(envelope.entries))
    .digest("hex");
  const total = envelope.entries.length;

  const cached = readCache(envelope.header.id);
  if (cached && cached.hash === contentHash && cached.count === total) {
    return { entries: total, uploaded: 0, redactions: 0, skipped: true };
  }

  // Incremental: ask the server where it left off, upload only what follows.
  const server =
    opts && "status" in opts
      ? (opts.status ?? null)
      : await fetchServerStatus(config, envelope.header.id);
  let startIndex = 0;
  if (server?.exists && server.entryCount > 0) {
    if (server.entryCount >= total) {
      startIndex = total;
    } else if (server.lastEntryId) {
      const found = envelope.entries.findIndex((entry) => entry.id === server.lastEntryId);
      startIndex = found >= 0 ? found + 1 : 0;
    }
  }

  const pending = envelope.entries.slice(startIndex);
  const chunks = chunk(pending, startIndex);
  const isDelta = startIndex > 0;
  if (chunks.length === 0) chunks.push([]);

  const sessionMeta = {
    id: envelope.header.id,
    cwd: envelope.header.cwd,
    version: envelope.header.version,
    parentSession: envelope.header.parentSession ?? null,
    name: stats.name,
    title: stats.title,
    model: stats.model,
    provider: stats.provider,
    leafId: stats.leafId,
    startedAt: envelope.header.timestamp,
    lastActivityAt: stats.lastActivity,
    sourceFile,
    contentHash,
    stats,
  };

  let redactions = 0;
  let uploaded = 0;

  // Non-final chunks in parallel; the final `done` chunk goes last alone so
  // the server's recount/trim always sees the complete upload.
  const head = chunks.slice(0, -1);
  for (let i = 0; i < head.length; i += CHUNK_CONCURRENCY) {
    const batch = head.slice(i, i + CHUNK_CONCURRENCY);
    const counts = await Promise.all(
      batch.map((entries) => postChunk(config, sessionMeta, total, entries, false)),
    );
    for (const [k, count] of counts.entries()) {
      redactions += count;
      uploaded += batch[k].length;
    }
  }
  redactions += await postChunk(config, sessionMeta, total, chunks[chunks.length - 1], true);
  uploaded += chunks[chunks.length - 1].length;

  writeCache(envelope.header.id, {
    count: total,
    hash: contentHash,
    ...(opts.fingerprint ?? {}),
  });

  return { entries: total, uploaded: isDelta ? uploaded : total, redactions, skipped: false };
}

async function main() {
  const config = resolveConfig();
  const raw = process.argv.slice(2).join(" ").trim();
  const query = raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
  const root = process.env.PI_SESSION_DIR || join(homedir(), ".pi", "agent", "sessions");

  // An explicit .jsonl path syncs exactly that file; anything else is a filter.
  const files =
    query && query.endsWith(".jsonl") && existsSync(query) ? [query] : walk(root, query || undefined);

  if (files.length === 0) {
    console.error(`No sessions found under ${root}${query ? ` matching "${query}"` : ""}.`);
    process.exit(1);
  }

  console.log(`Syncing ${files.length} session(s) to ${config.url} …`);

  // Pass 1 — peek ids + mtime fast path (no parse, no network).
  const queued = [];
  const skipped = [];
  for (const file of files) {
    const id = peekSessionId(file);
    const fp = fingerprint(file);
    const cached = id ? readCache(id) : null;
    if (id && fp && cached && cached.count > 0 && cached.size === fp.size && cached.mtimeMs === fp.mtimeMs) {
      skipped.push({ file, count: cached.count });
      continue;
    }
    if (!id) {
      skipped.push({ file, count: 0, unreadable: true });
      process.stdout.write(`  ✕ ${file.replace(homedir(), "~")} — unreadable file\n`);
      continue;
    }
    queued.push({ file, id, fp });
  }

  // Pass 2 — one batched status round-trip for everything still queued.
  const statuses = await fetchServerStatuses(config, queued.map((q) => q.id));

  // Pass 3 — parse + upload the remainder, a few sessions at a time.
  const results = new Array(queued.length);
  for (let i = 0; i < queued.length; i += SESSION_CONCURRENCY) {
    const batch = queued.slice(i, i + SESSION_CONCURRENCY);
    await Promise.all(
      batch.map(async ({ file, id, fp }, k) => {
        const slot = i + k;
        try {
          const envelope = readSessionFile(file);
          if (!envelope) throw new Error("unreadable file");
          const result = await push(config, envelope, file, {
            status: statuses.has(id) ? (statuses.get(id) ?? null) : undefined,
            fingerprint: fp,
          });
          results[slot] = { ok: true, file, result };
        } catch (error) {
          results[slot] = { ok: false, file, error: error.message };
        }
      }),
    );
  }

  let synced = skipped.filter((s) => !s.unreadable).length;
  let entries = skipped.reduce((n, s) => n + s.count, 0);
  let uploaded = 0;
  let redactions = 0;
  const failures = skipped.filter((s) => s.unreadable).map((s) => s.file);

  for (const r of results) {
    if (!r) continue;
    if (!r.ok) {
      failures.push(`${r.file}: ${r.error}`);
      process.stdout.write(`  ✕ ${r.file.replace(homedir(), "~")} — ${r.error}\n`);
      continue;
    }
    synced += 1;
    entries += r.result.entries;
    uploaded += r.result.uploaded;
    redactions += r.result.redactions;
    const detail =
      r.result.uploaded < r.result.entries
        ? `${r.result.uploaded} new / ${r.result.entries} entries`
        : `${r.result.entries} entries`;
    process.stdout.write(`  ✓ ${r.file.replace(homedir(), "~")} (${detail})\n`);
  }

  console.log(
    `\nDone. ${synced}/${files.length} sessions, ${entries} entries` +
      (uploaded < entries ? ` (${entries - uploaded} already up to date)` : "") +
      (redactions ? `, ${redactions} secrets redacted` : "") +
      (failures.length ? `, ${failures.length} failed` : ""),
  );
  if (failures.length) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
