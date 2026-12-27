import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, type EntryId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
    commitWrites,
    createStorageConformance,
    seedStorageBenchmark,
    type StorageConformanceAssertions,
} from "@earendil-works/pi-durable/testing";
import { parseStorageBackend } from "../src/server/storage/index.ts";
import { MdbxStorage } from "../src/server/storage/mdbx-storage.ts";
import { migrateSqliteToMdbx } from "../src/server/storage/migrate.ts";
import { GroupCommitSqliteStorage } from "../src/server/storage/sqlite-group-storage.ts";

function matchesPartial(actual: unknown, expected: unknown): boolean {
    if (expected === actual) {
        return true;
    }

    if (
        expected === null ||
        actual === null ||
        typeof expected !== "object" ||
        typeof actual !== "object"
    ) {
        return false;
    }

    if (Array.isArray(expected)) {
        if (!Array.isArray(actual) || actual.length !== expected.length) {
            return false;
        }

        return expected.every((v, i) => matchesPartial(actual[i], v));
    }

    for (const [k, v] of Object.entries(expected as Record<string, unknown>)) {
        if (!matchesPartial((actual as Record<string, unknown>)[k], v)) {
            return false;
        }
    }

    return true;
}

const assertions: StorageConformanceAssertions = {
    ok(value, message) {
        if (message !== undefined) {
            assert.ok(value, message);
        } else {
            assert.ok(value);
        }
    },
    strictEqual(actual, expected) {
        assert.strictEqual(actual, expected);
    },
    deepEqual(actual, expected) {
        assert.deepStrictEqual(actual, expected);
    },
    partialDeepEqual(actual, expected) {
        assert.ok(
            matchesPartial(actual, expected),
            `Expected ${JSON.stringify(actual)} to partially match ${JSON.stringify(expected)}`,
        );
    },
    greaterThan(actual, expected) {
        assert.ok(actual > expected, `Expected ${actual} > ${expected}`);
    },
    async rejects(operation, messageIncludes) {
        await assert.rejects(operation, (err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);

            assert.ok(
                msg.includes(messageIncludes),
                `Expected error "${msg}" to include "${messageIncludes}"`,
            );

            return true;
        });
    },
};

function makeTempDir(prefix: string): string {
    return mkdtempSync(join(tmpdir(), prefix));
}

describe("MdbxStorage official pi-durable conformance", () => {
    const cases = createStorageConformance({
        assertions,
        withStorage: async (use) => {
            const dir = makeTempDir("pocket-mdbx-conf-");
            const storage = await MdbxStorage.open(join(dir, "pocket.mdbx"), {
                syncMode: "safenosync",
            });

            try {
                await use(storage);
            } finally {
                await storage.close(BACKGROUND_CONTEXT);
                rmSync(dir, { recursive: true, force: true });
            }
        },
    });

    for (const tc of cases) {
        it(tc.name, () => tc.run());
    }
});

describe("GroupCommitSqliteStorage official pi-durable conformance", () => {
    const cases = createStorageConformance({
        assertions,
        withStorage: async (use) => {
            const dir = makeTempDir("pocket-sqg-conf-");
            const storage = await GroupCommitSqliteStorage.open(join(dir, "pocket.sqlite"), {
                syncMode: "NORMAL",
            });

            try {
                await use(storage);
            } finally {
                await storage.close(BACKGROUND_CONTEXT);
                rmSync(dir, { recursive: true, force: true });
            }
        },
    });

    for (const tc of cases) {
        it(tc.name, () => tc.run());
    }
});

describe("migrateSqliteToMdbx", () => {
    it("migrates conversations, entries, tasks, submissions, and documents losslessly", async () => {
        const dir = makeTempDir("pocket-migrate-");
        const ctx = BACKGROUND_CONTEXT;
        const sqlitePath = join(dir, "pocket.sqlite");
        const mdbxDir = join(dir, "pocket.mdbx");

        try {
            const sq = await openNodeSqliteStorage(sqlitePath);
            const dataset = await seedStorageBenchmark(sq, {
                name: "migrate-smoke",
                entryCount: 60,
                taskCount: 20,
                documentCount: 15,
            });
            const sqDoc = await sq.document(dataset.exactDocumentId, "current", ctx);
            const sqHist = await sq.document(dataset.historicalDocumentId, dataset.recentAt, ctx);
            const sqEntries = await sq.scanEntries(
                { conversationId: dataset.deepestConversationId, order: "descending" },
                50,
                undefined,
                ctx,
            );

            await sq.close(ctx);

            const summary = await migrateSqliteToMdbx(sqlitePath, mdbxDir);

            assert.ok(summary.conversations > 0);
            assert.ok(summary.entries >= 60);
            assert.ok(summary.tasks >= 20);
            assert.ok(summary.documents >= 15);

            const mdbx = await MdbxStorage.open(mdbxDir, { syncMode: "durable" });

            try {
                const mdDoc = await mdbx.document(dataset.exactDocumentId, "current", ctx);
                const mdHist = await mdbx.document(
                    dataset.historicalDocumentId,
                    dataset.recentAt,
                    ctx,
                );
                const mdEntries = await mdbx.scanEntries(
                    { conversationId: dataset.deepestConversationId, order: "descending" },
                    50,
                    undefined,
                    ctx,
                );

                assert.deepStrictEqual(mdDoc, sqDoc);
                assert.deepStrictEqual(mdHist, sqHist);
                assert.deepStrictEqual(mdEntries, sqEntries);
            } finally {
                await mdbx.close(ctx);
            }
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("GroupCommitSqliteStorage worker database proxy and default selection", () => {
    it("defaults parseStorageBackend to sqlite-group", () => {
        assert.strictEqual(parseStorageBackend(undefined), "sqlite-group");
        assert.strictEqual(parseStorageBackend(""), "sqlite-group");
        assert.strictEqual(parseStorageBackend("sqlite"), "sqlite");
        assert.strictEqual(parseStorageBackend("mdbx"), "mdbx");
    });

    it("serializes database transactions with commits and rolls back cleanly on error", async () => {
        const dir = makeTempDir("pocket-sqg-proxy-");
        const ctx = BACKGROUND_CONTEXT;
        const storage = await GroupCommitSqliteStorage.open(join(dir, "pocket.sqlite"), {
            syncMode: "FULL",
        });

        try {
            await storage.database.exec(
                "CREATE TABLE proxy_test (k TEXT PRIMARY KEY, v INTEGER NOT NULL) STRICT",
            );

            await storage.database.transaction(async (tx) => {
                await tx.run("INSERT INTO proxy_test (k, v) VALUES (?, ?)", "a", 1);

                const changed = await tx.runCounted(
                    "UPDATE proxy_test SET v = ? WHERE k = ?",
                    2,
                    "a",
                );

                assert.strictEqual(changed, 1);
            });

            await assert.rejects(
                storage.database.transaction(async (tx) => {
                    await tx.run("INSERT INTO proxy_test (k, v) VALUES (?, ?)", "b", 99);

                    throw new Error("intentional rollback");
                }),
                /intentional rollback/,
            );

            const rows = await storage.database.all<{ k: string; v: number }>(
                "SELECT k, v FROM proxy_test ORDER BY k",
            );

            assert.deepStrictEqual(rows, [{ k: "a", v: 2 }]);

            // Interleave concurrent Durable commits and worker SQL transactions without overlap errors
            await commitWrites(
                storage,
                [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }],
                ctx,
            );

            await Promise.all([
                ...Array.from({ length: 12 }, async (_, i) => {
                    const id = await storage.mintId<EntryId>();

                    await commitWrites(
                        storage,
                        [
                            {
                                type: "entry",
                                value: {
                                    id,
                                    conversationId: ROOT_CONVERSATION_ID,
                                    kind: "proxy.interleave",
                                    data: { i },
                                },
                            },
                        ],
                        ctx,
                    );
                }),
                ...Array.from({ length: 6 }, (_, i) =>
                    storage.database.transaction(async (tx) => {
                        await tx.run("INSERT INTO proxy_test (k, v) VALUES (?, ?)", `tx-${i}`, i);
                    }),
                ),
            ]);

            const count = await storage.database.get<{ n: number }>(
                "SELECT count(*) AS n FROM proxy_test",
            );

            assert.strictEqual(count?.n, 7);
        } finally {
            await storage.close(ctx);
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
