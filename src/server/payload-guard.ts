/**
 * Outbound model request payload byte-size guard: prevents upstream HTTP 413 (`request_too_large`)
 * failures caused by accumulated base64 images or giant tool outputs that stay below token-based
 * compaction thresholds (pi-ai estimates every image as a small fixed token count regardless of its
 * base64 byte size).
 *
 * Design:
 * - Non-destructive wire-shaping wrapper on `models.streamSimple` (`completeSimple` delegates to it).
 *   Stored conversation entries and Pi Durable's deeply frozen context views are never mutated;
 *   only modified messages/arrays are shallow-copied on write.
 * - Tier 0 fast path: a single O(blocks) pass using string `.length` upper bounds (no string scans,
 *   no `JSON.stringify`, zero allocations) returns normal requests untouched immediately.
 * - Tier 1 single linear measurement pass: computes exact UTF-8/JSON byte costs and collects flat
 *   index handles in chronological order, planning edits with O(1) running byte deltas instead of
 *   re-serializing inside a loop.
 * - Deterministic pruning cascade preserving system messages, toolCall/toolResult pairing, and the
 *   newest turn(s):
 *     1. Replace oldest base64 image blocks with compact text placeholders noting MIME type and size.
 *     2. Truncate oldest oversized tool-result text blocks (head + tail with original byte count).
 *     3. Drop oldest non-pinned atomic turns (keeping assistant toolCalls paired with their results).
 *     4. Last-resort trim of oversized blocks inside remaining pinned turn(s) so the outbound payload
 *        is guaranteed to stay under the ceiling.
 */
import type {
    Api,
    AssistantMessage,
    AssistantMessageEventStream,
    Context,
    JsonObject,
    JsonValue,
    Message,
    Model,
    SimpleStreamOptions,
    SystemMessage,
    TextContent,
    Tool,
    ToolCall,
    ToolResultMessage,
    UserMessage,
} from "@earendil-works/pi-ai";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";

/**
 * Conservative default serialized request ceiling: 64 MiB (67,108,864 bytes), safely below both the
 * 128 MB upstream API limit and 100 MB proxy limits while leaving generous room for text + images.
 */
export const DEFAULT_MAX_REQUEST_BYTES = 64 * 1024 * 1024;

/**
 * Headroom multiplier applied to provider-declared `model.inputLimits.maxRequestBytes` when no
 * explicit ceiling is configured, leaving margin for HTTP framing, provider headers, and shapers.
 */
export const MODEL_LIMIT_HEADROOM = 0.9;

/** Default head+tail byte budget per truncated oversized tool result in Phase 2. */
export const TOOL_RESULT_KEEP_BYTES = 8 * 1024;

/** Chunk size (UTF-16 code units) for bounded-memory exact JSON byte counting on large strings. */
const EXACT_JSON_CHUNK_CHARS = 65_536;

/** Per-element conservative wire-framing overhead across Anthropic/OpenAI/Google/Bedrock adapters. */
const MSG_FRAME_BYTES = 64;
const TOOL_RESULT_FRAME_BYTES = 160;
const TEXT_BLOCK_FRAME_BYTES = 80;
const IMAGE_BLOCK_FRAME_BYTES = 128;
const THINKING_BLOCK_FRAME_BYTES = 80;
const TOOL_CALL_FRAME_BYTES = 96;
const TOOL_DECL_FRAME_BYTES = 160;
const SECTION_UPDATE_FRAME_BYTES = 48;

/** ASCII characters that JSON.stringify escapes (used only when UTF-8 length equals UTF-16 length). */
const ASCII_JSON_ESCAPE_RE = /["\\\x00-\x1f]/;

export type PayloadGuardOptions = {
    /**
     * Explicit byte ceiling overriding both `DEFAULT_MAX_REQUEST_BYTES` and
     * `model.inputLimits?.maxRequestBytes`. Pass `Number.POSITIVE_INFINITY` to disable.
     */
    maxBytes?: number;
    /** Explicit image-count ceiling overriding `model.inputLimits?.images?.maxPerRequest`. */
    maxImages?: number;
    /** Optional diagnostic logger called only when a request is trimmed. */
    log?: (line: string) => void;
};

export type PayloadGuardReport<TContext extends Context = Context> = {
    context: TContext;
    pruned: boolean;
    limitBytes: number;
    estimatedBytesBefore: number;
    estimatedBytesAfter: number;
    imagesPruned: number;
    toolResultsTruncated: number;
    turnsDropped: number;
    blocksTrimmed: number;
};

type StreamSimple<TContext extends Context = Context> = (
    model: Model<Api>,
    context: TContext,
    options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

type ImageCandidate = {
    msgIdx: number;
    blockIdx: number;
    mimeType: string;
    base64Bytes: number;
    approxBinaryBytes: number;
    wireBytes: number;
};

type ToolResultTextCandidate = {
    msgIdx: number;
    blockIdx: number;
    utf8Bytes: number;
    wireBytes: number;
};

type TurnGroup = {
    /** Message indices belonging to this atomic unit (ascending). */
    indices: number[];
    /** Primary role of the unit (`user`, `assistant`, or orphan `toolResult`). */
    role: "user" | "assistant" | "toolResult";
};

type PruneCounts = {
    imagesPruned: number;
    toolResultsTruncated: number;
    turnsDropped: number;
    blocksTrimmed: number;
};

/** Format a byte count into a compact human-readable label. */
export function formatBytes(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }

    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }

    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Parse `PI_POCKET_MAX_REQUEST_BYTES` (or an equivalent string setting).
 * - Unset / empty: returns `undefined` (use default + model limits).
 * - `"0"` or `"off"`: returns `Infinity` (guard disabled).
 * - Positive integer: returns that byte ceiling.
 * - Invalid value: logs a warning and returns `undefined`.
 */
export function parseMaxRequestBytes(
    raw: string | undefined,
    warn?: (line: string) => void,
): number | undefined {
    const trimmed = raw?.trim();

    if (trimmed === undefined || trimmed === "") {
        return undefined;
    }

    if (trimmed === "0" || trimmed.toLowerCase() === "off") {
        return Number.POSITIVE_INFINITY;
    }

    if (/^\d+$/.test(trimmed)) {
        const parsed = Number(trimmed);

        if (Number.isSafeInteger(parsed) && parsed > 0) {
            return parsed;
        }
    }

    warn?.(
        `PI_POCKET_MAX_REQUEST_BYTES=${JSON.stringify(raw)} is invalid; expected a positive integer byte count or "off". Using default.`,
    );

    return undefined;
}

/** Resolve the effective serialized request byte limit for `model`. */
export function resolveMaxRequestBytes(
    model: Pick<Model<Api>, "inputLimits">,
    configured?: number,
): number {
    if (configured !== undefined) {
        return configured;
    }

    const declared = model.inputLimits?.maxRequestBytes;

    if (typeof declared === "number" && Number.isFinite(declared) && declared > 0) {
        return Math.min(
            DEFAULT_MAX_REQUEST_BYTES,
            Math.max(1024, Math.floor(declared * MODEL_LIMIT_HEADROOM)),
        );
    }

    return DEFAULT_MAX_REQUEST_BYTES;
}

/** Resolve the effective image-count limit for `model`. */
export function resolveMaxRequestImages(
    model: Pick<Model<Api>, "inputLimits">,
    configured?: number,
): number {
    if (configured !== undefined) {
        return configured;
    }

    const declared = model.inputLimits?.images?.maxPerRequest;

    if (typeof declared === "number" && Number.isFinite(declared) && declared > 0) {
        return declared;
    }

    return Number.POSITIVE_INFINITY;
}

/** Conservative fixed envelope overhead (top-level JSON keys, headers/betas, billing header). */
function baseEnvelopeBytes(limitBytes: number, modelIdLength: number): number {
    const scaled = Number.isFinite(limitBytes)
        ? Math.min(2048, Math.max(256, Math.floor(limitBytes * 0.05)))
        : 2048;

    return scaled + modelIdLength + 128;
}

/** Exact JSON UTF-8 byte length of `str` (including quotes) using bounded temporary memory. */
export function exactJsonStringBytes(str: string): number {
    if (str.length === 0) {
        return 2;
    }

    const utf8 = Buffer.byteLength(str, "utf8");

    // Equality holds iff every UTF-16 code unit is 0x00..0x7f; without escape chars, JSON adds only quotes.
    if (utf8 === str.length && !ASCII_JSON_ESCAPE_RE.test(str)) {
        return utf8 + 2;
    }

    if (str.length <= EXACT_JSON_CHUNK_CHARS) {
        return Buffer.byteLength(JSON.stringify(str), "utf8");
    }

    let bytes = 2;
    let offset = 0;

    while (offset < str.length) {
        let end = Math.min(str.length, offset + EXACT_JSON_CHUNK_CHARS);

        // Keep UTF-16 surrogate pairs together across chunk boundaries.
        if (end < str.length) {
            const lastCode = str.charCodeAt(end - 1);

            if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
                end -= 1;
            }
        }

        if (end === offset) {
            end = Math.min(str.length, offset + 2);
        }

        bytes += Buffer.byteLength(JSON.stringify(str.slice(offset, end)), "utf8") - 2;
        offset = end;
    }

    return bytes;
}

/**
 * Fast JSON string byte estimate for Tier 1: skips scanning giant strings that already exceed
 * `shortCircuitAt` in raw UTF-8 bytes (since they are guaranteed to require pruning anyway).
 */
function measuredJsonStringBytes(str: string, shortCircuitAt: number): number {
    if (str.length === 0) {
        return 2;
    }

    const utf8 = Buffer.byteLength(str, "utf8");

    if (utf8 + 2 > shortCircuitAt) {
        return utf8 + 2;
    }

    if (utf8 === str.length && !ASCII_JSON_ESCAPE_RE.test(str)) {
        return utf8 + 2;
    }

    return exactJsonStringBytes(str);
}

/** Exact JSON UTF-8 byte length of an arbitrary JSON value without stringifying the whole tree. */
function jsonValueBytes(value: unknown, shortCircuitAt: number, depth = 0): number {
    if (depth > 64 || value === null || value === undefined) {
        return 4;
    }

    const kind = typeof value;

    if (kind === "string") {
        return measuredJsonStringBytes(value as string, shortCircuitAt);
    }

    if (kind === "number") {
        return Number.isFinite(value as number) ? String(value).length : 4;
    }

    if (kind === "boolean") {
        return (value as boolean) ? 4 : 5;
    }

    if (Array.isArray(value)) {
        let total = 2;

        for (let i = 0; i < value.length; i++) {
            if (i > 0) {
                total += 1;
            }

            const item = value[i];

            total +=
                item === undefined || typeof item === "function" || typeof item === "symbol"
                    ? 4
                    : jsonValueBytes(item, shortCircuitAt, depth + 1);
        }

        return total;
    }

    if (kind === "object") {
        let total = 2;
        let count = 0;

        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            if (item === undefined || typeof item === "function" || typeof item === "symbol") {
                continue;
            }

            if (count > 0) {
                total += 1;
            }

            total += measuredJsonStringBytes(key, shortCircuitAt) + 1;
            total += jsonValueBytes(item, shortCircuitAt, depth + 1);
            count += 1;
        }

        return total;
    }

    return 4;
}

/** O(nodes) upper bound on JSON UTF-8 bytes of an arbitrary value (no string scans, no allocations). */
function upperBoundJsonValue(value: unknown, stopAbove: number, depth = 0): number {
    if (depth > 64 || value === null || value === undefined) {
        return 4;
    }

    const kind = typeof value;

    if (kind === "string") {
        return (value as string).length * 6 + 2;
    }

    if (kind === "number") {
        return 24;
    }

    if (kind === "boolean") {
        return 5;
    }

    if (Array.isArray(value)) {
        let total = 2;

        for (let i = 0; i < value.length; i++) {
            total += 1 + upperBoundJsonValue(value[i], stopAbove - total, depth + 1);

            if (total > stopAbove) {
                return total;
            }
        }

        return total;
    }

    if (kind === "object") {
        let total = 2;

        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            if (item === undefined || typeof item === "function" || typeof item === "symbol") {
                continue;
            }

            total += key.length * 6 + 4;
            total += upperBoundJsonValue(item, stopAbove - total, depth + 1);

            if (total > stopAbove) {
                return total;
            }
        }

        return total;
    }

    return 4;
}

function upperBoundTools(tools: readonly Tool[] | undefined, stopAbove: number): number {
    if (tools === undefined || tools.length === 0) {
        return 0;
    }

    let total = 0;

    for (const tool of tools) {
        total += TOOL_DECL_FRAME_BYTES + tool.name.length * 6 + tool.description.length * 6;
        total += upperBoundJsonValue(tool.parameters, stopAbove - total);

        if (total > stopAbove) {
            return total;
        }
    }

    return total;
}

function measureToolsBytes(tools: readonly Tool[] | undefined, shortCircuitAt: number): number {
    if (tools === undefined || tools.length === 0) {
        return 0;
    }

    let total = 0;

    for (const tool of tools) {
        total +=
            TOOL_DECL_FRAME_BYTES +
            measuredJsonStringBytes(tool.name, shortCircuitAt) +
            measuredJsonStringBytes(tool.description, shortCircuitAt) +
            jsonValueBytes(tool.parameters, shortCircuitAt);
    }

    return total;
}

/**
 * Tier 0 ultra-fast upper-bound estimator: O(blocks), zero string scans, zero allocations.
 * Mathematically guaranteed `>= exactSerializedWireBytes`.
 */
export function estimateContextUpperBound(
    context: Context,
    modelIdLength = 32,
    stopAbove = Number.POSITIVE_INFINITY,
): { upperBoundBytes: number; imageCount: number } {
    let bytes = baseEnvelopeBytes(stopAbove, modelIdLength);
    let imageCount = 0;

    if (context.systemPrompt !== undefined) {
        bytes += TEXT_BLOCK_FRAME_BYTES + context.systemPrompt.length * 6 + 2;
    }

    bytes += upperBoundTools(context.tools, stopAbove - bytes);

    for (const message of context.messages) {
        if (message.role === "system") {
            bytes += MSG_FRAME_BYTES;

            if (typeof message.content === "string") {
                bytes += TEXT_BLOCK_FRAME_BYTES + message.content.length * 6 + 2;
            } else if (Array.isArray(message.content)) {
                for (const block of message.content) {
                    bytes += TEXT_BLOCK_FRAME_BYTES + (block.text?.length ?? 0) * 6 + 2;
                }
            }

            if (message.sections !== undefined) {
                for (const [name, value] of Object.entries(message.sections)) {
                    bytes += SECTION_UPDATE_FRAME_BYTES + name.length * 6 + 2;

                    if (typeof value === "string") {
                        bytes += value.length * 6 + 2;
                    }
                }
            }

            bytes += upperBoundTools(message.toolsAdded, stopAbove - bytes);

            if (message.toolsRemoved !== undefined) {
                for (const ref of message.toolsRemoved) {
                    bytes += 64 + ref.name.length * 6;
                }
            }
        } else if (message.role === "user") {
            bytes += MSG_FRAME_BYTES;

            if (typeof message.content === "string") {
                bytes += TEXT_BLOCK_FRAME_BYTES + message.content.length * 6 + 2;
            } else if (Array.isArray(message.content)) {
                for (const block of message.content) {
                    if (block.type === "image") {
                        imageCount += 1;
                        bytes +=
                            IMAGE_BLOCK_FRAME_BYTES +
                            block.mimeType.length * 6 +
                            block.data.length * 6 +
                            2;
                    } else {
                        bytes += TEXT_BLOCK_FRAME_BYTES + (block.text?.length ?? 0) * 6 + 2;
                    }
                }
            }
        } else if (message.role === "toolResult") {
            bytes +=
                TOOL_RESULT_FRAME_BYTES +
                message.toolCallId.length * 6 +
                message.toolName.length * 6;

            if (Array.isArray(message.content)) {
                for (const block of message.content) {
                    if (block.type === "image") {
                        imageCount += 1;
                        bytes +=
                            IMAGE_BLOCK_FRAME_BYTES +
                            block.mimeType.length * 6 +
                            block.data.length * 6 +
                            2;
                    } else {
                        bytes += TEXT_BLOCK_FRAME_BYTES + (block.text?.length ?? 0) * 6 + 2;
                    }
                }
            }
        } else if (message.role === "assistant") {
            bytes += MSG_FRAME_BYTES;

            if (Array.isArray(message.content)) {
                for (const block of message.content) {
                    if (block.type === "text") {
                        bytes +=
                            TEXT_BLOCK_FRAME_BYTES +
                            block.text.length * 6 +
                            (block.textSignature?.length ?? 0) * 6 +
                            2;
                    } else if (block.type === "thinking") {
                        bytes +=
                            THINKING_BLOCK_FRAME_BYTES +
                            block.thinking.length * 6 +
                            (block.thinkingSignature?.length ?? 0) * 6 +
                            2;
                    } else if (block.type === "toolCall") {
                        bytes +=
                            TOOL_CALL_FRAME_BYTES +
                            block.id.length * 6 +
                            block.name.length * 6 +
                            (block.thoughtSignature?.length ?? 0) * 6 +
                            upperBoundJsonValue(block.arguments, stopAbove - bytes);
                    }
                }
            }
        }

        if (bytes > stopAbove && Number.isFinite(stopAbove)) {
            return { upperBoundBytes: bytes, imageCount };
        }
    }

    return { upperBoundBytes: bytes, imageCount };
}

/** Approximate decoded binary size from base64 length. */
function decodedBase64Bytes(data: string): number {
    if (data.length === 0) {
        return 0;
    }

    let padding = 0;

    if (data.endsWith("==")) {
        padding = 2;
    } else if (data.endsWith("=")) {
        padding = 1;
    }

    return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

/** Build the compact text placeholder replacing a pruned base64 image block. */
function imagePlaceholderText(
    mimeType: string,
    approxBinaryBytes: number,
    base64Bytes: number,
): string {
    return `[Image omitted to fit request size limit (${mimeType}, ~${formatBytes(approxBinaryBytes)}, ${formatBytes(base64Bytes)} base64)]`;
}

/** Measure exact wire bytes for a single message (and optionally collect pruning candidates). */
function measureMessageBytes(
    message: Message,
    msgIdx: number,
    shortCircuitAt: number,
    exactImages: boolean,
    images?: ImageCandidate[],
    toolResultTexts?: ToolResultTextCandidate[],
): number {
    if (message.role === "system") {
        let bytes = MSG_FRAME_BYTES;

        if (typeof message.content === "string") {
            bytes +=
                TEXT_BLOCK_FRAME_BYTES + measuredJsonStringBytes(message.content, shortCircuitAt);
        } else if (Array.isArray(message.content)) {
            for (const block of message.content) {
                bytes +=
                    TEXT_BLOCK_FRAME_BYTES +
                    measuredJsonStringBytes(block.text ?? "", shortCircuitAt);
            }
        }

        if (message.sections !== undefined) {
            for (const [name, value] of Object.entries(message.sections)) {
                bytes += SECTION_UPDATE_FRAME_BYTES + measuredJsonStringBytes(name, shortCircuitAt);

                if (typeof value === "string") {
                    bytes += measuredJsonStringBytes(value, shortCircuitAt);
                }
            }
        }

        bytes += measureToolsBytes(message.toolsAdded, shortCircuitAt);

        if (message.toolsRemoved !== undefined) {
            for (const ref of message.toolsRemoved) {
                bytes += 64 + measuredJsonStringBytes(ref.name, shortCircuitAt);
            }
        }

        return bytes;
    }

    if (message.role === "user") {
        let bytes = MSG_FRAME_BYTES;

        if (typeof message.content === "string") {
            bytes +=
                TEXT_BLOCK_FRAME_BYTES + measuredJsonStringBytes(message.content, shortCircuitAt);
        } else if (Array.isArray(message.content)) {
            for (let blockIdx = 0; blockIdx < message.content.length; blockIdx++) {
                const block = message.content[blockIdx]!;

                if (block.type === "image") {
                    const base64Bytes = Buffer.byteLength(block.data, "utf8");
                    const dataJsonBytes = exactImages
                        ? exactJsonStringBytes(block.data)
                        : base64Bytes + 2;
                    const wireBytes =
                        IMAGE_BLOCK_FRAME_BYTES +
                        Buffer.byteLength(block.mimeType, "utf8") +
                        dataJsonBytes;

                    bytes += wireBytes;
                    images?.push({
                        msgIdx,
                        blockIdx,
                        mimeType: block.mimeType,
                        base64Bytes,
                        approxBinaryBytes: decodedBase64Bytes(block.data),
                        wireBytes,
                    });
                } else {
                    bytes +=
                        TEXT_BLOCK_FRAME_BYTES +
                        measuredJsonStringBytes(block.text ?? "", shortCircuitAt);
                }
            }
        }

        return bytes;
    }

    if (message.role === "toolResult") {
        let bytes =
            TOOL_RESULT_FRAME_BYTES +
            measuredJsonStringBytes(message.toolCallId, shortCircuitAt) +
            measuredJsonStringBytes(message.toolName, shortCircuitAt);

        if (Array.isArray(message.content)) {
            for (let blockIdx = 0; blockIdx < message.content.length; blockIdx++) {
                const block = message.content[blockIdx]!;

                if (block.type === "image") {
                    const base64Bytes = Buffer.byteLength(block.data, "utf8");
                    const dataJsonBytes = exactImages
                        ? exactJsonStringBytes(block.data)
                        : base64Bytes + 2;
                    const wireBytes =
                        IMAGE_BLOCK_FRAME_BYTES +
                        Buffer.byteLength(block.mimeType, "utf8") +
                        dataJsonBytes;

                    bytes += wireBytes;
                    images?.push({
                        msgIdx,
                        blockIdx,
                        mimeType: block.mimeType,
                        base64Bytes,
                        approxBinaryBytes: decodedBase64Bytes(block.data),
                        wireBytes,
                    });
                } else {
                    const text = block.text ?? "";
                    const utf8Bytes = Buffer.byteLength(text, "utf8");
                    const textJsonBytes =
                        utf8Bytes + 2 > shortCircuitAt ? utf8Bytes + 2 : exactJsonStringBytes(text);
                    const wireBytes = TEXT_BLOCK_FRAME_BYTES + textJsonBytes;

                    bytes += wireBytes;
                    toolResultTexts?.push({
                        msgIdx,
                        blockIdx,
                        utf8Bytes,
                        wireBytes,
                    });
                }
            }
        }

        return bytes;
    }

    // Assistant message
    let bytes = MSG_FRAME_BYTES;

    if (Array.isArray(message.content)) {
        for (const block of message.content) {
            if (block.type === "text") {
                bytes +=
                    TEXT_BLOCK_FRAME_BYTES +
                    measuredJsonStringBytes(block.text, shortCircuitAt) +
                    (block.textSignature === undefined
                        ? 0
                        : measuredJsonStringBytes(block.textSignature, shortCircuitAt));
            } else if (block.type === "thinking") {
                bytes +=
                    THINKING_BLOCK_FRAME_BYTES +
                    measuredJsonStringBytes(block.thinking, shortCircuitAt) +
                    (block.thinkingSignature === undefined
                        ? 0
                        : measuredJsonStringBytes(block.thinkingSignature, shortCircuitAt));
            } else if (block.type === "toolCall") {
                bytes +=
                    TOOL_CALL_FRAME_BYTES +
                    measuredJsonStringBytes(block.id, shortCircuitAt) +
                    measuredJsonStringBytes(block.name, shortCircuitAt) +
                    (block.thoughtSignature === undefined
                        ? 0
                        : measuredJsonStringBytes(block.thoughtSignature, shortCircuitAt)) +
                    jsonValueBytes(block.arguments, shortCircuitAt);
            }
        }
    }

    return bytes;
}

/** Single-pass exact wire JSON UTF-8 byte estimate for `context` (bounded memory, no full stringify). */
export function estimateContextWireBytes(
    context: Context,
    modelIdLength = 32,
    limitBytes = Number.POSITIVE_INFINITY,
): number {
    let total = baseEnvelopeBytes(limitBytes, modelIdLength);

    if (context.systemPrompt !== undefined) {
        total += TEXT_BLOCK_FRAME_BYTES + exactJsonStringBytes(context.systemPrompt);
    }

    total += measureToolsBytes(context.tools, Number.POSITIVE_INFINITY);

    for (let i = 0; i < context.messages.length; i++) {
        total += measureMessageBytes(context.messages[i]!, i, Number.POSITIVE_INFINITY, true);
    }

    return total;
}

/** Exact JSON content byte cost (excluding outer quotes) of the UTF-16 code unit(s) at `index`. */
function jsonCodePointBytesForward(str: string, index: number): { bytes: number; units: number } {
    const c = str.charCodeAt(index);

    if (c < 0x20) {
        const shortEscape = c === 0x08 || c === 0x0c || c === 0x0a || c === 0x0d || c === 0x09;

        return { bytes: shortEscape ? 2 : 6, units: 1 };
    }

    if (c === 0x22 || c === 0x5c) {
        return { bytes: 2, units: 1 };
    }

    if (c < 0x80) {
        return { bytes: 1, units: 1 };
    }

    if (c < 0x800) {
        return { bytes: 2, units: 1 };
    }

    if (c >= 0xd800 && c <= 0xdbff && index + 1 < str.length) {
        const next = str.charCodeAt(index + 1);

        if (next >= 0xdc00 && next <= 0xdfff) {
            return { bytes: 4, units: 2 };
        }

        return { bytes: 6, units: 1 };
    }

    if (c >= 0xd800 && c <= 0xdfff) {
        return { bytes: 6, units: 1 };
    }

    return { bytes: 3, units: 1 };
}

/** Exact JSON content byte cost (excluding outer quotes) of the code point ending at `end` (exclusive). */
function jsonCodePointBytesBackward(
    str: string,
    end: number,
    minStart: number,
): { bytes: number; units: number } {
    const c = str.charCodeAt(end - 1);

    if (c >= 0xdc00 && c <= 0xdfff && end - 2 >= minStart) {
        const prev = str.charCodeAt(end - 2);

        if (prev >= 0xd800 && prev <= 0xdbff) {
            return { bytes: 4, units: 2 };
        }

        return { bytes: 6, units: 1 };
    }

    if (c >= 0xd800 && c <= 0xdfff) {
        return { bytes: 6, units: 1 };
    }

    if (c < 0x20) {
        const shortEscape = c === 0x08 || c === 0x0c || c === 0x0a || c === 0x0d || c === 0x09;

        return { bytes: shortEscape ? 2 : 6, units: 1 };
    }

    if (c === 0x22 || c === 0x5c) {
        return { bytes: 2, units: 1 };
    }

    if (c < 0x80) {
        return { bytes: 1, units: 1 };
    }

    if (c < 0x800) {
        return { bytes: 2, units: 1 };
    }

    return { bytes: 3, units: 1 };
}

/**
 * Truncate `text` to a head + tail excerpt whose exact JSON string UTF-8 byte length (including
 * quotes) is guaranteed `<= maxJsonBytes`. Runs in O(maxJsonBytes) regardless of `text.length`,
 * never splits UTF-16 surrogate pairs, and returns an owned flat string so V8 does not retain the
 * original megabyte parent string.
 */
export function truncateHeadTailJsonBytes(
    text: string,
    maxJsonBytes: number,
    originalUtf8Bytes: number,
    label: string,
): string {
    const budget = Math.max(16, Math.floor(maxJsonBytes));
    const maxContentBytes = budget - 2;
    const shortMarker = `[... truncated ${formatBytes(originalUtf8Bytes)} ${label} ...]`;

    if (exactJsonStringBytes(shortMarker) > budget) {
        let end = 0;
        let used = 0;

        while (end < shortMarker.length) {
            const step = jsonCodePointBytesForward(shortMarker, end);

            if (used + step.bytes > maxContentBytes) {
                break;
            }

            used += step.bytes;
            end += step.units;
        }

        return Buffer.from(shortMarker.slice(0, end), "utf8").toString("utf8");
    }

    // Reserve space for the full marker using worst-case formatted width: `formatBytes(1 MiB)` is
    // "1.0 MB" (6 bytes), while `formatBytes(1 MiB - 1)` is "1024.0 KB" (9 bytes).
    const origFormatted = formatBytes(originalUtf8Bytes);
    const worstOmittedFormatted =
        originalUtf8Bytes >= 1024 * 1024 && origFormatted.length < "1024.0 KB".length
            ? "1024.0 KB"
            : origFormatted;
    const fullMarkerTemplate = `\n\n[... truncated ${worstOmittedFormatted} (${originalUtf8Bytes} bytes) of ${origFormatted} (${originalUtf8Bytes} bytes) ${label} to fit request size limit ...]\n\n`;
    const useFullMarker = exactJsonStringBytes(fullMarkerTemplate) + 32 <= budget;
    const markerContentBudget = useFullMarker
        ? exactJsonStringBytes(fullMarkerTemplate) - 2
        : exactJsonStringBytes(shortMarker) - 2;
    const available = Math.max(0, maxContentBytes - markerContentBudget);
    const headBudget = Math.floor(available / 2);
    const tailBudget = available - headBudget;

    let headEnd = 0;
    let headBytes = 0;

    while (headEnd < text.length && headBytes < headBudget) {
        const step = jsonCodePointBytesForward(text, headEnd);

        if (headBytes + step.bytes > headBudget) {
            break;
        }

        headBytes += step.bytes;
        headEnd += step.units;
    }

    // Prefer ending the head at a clean newline within its last 20% (strictly shrinks bytes).
    if (headEnd > 32 && headEnd < text.length) {
        const floor = Math.floor(headEnd * 0.8);
        const nl = text.lastIndexOf("\n", headEnd - 1);

        if (nl >= floor) {
            headEnd = nl;
        }
    }

    let tailStart = text.length;
    let tailBytes = 0;

    while (tailStart > headEnd && tailBytes < tailBudget) {
        const step = jsonCodePointBytesBackward(text, tailStart, headEnd);

        if (tailBytes + step.bytes > tailBudget) {
            break;
        }

        tailBytes += step.bytes;
        tailStart -= step.units;
    }

    // Prefer starting the tail at a clean newline within its first 20% (strictly shrinks bytes).
    if (tailStart > headEnd && text.length - tailStart > 32) {
        const ceiling = tailStart + Math.floor((text.length - tailStart) * 0.2);
        const nl = text.indexOf("\n", tailStart);

        if (nl !== -1 && nl <= ceiling) {
            tailStart = nl + 1;
        }
    }

    const buildAssembled = () => {
        const keptUtf8 =
            Buffer.byteLength(text.slice(0, headEnd), "utf8") +
            Buffer.byteLength(text.slice(tailStart), "utf8");
        const omittedBytes = Math.max(0, originalUtf8Bytes - keptUtf8);
        const marker = useFullMarker
            ? `\n\n[... truncated ${formatBytes(omittedBytes)} (${omittedBytes} bytes) of ${origFormatted} (${originalUtf8Bytes} bytes) ${label} to fit request size limit ...]\n\n`
            : shortMarker;

        return `${text.slice(0, headEnd)}${marker}${text.slice(tailStart)}`;
    };

    let assembled = buildAssembled();

    // Defensive postcondition guarantee: trim head/tail by code point if marker formatting ever grew.
    while (exactJsonStringBytes(assembled) > budget && (headEnd > 0 || tailStart < text.length)) {
        if (headEnd > 0) {
            headEnd -= jsonCodePointBytesBackward(text, headEnd, 0).units;
        } else {
            tailStart += jsonCodePointBytesForward(text, tailStart).units;
        }

        assembled = buildAssembled();
    }

    // Flatten via Buffer round-trip so V8 releases any SlicedString/ConsString reference to `text`.
    return Buffer.from(assembled, "utf8").toString("utf8");
}

/** Group non-system messages into atomic droppable turns preserving toolCall/toolResult pairing. */
function buildTurnGroups(messages: readonly Message[]): TurnGroup[] {
    const groups: TurnGroup[] = [];
    let i = 0;

    while (i < messages.length) {
        const msg = messages[i]!;

        if (msg.role === "system") {
            i += 1;
            continue;
        }

        if (msg.role === "assistant") {
            const indices = [i];
            let next = i + 1;

            // Attach every toolResult before the next user or assistant; system messages stay outside the group.
            while (next < messages.length) {
                const candidate = messages[next]!;

                if (candidate.role === "system") {
                    next += 1;
                    continue;
                }

                if (candidate.role === "toolResult") {
                    indices.push(next);
                    next += 1;
                    continue;
                }

                break;
            }

            groups.push({ indices, role: "assistant" });
            i = next;
            continue;
        }

        if (msg.role === "user") {
            const indices = [i];
            let next = i + 1;

            // Attach any stray orphan toolResult immediately after a user turn so it never dangles.
            while (next < messages.length && messages[next]!.role === "toolResult") {
                indices.push(next);
                next += 1;
            }

            groups.push({ indices, role: "user" });
            i = next;
            continue;
        }

        // Leading orphan toolResult before any user/assistant message.
        groups.push({ indices: [i], role: "toolResult" });
        i += 1;
    }

    return groups;
}

/** Copy-on-write truncation of oversized strings/arrays inside a ToolCall arguments object. */
function trimJsonValue(value: JsonValue, maxLeafJsonBytes: number, depth = 0): JsonValue {
    if (value === null || typeof value === "boolean" || typeof value === "number") {
        return value;
    }

    if (typeof value === "string") {
        const utf8 = Buffer.byteLength(value, "utf8");

        if (utf8 + 2 <= maxLeafJsonBytes && exactJsonStringBytes(value) <= maxLeafJsonBytes) {
            return value;
        }

        return truncateHeadTailJsonBytes(value, maxLeafJsonBytes, utf8, "tool argument");
    }

    if (depth >= 8) {
        return "[... nested tool argument omitted to fit request size limit ...]";
    }

    if (Array.isArray(value)) {
        const cap = Math.min(value.length, 32);
        let changed = value.length > cap;
        const out: JsonValue[] = [];

        for (let i = 0; i < cap; i++) {
            const item = value[i]!;
            const next = trimJsonValue(item, maxLeafJsonBytes, depth + 1);

            if (next !== item) {
                changed = true;
            }

            out.push(next);
        }

        if (value.length > cap) {
            out.push(
                `[... ${value.length - cap} additional items omitted to fit request size limit ...]`,
            );
        }

        return changed ? out : value;
    }

    const entries = Object.entries(value);
    const cap = Math.min(entries.length, 64);
    let changed = entries.length > cap;
    const out: JsonObject = {};

    for (let i = 0; i < cap; i++) {
        const [key, item] = entries[i]!;
        const next = trimJsonValue(item, maxLeafJsonBytes, depth + 1);

        if (next !== item) {
            changed = true;
        }

        out[key] = next;
    }

    if (entries.length > cap) {
        out._truncated = `[... ${entries.length - cap} additional keys omitted to fit request size limit ...]`;
    }

    return changed ? out : value;
}

/** Materialize `messages` with planned sparse block edits and turn drops, folding dropped prefix system updates. */
function materializeMessages(
    messages: readonly Message[],
    blockEdits: Map<number, Map<number, TextContent>>,
    droppedIndices: Set<number>,
    turnsDropped: number,
): Message[] {
    let firstKeptNonSystem = -1;

    for (let i = 0; i < messages.length; i++) {
        const msg = messages[i]!;

        if (msg.role !== "system" && !droppedIndices.has(i)) {
            firstKeptNonSystem = i;
            break;
        }
    }

    const prefixSystems: SystemMessage[] = [];
    const boundary = firstKeptNonSystem === -1 ? messages.length : firstKeptNonSystem;

    for (let i = 0; i < boundary; i++) {
        const msg = messages[i]!;

        if (msg.role === "system") {
            prefixSystems.push(msg);
        }
    }

    const result: Message[] = [];

    if (prefixSystems.length === 1) {
        result.push(prefixSystems[0]!);
    } else if (prefixSystems.length > 1) {
        const merged = getCurrentSystemMessage(prefixSystems);

        if (merged !== undefined) {
            result.push(merged);
        }
    }

    // Providers such as Anthropic require the first non-system message to have role "user".
    if (turnsDropped > 0 && firstKeptNonSystem !== -1) {
        const firstNonSystem = messages[firstKeptNonSystem]!;

        if (firstNonSystem.role !== "user") {
            result.push({
                role: "user",
                content: [
                    {
                        type: "text",
                        text: `[Earlier conversation history omitted to stay within request size limit (${turnsDropped} ${turnsDropped === 1 ? "turn" : "turns"} omitted).]`,
                    },
                ],
                timestamp: firstNonSystem.timestamp,
            });
        }
    }

    for (let i = boundary; i < messages.length; i++) {
        if (droppedIndices.has(i)) {
            continue;
        }

        const msg = messages[i]!;
        const edits = blockEdits.get(i);

        if (edits === undefined || edits.size === 0) {
            result.push(msg);
            continue;
        }

        if (msg.role === "user" && Array.isArray(msg.content)) {
            const nextContent = msg.content.map((block, idx) => edits.get(idx) ?? block);

            result.push({ ...msg, content: nextContent });
        } else if (msg.role === "toolResult" && Array.isArray(msg.content)) {
            const nextContent = msg.content.map((block, idx) => edits.get(idx) ?? block);

            result.push({ ...msg, content: nextContent });
        } else {
            result.push(msg);
        }
    }

    return result;
}

/**
 * Phase 4 last-resort trim over remaining pinned turns so even a single giant user paste, tool
 * result, thinking block, or tool-call argument stays under `targetBytes`.
 */
function trimRemainingTurns(
    messages: Message[],
    initialBytes: number,
    targetBytes: number,
    counts: PruneCounts,
): { messages: Message[]; bytes: number } {
    let running = initialBytes;
    const out = [...messages];

    // 4a. Drop thinking blocks from kept assistant messages (whole block, never corrupting signatures).
    for (let i = 0; i < out.length && running > targetBytes; i++) {
        const msg = out[i]!;

        if (msg.role !== "assistant" || !Array.isArray(msg.content)) {
            continue;
        }

        let thinkingBytes = 0;
        let hasThinking = false;

        for (const block of msg.content) {
            if (block.type === "thinking") {
                hasThinking = true;
                thinkingBytes +=
                    THINKING_BLOCK_FRAME_BYTES +
                    exactJsonStringBytes(block.thinking) +
                    (block.thinkingSignature === undefined
                        ? 0
                        : exactJsonStringBytes(block.thinkingSignature));
            }
        }

        if (!hasThinking) {
            continue;
        }

        const kept = msg.content.filter((block) => block.type !== "thinking");

        if (kept.length === 0) {
            const placeholder: TextContent = {
                type: "text",
                text: "[Thinking omitted to fit request size limit]",
            };
            const added = TEXT_BLOCK_FRAME_BYTES + exactJsonStringBytes(placeholder.text);

            out[i] = { ...msg, content: [placeholder] };
            running = running - thinkingBytes + added;
        } else {
            out[i] = { ...msg, content: kept };
            running -= thinkingBytes;
        }

        counts.blocksTrimmed += 1;
    }

    if (running <= targetBytes) {
        return { messages: out, bytes: running };
    }

    // 4b. Trim oversized text and tool-call arguments inside remaining messages.
    // First pass preserves modest blocks (<= floorBytes); second fallback pass only runs if many
    // small blocks collectively still exceed `targetBytes`.
    const primaryFloor = Math.max(96, Math.min(2048, Math.floor(targetBytes * 0.15)));
    const passes: { floor: number; aggressive: boolean }[] = [
        { floor: primaryFloor, aggressive: false },
        { floor: 96, aggressive: true },
    ];

    for (const pass of passes) {
        if (running <= targetBytes) {
            break;
        }

        for (let i = 0; i < out.length && running > targetBytes; i++) {
            const msg = out[i]!;

            if (msg.role === "system") {
                continue;
            }

            if (msg.role === "user" && typeof msg.content === "string") {
                const utf8 = Buffer.byteLength(msg.content, "utf8");
                const oldJson = exactJsonStringBytes(msg.content);

                if (oldJson <= pass.floor) {
                    continue;
                }

                const desired = Math.max(
                    96,
                    Math.min(pass.floor, oldJson - (running - targetBytes) - 64),
                );
                const trimmed = truncateHeadTailJsonBytes(
                    msg.content,
                    desired,
                    utf8,
                    "user message",
                );
                const newJson = exactJsonStringBytes(trimmed);

                if (newJson < oldJson) {
                    out[i] = { ...msg, content: trimmed } as UserMessage;
                    running -= oldJson - newJson;
                    counts.blocksTrimmed += 1;
                }

                continue;
            }

            if ((msg.role === "user" || msg.role === "toolResult") && Array.isArray(msg.content)) {
                let changed = false;
                const nextContent = [...msg.content];
                const label = msg.role === "toolResult" ? "tool output" : "user message";

                for (let b = 0; b < nextContent.length && running > targetBytes; b++) {
                    const block = nextContent[b]!;

                    if (block.type !== "text") {
                        continue;
                    }

                    const utf8 = Buffer.byteLength(block.text, "utf8");
                    const oldJson = exactJsonStringBytes(block.text);

                    if (oldJson <= pass.floor) {
                        continue;
                    }

                    const desired = Math.max(
                        96,
                        Math.min(pass.floor, oldJson - (running - targetBytes) - 64),
                    );
                    const trimmed = truncateHeadTailJsonBytes(block.text, desired, utf8, label);
                    const newJson = exactJsonStringBytes(trimmed);

                    if (newJson < oldJson) {
                        nextContent[b] = { ...block, text: trimmed };
                        running -= oldJson - newJson;
                        changed = true;
                        counts.blocksTrimmed += 1;
                    }
                }

                // If aggressive fallback is active and many tiny text blocks remain, collapse them to one excerpt.
                if (pass.aggressive && running > targetBytes && nextContent.length > 1) {
                    const joined = nextContent
                        .flatMap((block) => (block.type === "text" ? [block.text] : []))
                        .join("\n");
                    const oldTotal = nextContent.reduce(
                        (sum, block) =>
                            sum +
                            (block.type === "text"
                                ? TEXT_BLOCK_FRAME_BYTES + exactJsonStringBytes(block.text)
                                : IMAGE_BLOCK_FRAME_BYTES +
                                  Buffer.byteLength(block.mimeType, "utf8") +
                                  exactJsonStringBytes(block.data)),
                        0,
                    );
                    const utf8 = Buffer.byteLength(joined, "utf8");
                    const summaryText = truncateHeadTailJsonBytes(
                        joined,
                        Math.max(96, Math.min(256, targetBytes - 512)),
                        utf8,
                        label,
                    );
                    const newTotal = TEXT_BLOCK_FRAME_BYTES + exactJsonStringBytes(summaryText);

                    if (newTotal < oldTotal) {
                        out[i] =
                            msg.role === "toolResult"
                                ? ({
                                      ...msg,
                                      content: [{ type: "text", text: summaryText }],
                                  } as ToolResultMessage)
                                : ({
                                      ...msg,
                                      content: [{ type: "text", text: summaryText }],
                                  } as UserMessage);
                        running -= oldTotal - newTotal;
                        counts.blocksTrimmed += 1;
                        continue;
                    }
                }

                if (changed) {
                    out[i] =
                        msg.role === "toolResult"
                            ? ({ ...msg, content: nextContent } as ToolResultMessage)
                            : ({ ...msg, content: nextContent } as UserMessage);
                }

                continue;
            }

            if (msg.role === "assistant" && Array.isArray(msg.content)) {
                let changed = false;
                const nextContent = [...msg.content];

                for (let b = 0; b < nextContent.length && running > targetBytes; b++) {
                    const block = nextContent[b]!;

                    if (block.type === "text") {
                        const utf8 = Buffer.byteLength(block.text, "utf8");
                        const oldJson = exactJsonStringBytes(block.text);

                        if (oldJson <= pass.floor) {
                            continue;
                        }

                        const desired = Math.max(
                            96,
                            Math.min(pass.floor, oldJson - (running - targetBytes) - 64),
                        );
                        const trimmed = truncateHeadTailJsonBytes(
                            block.text,
                            desired,
                            utf8,
                            "assistant message",
                        );
                        const newJson = exactJsonStringBytes(trimmed);

                        if (newJson < oldJson) {
                            nextContent[b] = { ...block, text: trimmed };
                            running -= oldJson - newJson;
                            changed = true;
                            counts.blocksTrimmed += 1;
                        }
                    } else if (block.type === "toolCall") {
                        const oldArgsBytes = jsonValueBytes(
                            block.arguments,
                            Number.POSITIVE_INFINITY,
                        );

                        if (oldArgsBytes <= pass.floor) {
                            continue;
                        }

                        const leafBudget = Math.max(96, Math.min(pass.floor, 1024));
                        let nextArgs = trimJsonValue(block.arguments, leafBudget) as JsonObject;
                        let newArgsBytes = jsonValueBytes(nextArgs, Number.POSITIVE_INFINITY);

                        if (pass.aggressive && newArgsBytes > pass.floor) {
                            nextArgs = {
                                _truncated: "omitted to fit request size limit",
                            };
                            newArgsBytes = jsonValueBytes(nextArgs, Number.POSITIVE_INFINITY);
                        }

                        if (newArgsBytes < oldArgsBytes) {
                            nextContent[b] = { ...block, arguments: nextArgs } as ToolCall;
                            running -= oldArgsBytes - newArgsBytes;
                            changed = true;
                            counts.blocksTrimmed += 1;
                        }
                    }
                }

                if (changed) {
                    out[i] = { ...msg, content: nextContent } as AssistantMessage;
                }
            }
        }
    }

    return { messages: out, bytes: running };
}

/** Run one deterministic bounded pruning pass targeting `targetBytes` and `limitImages`. */
function pruneContextPass<TContext extends Context>(
    model: Pick<Model<Api>, "id" | "provider" | "inputLimits">,
    context: TContext,
    limitBytes: number,
    targetBytes: number,
    limitImages: number,
    counts: PruneCounts,
): { context: TContext; estimatedBefore: number; estimatedAfter: number; modified: boolean } {
    const messages = context.messages;
    const envelope =
        baseEnvelopeBytes(limitBytes, model.id.length) +
        (context.systemPrompt === undefined
            ? 0
            : TEXT_BLOCK_FRAME_BYTES + measuredJsonStringBytes(context.systemPrompt, targetBytes)) +
        measureToolsBytes(context.tools, targetBytes);

    const msgBytes = new Array<number>(messages.length);
    const images: ImageCandidate[] = [];
    const toolResultTexts: ToolResultTextCandidate[] = [];
    let totalBytes = envelope;

    for (let i = 0; i < messages.length; i++) {
        const bytes = measureMessageBytes(
            messages[i]!,
            i,
            targetBytes,
            false,
            images,
            toolResultTexts,
        );

        msgBytes[i] = bytes;
        totalBytes += bytes;
    }

    // If Tier 1 SIMD estimate fits, verify exact JSON bytes on any images (catches non-base64 escapes).
    if (totalBytes <= targetBytes && images.length <= limitImages) {
        if (images.length > 0) {
            for (const candidate of images) {
                const msg = messages[candidate.msgIdx] as UserMessage | ToolResultMessage;
                const block = (msg.content as readonly { type: string; data?: string }[])[
                    candidate.blockIdx
                ]!;
                const exactDataBytes = exactJsonStringBytes(block.data ?? "");
                const extra = exactDataBytes - (candidate.base64Bytes + 2);

                if (extra > 0) {
                    candidate.wireBytes += extra;
                    msgBytes[candidate.msgIdx] = msgBytes[candidate.msgIdx]! + extra;
                    totalBytes += extra;
                }
            }
        }

        if (totalBytes <= targetBytes) {
            return {
                context,
                estimatedBefore: totalBytes,
                estimatedAfter: totalBytes,
                modified: false,
            };
        }
    }

    const estimatedBefore = totalBytes;
    let runningBytes = totalBytes;
    let remainingImages = images.length;
    const blockEdits = new Map<number, Map<number, TextContent>>();
    const droppedIndices = new Set<number>();

    const recordBlockEdit = (
        msgIdx: number,
        blockIdx: number,
        block: TextContent,
        delta: number,
    ) => {
        let map = blockEdits.get(msgIdx);

        if (map === undefined) {
            map = new Map<number, TextContent>();
            blockEdits.set(msgIdx, map);
        }

        map.set(blockIdx, block);
        msgBytes[msgIdx] = Math.max(0, msgBytes[msgIdx]! - delta);
        runningBytes -= delta;
    };

    // Phase 1: replace oldest base64 image blocks with compact text placeholders (preserving recent images).
    for (const candidate of images) {
        if (runningBytes <= targetBytes && remainingImages <= limitImages) {
            break;
        }

        const text = imagePlaceholderText(
            candidate.mimeType,
            candidate.approxBinaryBytes,
            candidate.base64Bytes,
        );
        const replacement: TextContent = { type: "text", text };
        const newWireBytes = TEXT_BLOCK_FRAME_BYTES + exactJsonStringBytes(text);
        const delta = candidate.wireBytes - newWireBytes;

        if (delta <= 0 && remainingImages <= limitImages) {
            continue;
        }

        recordBlockEdit(candidate.msgIdx, candidate.blockIdx, replacement, delta);
        remainingImages -= 1;
        counts.imagesPruned += 1;
    }

    // Phase 2: truncate oldest oversized toolResult text blocks (head + tail with original byte count).
    if (runningBytes > targetBytes && toolResultTexts.length > 0) {
        const keepBytes = Math.min(
            TOOL_RESULT_KEEP_BYTES,
            Math.max(256, Math.floor(targetBytes * 0.1)),
        );
        const skipThreshold = keepBytes + TEXT_BLOCK_FRAME_BYTES + 64;

        for (let idx = 0; idx < toolResultTexts.length && runningBytes > targetBytes; idx++) {
            const candidate = toolResultTexts[idx]!;

            if (candidate.wireBytes <= skipThreshold) {
                continue;
            }

            const msg = messages[candidate.msgIdx] as ToolResultMessage;
            const block = msg.content[candidate.blockIdx] as TextContent;
            let blockBudget = keepBytes;

            // If this is the last oversized candidate and keepBytes alone wouldn't clear the excess, shrink further.
            if (idx === toolResultTexts.length - 1) {
                const otherBytes = runningBytes - candidate.wireBytes;
                const room = targetBytes - otherBytes - TEXT_BLOCK_FRAME_BYTES;

                if (room < blockBudget) {
                    blockBudget = Math.max(128, room);
                }
            }

            const truncated = truncateHeadTailJsonBytes(
                block.text,
                blockBudget,
                candidate.utf8Bytes,
                "tool output",
            );
            const replacement: TextContent = { ...block, text: truncated };
            const newWireBytes = TEXT_BLOCK_FRAME_BYTES + exactJsonStringBytes(truncated);

            if (newWireBytes < candidate.wireBytes) {
                recordBlockEdit(
                    candidate.msgIdx,
                    candidate.blockIdx,
                    replacement,
                    candidate.wireBytes - newWireBytes,
                );
                counts.toolResultsTruncated += 1;
            }
        }
    }

    // Phase 3: drop oldest non-pinned atomic turns while preserving toolCall/toolResult pairing.
    let passTurnsDropped = 0;

    if (runningBytes > targetBytes) {
        const groups = buildTurnGroups(messages);

        if (groups.length > 1) {
            const lastIdx = groups.length - 1;
            let lastUserIdx = -1;

            for (let g = lastIdx; g >= 0; g--) {
                if (groups[g]!.role === "user") {
                    lastUserIdx = g;
                    break;
                }
            }

            // Drop oldest turns before the newest user prompt first, then oldest intermediate tool rounds,
            // and only drop the newest user prompt itself if still over budget.
            const dropOrder: number[] = [];

            if (lastUserIdx > 0) {
                for (let g = 0; g < lastUserIdx; g++) {
                    dropOrder.push(g);
                }

                for (let g = lastUserIdx + 1; g < lastIdx; g++) {
                    dropOrder.push(g);
                }

                if (lastUserIdx < lastIdx) {
                    dropOrder.push(lastUserIdx);
                }
            } else {
                for (let g = 0; g < lastIdx; g++) {
                    if (g !== lastUserIdx) {
                        dropOrder.push(g);
                    }
                }

                if (lastUserIdx === 0 && lastIdx > 0) {
                    dropOrder.push(0);
                }
            }

            const syntheticNoticeReserve = 220;

            for (const g of dropOrder) {
                if (runningBytes <= targetBytes) {
                    break;
                }

                const group = groups[g]!;
                let groupBytes = 0;

                for (const msgIdx of group.indices) {
                    droppedIndices.add(msgIdx);
                    groupBytes += msgBytes[msgIdx]!;
                }

                if (passTurnsDropped === 0) {
                    runningBytes += syntheticNoticeReserve;
                }

                runningBytes -= groupBytes;
                passTurnsDropped += 1;
                counts.turnsDropped += 1;
            }
        }
    }

    let nextMessages = materializeMessages(messages, blockEdits, droppedIndices, passTurnsDropped);

    // Phase 4: last-resort trim inside remaining pinned turn(s) if still over budget.
    if (runningBytes > targetBytes) {
        const trimmed = trimRemainingTurns(nextMessages, runningBytes, targetBytes, counts);

        nextMessages = trimmed.messages;
        runningBytes = trimmed.bytes;
    }

    const nextContext = { ...context, messages: nextMessages } as TContext;

    return {
        context: nextContext,
        estimatedBefore,
        estimatedAfter: runningBytes,
        modified: true,
    };
}

/**
 * Guard an outbound model request context so its serialized JSON payload stays under the effective
 * byte ceiling without mutating input messages or stored session entries.
 */
export function guardContextPayload<TContext extends Context>(
    model: Pick<Model<Api>, "id" | "provider" | "inputLimits">,
    context: TContext,
    options?: PayloadGuardOptions,
): PayloadGuardReport<TContext> {
    const limitBytes = resolveMaxRequestBytes(model, options?.maxBytes);
    const limitImages = resolveMaxRequestImages(model, options?.maxImages);

    if (!Number.isFinite(limitBytes) && !Number.isFinite(limitImages)) {
        return {
            context,
            pruned: false,
            limitBytes,
            estimatedBytesBefore: 0,
            estimatedBytesAfter: 0,
            imagesPruned: 0,
            toolResultsTruncated: 0,
            turnsDropped: 0,
            blocksTrimmed: 0,
        };
    }

    // Tier 0 fast path: zero string scans, zero allocations for normal requests well under budget.
    const quick = estimateContextUpperBound(context, model.id.length, limitBytes);

    if (quick.upperBoundBytes <= limitBytes && quick.imageCount <= limitImages) {
        return {
            context,
            pruned: false,
            limitBytes,
            estimatedBytesBefore: quick.upperBoundBytes,
            estimatedBytesAfter: quick.upperBoundBytes,
            imagesPruned: 0,
            toolResultsTruncated: 0,
            turnsDropped: 0,
            blocksTrimmed: 0,
        };
    }

    const counts: PruneCounts = {
        imagesPruned: 0,
        toolResultsTruncated: 0,
        turnsDropped: 0,
        blocksTrimmed: 0,
    };
    const first = pruneContextPass(model, context, limitBytes, limitBytes, limitImages, counts);

    if (!first.modified) {
        return {
            context,
            pruned: false,
            limitBytes,
            estimatedBytesBefore: first.estimatedBefore,
            estimatedBytesAfter: first.estimatedAfter,
            imagesPruned: 0,
            toolResultsTruncated: 0,
            turnsDropped: 0,
            blocksTrimmed: 0,
        };
    }

    // Single exact verification pass over the bounded output; allow at most one tighter adjustment pass.
    let finalContext = first.context;
    let exactAfter = estimateContextWireBytes(finalContext, model.id.length, limitBytes);

    if (exactAfter > limitBytes) {
        const overshoot = exactAfter - limitBytes;
        const tighterTarget = Math.max(512, limitBytes - overshoot - 256);
        const second = pruneContextPass(
            model,
            finalContext,
            limitBytes,
            tighterTarget,
            limitImages,
            counts,
        );

        if (second.modified) {
            finalContext = second.context;
            exactAfter = estimateContextWireBytes(finalContext, model.id.length, limitBytes);
        }
    }

    return {
        context: finalContext,
        pruned: true,
        limitBytes,
        estimatedBytesBefore: first.estimatedBefore,
        estimatedBytesAfter: exactAfter,
        imagesPruned: counts.imagesPruned,
        toolResultsTruncated: counts.toolResultsTruncated,
        turnsDropped: counts.turnsDropped,
        blocksTrimmed: counts.blocksTrimmed,
    };
}

/**
 * Wrap a model runtime's `streamSimple` in place so every outbound generation, compaction, summary,
 * and helper request is bounded below the payload byte limit before serialization.
 */
export function installPayloadGuard<TContext extends Context = Context>(
    models: { streamSimple: StreamSimple<TContext> },
    options?: PayloadGuardOptions,
): void {
    const underlying = models.streamSimple.bind(models);

    models.streamSimple = (model, context, streamOptions) => {
        const report = guardContextPayload(model, context, options);

        if (report.pruned) {
            options?.log?.(
                `Payload guard trimmed ${model.provider}/${model.id} request from ${formatBytes(report.estimatedBytesBefore)} to ${formatBytes(report.estimatedBytesAfter)} (limit ${formatBytes(report.limitBytes)}; images=${report.imagesPruned}, toolResults=${report.toolResultsTruncated}, turns=${report.turnsDropped}, trimmed=${report.blocksTrimmed}).`,
            );
        }

        return underlying(model, report.context, streamOptions);
    };
}
