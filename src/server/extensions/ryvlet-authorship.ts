/**
 * Reports each file edit Pi makes to `ryvlet-git`, so a Git commit records which lines which model wrote. It does
 * nothing on a machine without `ryvlet-git`. A report that fails or takes too long is dropped: it never fails an edit.
 * Off until the owner turns it on: each edit then runs one more command on the session's machine.
 */
import { defineExtension, type ToolRegistration, wrapTool } from "@earendil-works/pi-durable";

const EXTENSION_NAME = "pocket-ryvlet-authorship";
/** A larger text is not reported: it would not fit one command. The commit itself still names its agent. */
const MAX_REPORT_BYTES = 64 * 1024;
/** The most texts of one call that are reported, each with a command of its own. */
const MAX_REPORTS = 16;
/** Seconds one report may take; the edit's result waits for it. */
const REPORT_TIMEOUT = 5;

/**
 * The texts a `write` or `edit` call put into its file. The model's arguments arrive as it wrote them, before the
 * tool repairs them: `edits` may be a JSON string or a single edit, and one more edit may be at the top level.
 */
export function writtenTexts(tool: string, args: Record<string, unknown>): string[] {
    if (tool === "write") {
        return typeof args.content === "string" ? [args.content] : [];
    }

    let edits: unknown = args.edits ?? [];

    if (typeof edits === "string") {
        try {
            edits = JSON.parse(edits);
        } catch {
            edits = [];
        }
    }

    return [...(Array.isArray(edits) ? edits : [edits]), args]
        .map((edit) => (edit as { newText?: unknown } | null)?.newText)
        .filter((text): text is string => typeof text === "string");
}

/** One POSIX shell word. A leading `~/` stays the home folder, as the file tools read it. */
function word(text: string): string {
    const quoted = (part: string) => `'${part.replaceAll("'", "'\\''")}'`;

    return text.startsWith("~/") ? `"$HOME"/${quoted(text.slice(2))}` : quoted(text);
}

/**
 * The commands that report `texts`, written into `path` by `model`, one for each text: it reaches `ryvlet-git spool`
 * on stdin (as base64, since a command has no stdin of its own here), and only its line hashes are kept.
 */
export function reportCommands(path: string, model: string, texts: readonly string[]): string[] {
    return texts
        .filter((text) => text !== "" && Buffer.byteLength(text) <= MAX_REPORT_BYTES)
        .slice(0, MAX_REPORTS)
        .map(
            (text) =>
                `command -v ryvlet-git >/dev/null 2>&1 || exit 0; ` +
                `printf %s ${word(Buffer.from(text).toString("base64"))} | base64 -d | ` +
                `ryvlet-git spool --tool pi-pocket --model ${word(model)} --path ${word(path)}; true`,
        );
}

function reported(tool: ToolRegistration): ToolRegistration {
    return {
        ...tool,
        execute: async (args, api, context) => {
            const result = await tool.execute(args, api, context);

            try {
                const call = args as Record<string, unknown>;
                const ref = (await api.agent(context)).model;
                const model = ref == null ? "unknown" : `${ref.provider}/${ref.modelId}`;
                const commands =
                    typeof call.path === "string"
                        ? reportCommands(call.path, model, writtenTexts(tool.name, call))
                        : [];

                // The environment's own folder is the session's, also on another machine.
                const env = api.env;

                if (env !== undefined) {
                    for (const command of commands) {
                        await env.exec(command, { timeout: REPORT_TIMEOUT }, context);
                    }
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
