/**
 * Reports each file edit Pi makes to `ryvlet-git`, with the text before and after it, so a Git commit records which
 * lines which model wrote, and an editor that finds the change in its file (Iris, a studio) knows whose it is. It does
 * nothing on a machine without `ryvlet-git`. A report that fails or takes too long is dropped: it never fails an edit.
 * Off until the owner turns it on: each edit then runs one more command on the session's machine.
 */
import { gzipSync } from "node:zlib";
import { defineExtension, type ToolRegistration, wrapTool } from "@earendil-works/pi-durable";

type ToolApi = Parameters<ToolRegistration["execute"]>[1];
type ToolContext = Parameters<ToolRegistration["execute"]>[2];

const EXTENSION_NAME = "pocket-ryvlet-authorship";
/** A longer report (packed, as base64) is not sent: Linux takes 128 KiB as one word of a command. */
const MAX_REPORT_CHARS = 96 * 1024;
/** A larger file is not read before it is written over. */
const MAX_FILE_BYTES = 4 * 1024 * 1024;
/** Seconds one report may take; the edit's result waits for it. */
const REPORT_TIMEOUT = 5;

/** What `ryvlet-git edit` reads: the parts that an edit replaced, or a whole file (`before` is null for a new one). */
export type Report =
    { edits: { old: string; new: string }[] } | { before: string | null; after: string };

/**
 * The parts an `edit` call replaced. The model's arguments arrive as it wrote them, before the tool repairs them:
 * `edits` may be a JSON string or a single edit, and one more edit may be at the top level.
 */
export function replacedParts(args: Record<string, unknown>): { old: string; new: string }[] {
    let edits: unknown = args.edits ?? [];

    if (typeof edits === "string") {
        try {
            edits = JSON.parse(edits);
        } catch {
            edits = [];
        }
    }

    return [...(Array.isArray(edits) ? edits : [edits]), args].flatMap((edit) => {
        const { oldText, newText } = (edit ?? {}) as { oldText?: unknown; newText?: unknown };

        return typeof oldText === "string" && typeof newText === "string"
            ? [{ old: oldText, new: newText }]
            : [];
    });
}

/** One POSIX shell word. A leading `~/` stays the home folder, as the file tools read it. */
function word(text: string): string {
    const quoted = (part: string) => `'${part.replaceAll("'", "'\\''")}'`;

    return text.startsWith("~/") ? `"$HOME"/${quoted(text.slice(2))}` : quoted(text);
}

/**
 * The command that reports an edit of `path` by `model` in the conversation `run`. The report reaches `ryvlet-git edit`
 * on stdin (packed and as base64, since a command has no stdin of its own here), and only the hashes of its lines are
 * kept. Undefined when there is nothing to report, or too much for one command.
 */
export function reportCommand(
    path: string,
    model: string,
    run: string,
    report: Report,
): string | undefined {
    if ("edits" in report && report.edits.length === 0) {
        return undefined;
    }

    const packed = gzipSync(JSON.stringify(report)).toString("base64");

    if (packed.length > MAX_REPORT_CHARS) {
        return undefined;
    }

    return (
        `command -v ryvlet-git >/dev/null 2>&1 || exit 0; ` +
        `printf %s ${word(packed)} | base64 -d | gzip -d | ` +
        `ryvlet-git edit --tool pi-pocket --model ${word(model)} --run ${word(run)} --path ${word(path)}; true`
    );
}

/** The text of the file that a `write` replaces: null when there is none, undefined when it cannot be read. */
async function textBefore(
    path: string,
    api: ToolApi,
    context: ToolContext,
): Promise<string | null | undefined> {
    // (the environment does not read `~/` as the file tools do, and would say that there is no file)
    if (api.env === undefined || path.startsWith("~")) {
        return undefined;
    }

    const info = await api.env.fileInfo(path, context);

    if (!info.ok) {
        return info.error.code === "not_found" ? null : undefined;
    }

    if (info.value.size > MAX_FILE_BYTES) {
        return undefined;
    }

    const read = await api.env.readTextFile(path, context);

    return read.ok ? read.value : undefined;
}

function reported(tool: ToolRegistration): ToolRegistration {
    return {
        ...tool,
        execute: async (args, api, context) => {
            const call = args as Record<string, unknown>;
            const path = typeof call.path === "string" ? call.path : undefined;
            let before: string | null | undefined;

            if (tool.name === "write" && path !== undefined) {
                before = await textBefore(path, api, context).catch(() => undefined);
            }

            const result = await tool.execute(args, api, context);

            try {
                let report: Report = { edits: [] };

                if (tool.name === "edit") {
                    report = { edits: replacedParts(call) };
                } else if (before !== undefined && typeof call.content === "string") {
                    report = { before, after: call.content };
                }

                const ref = (await api.agent(context)).model;
                const model = ref == null ? "unknown" : `${ref.provider}/${ref.modelId}`;
                const command =
                    path === undefined
                        ? undefined
                        : reportCommand(path, model, String(api.conversationId), report);

                // The environment's own folder is the session's, also on another machine.
                if (command !== undefined) {
                    await api.env?.exec(command, { timeout: REPORT_TIMEOUT }, context);
                }
            } catch {
                // A report that fails costs that edit's attribution, never the edit.
            }

            return result;
        },
    } as ToolRegistration;
}

export default function ryvletAuthorship() {
    return defineExtension({
        name: EXTENSION_NAME,
        wraps: ["edit", "write"].map((name) => wrapTool({ name } as ToolRegistration, reported)),
    });
}
