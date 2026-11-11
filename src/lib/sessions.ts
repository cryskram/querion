import { prisma } from "./prisma";
import type { RawEntry, SessionEntryRow, SessionSummary } from "./types";

type SessionWithCount = {
  id: string;
  parentSession: string | null;
  project: string;
  cwd: string;
  title: string | null;
  name: string | null;
  model: string | null;
  provider: string | null;
  version: number;
  startedAt: Date;
  lastActivityAt: Date;
  messageCount: number;
  userMessages: number;
  totalTokens: number;
  totalCost: number;
  leafId: string | null;
  syncedAt: Date;
};

function toSummary(session: SessionWithCount): SessionSummary {
  return {
    ...session,
    startedAt: session.startedAt.toISOString(),
    lastActivityAt: session.lastActivityAt.toISOString(),
    syncedAt: session.syncedAt.toISOString(),
  };
}

export interface ListOptions {
  q?: string;
  project?: string;
  limit?: number;
  offset?: number;
}

export async function listSessions(options: ListOptions = {}): Promise<SessionSummary[]> {
  const { q, project } = options;
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const offset = Math.max(options.offset ?? 0, 0);

  const sessions = await prisma.session.findMany({
    where: {
      ...(project ? { project } : {}),
      ...(q
        ? {
            OR: [
              { title: { contains: q, mode: "insensitive" } },
              { name: { contains: q, mode: "insensitive" } },
              { cwd: { contains: q, mode: "insensitive" } },
              { project: { contains: q, mode: "insensitive" } },
              { model: { contains: q, mode: "insensitive" } },
            ],
          }
        : {}),
    },
    orderBy: { lastActivityAt: "desc" },
    take: limit,
    skip: offset,
  });

  return sessions.map(toSummary);
}

export async function countSessions(q?: string, project?: string): Promise<number> {
  return prisma.session.count({
    where: {
      ...(project ? { project } : {}),
      ...(q
        ? {
            OR: [
              { title: { contains: q, mode: "insensitive" } },
              { name: { contains: q, mode: "insensitive" } },
              { cwd: { contains: q, mode: "insensitive" } },
              { project: { contains: q, mode: "insensitive" } },
            ],
          }
        : {}),
    },
  });
}

export async function listProjects(): Promise<
  { project: string; count: number; lastActivityAt: string }[]
> {
  const grouped = await prisma.session.groupBy({
    by: ["project"],
    _count: { _all: true },
    _max: { lastActivityAt: true },
    orderBy: { _max: { lastActivityAt: "desc" } },
  });

  return grouped.map((row) => ({
    project: row.project,
    count: row._count._all,
    lastActivityAt: (row._max.lastActivityAt ?? new Date(0)).toISOString(),
  }));
}

export async function getSession(id: string): Promise<SessionSummary | null> {
  const session = await prisma.session.findUnique({ where: { id } });
  return session ? toSummary(session) : null;
}

export interface SessionDetail {
  session: SessionSummary;
  entries: SessionEntryRow[];
  branch: SessionEntryRow[];
  branches: number;
}

export async function getSessionDetail(id: string): Promise<SessionDetail | null> {
  const session = await prisma.session.findUnique({ where: { id } });
  if (!session) return null;

  const rows = await prisma.entry.findMany({
    where: { sessionId: id },
    orderBy: { seq: "asc" },
  });

  const entries: SessionEntryRow[] = rows.map((row) => ({
    entryId: row.entryId,
    parentId: row.parentId,
    seq: row.seq,
    type: row.type,
    role: row.role,
    timestamp: row.timestamp.toISOString(),
    data: row.data as unknown as RawEntry,
  }));

  const branch = computeActiveBranch(entries, session.leafId);
  const onBranch = new Set(branch.map((entry) => entry.entryId));
  const branches = entries.filter((entry) => !onBranch.has(entry.entryId)).length;

  return { session: toSummary(session), entries, branch, branches };
}

export interface SessionDetailPage {
  session: SessionSummary;
  /** Full entry bodies, but only for the visible page. */
  pageEntries: SessionEntryRow[];
  /** Length of the active branch (in the requested order). */
  orderedLength: number;
  /** Total stored entries (on + off branch). */
  totalEntries: number;
  /** Off-branch entry count. */
  branches: number;
  /** The leaf the visible branch was computed from. */
  activeLeafId: string | null;
  /** Every root→leaf path, active first. Empty when the chain is linear. */
  branchList: BranchSummary[];
  order: "asc" | "desc";
  page: number;
  totalPages: number;
}

export interface BranchSummary {
  leafId: string;
  shortId: string;
  /** Entries on this root→leaf path. */
  length: number;
  /** Last entry shared with the active branch (null when nothing shared). */
  forkEntryId: string | null;
  forkSeq: number | null;
  /** Entries shared with the active branch. */
  shared: number;
  /** Entries unique to this branch. */
  diverged: number;
  lastActivity: string;
  userMessages: number;
  /** First user message after the fork, truncated. Null when there is none. */
  preview: string | null;
  isActive: boolean;
}

/** Cap the branch list so a pathological session can't blow up the page. */
const MAX_BRANCHES = 40;

/**
 * Reader fast path: branch math runs over lightweight id/parent rows, and
 * full JSONB bodies are fetched only for the visible page. A 6k-entry session
 * no longer ships megabytes per page view.
 */
export async function getSessionDetailPage(
  id: string,
  opts: {
    order: "asc" | "desc";
    page: number;
    pageSize: number;
    /** View a different branch by its leaf entry. Falls back when unknown. */
    leafId?: string | null;
  },
): Promise<SessionDetailPage | null> {
  const session = await prisma.session.findUnique({ where: { id } });
  if (!session) return null;

  const chain = await prisma.entry.findMany({
    where: { sessionId: id },
    select: { entryId: true, parentId: true, seq: true },
    orderBy: { seq: "asc" },
  });

  const knownIds = new Set(chain.map((entry) => entry.entryId));
  const activeLeafId =
    opts.leafId && knownIds.has(opts.leafId) ? opts.leafId : session.leafId;
  const branch = computeActiveBranch(chain, activeLeafId);
  const onBranch = new Set(branch.map((entry) => entry.entryId));
  const ordered = opts.order === "desc" ? [...branch].reverse() : branch;

  const totalPages = Math.max(Math.ceil(ordered.length / opts.pageSize), 1);
  const page = Math.min(Math.max(opts.page, 1), totalPages);
  const start = (page - 1) * opts.pageSize;
  const slice = ordered.slice(start, start + opts.pageSize);

  const rows =
    slice.length === 0
      ? []
      : await prisma.entry.findMany({
          where: { sessionId: id, entryId: { in: slice.map((e) => e.entryId) } },
        });
  const byId = new Map(rows.map((row) => [row.entryId, row]));
  const pageEntries: SessionEntryRow[] = slice.flatMap((link) => {
    const row = byId.get(link.entryId);
    return row
      ? [
          {
            entryId: row.entryId,
            parentId: row.parentId,
            seq: row.seq,
            type: row.type,
            role: row.role,
            timestamp: row.timestamp.toISOString(),
            data: row.data as unknown as RawEntry,
          },
        ]
      : [];
  });

  const branchList =
    chain.length === onBranch.size
      ? []
      : await getSessionBranches(id, session.leafId, activeLeafId);

  return {
    session: toSummary(session),
    pageEntries,
    orderedLength: ordered.length,
    totalEntries: chain.length,
    branches: chain.length - onBranch.size,
    activeLeafId,
    branchList,
    order: opts.order,
    page,
    totalPages,
  };
}

/**
 * Enumerate every root→leaf path in a session so the reader can show the
 * conversation tree. Bodies are fetched only for one preview entry per branch,
 * so this stays cheap even on large sessions.
 *
 * @param storedLeafId the session's recorded leaf (the default view)
 * @param activeLeafId the leaf currently being viewed
 */
export async function getSessionBranches(
  id: string,
  storedLeafId: string | null,
  activeLeafId: string | null,
): Promise<BranchSummary[]> {
  const chain = await prisma.entry.findMany({
    where: { sessionId: id },
    select: { entryId: true, parentId: true, seq: true, timestamp: true, type: true, role: true },
    orderBy: { seq: "asc" },
  });
  if (chain.length === 0) return [];

  const byId = new Map(chain.map((entry) => [entry.entryId, entry]));
  const hasChild = new Set<string>();
  for (const entry of chain) {
    if (entry.parentId && byId.has(entry.parentId)) hasChild.add(entry.parentId);
  }
  const leaves = chain.filter((entry) => !hasChild.has(entry.entryId));
  if (leaves.length <= 1) return [];

  const walkToRoot = (leafId: string): typeof chain => {
    const path: typeof chain = [];
    const seen = new Set<string>();
    let current = byId.get(leafId);
    while (current && !seen.has(current.entryId)) {
      seen.add(current.entryId);
      path.push(current);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return path.reverse();
  };

  const activePath = walkToRoot(
    activeLeafId && byId.has(activeLeafId)
      ? activeLeafId
      : (storedLeafId && byId.has(storedLeafId) ? storedLeafId : leaves[0].entryId),
  );
  const activeIds = activePath.map((entry) => entry.entryId);

  // One body fetch for all previews: the first user message past each fork.
  const previewFor = new Map<string, string>();
  const candidates: string[] = [];
  const paths = new Map<string, typeof chain>();
  for (const leaf of leaves) {
    const path = walkToRoot(leaf.entryId);
    paths.set(leaf.entryId, path);
    let shared = 0;
    while (
      shared < path.length &&
      shared < activeIds.length &&
      path[shared].entryId === activeIds[shared]
    ) {
      shared += 1;
    }
    const firstNewUser = path
      .slice(shared)
      .find((entry) => entry.type === "message" && entry.role === "user");
    if (firstNewUser) candidates.push(firstNewUser.entryId);
  }
  if (candidates.length > 0) {
    const rows = await prisma.entry.findMany({
      where: { sessionId: id, entryId: { in: candidates } },
      select: { entryId: true, data: true },
    });
    for (const row of rows) {
      // SAFETY: `data` is the verbatim pi entry JSONB written by the sync ingest
      // path (shape-checked at POST time); extractUserText returns null on
      // anything unexpected, so a malformed row only loses a preview string.
      const text = extractUserText(row.data as unknown as RawEntry);
      if (text) previewFor.set(row.entryId, text);
    }
  }

  const summaries: BranchSummary[] = leaves.map((leaf) => {
    const path = paths.get(leaf.entryId) ?? [];
    let shared = 0;
    while (
      shared < path.length &&
      shared < activeIds.length &&
      path[shared].entryId === activeIds[shared]
    ) {
      shared += 1;
    }
    const fork = shared > 0 ? path[shared - 1] : null;
    const diverged = path.slice(shared);
    const firstNewUser = diverged.find(
      (entry) => entry.type === "message" && entry.role === "user",
    );
    let lastActivity = path.length > 0 ? path[path.length - 1].timestamp : new Date(0);
    for (const entry of path) {
      if (entry.timestamp > lastActivity) lastActivity = entry.timestamp;
    }
    return {
      leafId: leaf.entryId,
      shortId: leaf.entryId.slice(0, 8),
      length: path.length,
      forkEntryId: fork?.entryId ?? null,
      forkSeq: fork?.seq ?? null,
      shared,
      diverged: path.length - shared,
      lastActivity:
        lastActivity instanceof Date ? lastActivity.toISOString() : String(lastActivity),
      userMessages: diverged.filter(
        (entry) => entry.type === "message" && entry.role === "user",
      ).length,
      preview: (firstNewUser && previewFor.get(firstNewUser.entryId)) || null,
      isActive: leaf.entryId === activePath[activePath.length - 1]?.entryId,
    };
  });

  summaries.sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    return b.length - a.length;
  });
  return summaries.slice(0, MAX_BRANCHES);
}

/** First user-text block of an entry, truncated — for branch previews. */
function extractUserText(data: RawEntry): string | null {
  const message = data.message;
  if (!message || !("content" in message)) return null;
  const content = message.content;
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
  if (!Array.isArray(blocks)) return null;
  const text = blocks
    .filter(
      (block): block is { type: "text"; text: string } =>
        typeof block === "object" &&
        block !== null &&
        (block as { type?: string }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  return text.length > 140 ? `${text.slice(0, 139)}…` : text;
}

export async function deleteSession(id: string): Promise<boolean> {
  const result = await prisma.session.deleteMany({ where: { id } });
  return result.count > 0;
}

/** Minimal shape needed for branch math (no entry bodies). */
export interface ChainLink {
  entryId: string;
  parentId: string | null;
}

/**
 * Walk the parent chain from `leafId` back to the root and return the entries
 * root → leaf. Falls back to file order when the leaf is missing or the chain
 * is broken (e.g. partial sync).
 */
export function computeActiveBranch<T extends ChainLink>(
  entries: T[],
  leafId: string | null,
): T[] {
  if (entries.length === 0) return [];

  const byId = new Map(entries.map((entry) => [entry.entryId, entry]));
  const start = (leafId && byId.get(leafId)) || entries[entries.length - 1];

  const path: T[] = [];
  const seen = new Set<string>();
  let current: T | undefined = start;

  while (current && !seen.has(current.entryId)) {
    seen.add(current.entryId);
    path.push(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }

  if (path.length <= 1 && entries.length > 1) {
    // Broken chain — fall back to linear order.
    return entries;
  }

  return path.reverse();
}

export async function getGlobalStats(): Promise<{
  sessions: number;
  messages: number;
  tokens: number;
  cost: number;
  projects: number;
}> {
  const [sessions, agg, projects] = await Promise.all([
    prisma.session.count(),
    prisma.session.aggregate({
      _sum: { messageCount: true, totalTokens: true, totalCost: true },
    }),
    prisma.session.groupBy({ by: ["project"] }).then((rows) => rows.length),
  ]);

  return {
    sessions,
    messages: agg._sum.messageCount ?? 0,
    tokens: agg._sum.totalTokens ?? 0,
    cost: agg._sum.totalCost ?? 0,
    projects,
  };
}
