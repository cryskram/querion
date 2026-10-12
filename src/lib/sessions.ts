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
  order: "asc" | "desc";
  page: number;
  totalPages: number;
}

/**
 * Reader fast path: branch math runs over lightweight id/parent rows, and
 * full JSONB bodies are fetched only for the visible page. A 6k-entry session
 * no longer ships megabytes per page view.
 */
export async function getSessionDetailPage(
  id: string,
  opts: { order: "asc" | "desc"; page: number; pageSize: number },
): Promise<SessionDetailPage | null> {
  const session = await prisma.session.findUnique({ where: { id } });
  if (!session) return null;

  const chain = await prisma.entry.findMany({
    where: { sessionId: id },
    select: { entryId: true, parentId: true, seq: true },
    orderBy: { seq: "asc" },
  });

  const branch = computeActiveBranch(chain, session.leafId);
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

  return {
    session: toSummary(session),
    pageEntries,
    orderedLength: ordered.length,
    totalEntries: chain.length,
    branches: chain.length - onBranch.size,
    order: opts.order,
    page,
    totalPages,
  };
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
