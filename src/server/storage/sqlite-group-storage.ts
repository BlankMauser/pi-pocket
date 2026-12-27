/**
 * Durable Group-Commit SQLite Storage for `@earendil-works/pi-durable`.
 *
 * 100% file-format compatible with Pi Pocket's existing `pocket.sqlite`:
 * - Writes execute in a dedicated `worker_threads` Worker (`PRAGMA synchronous = FULL` by default),
 *   coalescing all concurrent `commit()` calls that arrive while a `COMMIT` (`fdatasync`) is in flight
 *   into ONE single SQLite `BEGIN IMMEDIATE ... COMMIT` transaction.
 * - Reads execute on a separate WAL read-only `DatabaseSync` connection on the main thread, so reads
 *   never block behind `COMMIT`, `fdatasync`, or WAL checkpoints.
 * - Callers' `receive()` callbacks and Promises settle strictly AFTER the worker confirms `COMMIT` + `fdatasync`.
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { Worker } from "node:worker_threads";
import type { Context, JsonValue } from "@earendil-works/chord";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/chord/sqlite";
import {
    StorageRequestError,
    type CommitResult,
    type ConversationId,
    type ConversationQuery,
    type ConversationRecord,
    type Cursor,
    type DocumentAddress,
    type DocumentId,
    type DocumentPoint,
    type DocumentQuery,
    type DocumentRecord,
    type EntryId,
    type EntryQuery,
    type EntryRecord,
    type Id,
    type Page,
    type Seq,
    type Storage,
    type StorageWrite,
    type StoredDocument,
    type SubmissionId,
    type SubmissionQuery,
    type SubmissionRecord,
    type TaskId,
    type TaskQuery,
    type TaskRecord,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";

type StoredTask = TaskRecord<JsonValue, JsonValue, JsonValue>;
type StoredEntry = { readonly entry: EntryRecord; readonly commitSeq: Seq };

export interface GroupCommitSqliteOptions {
    syncMode?: "FULL" | "NORMAL";
    walAutoCheckpointPages?: number;
    busyTimeoutMs?: number;
}

/** Read-only WAL SqliteDatabase adapter on the main thread (never blocks behind writer fsyncs). */
class ReadOnlySqliteDb implements SqliteDatabase {
    readonly #db: DatabaseSync;
    readonly #stmts = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
    #closed = false;

    constructor(db: DatabaseSync) {
        this.#db = db;
    }

    #stmt(sql: string) {
        let s = this.#stmts.get(sql);

        if (s === undefined) {
            s = this.#db.prepare(sql);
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
        this.#db.exec(sql);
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
        // Read-only WAL snapshot transaction (`BEGIN DEFERRED` never takes a write lock!)
        this.#db.exec("BEGIN");

        try {
            const res = await callback(this);

            this.#db.exec("COMMIT");

            return res;
        } catch (error) {
            try {
                this.#db.exec("ROLLBACK");
            } catch {
                // ignore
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
        this.#db.close();
    }
}

interface QueuedCall {
    batches: readonly (readonly StorageWrite[])[];
    receive: (index: number, seq: Seq) => void;
    resolve: (result: CommitResult) => void;
    reject: (error: unknown) => void;
}

interface WorkerReplyMsg {
    id?: number;
    type?: string;
    ok?: boolean;
    error?: string;
    nextId?: number;
    result?: unknown;
    replies?: Array<{ seqs: number[]; refused?: { name: string; message: string } }>;
}

function reconstructError(info: { name: string; message: string }): Error {
    if (info.name === "StorageRequestError") {
        return new StorageRequestError(info.message);
    }

    const err = new Error(info.message);

    err.name = info.name;

    return err;
}

export class GroupCommitSqliteStorage implements Storage {
    readonly #worker: Worker;
    readonly #reader: SqliteStorage;
    /** Worker-proxied SqliteDatabase serialized with Durable commits (for ColdStore). */
    readonly database: SqliteDatabase;
    readonly #pendingRpc = new Map<
        number,
        { resolve: (msg: WorkerReplyMsg) => void; reject: (err: unknown) => void }
    >();
    #rpcSeq = 1;
    #nextId: number;
    #closed = false;
    #closing: Promise<void> | undefined;
    #queue: QueuedCall[] = [];
    #pumpScheduled = false;
    #inFlight: Promise<void> | undefined;
    #workerTail: Promise<void> = Promise.resolve();
    #syncCount = 0;
    #groupCommits = 0;
    #batchesCommitted = 0;

    private constructor(worker: Worker, reader: SqliteStorage, nextId: number) {
        this.#worker = worker;
        this.#reader = reader;
        this.#nextId = nextId;
        this.database = this.#createDatabaseProxy();
        this.#worker.on("message", (msg: WorkerReplyMsg) => {
            if (msg.id !== undefined) {
                const p = this.#pendingRpc.get(msg.id);

                if (p !== undefined) {
                    this.#pendingRpc.delete(msg.id);

                    if (msg.ok) {
                        p.resolve(msg);
                    } else {
                        p.reject(new Error(msg.error ?? "SQLite worker error"));
                    }
                }
            }
        });
        this.#worker.on("error", (err) => {
            for (const p of this.#pendingRpc.values()) {
                p.reject(err);
            }

            this.#pendingRpc.clear();
        });
    }

    static async open(
        path: string,
        options: GroupCommitSqliteOptions = {},
    ): Promise<GroupCommitSqliteStorage> {
        const workerUrl = new URL("./sqlite-worker-entry.mjs", import.meta.url);
        const worker = new Worker(workerUrl, {
            workerData: {
                path,
                syncMode: options.syncMode ?? "FULL",
                walAutoCheckpointPages: options.walAutoCheckpointPages ?? 1_000,
                busyTimeoutMs: options.busyTimeoutMs ?? 10_000,
            },
        });

        const { nextId } = await new Promise<{ nextId: number }>((resolve, reject) => {
            const onMsg = (msg: WorkerReplyMsg) => {
                if (msg.type === "ready") {
                    cleanup();
                    resolve({ nextId: msg.nextId ?? 1 });
                } else if (msg.type === "initError") {
                    cleanup();
                    reject(new Error(msg.error ?? "SQLite worker failed to initialize"));
                }
            };

            const onErr = (err: Error) => {
                cleanup();
                reject(err);
            };

            const onExit = (code: number) => {
                cleanup();
                reject(new Error(`SQLite worker exited early with code ${code}`));
            };

            const cleanup = () => {
                worker.off("message", onMsg);
                worker.off("error", onErr);
                worker.off("exit", onExit);
            };

            worker.on("message", onMsg);
            worker.on("error", onErr);
            worker.on("exit", onExit);
        });

        // Open a separate WAL reader connection on the main thread (schema already migrated by worker).
        // Enforce PRAGMA query_only = ON after SqliteStorage.open verifies schema metadata.
        try {
            const roRaw = new DatabaseSync(path, {
                timeout: options.busyTimeoutMs ?? 10_000,
            });
            const roDb = new ReadOnlySqliteDb(roRaw);
            const reader = await SqliteStorage.open(roDb);

            roRaw.exec("PRAGMA query_only = ON");

            return new GroupCommitSqliteStorage(worker, reader, nextId);
        } catch (error) {
            await worker.terminate();

            throw error;
        }
    }

    stats() {
        return {
            syncs: this.#syncCount,
            groupCommits: this.#groupCommits,
            batchesCommitted: this.#batchesCommitted,
        };
    }

    #assertOpen(): void {
        if (this.#closed) {
            throw new Error("GroupCommitSqliteStorage is closed");
        }
    }

    #rpc(payload: Record<string, unknown>): Promise<WorkerReplyMsg> {
        const id = this.#rpcSeq++;

        return new Promise((resolve, reject) => {
            this.#pendingRpc.set(id, { resolve, reject });
            this.#worker.postMessage({ id, ...payload });
        });
    }

    async #withWorkerLock<T>(fn: () => Promise<T>): Promise<T> {
        const prev = this.#workerTail;
        let release!: () => void;

        this.#workerTail = new Promise<void>((resolve) => {
            release = resolve;
        });
        await prev;

        try {
            return await fn();
        } finally {
            release();
        }
    }

    async #sqlRpc(
        op: "exec" | "run" | "runCounted" | "get" | "all",
        sql: string,
        params: SqliteValue[],
    ): Promise<unknown> {
        const reply = await this.#rpc({ type: "sql", op, sql, params });

        return reply.result;
    }

    #createDatabaseProxy(): SqliteDatabase {
        const txExecutor: SqliteExecutor = {
            exec: async (sql: string) => {
                await this.#sqlRpc("exec", sql, []);
            },
            run: async (sql: string, ...params: SqliteValue[]) => {
                await this.#sqlRpc("run", sql, params);
            },
            runCounted: async (sql: string, ...params: SqliteValue[]) => {
                return (await this.#sqlRpc("runCounted", sql, params)) as number;
            },
            get: async <T extends object>(sql: string, ...params: SqliteValue[]) => {
                return (await this.#sqlRpc("get", sql, params)) as T | undefined;
            },
            all: async <T extends object>(sql: string, ...params: SqliteValue[]) => {
                return (await this.#sqlRpc("all", sql, params)) as T[];
            },
        };

        return {
            exec: (sql: string) =>
                this.#withWorkerLock(async () => {
                    this.#assertOpen();
                    await this.#sqlRpc("exec", sql, []);
                }),
            run: (sql: string, ...params: SqliteValue[]) =>
                this.#withWorkerLock(async () => {
                    this.#assertOpen();
                    await this.#sqlRpc("run", sql, params);
                }),
            runCounted: (sql: string, ...params: SqliteValue[]) =>
                this.#withWorkerLock(async () => {
                    this.#assertOpen();

                    return (await this.#sqlRpc("runCounted", sql, params)) as number;
                }),
            get: <T extends object>(sql: string, ...params: SqliteValue[]) =>
                this.#withWorkerLock(async () => {
                    this.#assertOpen();

                    return (await this.#sqlRpc("get", sql, params)) as T | undefined;
                }),
            all: <T extends object>(sql: string, ...params: SqliteValue[]) =>
                this.#withWorkerLock(async () => {
                    this.#assertOpen();

                    return (await this.#sqlRpc("all", sql, params)) as T[];
                }),
            transaction: <T>(callback: (tx: SqliteExecutor) => Promise<T>) =>
                this.#withWorkerLock(async () => {
                    this.#assertOpen();
                    await this.#rpc({ type: "txBegin" });

                    try {
                        const result = await callback(txExecutor);

                        await this.#rpc({ type: "txCommit" });

                        return result;
                    } catch (error) {
                        try {
                            await this.#rpc({ type: "txRollback" });
                        } catch {
                            // ignore rollback error
                        }

                        throw error;
                    }
                }),
            close: async () => {
                // Connection lifecycle is owned by GroupCommitSqliteStorage.close().
            },
        };
    }

    async commit(
        batches: readonly (readonly StorageWrite[])[],
        receive: (index: number, seq: Seq) => void,
        _context: Context,
    ): Promise<CommitResult> {
        this.#assertOpen();

        return new Promise<CommitResult>((resolve, reject) => {
            this.#queue.push({ batches, receive, resolve, reject });
            this.#pump();
        });
    }

    #pump(): void {
        if (this.#pumpScheduled || this.#queue.length === 0) {
            return;
        }

        this.#pumpScheduled = true;
        this.#inFlight = this.#withWorkerLock(async () => {
            const group = this.#queue;

            this.#queue = [];

            if (group.length === 0) {
                return;
            }

            await this.#flushGroup(group);
        }).finally(() => {
            this.#pumpScheduled = false;
            this.#inFlight = undefined;

            if (this.#queue.length > 0) {
                this.#pump();
            }
        });
    }

    async #flushGroup(group: QueuedCall[]): Promise<void> {
        let reply: WorkerReplyMsg;

        try {
            reply = await this.#rpc({
                type: "commitGroup",
                calls: group.map((g) => ({ batches: g.batches })),
            });
        } catch (error) {
            for (const g of group) {
                g.reject(error);
            }

            return;
        }

        const replies = reply.replies ?? [];
        let totalStored = 0;

        for (let i = 0; i < group.length; i++) {
            const g = group[i]!;
            const r = replies[i] ?? { seqs: [] };

            totalStored += r.seqs.length;

            // Bump local nextId past any explicitly supplied IDs
            for (const batch of g.batches) {
                for (const w of batch) {
                    const id =
                        w.type === "document.create" || w.type === "document.copy"
                            ? w.record.id
                            : w.type === "document.change" || w.type === "document.retire"
                              ? undefined
                              : w.value.id;

                    if (id !== undefined && id + 1 > this.#nextId) {
                        this.#nextId = id + 1;
                    }
                }
            }

            for (let j = 0; j < r.seqs.length; j++) {
                g.receive(j, r.seqs[j] as unknown as Seq);
            }

            g.resolve(
                r.refused !== undefined
                    ? { stored: r.seqs.length, refused: reconstructError(r.refused) }
                    : { stored: r.seqs.length },
            );
        }

        if (totalStored > 0) {
            this.#syncCount++;
            this.#groupCommits++;
            this.#batchesCommitted += totalStored;
        }
    }

    async mintId<I extends Id<string>>(): Promise<I> {
        this.#assertOpen();

        if (!Number.isSafeInteger(this.#nextId)) {
            throw new Error("ID space is exhausted");
        }

        return this.#nextId++ as unknown as I;
    }

    async conversation(
        id: ConversationId,
        context: Context,
    ): Promise<ConversationRecord | undefined> {
        this.#assertOpen();

        return this.#reader.conversation(id, context);
    }

    async scanConversations(
        query: ConversationQuery,
        limit: number,
        cursor: Cursor | undefined,
        context: Context,
    ): Promise<Page<ConversationRecord, Cursor>> {
        this.#assertOpen();

        return this.#reader.scanConversations(query, limit, cursor, context);
    }

    entry(id: EntryId, context: Context): Promise<StoredEntry | undefined>;
    entry(
        conversationId: ConversationId,
        id: EntryId,
        context: Context,
    ): Promise<StoredEntry | undefined>;
    async entry(
        a: EntryId | ConversationId,
        b: EntryId | Context,
        c?: Context,
    ): Promise<StoredEntry | undefined> {
        this.#assertOpen();

        if (c === undefined) {
            return this.#reader.entry(a as EntryId, b as Context);
        }

        return this.#reader.entry(a as ConversationId, b as EntryId, c);
    }

    async findLatestHeadMarker(
        conversationId: ConversationId,
        atOrBeforeEntryId: EntryId | undefined,
        context: Context,
    ): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
        this.#assertOpen();

        return this.#reader.findLatestHeadMarker(conversationId, atOrBeforeEntryId, context);
    }

    async scanEntries(
        query: EntryQuery,
        limit: number,
        cursor: Cursor | undefined,
        context: Context,
    ): Promise<Page<EntryRecord, Cursor>> {
        this.#assertOpen();

        return this.#reader.scanEntries(query, limit, cursor, context);
    }

    async task(id: TaskId, context: Context): Promise<StoredTask | undefined> {
        this.#assertOpen();

        return this.#reader.task(id, context);
    }

    async scanTasks(
        query: TaskQuery,
        limit: number,
        cursor: Cursor | undefined,
        context: Context,
    ): Promise<Page<StoredTask, Cursor>> {
        this.#assertOpen();

        return this.#reader.scanTasks(query, limit, cursor, context);
    }

    async submission(id: SubmissionId, context: Context): Promise<SubmissionRecord | undefined> {
        this.#assertOpen();

        return this.#reader.submission(id, context);
    }

    async scanSubmissions(
        query: SubmissionQuery,
        limit: number,
        cursor: Cursor | undefined,
        context: Context,
    ): Promise<Page<SubmissionRecord, Cursor>> {
        this.#assertOpen();

        return this.#reader.scanSubmissions(query, limit, cursor, context);
    }

    async submissionByRequest(
        conversationId: ConversationId,
        requestId: string,
        context: Context,
    ): Promise<SubmissionRecord | undefined> {
        this.#assertOpen();

        return this.#reader.submissionByRequest(conversationId, requestId, context);
    }

    async findDocument(
        address: DocumentAddress,
        at: DocumentPoint,
        context: Context,
    ): Promise<DocumentRecord | undefined> {
        this.#assertOpen();

        return this.#reader.findDocument(address, at, context);
    }

    async document(
        id: DocumentId,
        at: DocumentPoint,
        context: Context,
    ): Promise<StoredDocument | undefined> {
        this.#assertOpen();

        return this.#reader.document(id, at, context);
    }

    async scanDocuments(
        query: DocumentQuery,
        limit: number,
        cursor: Cursor | undefined,
        context: Context,
    ): Promise<Page<DocumentRecord, Cursor>> {
        this.#assertOpen();

        return this.#reader.scanDocuments(query, limit, cursor, context);
    }

    close(context: Context): Promise<void> {
        if (this.#closing === undefined) {
            this.#closed = true;
            this.#closing = this.#closeInternal(context);
        }

        return this.#closing;
    }

    async #closeInternal(context: Context): Promise<void> {
        while (this.#inFlight !== undefined || this.#queue.length > 0) {
            if (this.#inFlight !== undefined) {
                await this.#inFlight;
            } else {
                this.#pump();
            }
        }

        await this.#workerTail;
        await this.#reader.close(context);

        try {
            await this.#rpc({ type: "close" });
        } finally {
            await this.#worker.terminate();
        }
    }
}
