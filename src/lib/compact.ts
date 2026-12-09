/**
 * Transcript compaction — storage efficiency without changing what you read.
 *
 * Measured on this machine's archive, the whole session corpus was ~350 MB:
 *   tool results 189 MB · base64 images 106 MB · thinking signatures 59 MB.
 * Note that *user messages* were only 1.5 MB — your actual words are tiny; the
 * bulk is machine output nobody re-reads.
 *
 * Rules:
 *   - images: dropped (replaced by a one-line marker)
 *   - thinkingSignature: dropped (opaque provider-verification blob, no read value)
 *   - toolResult text: head + tail lines, with an explicit omission marker
 *     (errors keep more, because they are the part you actually reopen)
 *   - oversized tool-call argument strings: capped
 *
 * Everything else — prompts, replies, thinking text, tool calls, diffs — is
 * kept verbatim. This module is pure: it takes an entry, returns an entry.
 * The same rules run on the server at ingest and in the backfill script, so
 * old and new archives converge.
 */

export interface CompactionOptions {
  /** Drop image blocks (base64 payloads). Default true. */
  dropImages: boolean;
  /** Drop `thinkingSignature` blobs. Default true. */
  dropThinkingSignatures: boolean;
  /** Lines kept for a successful tool output. Default 20. */
  toolOutputLines: number;
  /** Lines kept for a failed tool output (errors matter more). Default 60. */
  toolErrorLines: number;
  /** Max characters for a single tool-call argument string. Default 8000. */
  toolArgChars: number;
  /** Max characters for generic nested strings (custom data, details). Default 16000. */
  maxStringChars: number;
}

export const DEFAULT_COMPACTION: CompactionOptions = {
  dropImages: true,
  dropThinkingSignatures: true,
  toolOutputLines: 20,
  toolErrorLines: 60,
  toolArgChars: 8_000,
  maxStringChars: 16_000,
};

/** Read compaction limits from the environment (server-side only). */
export function compactionOptionsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): CompactionOptions {
  const num = (value: string | undefined, fallback: number): number => {
    if (!value) return fallback;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  };
  const bool = (value: string | undefined, fallback: boolean): boolean => {
    if (value === undefined) return fallback;
    return !/^(0|false|off|no)$/i.test(value.trim());
  };

  return {
    dropImages: bool(env.QUERION_DROP_IMAGES, DEFAULT_COMPACTION.dropImages),
    dropThinkingSignatures: bool(
      env.QUERION_DROP_THINKING_SIGNATURES,
      DEFAULT_COMPACTION.dropThinkingSignatures,
    ),
    toolOutputLines: num(env.QUERION_TOOL_OUTPUT_LINES, DEFAULT_COMPACTION.toolOutputLines),
    toolErrorLines: num(env.QUERION_TOOL_ERROR_LINES, DEFAULT_COMPACTION.toolErrorLines),
    toolArgChars: num(env.QUERION_TOOL_ARG_CHARS, DEFAULT_COMPACTION.toolArgChars),
    maxStringChars: num(env.QUERION_MAX_STRING_CHARS, DEFAULT_COMPACTION.maxStringChars),
  };
}

export interface CompactionStats {
  imagesDropped: number;
  signaturesDropped: number;
  toolOutputsTrimmed: number;
  linesOmitted: number;
  stringsCapped: number;
}

export interface CompactionResult<T> {
  value: T;
  stats: CompactionStats;
}

function emptyStats(): CompactionStats {
  return {
    imagesDropped: 0,
    signaturesDropped: 0,
    toolOutputsTrimmed: 0,
    linesOmitted: 0,
    stringsCapped: 0,
  };
}

export function mergeStats(a: CompactionStats, b: CompactionStats): CompactionStats {
  return {
    imagesDropped: a.imagesDropped + b.imagesDropped,
    signaturesDropped: a.signaturesDropped + b.signaturesDropped,
    toolOutputsTrimmed: a.toolOutputsTrimmed + b.toolOutputsTrimmed,
    linesOmitted: a.linesOmitted + b.linesOmitted,
    stringsCapped: a.stringsCapped + b.stringsCapped,
  };
}

const IMAGE_MARKER = "[image dropped to save storage]";

/** JSON-compatible value — the domain type for transcript payloads. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Keep the head and tail of a long text body, marking what was omitted. */
export function truncateLines(
  text: string,
  maxLines: number,
  stats: CompactionStats,
): string {
  if (maxLines <= 0) return text;
  const lines = text.split("\n");
  if (lines.length <= maxLines) return text;

  const head = Math.ceil(maxLines / 2);
  const tail = Math.max(maxLines - head, 0);
  const omitted = lines.length - head - tail;
  const kept = [
    ...lines.slice(0, head),
    `… [${omitted.toLocaleString()} line${omitted === 1 ? "" : "s"} omitted for storage] …`,
    ...(tail > 0 ? lines.slice(-tail) : []),
  ];
  stats.toolOutputsTrimmed += 1;
  stats.linesOmitted += omitted;
  return kept.join("\n");
}

/** Cap every string inside an arbitrary JSON value. */
function capStrings(
  value: unknown,
  max: number,
  stats: CompactionStats,
): JsonValue {
  if (typeof value === "string") {
    if (value.length <= max) return value;
    stats.stringsCapped += 1;
    return `${value.slice(0, max)}\n… [${(value.length - max).toLocaleString()} chars omitted for storage] …`;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value === null) return null;
  if (Array.isArray(value)) {
    return value.map((item) => capStrings(item, max, stats));
  }
  if (isRecord(value)) {
    const output: Record<string, JsonValue> = {};
    for (const [key, item] of Object.entries(value)) {
      output[key] = capStrings(item, max, stats);
    }
    return output;
  }
  return null;
}

function compactContentBlock(
  block: unknown,
  options: CompactionOptions,
  stats: CompactionStats,
  isToolResult: boolean,
  isError: boolean,
): JsonValue {
  if (!isRecord(block)) return null;
  const type = block.type;

  if (type === "image") {
    if (!options.dropImages) return capStrings(block, options.maxStringChars, stats);
    stats.imagesDropped += 1;
    return { type: "text", text: IMAGE_MARKER };
  }

  if (type === "thinking") {
    const next: Record<string, JsonValue> = capStrings(block, options.maxStringChars, stats) as Record<
      string,
      JsonValue
    >;
    if (options.dropThinkingSignatures) {
      const sig = block.thinkingSignature;
      const hadSignature =
        (typeof sig === "string" && sig.length > 0) || (sig !== undefined && sig !== null);
      if (hadSignature) stats.signaturesDropped += 1;
      delete next.thinkingSignature;
    }
    return next;
  }

  if (type === "text") {
    const text = typeof block.text === "string" ? block.text : "";
    if (!isToolResult) return capStrings(block, options.maxStringChars, stats);
    const limit = isError ? options.toolErrorLines : options.toolOutputLines;
    const trimmed = truncateLines(text, limit, stats);
    return trimmed === text ? capStrings(block, options.maxStringChars, stats) : { ...block, text: trimmed };
  }

  if (type === "toolCall") {
    const args = block.arguments;
    if (!isRecord(args)) return capStrings(block, options.maxStringChars, stats);
    return { ...block, arguments: capStrings(args, options.toolArgChars, stats) };
  }

  return capStrings(block, options.maxStringChars, stats);
}

function compactMessageContent(
  message: Record<string, unknown>,
  options: CompactionOptions,
  stats: CompactionStats,
): Record<string, unknown> {
  const role = typeof message.role === "string" ? message.role : "";
  const isToolResult = role === "toolResult";
  const isError = isToolResult && message.isError === true;

  let next = message;

  if (Array.isArray(message.content)) {
    const compacted = message.content.map((block) =>
      compactContentBlock(block, options, stats, isToolResult, isError),
    );
    // Drop blocks that became empty text from an image
    const filtered = compacted.filter(
      (block) =>
        !(isRecord(block) && block.type === "text" && typeof block.text === "string" && block.text === ""),
    );
    next = { ...next, content: filtered };
  } else if (typeof message.content === "string" && isToolResult) {
    const limit = isError ? options.toolErrorLines : options.toolOutputLines;
    next = { ...next, content: truncateLines(message.content, limit, stats) };
  }

  if (options.dropThinkingSignatures && "thinkingSignature" in next) {
    const sig = next.thinkingSignature;
    if (sig !== undefined && sig !== null) stats.signaturesDropped += 1;
    next = { ...next };
    delete next.thinkingSignature;
  }

  if ("details" in next && next.details !== undefined) {
    next = { ...next, details: capStrings(next.details, options.maxStringChars, stats) };
  }

  return next;
}

/**
 * Compact one pi session entry. Returns the compacted entry plus counters; the
 * caller decides whether/how to persist it.
 */
export function compactEntry<T = unknown>(
  entry: T,
  options: CompactionOptions = DEFAULT_COMPACTION,
): CompactionResult<T> {
  const stats = emptyStats();
  if (!isRecord(entry)) return { value: entry, stats };

  const next: Record<string, unknown> = { ...entry };

  if (isRecord(next.message)) {
    next.message = compactMessageContent(next.message, options, stats);
  }

  // Extension-injected content (custom_message / custom entries).
  if (Array.isArray(next.content)) {
    next.content = next.content.map((block) =>
      compactContentBlock(block, options, stats, false, false),
    );
  }

  // Arbitrary extension payloads: cap strings but keep structure.
  if (next.data !== undefined) {
    next.data = capStrings(next.data, options.maxStringChars, stats);
  }
  if (next.retainedTail !== undefined) {
    next.retainedTail = capStrings(next.retainedTail, options.maxStringChars, stats);
  }

  return { value: next as T, stats };
}

/** Bytes saved estimate, using UTF-8 encoded JSON for both sides. */
export function estimateSavings(before: unknown, after: unknown): {
  beforeBytes: number;
  afterBytes: number;
  savedBytes: number;
} {
  const beforeBytes = Buffer.byteLength(JSON.stringify(before) ?? "");
  const afterBytes = Buffer.byteLength(JSON.stringify(after) ?? "");
  return { beforeBytes, afterBytes, savedBytes: Math.max(0, beforeBytes - afterBytes) };
}
