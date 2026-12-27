/**
 * Child helper for Bench C (multi-process concurrent writers/readers) and Bench D (SIGKILL durability).
 * Invoked by `bench/storage-bench.ts` via child_process.spawn.
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, type EntryId } from "@earendil-works/pi-durable";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { MdbxStorage } from "../src/server/storage/mdbx-storage.ts";
import { GroupCommitSqliteStorage } from "../src/server/storage/sqlite-group-storage.ts";

const mode = process.argv[2];

function u64be(n: number): Buffer {
    const b = Buffer.allocUnsafe(8);

    b.writeBigUInt64BE(BigInt(n), 0);

    return b;
}

function u64pair(a: number, b: number): Buffer {
    const buf = Buffer.allocUnsafe(16);

    buf.writeBigUInt64BE(BigInt(a), 0);
    buf.writeBigUInt64BE(BigInt(b), 8);

    return buf;
}

if (mode === "crash-writer") {
    const backend = process.argv[3] as "mdbx" | "sqlite-group";
    const targetPath = process.argv[4]!;
    const count = Number(process.argv[5] ?? "200");
    const ctx = BACKGROUND_CONTEXT;

    const storage =
        backend === "mdbx"
            ? await MdbxStorage.open(targetPath, { syncMode: "durable" })
            : await GroupCommitSqliteStorage.open(targetPath, { syncMode: "FULL" });

    // Ensure root conversation exists
    const existing = await storage.conversation(ROOT_CONVERSATION_ID, ctx);

    if (existing === undefined) {
        await commitWrites(
            storage,
            [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }],
            ctx,
        );
    }

    const payload = "p".repeat(384);

    for (let i = 0; i < count; i++) {
        const id = await storage.mintId<EntryId>();

        await commitWrites(
            storage,
            [
                {
                    type: "entry",
                    value: {
                        id,
                        conversationId: ROOT_CONVERSATION_ID,
                        kind: "crash.test",
                        data: { i, payload },
                    },
                },
            ],
            ctx,
        );
        // Synchronous flush of stdout so parent sees ACK strictly after durable commit returned
        process.stdout.write(`ACK ${id}\n`);
    }

    await storage.close(ctx);
    process.exit(0);
} else if (mode === "mp-writer" || mode === "mp-reader") {
    const engine = process.argv[3] as "sqlite-full" | "sqlite-normal" | "mdbx" | "mdbx-nometasync";
    const targetPath = process.argv[4]!;
    const workerId = Number(process.argv[5]!);
    const txns = Number(process.argv[6]!);
    const stopFile = process.argv[7] ?? "";

    const latenciesUs: number[] = [];
    let busyRetries = 0;
    let errors = 0;
    let completed = 0;

    if (engine === "sqlite-full" || engine === "sqlite-normal") {
        const db = new DatabaseSync(targetPath, { timeout: 10_000 });

        db.exec("PRAGMA journal_mode = WAL");
        db.exec(`PRAGMA synchronous = ${engine === "sqlite-full" ? "FULL" : "NORMAL"}`);
        db.exec("PRAGMA busy_timeout = 10000");

        if (mode === "mp-writer") {
            const ins = db.prepare(
                "INSERT INTO mp_entries (id, conv_id, worker_id, payload) VALUES (?, ?, ?, ?)",
            );
            const payload = JSON.stringify({
                workerId,
                role: "assistant",
                text: "x".repeat(420),
            });

            for (let i = 0; i < txns; i++) {
                const id = workerId * 1_000_000 + i + 1;
                const t0 = performance.now();
                let done = false;

                for (let attempt = 0; attempt < 50; attempt++) {
                    try {
                        db.exec("BEGIN IMMEDIATE");
                        ins.run(id, workerId + 1, workerId, payload);
                        db.exec("COMMIT");
                        done = true;
                        break;
                    } catch (err) {
                        try {
                            db.exec("ROLLBACK");
                        } catch {
                            // ignore
                        }

                        const msg = err instanceof Error ? err.message : String(err);

                        if (msg.includes("locked") || msg.includes("busy")) {
                            busyRetries++;
                            continue;
                        }

                        errors++;
                        break;
                    }
                }

                const dtUs = (performance.now() - t0) * 1000;

                if (done) {
                    latenciesUs.push(dtUs);
                    completed++;
                }
            }
        } else {
            const sel = db.prepare("SELECT id, payload FROM mp_entries ORDER BY id DESC LIMIT 50");
            const { existsSync } = await import("node:fs");

            while (!existsSync(stopFile)) {
                const t0 = performance.now();

                try {
                    const rows = sel.all();

                    void rows.length;
                    latenciesUs.push((performance.now() - t0) * 1000);
                    completed++;
                } catch {
                    errors++;
                }
            }
        }

        db.close();
    } else {
        const req = createRequire(import.meta.url);
        const here = dirname(fileURLToPath(import.meta.url));
        const native = req(join(here, "../native/mdbx-node/mdbx_native.node")) as {
            open(
                dir: string,
                syncMode?: number,
                maxReaders?: number,
                sizeUpperMb?: number,
            ): unknown;
            close(handle: unknown): void;
            scan(
                handle: unknown,
                dbi: number,
                lo: Buffer | null,
                hi: Buffer | null,
                reverse: boolean,
                limit: number,
            ): Array<{ key: Buffer; value: Buffer }>;
            commitOpsSync(
                handle: unknown,
                ops: Array<{ dbi: number; op: 0; key: Buffer; value: Buffer }>,
            ): void;
        };
        const syncMode = engine === "mdbx-nometasync" ? 1 : 0;
        const handle = native.open(targetPath, syncMode, 128, 2048);
        const DBI_ENTRIES = 3;
        const DBI_ENTRIES_BY_CONV = 4;

        if (mode === "mp-writer") {
            const payloadBuf = Buffer.from(
                JSON.stringify({
                    workerId,
                    role: "assistant",
                    text: "x".repeat(420),
                }),
                "utf8",
            );

            for (let i = 0; i < txns; i++) {
                const id = workerId * 1_000_000 + i + 1;
                const t0 = performance.now();

                try {
                    native.commitOpsSync(handle, [
                        { dbi: DBI_ENTRIES, op: 0, key: u64be(id), value: payloadBuf },
                        {
                            dbi: DBI_ENTRIES_BY_CONV,
                            op: 0,
                            key: u64pair(workerId + 1, id),
                            value: payloadBuf,
                        },
                    ]);
                    latenciesUs.push((performance.now() - t0) * 1000);
                    completed++;
                } catch {
                    errors++;
                }
            }
        } else {
            const { existsSync } = await import("node:fs");

            while (!existsSync(stopFile)) {
                const t0 = performance.now();

                try {
                    const rows = native.scan(handle, DBI_ENTRIES, null, null, true, 50);

                    void rows.length;
                    latenciesUs.push((performance.now() - t0) * 1000);
                    completed++;
                } catch {
                    errors++;
                }
            }
        }

        native.close(handle);
    }

    process.stdout.write(
        `${JSON.stringify({ mode, engine, workerId, completed, busyRetries, errors, latenciesUs })}\n`,
    );
}
