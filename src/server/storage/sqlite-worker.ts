/**
 * Dedicated worker thread for `GroupCommitSqliteStorage`.
 *
 * Owns the SQLite WAL writer connection (`PRAGMA synchronous = FULL` by default) off the Node.js main event loop.
 * Coalesces multiple queued `commit()` calls into ONE SQLite `BEGIN IMMEDIATE ... COMMIT` transaction (1 fdatasync)
 * while reusing `@earendil-works/pi-durable`'s exact `SqliteStorage` validation and schema logic.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/chord/sqlite";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import type { Seq, StorageWrite } from "@earendil-works/pi-durable";

interface WorkerInit {
    path: string;
    syncMode: "FULL" | "NORMAL";
    walAutoCheckpointPages: number;
    busyTimeoutMs: number;
}

class WorkerSqliteDb implements SqliteDatabase {
    readonly db: DatabaseSync;
    readonly #stmts = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
    #inOuterTx = false;
    #closed = false;

    constructor(db: DatabaseSync) {
        this.db = db;
    }

    #stmt(sql: string) {
        let s = this.#stmts.get(sql);

        if (s === undefined) {
            s = this.db.prepare(sql);
            this.#stmts.set(sql, s);

            if (this.#stmts.size > 256) {
                const first = this.#stmts.keys().next().value;

                if (first !== undefined) {
                    this.#stmts.delete(first);
                }
            }
        }

        return s;
    }

    async exec(sql: string): Promise<void> {
        this.db.exec(sql);
    }

    async run(sql: string, ...params: SqliteValue[]): Promise<void> {
        this.#stmt(sql).run(...(params as SQLInputValue[]));
    }

    async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
        return Number(this.#stmt(sql).run(...(params as SQLInputValue[])).changes);
    }

    async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
        return this.#stmt(sql).get(...(params as SQLInputValue[])) as T | undefined;
    }

    async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
        return this.#stmt(sql).all(...(params as SQLInputValue[])) as T[];
    }

    async transaction<T>(callback: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
        if (this.#inOuterTx) {
            // Already inside the group-commit BEGIN IMMEDIATE transaction!
            return callback(this);
        }

        this.db.exec("BEGIN IMMEDIATE");

        try {
            const res = await callback(this);

            this.db.exec("COMMIT");

            return res;
        } catch (error) {
            try {
                this.db.exec("ROLLBACK");
            } catch {
                // ignore rollback failure
            }

            throw error;
        }
    }

    async runGroup<T>(callback: () => Promise<T>): Promise<T> {
        this.db.exec("BEGIN IMMEDIATE");
        this.#inOuterTx = true;

        try {
            const res = await callback();

            this.#inOuterTx = false;
            this.db.exec("COMMIT");

            return res;
        } catch (error) {
            this.#inOuterTx = false;

            try {
                this.db.exec("ROLLBACK");
            } catch {
                // ignore rollback failure
            }

            throw error;
        }
    }

    async close(): Promise<void> {
        if (this.#closed) {
            return;
        }

        this.#closed = true;
        this.#stmts.clear();

        try {
            this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        } finally {
            this.db.close();
        }
    }
}

interface CommitCallMsg {
    batches: readonly (readonly StorageWrite[])[];
}

type SqlOp = "exec" | "run" | "runCounted" | "get" | "all";

interface WorkerRequest {
    id: number;
    type: "commitGroup" | "sql" | "txBegin" | "txCommit" | "txRollback" | "close";
    calls?: CommitCallMsg[];
    op?: SqlOp;
    sql?: string;
    params?: SqliteValue[];
}

interface CallReply {
    seqs: number[];
    refused?: { name: string; message: string };
}

async function main() {
    const port = parentPort;

    if (!port) {
        throw new Error("sqlite-worker must run as a worker_thread");
    }

    const init = workerData as WorkerInit;

    if (init.path !== ":memory:") {
        mkdirSync(dirname(init.path), { recursive: true });
    }

    const rawDb = new DatabaseSync(init.path, { timeout: init.busyTimeoutMs });

    rawDb.exec("PRAGMA journal_mode = WAL");
    rawDb.exec(`PRAGMA synchronous = ${init.syncMode}`);
    rawDb.exec(`PRAGMA wal_autocheckpoint = ${init.walAutoCheckpointPages}`);

    const adapter = new WorkerSqliteDb(rawDb);
    const storage = await SqliteStorage.open(adapter);
    const meta = rawDb
        .prepare("SELECT next_id, next_seq FROM durable_metadata WHERE singleton = 1")
        .get() as { next_id: number | string; next_seq: number };

    port.postMessage({
        type: "ready",
        nextId: Number(meta.next_id),
        nextSeq: Number(meta.next_seq),
    });

    const ctx = BACKGROUND_CONTEXT;
    let serial = Promise.resolve();

    const runSqlOp = async (op: SqlOp, sql: string, params: SqliteValue[]): Promise<unknown> => {
        switch (op) {
            case "exec":
                await adapter.exec(sql);

                return undefined;
            case "run":
                await adapter.run(sql, ...params);

                return undefined;
            case "runCounted":
                return await adapter.runCounted(sql, ...params);
            case "get":
                return await adapter.get(sql, ...params);
            case "all":
                return await adapter.all(sql, ...params);
        }
    };

    port.on("message", (msg: WorkerRequest) => {
        serial = serial.then(async () => {
            if (msg.type === "close") {
                try {
                    try {
                        rawDb.exec("ROLLBACK");
                    } catch {
                        // no active transaction
                    }

                    await storage.close(ctx);
                    port.postMessage({ id: msg.id, ok: true });
                } catch (error) {
                    port.postMessage({
                        id: msg.id,
                        ok: false,
                        error: error instanceof Error ? error.message : String(error),
                    });
                }

                return;
            }

            if (msg.type === "sql") {
                try {
                    const result = await runSqlOp(msg.op!, msg.sql!, msg.params ?? []);

                    port.postMessage({ id: msg.id, ok: true, result });
                } catch (error) {
                    port.postMessage({
                        id: msg.id,
                        ok: false,
                        error: error instanceof Error ? error.message : String(error),
                    });
                }

                return;
            }

            if (msg.type === "txBegin") {
                try {
                    rawDb.exec("BEGIN IMMEDIATE");
                    port.postMessage({ id: msg.id, ok: true });
                } catch (error) {
                    port.postMessage({
                        id: msg.id,
                        ok: false,
                        error: error instanceof Error ? error.message : String(error),
                    });
                }

                return;
            }

            if (msg.type === "txCommit") {
                try {
                    rawDb.exec("COMMIT");
                    port.postMessage({ id: msg.id, ok: true });
                } catch (error) {
                    port.postMessage({
                        id: msg.id,
                        ok: false,
                        error: error instanceof Error ? error.message : String(error),
                    });
                }

                return;
            }

            if (msg.type === "txRollback") {
                try {
                    try {
                        rawDb.exec("ROLLBACK");
                    } catch {
                        // SQLite may have already rolled back on statement error
                    }

                    port.postMessage({ id: msg.id, ok: true });
                } catch (error) {
                    port.postMessage({
                        id: msg.id,
                        ok: false,
                        error: error instanceof Error ? error.message : String(error),
                    });
                }

                return;
            }

            if (msg.type === "commitGroup") {
                const calls = msg.calls ?? [];

                try {
                    const replies: CallReply[] = [];

                    await adapter.runGroup(async () => {
                        for (const call of calls) {
                            const seqs: number[] = [];
                            const res = await storage.commit(
                                call.batches,
                                (_idx: number, seq: Seq) => {
                                    seqs.push(Number(seq));
                                },
                                ctx,
                            );

                            if (res.refused !== undefined) {
                                const err = res.refused;

                                replies.push({
                                    seqs,
                                    refused: {
                                        name: err instanceof Error ? err.name : "Error",
                                        message: err instanceof Error ? err.message : String(err),
                                    },
                                });
                            } else {
                                replies.push({ seqs });
                            }
                        }
                    });
                    port.postMessage({ id: msg.id, ok: true, replies });
                } catch (error) {
                    port.postMessage({
                        id: msg.id,
                        ok: false,
                        error: error instanceof Error ? error.message : String(error),
                    });
                }
            }
        });
    });
}

void main().catch((error) => {
    parentPort?.postMessage({
        type: "initError",
        error: error instanceof Error ? error.message : String(error),
    });
    process.exit(1);
});
