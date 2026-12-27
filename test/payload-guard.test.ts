import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
    type Api,
    type AssistantMessage,
    type Context,
    type Message,
    type Model,
    normalizeContext,
    type SimpleStreamOptions,
    type SystemMessage,
    type ToolResultMessage,
    type TranscriptContext,
    type UserMessage,
} from "@earendil-works/pi-ai";
import { streamSimple as streamAnthropicSimple } from "@earendil-works/pi-ai/api/anthropic-messages";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { installRequestShaping } from "../src/server/app.ts";
import { shapeRequest } from "../src/server/anthropic-shape.ts";
import { CacheKeeper } from "../src/server/cache-keeper.ts";
import {
    DEFAULT_MAX_REQUEST_BYTES,
    estimateContextWireBytes,
    exactJsonStringBytes,
    guardContextPayload,
    installPayloadGuard,
    MODEL_LIMIT_HEADROOM,
    parseMaxRequestBytes,
    resolveMaxRequestBytes,
    truncateHeadTailJsonBytes,
} from "../src/server/payload-guard.ts";
import {
    cleanUp,
    context as chordContext,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
} from "./helpers.ts";

const baseModel: Model<"anthropic-messages"> = {
    id: "claude-test",
    name: "Claude Test",
    provider: "anthropic",
    api: "anthropic-messages",
    reasoning: true,
    input: ["text", "image"],
    baseUrl: "http://127.0.0.44:9941",
    contextWindow: 200_000,
    maxTokens: 8192,
    compat: { forceAdaptiveThinking: true },
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    promptCache: { short: 300, long: 3600 },
};

function deepFreeze<T>(value: T): T {
    if (value === null || typeof value !== "object") {
        return value;
    }

    for (const child of Object.values(value as Record<string, unknown>)) {
        deepFreeze(child);
    }

    return Object.freeze(value);
}

function makeAssistantToolCall(
    callIds: string[],
    timestamp: number,
    extra?: {
        text?: string;
        thinking?: string;
        thinkingSignature?: string;
        args?: Record<string, string>;
    },
): AssistantMessage {
    const content: AssistantMessage["content"] = [];

    if (extra?.thinking !== undefined) {
        content.push({
            type: "thinking",
            thinking: extra.thinking,
            ...(extra.thinkingSignature === undefined
                ? {}
                : { thinkingSignature: extra.thinkingSignature }),
        });
    }

    if (extra?.text !== undefined) {
        content.push({ type: "text", text: extra.text });
    }

    for (const id of callIds) {
        content.push({
            type: "toolCall",
            id,
            name: "inspect",
            arguments: extra?.args ?? { target: id },
        });
    }

    return {
        role: "assistant",
        content,
        api: baseModel.api,
        provider: baseModel.provider,
        model: baseModel.id,
        usage: {
            input: 100,
            output: 20,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 120,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp,
    };
}

function makeToolResult(
    toolCallId: string,
    content: ToolResultMessage["content"],
    timestamp: number,
): ToolResultMessage {
    return {
        role: "toolResult",
        toolCallId,
        toolName: "inspect",
        content,
        isError: false,
        timestamp,
    };
}

/** Verify every assistant toolCall is immediately followed by its exact matching toolResult(s). */
function assertValidConversationStructure(messages: readonly Message[]): void {
    const nonSystem = messages.filter((m) => m.role !== "system");

    assert.ok(nonSystem.length > 0, "at least one non-system message must remain");
    assert.equal(nonSystem[0]!.role, "user", "first non-system message must have role user");

    let pendingCalls: string[] = [];

    for (const msg of nonSystem) {
        if (msg.role === "assistant") {
            assert.deepEqual(
                pendingCalls,
                [],
                "previous assistant tool calls must all be answered",
            );
            assert.ok(msg.content.length > 0, "assistant content must not be empty");
            pendingCalls = msg.content.flatMap((block) =>
                block.type === "toolCall" ? [block.id] : [],
            );
        } else if (msg.role === "toolResult") {
            assert.ok(
                pendingCalls.includes(msg.toolCallId),
                `toolResult ${msg.toolCallId} must match a preceding assistant toolCall`,
            );
            assert.ok(msg.content.length > 0, "toolResult content must not be empty");
            pendingCalls = pendingCalls.filter((id) => id !== msg.toolCallId);
        } else if (msg.role === "user") {
            assert.deepEqual(pendingCalls, [], "user message must not interrupt open tool calls");

            if (typeof msg.content === "string") {
                assert.ok(msg.content.length > 0, "user string content must not be empty");
            } else {
                assert.ok(msg.content.length > 0, "user block content must not be empty");
            }
        }
    }

    assert.deepEqual(pendingCalls, [], "transcript must not end with unanswered toolCalls");
}

function hasLoneSurrogate(str: string): boolean {
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);

        if (c >= 0xd800 && c <= 0xdbff) {
            const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;

            if (next < 0xdc00 || next > 0xdfff) {
                return true;
            }

            i += 1;
        } else if (c >= 0xdc00 && c <= 0xdfff) {
            return true;
        }
    }

    return false;
}

test("parseMaxRequestBytes and resolveMaxRequestBytes follow configured and model limits", () => {
    const warnings: string[] = [];

    assert.equal(parseMaxRequestBytes(undefined), undefined);
    assert.equal(parseMaxRequestBytes(""), undefined);
    assert.equal(parseMaxRequestBytes("0"), Number.POSITIVE_INFINITY);
    assert.equal(parseMaxRequestBytes("off"), Number.POSITIVE_INFINITY);
    assert.equal(parseMaxRequestBytes("OFF"), Number.POSITIVE_INFINITY);
    assert.equal(parseMaxRequestBytes("67108864"), 67_108_864);
    assert.equal(
        parseMaxRequestBytes("not-a-number", (line) => warnings.push(line)),
        undefined,
    );
    assert.equal(
        parseMaxRequestBytes("-100", (line) => warnings.push(line)),
        undefined,
    );
    assert.equal(warnings.length, 2);

    // Default model with no declared inputLimits uses DEFAULT_MAX_REQUEST_BYTES (64 MiB).
    assert.equal(resolveMaxRequestBytes({}), DEFAULT_MAX_REQUEST_BYTES);

    // Provider with smaller catalog limit (e.g. Anthropic 32 MiB, Google 20 MiB) applies headroom.
    assert.equal(
        resolveMaxRequestBytes({ inputLimits: { maxRequestBytes: 33_554_432 } }),
        Math.floor(33_554_432 * MODEL_LIMIT_HEADROOM),
    );
    assert.equal(
        resolveMaxRequestBytes({ inputLimits: { maxRequestBytes: 20_971_520 } }),
        Math.floor(20_971_520 * MODEL_LIMIT_HEADROOM),
    );

    // Provider with larger catalog limit (e.g. OpenAI 512 MiB) stays capped at DEFAULT_MAX_REQUEST_BYTES.
    assert.equal(
        resolveMaxRequestBytes({ inputLimits: { maxRequestBytes: 536_870_912 } }),
        DEFAULT_MAX_REQUEST_BYTES,
    );

    // Explicit override takes precedence over model limits.
    assert.equal(
        resolveMaxRequestBytes({ inputLimits: { maxRequestBytes: 33_554_432 } }, 100_000_000),
        100_000_000,
    );
});

test("exactJsonStringBytes and truncateHeadTailJsonBytes handle escapes, UTF-8, and chunk boundaries", () => {
    // Surrogate pair placed right across the 65,536-char chunk boundary.
    const boundaryText = `${"a".repeat(65_535)}🚀${'b"\\\n\x00日本語'.repeat(1000)}`;
    const samples = [
        "",
        "plain ascii base64+/=",
        'quotes "and" \\slashes\\ \n\r\t\b\f \x00\x01\x1f',
        "日本語と絵文字🚀🎉",
        "\ud800",
        "\udfff",
        "\ud83dX",
        boundaryText,
    ];

    for (const sample of samples) {
        const expected = Buffer.byteLength(JSON.stringify(sample), "utf8");

        assert.equal(exactJsonStringBytes(sample), expected);
    }

    // Truncation preserves head + tail, stays under exact JSON byte budget, and never splits surrogates.
    const emojiWall = "HEAD_LINE\n" + "🚀🔥日本語\n".repeat(4000) + "TAIL_LINE";
    const emojiUtf8 = Buffer.byteLength(emojiWall, "utf8");
    const truncated = truncateHeadTailJsonBytes(emojiWall, 1024, emojiUtf8, "tool output");

    assert.ok(exactJsonStringBytes(truncated) <= 1024);
    assert.ok(!hasLoneSurrogate(truncated), "truncation must not split UTF-16 surrogate pairs");
    assert.ok(truncated.startsWith("HEAD_LINE"), "head should be preserved");
    assert.ok(truncated.endsWith("TAIL_LINE"), "tail should be preserved");
    assert.match(truncated, /truncated .* of .* tool output/);

    // Control-char heavy string (6 JSON bytes per char) still obeys exact JSON byte cap.
    const controlWall = "\x00".repeat(20_000);
    const truncatedCtrl = truncateHeadTailJsonBytes(controlWall, 512, 20_000, "tool output");

    assert.ok(exactJsonStringBytes(truncatedCtrl) <= 512);

    // Regression: 1 MiB unit boundary where formatBytes(1_048_576) = "1.0 MB" (6 B)
    // but formatBytes(omitted < 1 MiB) = "1023.6 KB" / "1024.0 KB" (9 B).
    for (const size of [1024, 1_048_575, 1_048_576, 1_048_577, 1_048_700]) {
        const wall = "a".repeat(size);

        for (const budget of [512, 256, 180, 64]) {
            const out = truncateHeadTailJsonBytes(wall, budget, size, "tool output");
            const actual = exactJsonStringBytes(out);

            assert.ok(
                actual <= budget,
                `size=${size} budget=${budget} produced ${actual} JSON bytes`,
            );
        }
    }
});

test("Phase 1 skips tiny images that would not save bytes when pruning strictly for byte budget", () => {
    const tiny = "AAAA";
    const big = "B".repeat(20_000);
    const ctx: Context = deepFreeze({
        messages: [
            { role: "system", content: "System", timestamp: 0 },
            {
                role: "user",
                content: [
                    { type: "image", mimeType: "image/png", data: tiny },
                    { type: "image", mimeType: "image/png", data: big },
                ],
                timestamp: 1,
            },
        ],
    });
    const report = guardContextPayload(baseModel, ctx, { maxBytes: 4000 });

    assert.equal(report.pruned, true);
    assert.equal(report.imagesPruned, 1);
    assert.ok(Buffer.byteLength(JSON.stringify(report.context), "utf8") <= 4000);

    const blocks = (report.context.messages[1] as UserMessage).content as {
        type: string;
        data?: string;
    }[];

    assert.equal(
        blocks[0]!.type,
        "image",
        "tiny image must stay intact when placeholder is larger",
    );
    assert.equal(blocks[0]!.data, tiny);
    assert.equal(blocks[1]!.type, "text", "large image must be replaced by placeholder");
});

test("normal small requests take the fast path with zero mutation and identical object reference", () => {
    const ctx: Context = deepFreeze({
        messages: [
            { role: "system", content: "You are helpful.", timestamp: 1 },
            { role: "user", content: "Hello world!", timestamp: 2 },
            {
                role: "assistant",
                content: [{ type: "text", text: "Hi there!" }],
                api: baseModel.api,
                provider: baseModel.provider,
                model: baseModel.id,
                usage: {
                    input: 10,
                    output: 5,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 15,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "stop",
                timestamp: 3,
            },
            { role: "user", content: "Next question?", timestamp: 4 },
        ],
    });

    const report = guardContextPayload(baseModel, ctx);

    assert.equal(report.pruned, false);
    assert.equal(report.context, ctx, "fast path must return exact input reference");
    assert.equal(report.imagesPruned, 0);
    assert.equal(report.toolResultsTruncated, 0);
    assert.equal(report.turnsDropped, 0);
});

test("huge base64 images are pruned oldest-first while preserving recent images and valid tool pairing", () => {
    const img1 = "A".repeat(40_000);
    const img2 = "B".repeat(40_000);
    const img3 = "C".repeat(40_000);
    const img4 = "D".repeat(40_000);
    const ctx: Context = deepFreeze({
        messages: [
            { role: "system", content: "System prompt.", timestamp: 1 },
            {
                role: "user",
                content: [
                    { type: "text", text: "Look at screenshot 1" },
                    { type: "image", mimeType: "image/png", data: img1 },
                ],
                timestamp: 2,
            },
            makeAssistantToolCall(["call_1"], 3),
            makeToolResult("call_1", [{ type: "image", mimeType: "image/jpeg", data: img2 }], 4),
            makeAssistantToolCall(["call_2"], 5),
            makeToolResult(
                "call_2",
                [
                    { type: "text", text: "Screenshot 3" },
                    { type: "image", mimeType: "image/webp", data: img3 },
                ],
                6,
            ),
            {
                role: "user",
                content: [
                    { type: "text", text: "And latest screenshot 4" },
                    { type: "image", mimeType: "image/png", data: img4 },
                ],
                timestamp: 7,
            },
        ],
    });

    // Budget fits ~2 images (100 KB), so oldest 2 images should be pruned and newest 2 preserved.
    const limit = 100_000;
    const report = guardContextPayload(baseModel, ctx, { maxBytes: limit });

    assert.equal(report.pruned, true);
    assert.equal(report.imagesPruned, 2);
    assert.equal(report.toolResultsTruncated, 0);
    assert.equal(report.turnsDropped, 0);
    assert.ok(report.estimatedBytesAfter <= limit);
    assert.ok(
        Buffer.byteLength(JSON.stringify(report.context), "utf8") <= limit,
        "serialized context must fit within byte limit",
    );
    assertValidConversationStructure(report.context.messages);

    // Oldest user image replaced with compact placeholder mentioning MIME type & size.
    const msg1 = report.context.messages[1] as UserMessage;
    const msg1Blocks = msg1.content as { type: string; text?: string }[];

    assert.equal(msg1Blocks[0]!.text, "Look at screenshot 1");
    assert.equal(msg1Blocks[1]!.type, "text");
    assert.match(msg1Blocks[1]!.text!, /Image omitted to fit request size limit/);
    assert.match(msg1Blocks[1]!.text!, /image\/png/);
    assert.match(msg1Blocks[1]!.text!, /KB/);

    // Oldest toolResult image replaced with placeholder while preserving toolCallId & pairing.
    const tr1 = report.context.messages[3] as ToolResultMessage;

    assert.equal(tr1.toolCallId, "call_1");
    assert.equal(tr1.content.length, 1);
    assert.equal(tr1.content[0]!.type, "text");
    assert.match((tr1.content[0] as { text: string }).text, /image\/jpeg/);

    // Newest 2 images (toolResult call_2 and latest user message) stay intact.
    const tr2 = report.context.messages[5] as ToolResultMessage;

    assert.equal(tr2.content[1]!.type, "image");
    assert.equal((tr2.content[1] as { data: string }).data, img3);

    const lastUser = report.context.messages[6] as UserMessage;

    assert.equal((lastUser.content as { type: string }[])[1]!.type, "image");
    assert.equal((lastUser.content as { data: string }[])[1]!.data, img4);

    // Original frozen input must remain completely intact (non-destructive).
    assert.equal(
        ((ctx.messages[1] as UserMessage).content as { type: string }[])[1]!.type,
        "image",
    );
    assert.equal((ctx.messages[3] as ToolResultMessage).content[0]!.type, "image");
});

test("image count cap (maxImages) prunes oldest images even when byte budget has room", () => {
    const smallImg = "A".repeat(256);
    const messages: Message[] = [
        { role: "system", content: "System", timestamp: 0 },
        {
            role: "user",
            content: Array.from({ length: 6 }, () => ({
                type: "image" as const,
                mimeType: "image/png",
                data: smallImg,
            })),
            timestamp: 1,
        },
    ];
    const report = guardContextPayload(baseModel, deepFreeze({ messages }), {
        maxBytes: 1_000_000,
        maxImages: 2,
    });

    assert.equal(report.pruned, true);
    assert.equal(report.imagesPruned, 4);

    const blocks = (report.context.messages[1] as UserMessage).content as { type: string }[];

    assert.deepEqual(
        blocks.map((b) => b.type),
        ["text", "text", "text", "text", "image", "image"],
    );
});

test("non-base64 control-character image payload is caught by exact escape verification", () => {
    // 10 KB of NUL bytes is 10 KB UTF-8, but 60 KB in JSON (\u0000 per byte).
    const adversarial = "\x00".repeat(10_000);
    const ctx: Context = deepFreeze({
        messages: [
            { role: "system", content: "System", timestamp: 0 },
            {
                role: "user",
                content: [{ type: "image", mimeType: "image/png", data: adversarial }],
                timestamp: 1,
            },
        ],
    });
    const report = guardContextPayload(baseModel, ctx, { maxBytes: 20_000 });

    assert.equal(report.pruned, true);
    assert.equal(report.imagesPruned, 1);
    assert.ok(Buffer.byteLength(JSON.stringify(report.context), "utf8") <= 20_000);
});

test("oversized tool outputs are truncated oldest-first with head+tail markers and byte counts", () => {
    const big1 = `FIRST_HEAD\n${"1".repeat(60_000)}\nFIRST_TAIL`;
    const big2 = `SECOND_HEAD\n${"2".repeat(60_000)}\nSECOND_TAIL`;
    const big3 = `THIRD_HEAD\n${"3".repeat(25_000)}\nTHIRD_TAIL`;
    const ctx: Context = deepFreeze({
        messages: [
            { role: "system", content: "System prompt.", timestamp: 1 },
            { role: "user", content: "Run diagnostics", timestamp: 2 },
            makeAssistantToolCall(["c1"], 3),
            makeToolResult("c1", [{ type: "text", text: big1 }], 4),
            makeAssistantToolCall(["c2"], 5),
            makeToolResult("c2", [{ type: "text", text: big2 }], 6),
            makeAssistantToolCall(["c3"], 7),
            makeToolResult("c3", [{ type: "text", text: big3 }], 8),
        ],
    });

    // Limit 45 KB: truncating c1 and c2 frees ~110 KB so newest tool result c3 stays intact!
    const limit = 45_000;
    const report = guardContextPayload(baseModel, ctx, { maxBytes: limit });

    assert.equal(report.pruned, true);
    assert.equal(report.imagesPruned, 0);
    assert.equal(report.toolResultsTruncated, 2);
    assert.equal(report.turnsDropped, 0);
    assert.ok(report.estimatedBytesAfter <= limit);
    assert.ok(Buffer.byteLength(JSON.stringify(report.context), "utf8") <= limit);
    assertValidConversationStructure(report.context.messages);

    const tr1Text = (
        (report.context.messages[3] as ToolResultMessage).content[0] as { text: string }
    ).text;
    const tr2Text = (
        (report.context.messages[5] as ToolResultMessage).content[0] as { text: string }
    ).text;
    const tr3Text = (
        (report.context.messages[7] as ToolResultMessage).content[0] as { text: string }
    ).text;

    assert.ok(tr1Text.startsWith("FIRST_HEAD"));
    assert.ok(tr1Text.endsWith("FIRST_TAIL"));
    assert.match(tr1Text, /truncated .* of .* tool output/);
    assert.ok(tr2Text.startsWith("SECOND_HEAD"));
    assert.ok(tr2Text.endsWith("SECOND_TAIL"));
    assert.equal(tr3Text, big3, "newest tool result fitting within budget must remain untouched");
});

test("Phase 3 drops oldest non-pinned turns atomically while folding mid-convo system updates", () => {
    const messages: Message[] = [
        {
            role: "system",
            content: "Base prompt",
            sections: { env: "v1" },
            toolsAdded: [
                {
                    name: "base_tool",
                    description: "Base",
                    parameters: { type: "object", properties: {} },
                },
            ],
            timestamp: 0,
        },
        { role: "user", content: `Old turn 1: ${"x".repeat(4000)}`, timestamp: 1 },
        makeAssistantToolCall(["old_call_1"], 2, { text: "y".repeat(4000) }),
        makeToolResult("old_call_1", [{ type: "text", text: "z".repeat(400) }], 3),
        // Mid-conversation system update inside the prefix that will be dropped: must be folded!
        {
            role: "system",
            content: "",
            sections: { env: "v2" },
            toolsAdded: [
                {
                    name: "dynamic_tool",
                    description: "Added mid-session",
                    parameters: { type: "object", properties: {} },
                },
            ],
            timestamp: 4,
        },
        { role: "user", content: `Old turn 2: ${"w".repeat(4000)}`, timestamp: 5 },
        makeAssistantToolCall(["old_call_2"], 6, { text: "v".repeat(4000) }),
        makeToolResult("old_call_2", [{ type: "text", text: "u".repeat(400) }], 7),
        { role: "user", content: "Newest user goal: ship the fix", timestamp: 8 },
        makeAssistantToolCall(["new_call_3"], 9, { text: "Checking now" }),
        makeToolResult("new_call_3", [{ type: "text", text: "all green" }], 10),
    ];

    const limit = 8000;
    const report = guardContextPayload(baseModel, deepFreeze({ messages }), { maxBytes: limit });

    assert.equal(report.pruned, true);
    assert.ok(report.turnsDropped >= 2);
    assert.ok(report.estimatedBytesAfter <= limit);
    assert.ok(Buffer.byteLength(JSON.stringify(report.context), "utf8") <= limit);
    assertValidConversationStructure(report.context.messages);

    // Mid-conversation tool declaration and section update survived folding into leading system message.
    const activeTools = getCurrentTools(report.context.messages).map((t) => t.name);

    assert.ok(activeTools.includes("base_tool"));
    assert.ok(activeTools.includes("dynamic_tool"));

    const leadSystem = report.context.messages[0] as SystemMessage;

    assert.equal(leadSystem.role, "system");
    assert.equal(leadSystem.sections?.env, "v2");

    // Newest user prompt and newest tool round are preserved.
    const serialized = JSON.stringify(report.context.messages);

    assert.ok(serialized.includes("Newest user goal: ship the fix"));
    assert.ok(serialized.includes("new_call_3"));
    assert.ok(serialized.includes("all green"));
});

test("Phase 3 inserts synthetic user notice when dropping oldest user turn leaves assistant first", () => {
    const messages: Message[] = [
        { role: "system", content: "System", timestamp: 0 },
        { role: "user", content: `Huge initial paste: ${"P".repeat(20_000)}`, timestamp: 1 },
        makeAssistantToolCall(["c1"], 2, { text: "short reply" }),
        makeToolResult("c1", [{ type: "text", text: "ok" }], 3),
        { role: "user", content: "Follow-up", timestamp: 4 },
    ];
    const limit = 5000;
    const report = guardContextPayload(baseModel, deepFreeze({ messages }), { maxBytes: limit });

    assert.equal(report.pruned, true);
    assert.equal(report.turnsDropped, 1);
    assertValidConversationStructure(report.context.messages);

    const firstNonSystem = report.context.messages.find((m) => m.role !== "system") as UserMessage;

    assert.equal(firstNonSystem.role, "user");
    assert.match(JSON.stringify(firstNonSystem.content), /Earlier conversation history omitted/);
});

test("Phase 4 trims single giant pinned turn (user paste, thinking block, and toolCall arguments)", () => {
    const messages: Message[] = [
        { role: "system", content: "System", timestamp: 0 },
        { role: "user", content: `START_PASTE\n${"Q".repeat(40_000)}\nEND_PASTE`, timestamp: 1 },
        makeAssistantToolCall(["huge_call"], 2, {
            thinking: "T".repeat(30_000),
            thinkingSignature: "sig_opaque_12345",
            text: `ASST_HEAD\n${"R".repeat(30_000)}\nASST_TAIL`,
            args: { file: "big.txt", content: `ARG_HEAD\n${"S".repeat(30_000)}\nARG_TAIL` },
        }),
        makeToolResult("huge_call", [{ type: "text", text: "done" }], 3),
    ];

    const limit = 8000;
    const report = guardContextPayload(baseModel, deepFreeze({ messages }), { maxBytes: limit });

    assert.equal(report.pruned, true);
    assert.ok(report.blocksTrimmed > 0);
    assert.ok(report.estimatedBytesAfter <= limit);
    assert.ok(Buffer.byteLength(JSON.stringify(report.context), "utf8") <= limit);
    assertValidConversationStructure(report.context.messages);

    // Thinking block must be removed whole (never leaving mutated thinking text with an old signature).
    const assistant = report.context.messages.find(
        (m) => m.role === "assistant",
    ) as AssistantMessage;

    assert.equal(
        assistant.content.some((b) => b.type === "thinking"),
        false,
        "oversized signed thinking block must be dropped whole rather than mutated",
    );
    assert.equal(
        assistant.content.some((b) => b.type === "toolCall" && b.id === "huge_call"),
        true,
        "paired toolCall must survive Phase 4 trimming",
    );
});

test("real Anthropic adapter wire body stays strictly under limit and works with CacheKeeper", async (t) => {
    let now = 0;
    let recorded = 0;
    const rawBodies: string[] = [];
    const timers = new Map<ReturnType<typeof setTimeout>, { at: number; fn: () => void }>();
    const keeper = new CacheKeeper({
        now: () => now,
        disabled: () => false,
        conversationOf: async () => 1,
        isRunning: () => true,
        accountFor: () => ({
            check: () => true,
            recordUsage: async () => {
                recorded += 1;
            },
        }),
        setTimer: (fn, ms) => {
            const timer = {} as ReturnType<typeof setTimeout>;

            timers.set(timer, { at: now + ms, fn });

            return timer;
        },
        clearTimer: (timer) => {
            timers.delete(timer);
        },
    });
    const models = {
        streamSimple(m: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) {
            return streamAnthropicSimple(m as Model<"anthropic-messages">, context, options);
        },
    };

    const fetch: typeof globalThis.fetch = async (_url, init) => {
        rawBodies.push(String(init?.body ?? ""));

        const events = [
            {
                type: "message_start",
                message: {
                    id: "msg_1",
                    type: "message",
                    role: "assistant",
                    model: baseModel.id,
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: {
                        input_tokens: 0,
                        output_tokens: 0,
                        cache_read_input_tokens: 50_000,
                        cache_creation_input_tokens: 0,
                    },
                },
            },
            {
                type: "content_block_start",
                index: 0,
                content_block: { type: "tool_use", id: "next_call", name: "inspect", input: {} },
            },
            {
                type: "content_block_delta",
                index: 0,
                delta: { type: "input_json_delta", partial_json: "{}" },
            },
            { type: "content_block_stop", index: 0 },
            {
                type: "message_delta",
                delta: { stop_reason: "tool_use", stop_sequence: null },
                usage: { output_tokens: 1 },
            },
            { type: "message_stop" },
        ];

        return new Response(
            events
                .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
                .join(""),
            { status: 200, headers: { "content-type": "text/event-stream" } },
        );
    };

    const limit = 64 * 1024;
    const logs: string[] = [];

    t.after(() => keeper.close());
    keeper.installPayloadObserver(models);
    installRequestShaping(models, [(payload) => shapeRequest(payload)], () => {});
    keeper.install(models);
    installPayloadGuard(models, { maxBytes: limit, log: (line) => logs.push(line) });

    const imgA = "A".repeat(45_000);
    const imgB = "B".repeat(45_000);
    const imgC = "C".repeat(45_000);
    const transcript = normalizeContext({
        messages: [
            {
                role: "system",
                content: "You are a helpful coding assistant.",
                toolsAdded: [
                    {
                        name: "inspect",
                        description: "Inspect target",
                        parameters: { type: "object", properties: {} },
                    },
                ],
                timestamp: 0,
            },
            {
                role: "user",
                content: [
                    { type: "text", text: "First screenshot" },
                    { type: "image", mimeType: "image/png", data: imgA },
                ],
                timestamp: 1,
            },
            makeAssistantToolCall(["c1"], 2),
            makeToolResult("c1", [{ type: "image", mimeType: "image/jpeg", data: imgB }], 3),
            {
                role: "user",
                content: [
                    { type: "text", text: "Latest screenshot" },
                    { type: "image", mimeType: "image/png", data: imgC },
                ],
                timestamp: 4,
            },
        ],
    });

    const result = await models
        .streamSimple(baseModel, transcript, {
            apiKey: "sk-ant-synthetic",
            fetch,
            sessionId: "payload-guard-anthropic",
            reasoning: "high",
            cacheRetention: "short",
        })
        .result();

    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(result.stopReason, "toolUse");
    assert.equal(rawBodies.length, 1);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /images=2/);

    const realWireBytes = Buffer.byteLength(rawBodies[0]!, "utf8");

    assert.ok(
        realWireBytes <= limit,
        `actual Anthropic wire body (${realWireBytes} bytes) must fit within ${limit} bytes`,
    );

    const parsed = JSON.parse(rawBodies[0]!) as {
        messages: { role: string; content: unknown }[];
    };

    assert.equal(parsed.messages[0]!.role, "user");
    // Newest image (imgC) survived on the wire; oldest two (imgA, imgB) were replaced.
    assert.ok(rawBodies[0]!.includes(imgC));
    assert.ok(!rawBodies[0]!.includes(imgA));
    assert.ok(!rawBodies[0]!.includes(imgB));

    // Fire CacheKeeper warm timer: warm replay must match payload hash and stay under limit.
    assert.equal(timers.size, 1);
    const [handle, timer] = [...timers][0]!;

    timers.delete(handle);
    now = timer.at;
    timer.fn();

    for (let i = 0; i < 100 && recorded === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
    }

    assert.equal(recorded, 1, "CacheKeeper warm must succeed with guarded context");
    assert.equal(rawBodies.length, 2);
    assert.ok(Buffer.byteLength(rawBodies[1]!, "utf8") <= limit);
});

test("PocketApp guards outbound requests without mutating stored conversation history", async (t) => {
    const seenContexts: Context[] = [];
    const logs: string[] = [];
    const faux = scriptedModel((request) => {
        seenContexts.push(request as unknown as Context);

        return fauxAssistantMessage([fauxText("ok")]);
    });
    const limit = 24_000;
    const app = await openApp(faux, join(root, "payload-guard-app"), undefined, undefined, {
        maxRequestBytes: limit,
        log: (line) => logs.push(line),
    });

    t.after(async () => {
        await app.close();
        cleanUp();
    });

    const id = await newSession(app);

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-vision" },
        thinkingLevel: "off",
    });

    // Seed stored history directly with large base64 images so persisted entries exceed `limit`.
    const hugeImg1 = "X".repeat(18_000);
    const hugeImg2 = "Y".repeat(18_000);

    await app.harness.commit(async (tx) => {
        await tx.appendEntry(id, {
            kind: "pi.user",
            model: [
                {
                    role: "user",
                    content: [
                        { type: "text", text: "First persisted image" },
                        { type: "image", mimeType: "image/png", data: hugeImg1 },
                    ],
                    timestamp: Date.now(),
                },
            ],
        });
        await tx.appendEntry(id, {
            kind: "pi.assistant",
            model: [
                {
                    role: "assistant",
                    content: [{ type: "text", text: "Noted first image." }],
                    api: "faux",
                    provider: "faux",
                    model: "faux-vision",
                    usage: {
                        input: 10,
                        output: 5,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens: 15,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    },
                    stopReason: "stop",
                    timestamp: Date.now(),
                },
            ],
        });
        await tx.appendEntry(id, {
            kind: "pi.user",
            model: [
                {
                    role: "user",
                    content: [
                        { type: "text", text: "Second persisted image" },
                        { type: "image", mimeType: "image/jpeg", data: hugeImg2 },
                    ],
                    timestamp: Date.now(),
                },
            ],
        });
        await tx.appendEntry(id, {
            kind: "pi.assistant",
            model: [
                {
                    role: "assistant",
                    content: [{ type: "text", text: "Noted second image." }],
                    api: "faux",
                    provider: "faux",
                    model: "faux-vision",
                    usage: {
                        input: 10,
                        output: 5,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens: 15,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    },
                    stopReason: "stop",
                    timestamp: Date.now(),
                },
            ],
        });
    }, chordContext);

    await say(app, id, "Please summarize what you see");

    assert.ok(seenContexts.length >= 1, "model must receive at least one request");
    const outbound = seenContexts.at(-1)!;
    const outboundBytes = estimateContextWireBytes(outbound, "faux-vision".length, limit);

    assert.ok(
        outboundBytes <= limit,
        `outbound PocketApp request (${outboundBytes} bytes) must fit within ${limit} bytes`,
    );
    assert.ok(
        logs.some((line) => line.includes("Payload guard trimmed")),
        "PocketApp should log when the payload guard trims a request",
    );

    // Persisted history in Pi Durable must still hold both original base64 images intact!
    const storedView = await (await app.conversation(id)).context(chordContext);
    const storedJson = JSON.stringify(storedView.messages);

    assert.ok(storedJson.includes(hugeImg1), "stored entry must keep original first base64 image");
    assert.ok(storedJson.includes(hugeImg2), "stored entry must keep original second base64 image");
});

test("Phase 4 aggressive fallback handles many small blocks in a single pinned message", () => {
    const messages: Message[] = [
        { role: "system", content: "System", timestamp: 0 },
        {
            role: "user",
            content: Array.from({ length: 100 }, (_, i) => ({
                type: "text" as const,
                text: `block-${i}: ${"z".repeat(400)}`,
            })),
            timestamp: 1,
        },
    ];
    const limit = 4000;
    const report = guardContextPayload(baseModel, deepFreeze({ messages }), { maxBytes: limit });

    assert.equal(report.pruned, true);
    assert.ok(report.estimatedBytesAfter <= limit);
    assert.ok(Buffer.byteLength(JSON.stringify(report.context), "utf8") <= limit);
    assertValidConversationStructure(report.context.messages);
});

test("140 MB image burst (>128 MB upstream 413 limit) prunes cleanly in linear time without quadratic stringify", () => {
    // 35 x 4 MB base64 images = ~140 MB (> 128 MB upstream limit, yet only ~48k estimated tokens).
    const chunk4mb = "A".repeat(4 * 1024 * 1024);
    const messages: Message[] = [{ role: "system", content: "System prompt", timestamp: 0 }];

    for (let i = 0; i < 35; i++) {
        messages.push({
            role: "user",
            content: [
                { type: "text", text: `Screenshot ${i}` },
                { type: "image", mimeType: "image/jpeg", data: chunk4mb },
            ],
            timestamp: i + 1,
        });
    }

    const anthropicModel: Model<"anthropic-messages"> = {
        ...baseModel,
        inputLimits: { maxRequestBytes: 33_554_432, images: { maxPerRequest: 600 } },
    };
    const started = performance.now();
    const report = guardContextPayload(anthropicModel, { messages });
    const elapsedMs = performance.now() - started;

    assert.equal(report.pruned, true);
    assert.equal(report.limitBytes, Math.floor(33_554_432 * MODEL_LIMIT_HEADROOM));
    assert.ok(report.estimatedBytesAfter <= report.limitBytes);
    assert.ok(
        report.imagesPruned >= 28,
        `expected oldest images pruned, got ${report.imagesPruned}`,
    );
    assert.equal(report.turnsDropped, 0);
    assertValidConversationStructure(report.context.messages);

    // Newest image must still be intact; oldest image must be replaced by text placeholder.
    const oldest = (report.context.messages[1] as UserMessage).content as {
        type: string;
        text?: string;
    }[];
    const newest = (report.context.messages.at(-1) as UserMessage).content as {
        type: string;
        data?: string;
    }[];

    assert.equal(oldest[1]!.type, "text");
    assert.match(oldest[1]!.text!, /Image omitted to fit request size limit \(image\/jpeg/);
    assert.equal(newest[1]!.type, "image");
    assert.equal(newest[1]!.data, chunk4mb);
    assert.ok(
        elapsedMs < 5000,
        `140 MB prune should finish quickly, took ${elapsedMs.toFixed(1)} ms`,
    );
});
