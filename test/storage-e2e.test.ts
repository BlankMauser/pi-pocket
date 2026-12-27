// End-to-end PocketApp tests across storage backends (`sqlite`, `sqlite-group`, `mdbx`)
// including tool calls, restart persistence, concurrent multi-session turns, and SQLite->MDBX migration.
import {
    cleanUp,
    context,
    lastText,
    modelTexts,
    newSession,
    openApp,
    root,
    say,
    scriptedModel,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { migrateSqliteToMdbx } from "../src/server/storage/migrate.ts";
import type { StorageBackend } from "../src/server/storage/index.ts";

const route: FauxResponseStep = (ctx) => {
    const { role, text } = lastText(ctx as never);

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`done tool: ${text.slice(0, 60)}`)]);
    }

    if (text.includes("make-artifact")) {
        return fauxAssistantMessage(
            [
                fauxToolCall("artifact", {
                    id: "bench-note",
                    title: "Bench Note",
                    type: "markdown",
                    content: `# Hello\n\nTriggered by: ${text}`,
                }),
            ],
            { stopReason: "toolUse" },
        );
    }

    return fauxAssistantMessage([fauxText(`reply: ${text}`)]);
};

after(() => {
    cleanUp();
});

describe("PocketApp end-to-end storage backends", () => {
    for (const backend of [
        "sqlite",
        "sqlite-group",
        "mdbx",
    ] as const satisfies readonly StorageBackend[]) {
        it(`persists sessions and tool calls across restart on ${backend}`, async () => {
            const dataDir = join(root, `e2e-${backend}`);

            mkdirSync(dataDir, { recursive: true });

            const model1 = scriptedModel(route);
            const app1 = await openApp(model1, dataDir, undefined, undefined, {
                storageBackend: backend,
            });
            let sessionId: Awaited<ReturnType<typeof newSession>>;
            let textsBefore: string[];

            try {
                sessionId = await newSession(app1);
                await say(app1, sessionId, `hello-${backend}`);
                await say(app1, sessionId, `make-artifact-${backend}`);
                textsBefore = await modelTexts(app1, sessionId);
                assert.ok(
                    textsBefore.some((t) => t.includes(`reply: hello-${backend}`)),
                    `expected echo reply in ${backend}`,
                );
                assert.ok(
                    textsBefore.some((t) => t.includes("done tool:")),
                    `expected tool result reply in ${backend}`,
                );
            } finally {
                await app1.close();
            }

            // Reopen the exact same dataDir on a fresh PocketApp instance
            const model2 = scriptedModel(route);
            const app2 = await openApp(model2, dataDir, undefined, undefined, {
                storageBackend: backend,
            });

            try {
                const textsAfter = await modelTexts(app2, sessionId);

                assert.deepStrictEqual(textsAfter, textsBefore);

                // Continue chatting after restart
                await say(app2, sessionId, `after-restart-${backend}`);
                const textsFinal = await modelTexts(app2, sessionId);

                assert.ok(textsFinal.some((t) => t.includes(`reply: after-restart-${backend}`)));
            } finally {
                await app2.close();
            }
        });
    }

    it("migrates a real PocketApp pocket.sqlite to pocket.mdbx and resumes seamlessly", async () => {
        const dataDir = join(root, "e2e-migrate");

        mkdirSync(dataDir, { recursive: true });

        const model1 = scriptedModel(route);
        const app1 = await openApp(model1, dataDir, undefined, undefined, {
            storageBackend: "sqlite",
        });
        let s1: Awaited<ReturnType<typeof newSession>>;
        let s2: Awaited<ReturnType<typeof newSession>>;
        let s1Before: string[];
        let s2Before: string[];

        try {
            s1 = await newSession(app1);
            s2 = await newSession(app1);
            await say(app1, s1, "first session message");
            await say(app1, s1, "make-artifact-migrated");
            await say(app1, s2, "second session message");
            s1Before = await modelTexts(app1, s1);
            s2Before = await modelTexts(app1, s2);
        } finally {
            await app1.close();
        }

        const summary = await migrateSqliteToMdbx(
            join(dataDir, "pocket.sqlite"),
            join(dataDir, "pocket.mdbx"),
        );

        assert.ok(summary.conversations >= 2);
        assert.ok(summary.entries >= 6);

        const model2 = scriptedModel(route);
        const app2 = await openApp(model2, dataDir, undefined, undefined, {
            storageBackend: "mdbx",
        });

        try {
            assert.deepStrictEqual(await modelTexts(app2, s1), s1Before);
            assert.deepStrictEqual(await modelTexts(app2, s2), s2Before);

            // New writes on migrated MDBX continue cleanly without ID/seq collisions
            await say(app2, s2, "post-migration turn");
            const s2After = await modelTexts(app2, s2);

            assert.ok(s2After.some((t) => t.includes("reply: post-migration turn")));
        } finally {
            await app2.close();
        }
    });

    for (const backend of ["sqlite-group", "mdbx"] as const satisfies readonly StorageBackend[]) {
        it(`handles 10 concurrent sessions writing simultaneously on ${backend}`, async () => {
            const dataDir = join(root, `e2e-concurrent-${backend}`);

            mkdirSync(dataDir, { recursive: true });

            const model = scriptedModel(route);
            const app = await openApp(model, dataDir, undefined, undefined, {
                storageBackend: backend,
            });

            try {
                const sessions = await Promise.all(
                    Array.from({ length: 10 }, () => newSession(app)),
                );

                await Promise.all(
                    sessions.map((id, i) => say(app, id, `make-artifact-concurrent-${i}`)),
                );

                for (const id of sessions) {
                    const texts = await modelTexts(app, id);

                    assert.ok(texts.some((t) => t.includes("done tool:")));
                }

                // Verify storage still answers reads cleanly
                const conv = await app.harness.conversation(sessions[0]!, context);

                assert.ok(conv !== undefined);
            } finally {
                await app.close();
            }
        });
    }
});
