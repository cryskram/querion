import Link from "next/link";
import { Collapsible } from "./Collapsible";
import { LinkSpinner } from "./LinkSpinner";
import { formatRelative } from "@/lib/format";
import type { BranchSummary } from "@/lib/sessions";

interface BranchTreeProps {
  sessionId: string;
  branches: BranchSummary[];
  order: "asc" | "desc";
}

/**
 * Conversation-tree explorer. Each root→leaf path is one branch; rows link to
 * `?leaf=<entryId>` which re-roots the reader on that branch. The rail shows
 * where each branch forks off relative to the longest branch.
 */
export function BranchTree({ sessionId, branches, order }: BranchTreeProps) {
  if (branches.length <= 1) return null;

  const maxLength = Math.max(...branches.map((branch) => branch.length), 1);
  const viewing = branches.find((branch) => branch.isActive);

  return (
    <section id="branches" aria-label="Conversation tree" className="panel scroll-mt-20 p-4 sm:p-5">
      <Collapsible
        defaultOpen={branches.length <= 6}
        summary={
          <span className="flex min-w-0 items-center gap-2">
            <span className="text-[11px] text-accent">⑂</span>
            <span className="text-xs font-semibold text-fg">
              Tree · {branches.length} branches
            </span>
            {viewing ? (
              <span className="truncate font-mono text-[10px] text-overlay0">
                viewing {viewing.shortId}
              </span>
            ) : null}
          </span>
        }
      >
        <ul className="space-y-1 p-2">
          {branches.map((branch) => {
            const sharedPct = Math.max((branch.shared / maxLength) * 100, branch.shared > 0 ? 2 : 0);
            const divergedPct = Math.max((branch.diverged / maxLength) * 100, 2);
            const href = `/sessions/${sessionId}?order=${order}&page=1&leaf=${branch.leafId}`;
            const meta =
              branch.isActive && branch.diverged === 0
                ? `${branch.length} ${branch.length === 1 ? "entry" : "entries"} · ` +
                  `last ${formatRelative(branch.lastActivity)}`
                : `${branch.length} ${branch.length === 1 ? "entry" : "entries"} · ` +
                  `${branch.diverged} new · ` +
                  (branch.forkSeq !== null
                    ? `forked at #${branch.forkSeq} · `
                    : "from the start · ") +
                  `last ${formatRelative(branch.lastActivity)}`;

            const row = (
              <>
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 font-mono text-[11px] text-muted">
                    {branch.shortId}
                  </span>
                  {branch.isActive ? (
                    <span className="shrink-0 rounded-full border border-accent/40 bg-accent/10 px-2 py-px text-[10px] font-medium text-accent">
                      viewing
                    </span>
                  ) : (
                    <span className="shrink-0 text-[10px] text-overlay0 transition-colors group-hover:text-accent">
                      view →
                    </span>
                  )}
                  <span className="min-w-0 flex-1 truncate text-[11px] tabular-nums text-overlay0">
                    {meta}
                  </span>
                  {branch.isActive ? null : (
                    <LinkSpinner className="shrink-0 text-accent" />
                  )}
                </div>
                <div
                  className="mt-1.5 flex h-1 overflow-hidden rounded-full bg-crust"
                  aria-hidden
                >
                  <div
                    className="bg-surface1"
                    style={{ width: `${sharedPct}%` }}
                  />
                  <div
                    className={branch.isActive ? "bg-accent/80" : "bg-overlay0/60"}
                    style={{ width: `${divergedPct}%` }}
                  />
                </div>
                {branch.preview ? (
                  <p className="mt-1.5 line-clamp-2 text-xs italic leading-relaxed text-muted">
                    “{branch.preview}”
                  </p>
                ) : null}
              </>
            );

            return (
              <li key={branch.leafId}>
                {branch.isActive ? (
                  <div className="rounded-xl border border-accent/30 bg-accent/[0.06] px-3 py-2.5">
                    {row}
                  </div>
                ) : (
                  <Link
                    href={href}
                    scroll={false}
                    className="group block rounded-xl border border-transparent px-3 py-2.5 transition-colors hover:border-surface1 hover:bg-surface0/40"
                  >
                    {row}
                  </Link>
                )}
              </li>
            );
          })}
        </ul>
      </Collapsible>
    </section>
  );
}
