/**
 * Native libmdbx (Mithril-mine/libmdbx v0.14.4+) Storage implementation for `@earendil-works/pi-durable`.
 *
 * Design:
 * - Reads run synchronously via lock-free MVCC mmap snapshots (`MDBX_TXN_RDONLY`) and never block on writers
 *   or WAL checkpoints.
 * - Writes coalesce through an async group-commit queue and execute off the Node.js event loop via
 *   `napi_create_async_work` (`MDBX_SYNC_DURABLE` by default). Callers' `receive()` callbacks and Promises
 *   settle strictly AFTER `mdbx_txn_commit()` (`fdatasync`) returns.
 * - Full multi-process safety via libmdbx's shared mmap + robust inter-process mutex in `mdbx.lck`.
 */
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context, JsonValue } from "@earendil-works/chord";
import { apply } from "@earendil-works/chord/delta";
import {
    StorageRequestError,
    type CommitResult,
    type ConversationId,
    type ConversationQuery,
    type ConversationRecord,
    type Cursor,
    type DocumentAddress,
    type DocumentContent,
    type DocumentId,
    type DocumentPoint,
    type DocumentQuery,
    type DocumentRecord,
    type EntryId,
    type EntryQuery,
    type EntryRecord,
    type Id,
    type Page,
    type ScanOrder,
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

type JsonObject = Record<string, JsonValue>;
type StoredTask = TaskRecord<JsonValue, JsonValue, JsonValue>;
type StoredEntry = { readonly entry: EntryRecord; readonly commitSeq: Seq };

// DBI indices matching native/mdbx-node/mdbx_napi.c DBI_NAMES
const DBI_META = 0;
const DBI_RECORD_IDS = 1;
const DBI_CONVERSATIONS = 2;
const DBI_ENTRIES = 3;
const DBI_ENTRIES_BY_CONV = 4;
const DBI_ENTRY_HEADS = 5;
const DBI_TASKS = 6;
const DBI_TASKS_BY_CONV = 7;
const DBI_SUBMISSIONS = 8;
const DBI_SUBS_BY_CONV = 9;
const DBI_SUBS_BY_REQ = 10;
const DBI_DOCUMENTS = 11;
const DBI_DOC_REVS = 12;
const DBI_DOC_BY_ADDR = 13;
const DBI_DOC_BY_SCOPE = 14;

const OP_PUT = 0 as const;
const OP_DEL = 1 as const;
const OP_DEL_PREFIX = 2 as const;

export type MdbxSyncModeName = "durable" | "nometasync" | "safenosync";

export interface MdbxStorageOptions {
    syncMode?: MdbxSyncModeName;
    maxReaders?: number;
    sizeUpperMb?: number;
}

interface NativeWriteOp {
    dbi: number;
    op: 0 | 1 | 2;
    key: Buffer;
    value?: Buffer;
}

interface NativeMdbx {
    version(): string;
    open(dir: string, syncMode?: number, maxReaders?: number, sizeUpperMb?: number): unknown;
    close(handle: unknown): void;
    get(handle: unknown, dbi: number, key: Buffer): Buffer | undefined;
    scan(
        handle: unknown,
        dbi: number,
        lo: Buffer | null,
        hi: Buffer | null,
        reverse: boolean,
        limit: number,
    ): Array<{ key: Buffer; value: Buffer }>;
    readDocument(
        handle: unknown,
        docIdBuf: Buffer,
        upperSeqBuf: Buffer,
    ): { record: Buffer; base: Buffer | null; deltas: Buffer[] } | undefined;
    commitOpsSync(handle: unknown, ops: NativeWriteOp[]): void;
    commitOpsAsync(handle: unknown, ops: NativeWriteOp[]): Promise<void>;
}

let cachedNative: NativeMdbx | undefined;

export function loadNativeMdbx(): NativeMdbx {
    if (cachedNative !== undefined) {
        return cachedNative;
    }

    const here = dirname(fileURLToPath(import.meta.url));
    const addonPath = join(here, "..", "..", "..", "native", "mdbx-node", "mdbx_native.node");
    const require = createRequire(import.meta.url);

    cachedNative = require(addonPath) as NativeMdbx;

    return cachedNative;
}

export function mdbxVersion(): string {
    return loadNativeMdbx().version();
}

const META_KEY = Buffer.from("meta", "utf8");
const MAX_SAFE_U64 = BigInt(Number.MAX_SAFE_INTEGER);

function u64be(n: number): Buffer {
    const b = Buffer.allocUnsafe(8);

    b.writeBigUInt64BE(BigInt(n), 0);

    return b;
}

function readU64be(b: Buffer, offset = 0): number {
    return Number(b.readBigUInt64BE(offset));
}

function u64pair(a: number, b: number): Buffer {
    const out = Buffer.allocUnsafe(16);

    out.writeBigUInt64BE(BigInt(a), 0);
    out.writeBigUInt64BE(BigInt(b), 8);

    return out;
}

function encodeJsonBuf(v: unknown): Buffer {
    return Buffer.from(JSON.stringify(v), "utf8");
}

function parseJsonBuf<T>(b: Buffer): T {
    return JSON.parse(b.toString("utf8")) as T;
}

function encodeIndexed(s: string): string {
    return JSON.stringify(s);
}

function idFrom<I extends Id<string>>(n: number): I {
    return n as unknown as I;
}

function seqFrom(n: number): Seq {
    return n as unknown as Seq;
}

function scopeKey(scope: DocumentRecord["scope"]): string {
    switch (scope.kind) {
        case "session":
            return "session:0";
        case "conversation":
            return `conversation:${scope.conversationId}`;
        case "task":
            return `task:${scope.taskId}`;
    }
}

function addressKey(address: DocumentAddress): string {
    const family = address.key === undefined ? 0 : 1;
    const keyVal = encodeIndexed(address.key ?? "");

    return JSON.stringify([encodeIndexed(address.kind), scopeKey(address.scope), family, keyVal]);
}

function docAddrKeyBuf(addrKey: string, createdAt: number, id: number): Buffer {
    const prefix = Buffer.from(addrKey, "utf8");
    const out = Buffer.allocUnsafe(prefix.length + 1 + 16);

    prefix.copy(out, 0);
    out[prefix.length] = 0;
    out.writeBigUInt64BE(BigInt(createdAt), prefix.length + 1);
    out.writeBigUInt64BE(BigInt(id), prefix.length + 9);

    return out;
}

function docAddrBounds(addrKey: string): { lo: Buffer; hi: Buffer } {
    const prefix = Buffer.from(addrKey, "utf8");
    const lo = Buffer.allocUnsafe(prefix.length + 1 + 16);

    prefix.copy(lo, 0);
    lo[prefix.length] = 0;
    lo.writeBigUInt64BE(0n, prefix.length + 1);
    lo.writeBigUInt64BE(0n, prefix.length + 9);

    const hi = Buffer.allocUnsafe(prefix.length + 1 + 16);

    prefix.copy(hi, 0);
    hi[prefix.length] = 0;
    hi.writeBigUInt64BE(MAX_SAFE_U64, prefix.length + 1);
    hi.writeBigUInt64BE(MAX_SAFE_U64, prefix.length + 9);

    return { lo, hi };
}

function docScopeKeyBuf(scope: DocumentRecord["scope"], id: number): Buffer {
    const prefix = Buffer.from(scopeKey(scope), "utf8");
    const out = Buffer.allocUnsafe(prefix.length + 1 + 8);

    prefix.copy(out, 0);
    out[prefix.length] = 0;
    out.writeBigUInt64BE(BigInt(id), prefix.length + 1);

    return out;
}

function subReqKeyBuf(conversationId: number, requestId: string): Buffer {
    const req = Buffer.from(encodeIndexed(requestId), "utf8");
    const out = Buffer.allocUnsafe(8 + req.length);

    out.writeBigUInt64BE(BigInt(conversationId), 0);
    req.copy(out, 8);

    return out;
}

function encodeDocRev(content: DocumentContent): Buffer {
    const payload =
        content.kind === "base"
            ? JSON.stringify({ kind: "base", version: content.version, content: content.value })
            : JSON.stringify({ kind: "delta", version: content.version, content: content.ops });
    const jsonBuf = Buffer.from(payload, "utf8");
    const out = Buffer.allocUnsafe(1 + jsonBuf.length);

    out[0] = content.kind === "base" ? 0 : 1;
    jsonBuf.copy(out, 1);

    return out;
}

function isAliveAt(record: DocumentRecord, at: DocumentPoint): boolean {
    if (at === "current") {
        return record.retiredAt === undefined;
    }

    return record.createdAt <= at && (record.retiredAt === undefined || at < record.retiredAt);
}

function isCurrentOnly(record: DocumentRecord): boolean {
    return record.scope.kind !== "conversation" || record.history === "latest";
}

function scanStart(
    requested: ScanOrder | undefined,
    cursor: Cursor | undefined,
    fallback: ScanOrder,
): { order: ScanOrder; after: number | undefined } {
    if (requested !== undefined && requested !== "ascending" && requested !== "descending") {
        throw new StorageRequestError(`Invalid scan order: ${String(requested)}`);
    }

    if (cursor === undefined) {
        return { order: requested ?? fallback, after: undefined };
    }

    const after = cursor.after;
    const stored = cursor.order;

    if (typeof after !== "number" || !Number.isSafeInteger(after)) {
        throw new StorageRequestError("Invalid storage cursor");
    }

    if (stored !== undefined && stored !== "ascending" && stored !== "descending") {
        throw new StorageRequestError("Invalid storage cursor");
    }

    const order = (stored as ScanOrder | undefined) ?? fallback;

    if (requested !== undefined && requested !== order) {
        throw new StorageRequestError(
            `The cursor continues a ${order} scan; the query asks for ${requested}`,
        );
    }

    return { order, after };
}

function cursorId(cursor: Cursor | undefined): number | undefined {
    const after = cursor?.after;

    if (after === undefined) {
        return undefined;
    }

    if (typeof after !== "number" || !Number.isSafeInteger(after)) {
        throw new StorageRequestError("Invalid storage cursor");
    }

    return after;
}

function makePage<T extends { readonly id: number }>(
    values: T[],
    limit: number,
    order: ScanOrder = "ascending",
): Page<T, Cursor> {
    const items = values.slice(0, limit);

    if (values.length <= limit) {
        return { items };
    }

    const last = items[items.length - 1]!;

    return { items, next: { after: last.id, order } };
}

function writeId(write: StorageWrite): number | undefined {
    switch (write.type) {
        case "conversation":
        case "entry":
        case "task":
        case "submission":
            return write.value.id;
        case "document.create":
        case "document.copy":
            return write.record.id;
        case "document.change":
        case "document.retire":
            return undefined;
    }
}

interface DocAction {
    create?: Omit<DocumentRecord, "createdAt" | "retiredAt">;
    content?: DocumentContent;
    copy?: { readonly id: DocumentId; readonly at: DocumentPoint };
    retire: boolean;
}

interface StoredDocRev {
    kind: "base" | "delta";
    version: number;
    content: unknown;
}

/** In-memory overlay for staging multiple batches into one atomic libmdbx transaction. */
interface Overlay {
    recordIds: Map<number, string>;
    documents: Map<number, DocumentRecord>;
    /** Per doc id: latest revision seq/version/kind + full staged revisions list (after any clear). */
    docRevsCleared: Set<number>;
    docRevsAdded: Map<number, Array<{ seq: number; rev: StoredDocRev }>>;
    /** addressKey -> current live doc id (or null if retired). */
    currentDocByAddr: Map<string, number | null>;
    tasks: Map<number, StoredTask>;
    submissions: Map<number, SubmissionRecord>;
}

function createOverlay(): Overlay {
    return {
        recordIds: new Map(),
        documents: new Map(),
        docRevsCleared: new Set(),
        docRevsAdded: new Map(),
        currentDocByAddr: new Map(),
        tasks: new Map(),
        submissions: new Map(),
    };
}

interface QueuedCommit {
    batches: readonly (readonly StorageWrite[])[];
    receive: (index: number, seq: Seq) => void;
    resolve: (result: CommitResult) => void;
    reject: (error: unknown) => void;
}

export class MdbxStorage implements Storage {
    readonly #native: NativeMdbx;
    readonly #handle: unknown;
    readonly dir: string;
    #nextId: number;
    #nextSeq: number;
    #closed = false;
    #closing: Promise<void> | undefined;
    #queue: QueuedCommit[] = [];
    #inFlight: Promise<void> | undefined;
    #syncCount = 0;
    #groupCommits = 0;
    #batchesCommitted = 0;

    private constructor(
        native: NativeMdbx,
        handle: unknown,
        dir: string,
        nextId: number,
        nextSeq: number,
    ) {
        this.#native = native;
        this.#handle = handle;
        this.dir = dir;
        this.#nextId = nextId;
        this.#nextSeq = nextSeq;
    }

    static async open(dir: string, options: MdbxStorageOptions = {}): Promise<MdbxStorage> {
        mkdirSync(dir, { recursive: true });
        const native = loadNativeMdbx();
        const modeNum =
            options.syncMode === "nometasync" ? 1 : options.syncMode === "safenosync" ? 2 : 0;
        const handle = native.open(
            dir,
            modeNum,
            options.maxReaders ?? 512,
            options.sizeUpperMb ?? 4096,
        );

        try {
            const metaBuf = native.get(handle, DBI_META, META_KEY);
            let nextId = 2;
            let nextSeq = 1;

            if (metaBuf !== undefined) {
                const m = parseJsonBuf<{ nextId: number; nextSeq: number }>(metaBuf);

                nextId = m.nextId;
                nextSeq = m.nextSeq;
            } else {
                native.commitOpsSync(handle, [
                    {
                        dbi: DBI_META,
                        op: OP_PUT,
                        key: META_KEY,
                        value: encodeJsonBuf({ nextId, nextSeq }),
                    },
                ]);
            }

            return new MdbxStorage(native, handle, dir, nextId, nextSeq);
        } catch (error) {
            try {
                native.close(handle);
            } catch {
                // Preserve original error
            }

            throw error;
        }
    }

    /** Diagnostic counters for benchmarking group-commit coalescing. */
    stats() {
        return {
            syncs: this.#syncCount,
            groupCommits: this.#groupCommits,
            batchesCommitted: this.#batchesCommitted,
        };
    }

    #assertOpen(): void {
        if (this.#closed) {
            throw new Error("MdbxStorage is closed");
        }
    }

    commit(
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
        if (this.#inFlight !== undefined || this.#queue.length === 0) {
            return;
        }

        const group = this.#queue;

        this.#queue = [];
        this.#inFlight = this.#flushGroup(group).finally(() => {
            this.#inFlight = undefined;
            this.#pump();
        });
    }

    async #flushGroup(group: QueuedCommit[]): Promise<void> {
        // Refresh meta from disk to stay consistent if another process wrote to this MDBX env.
        const metaBuf = this.#native.get(this.#handle, DBI_META, META_KEY);

        if (metaBuf !== undefined) {
            const m = parseJsonBuf<{ nextId: number; nextSeq: number }>(metaBuf);

            this.#nextId = Math.max(this.#nextId, m.nextId);
            this.#nextSeq = Math.max(this.#nextSeq, m.nextSeq);
        }

        const overlay = createOverlay();
        const ops: NativeWriteOp[] = [];
        let candidateNextId = this.#nextId;
        let nextSeq = this.#nextSeq;

        interface CallOutcome {
            item: QueuedCommit;
            seqs: Seq[];
            refused?: unknown;
        }
        const outcomes: CallOutcome[] = [];

        for (const item of group) {
            const seqs: Seq[] = [];
            let refused: unknown;
            let hasRefused = false;

            for (const writes of item.batches) {
                let actions: Map<number, DocAction>;

                try {
                    actions = this.#prepareDocumentActions(writes);
                    this.#checkGlobalIds(overlay, writes);
                    this.#checkDocumentActions(overlay, actions);
                    this.#resolveCopies(overlay, actions);
                } catch (error) {
                    refused = error;
                    hasRefused = true;
                    break;
                }

                const seq = seqFrom(nextSeq++);

                this.#stageBatch(overlay, ops, writes, actions, seq);
                seqs.push(seq);

                for (const w of writes) {
                    const id = writeId(w);

                    if (id !== undefined && id + 1 > candidateNextId) {
                        candidateNextId = id + 1;
                    }
                }
            }

            outcomes.push(hasRefused ? { item, seqs, refused } : { item, seqs });
        }

        const totalBatches = outcomes.reduce((sum, o) => sum + o.seqs.length, 0);

        if (totalBatches > 0) {
            ops.push({
                dbi: DBI_META,
                op: OP_PUT,
                key: META_KEY,
                value: encodeJsonBuf({ nextId: candidateNextId, nextSeq }),
            });

            try {
                // Executes off the Node.js event loop on libuv worker thread with full MDBX_SYNC_DURABLE fsync!
                await this.#native.commitOpsAsync(this.#handle, ops);
            } catch (error) {
                for (const o of outcomes) {
                    o.item.reject(error);
                }

                return;
            }

            this.#nextId = Math.max(this.#nextId, candidateNextId);
            this.#nextSeq = nextSeq;
            this.#syncCount++;
            this.#groupCommits++;
            this.#batchesCommitted += totalBatches;
        }

        // Durable on disk: now notify callers in exact order.
        for (const o of outcomes) {
            for (let i = 0; i < o.seqs.length; i++) {
                o.item.receive(i, o.seqs[i]!);
            }

            o.item.resolve(
                o.refused !== undefined
                    ? { stored: o.seqs.length, refused: o.refused }
                    : { stored: o.seqs.length },
            );
        }
    }

    #getRecordType(overlay: Overlay, id: number): string | undefined {
        const fromOverlay = overlay.recordIds.get(id);

        if (fromOverlay !== undefined) {
            return fromOverlay;
        }

        const b = this.#native.get(this.#handle, DBI_RECORD_IDS, u64be(id));

        return b === undefined ? undefined : b.toString("utf8");
    }

    #getDocumentRecord(overlay: Overlay, id: number): DocumentRecord | undefined {
        const fromOverlay = overlay.documents.get(id);

        if (fromOverlay !== undefined) {
            return fromOverlay;
        }

        const b = this.#native.get(this.#handle, DBI_DOCUMENTS, u64be(id));

        return b === undefined ? undefined : parseJsonBuf<DocumentRecord>(b);
    }

    #getCurrentDocumentId(overlay: Overlay, address: DocumentAddress): number | undefined {
        const key = addressKey(address);

        if (overlay.currentDocByAddr.has(key)) {
            const v = overlay.currentDocByAddr.get(key);

            return v === null ? undefined : v;
        }

        const { lo, hi } = docAddrBounds(key);
        const rows = this.#native.scan(this.#handle, DBI_DOC_BY_ADDR, lo, hi, true, 0);

        for (const row of rows) {
            const id = readU64be(row.value);
            const rec = this.#getDocumentRecord(overlay, id);

            if (rec !== undefined && rec.retiredAt === undefined) {
                return id;
            }
        }

        return undefined;
    }

    #getLatestDocRevVersion(overlay: Overlay, id: number): number | undefined {
        const added = overlay.docRevsAdded.get(id);

        if (added !== undefined && added.length > 0) {
            return added[added.length - 1]!.rev.version;
        }

        if (overlay.docRevsCleared.has(id)) {
            return undefined;
        }

        const rows = this.#native.scan(
            this.#handle,
            DBI_DOC_REVS,
            u64pair(id, 0),
            u64pair(id, Number.MAX_SAFE_INTEGER),
            true,
            1,
        );

        if (rows.length === 0) {
            return undefined;
        }

        const rev = parseJsonBuf<StoredDocRev>(rows[0]!.value.subarray(1));

        return rev.version;
    }

    #materializeWithOverlay(
        overlay: Overlay,
        id: number,
        at: DocumentPoint,
    ): StoredDocument | undefined {
        const record = this.#getDocumentRecord(overlay, id);

        if (record === undefined) {
            return undefined;
        }

        if (at !== "current" && isCurrentOnly(record)) {
            throw new StorageRequestError(`Document ${id} does not retain historical content`);
        }

        if (!isAliveAt(record, at)) {
            return undefined;
        }

        const upper = at === "current" ? Number.MAX_SAFE_INTEGER : at;

        // Gather revisions from disk (unless cleared in overlay) + overlay additions <= upper
        const revs: Array<{ seq: number; rev: StoredDocRev }> = [];

        if (!overlay.docRevsCleared.has(id)) {
            const diskRows = this.#native.scan(
                this.#handle,
                DBI_DOC_REVS,
                u64pair(id, 0),
                u64pair(id, upper),
                false,
                0,
            );

            for (const row of diskRows) {
                const seq = readU64be(row.key, 8);

                revs.push({ seq, rev: parseJsonBuf<StoredDocRev>(row.value.subarray(1)) });
            }
        }

        const added = overlay.docRevsAdded.get(id);

        if (added !== undefined) {
            for (const entry of added) {
                if (entry.seq <= upper) {
                    revs.push(entry);
                }
            }
        }

        revs.sort((a, b) => a.seq - b.seq);

        let baseIdx = -1;

        for (let i = revs.length - 1; i >= 0; i--) {
            if (revs[i]!.rev.kind === "base") {
                baseIdx = i;
                break;
            }
        }

        if (baseIdx === -1) {
            throw new Error(`Document ${id} is missing a required base`);
        }

        const base = revs[baseIdx]!.rev;
        let value = structuredClone(base.content) as JsonObject;
        let deltasSinceBase = 0;

        for (let i = baseIdx + 1; i < revs.length; i++) {
            const r = revs[i]!.rev;

            if (r.kind !== "delta" || r.version !== base.version) {
                throw new Error(`Document ${id} crosses a stored version boundary without a base`);
            }

            value = apply(value, r.content as never) as JsonObject;
            deltasSinceBase++;
        }

        return { record, version: base.version, value, deltasSinceBase };
    }

    #checkGlobalIds(overlay: Overlay, writes: readonly StorageWrite[]): void {
        const claimed = new Map<number, string>();

        for (const write of writes) {
            if (write.type === "document.change" || write.type === "document.retire") {
                continue;
            }

            const isDoc = write.type === "document.create" || write.type === "document.copy";
            const table = isDoc ? "document" : write.type;
            const id = isDoc ? write.record.id : write.value.id;
            const existing = this.#getRecordType(overlay, id);
            const earlier = claimed.get(id);

            if (table === "conversation" || table === "entry" || table === "document") {
                if (existing !== undefined) {
                    throw new Error(`ID ${id} already belongs to ${existing}`);
                }

                if (earlier !== undefined) {
                    throw new Error(`ID ${id} is written more than once`);
                }
            } else {
                if (existing !== undefined && existing !== table) {
                    throw new Error(`ID ${id} already belongs to ${existing}`);
                }

                if (earlier !== undefined && earlier !== table) {
                    throw new Error(`ID ${id} is written as two record types`);
                }
            }

            claimed.set(id, table);
        }
    }

    #prepareDocumentActions(writes: readonly StorageWrite[]): Map<number, DocAction> {
        const actions = new Map<number, DocAction>();

        for (const write of writes) {
            if (
                write.type !== "document.create" &&
                write.type !== "document.copy" &&
                write.type !== "document.change" &&
                write.type !== "document.retire"
            ) {
                continue;
            }

            const id =
                write.type === "document.create" || write.type === "document.copy"
                    ? write.record.id
                    : write.id;
            let action = actions.get(id);

            if (action === undefined) {
                action = { retire: false };
                actions.set(id, action);
            }

            switch (write.type) {
                case "document.create":
                    if (
                        action.create !== undefined ||
                        action.content !== undefined ||
                        action.copy !== undefined
                    ) {
                        throw new Error(`Document ${id} has more than one content command`);
                    }

                    action.create = write.record;
                    action.content = write.content;
                    break;
                case "document.copy":
                    if (
                        action.create !== undefined ||
                        action.content !== undefined ||
                        action.copy !== undefined
                    ) {
                        throw new Error(`Document ${id} has more than one content command`);
                    }

                    action.create = write.record;
                    action.copy = write.source;
                    break;
                case "document.change":
                    if (action.content !== undefined || action.copy !== undefined) {
                        throw new Error(`Document ${id} has more than one content command`);
                    }

                    action.content = write.content;
                    break;
                case "document.retire":
                    if (action.retire) {
                        throw new Error(`Document ${id} is retired more than once`);
                    }

                    action.retire = true;
                    break;
            }
        }

        return actions;
    }

    #checkDocumentActions(overlay: Overlay, actions: Map<number, DocAction>): void {
        const liveCounts = new Map<string, number>();

        for (const [id, action] of actions) {
            if (action.copy !== undefined && actions.has(action.copy.id)) {
                throw new Error(`Document copy ${id} source is changed in the copy batch`);
            }

            const existing = this.#getDocumentRecord(overlay, id);

            if (action.create === undefined && existing === undefined) {
                throw new Error(`Unknown document: ${id}`);
            }

            if (action.create !== undefined && existing !== undefined) {
                throw new Error(`Document ${id} already exists`);
            }

            if (existing?.retiredAt !== undefined) {
                throw new Error(`Document ${id} is retired`);
            }

            if (action.content?.kind === "delta") {
                const prevVersion = this.#getLatestDocRevVersion(overlay, id);

                if (prevVersion === undefined) {
                    throw new Error(`Document ${id} delta has no base`);
                }

                if (prevVersion !== action.content.version) {
                    throw new Error(`Document ${id} version transition requires a base`);
                }
            }

            const record = action.create ?? existing!;
            const key = addressKey(record);
            let live = liveCounts.get(key);

            if (live === undefined) {
                live = this.#getCurrentDocumentId(overlay, record) === undefined ? 0 : 1;
            }

            if (action.retire && existing !== undefined) {
                live--;
            }

            if (action.create !== undefined && !action.retire) {
                live++;
            }

            liveCounts.set(key, live);
        }

        for (const live of liveCounts.values()) {
            if (live > 1) {
                throw new Error("Document address already has a current incarnation");
            }
        }
    }

    #resolveCopies(overlay: Overlay, actions: Map<number, DocAction>): void {
        for (const [id, action] of actions) {
            if (action.copy === undefined) {
                continue;
            }

            try {
                const stored = this.#materializeWithOverlay(
                    overlay,
                    action.copy.id,
                    action.copy.at,
                );

                if (stored === undefined) {
                    throw new Error(`Fork source document ${action.copy.id} cannot be read`);
                }

                const create = action.create!;

                if (
                    stored.record.scope.kind !== "conversation" ||
                    create.scope.kind !== "conversation" ||
                    stored.record.kind !== create.kind ||
                    stored.record.key !== create.key ||
                    stored.record.history !== create.history ||
                    stored.record.fork !== create.fork
                ) {
                    throw new Error(
                        `Fork source document ${action.copy.id} does not match the copied record`,
                    );
                }

                action.content = { kind: "base", version: stored.version, value: stored.value };
            } catch (error) {
                throw new Error(`Document copy ${id} was rejected`, { cause: error });
            }
        }
    }

    #stageBatch(
        overlay: Overlay,
        ops: NativeWriteOp[],
        writes: readonly StorageWrite[],
        actions: Map<number, DocAction>,
        seq: Seq,
    ): void {
        const claim = (id: number, type: string) => {
            if (overlay.recordIds.get(id) !== type) {
                overlay.recordIds.set(id, type);
                ops.push({
                    dbi: DBI_RECORD_IDS,
                    op: OP_PUT,
                    key: u64be(id),
                    value: Buffer.from(type, "utf8"),
                });
            }
        };

        for (const write of writes) {
            switch (write.type) {
                case "conversation": {
                    claim(write.value.id, "conversation");
                    ops.push({
                        dbi: DBI_CONVERSATIONS,
                        op: OP_PUT,
                        key: u64be(write.value.id),
                        value: encodeJsonBuf(write.value),
                    });
                    break;
                }

                case "entry": {
                    claim(write.value.id, "entry");
                    const recBuf = encodeJsonBuf(write.value);

                    ops.push({
                        dbi: DBI_ENTRIES,
                        op: OP_PUT,
                        key: u64be(write.value.id),
                        value: encodeJsonBuf({ commitSeq: seq, record: write.value }),
                    });
                    ops.push({
                        dbi: DBI_ENTRIES_BY_CONV,
                        op: OP_PUT,
                        key: u64pair(write.value.conversationId, write.value.id),
                        value: recBuf,
                    });

                    if (write.value.head !== undefined) {
                        ops.push({
                            dbi: DBI_ENTRY_HEADS,
                            op: OP_PUT,
                            key: u64pair(write.value.conversationId, write.value.id),
                            value: recBuf,
                        });
                    }

                    break;
                }

                case "task": {
                    claim(write.value.id, "task");
                    const prev =
                        overlay.tasks.get(write.value.id) ??
                        (() => {
                            const b = this.#native.get(
                                this.#handle,
                                DBI_TASKS,
                                u64be(write.value.id),
                            );

                            return b === undefined ? undefined : parseJsonBuf<StoredTask>(b);
                        })();

                    if (prev !== undefined && prev.conversationId !== write.value.conversationId) {
                        ops.push({
                            dbi: DBI_TASKS_BY_CONV,
                            op: OP_DEL,
                            key: u64pair(prev.conversationId, prev.id),
                        });
                    }

                    overlay.tasks.set(write.value.id, write.value);
                    const recBuf = encodeJsonBuf(write.value);

                    ops.push({
                        dbi: DBI_TASKS,
                        op: OP_PUT,
                        key: u64be(write.value.id),
                        value: recBuf,
                    });
                    ops.push({
                        dbi: DBI_TASKS_BY_CONV,
                        op: OP_PUT,
                        key: u64pair(write.value.conversationId, write.value.id),
                        value: recBuf,
                    });
                    break;
                }

                case "submission": {
                    claim(write.value.id, "submission");
                    const prev =
                        overlay.submissions.get(write.value.id) ??
                        (() => {
                            const b = this.#native.get(
                                this.#handle,
                                DBI_SUBMISSIONS,
                                u64be(write.value.id),
                            );

                            return b === undefined ? undefined : parseJsonBuf<SubmissionRecord>(b);
                        })();

                    if (prev !== undefined) {
                        if (prev.conversationId !== write.value.conversationId) {
                            ops.push({
                                dbi: DBI_SUBS_BY_CONV,
                                op: OP_DEL,
                                key: u64pair(prev.conversationId, prev.id),
                            });
                        }

                        if (
                            prev.requestId !== undefined &&
                            (prev.conversationId !== write.value.conversationId ||
                                prev.requestId !== write.value.requestId)
                        ) {
                            ops.push({
                                dbi: DBI_SUBS_BY_REQ,
                                op: OP_DEL,
                                key: subReqKeyBuf(prev.conversationId, prev.requestId),
                            });
                        }
                    }

                    overlay.submissions.set(write.value.id, write.value);
                    const recBuf = encodeJsonBuf(write.value);

                    ops.push({
                        dbi: DBI_SUBMISSIONS,
                        op: OP_PUT,
                        key: u64be(write.value.id),
                        value: recBuf,
                    });
                    ops.push({
                        dbi: DBI_SUBS_BY_CONV,
                        op: OP_PUT,
                        key: u64pair(write.value.conversationId, write.value.id),
                        value: recBuf,
                    });

                    if (write.value.requestId !== undefined) {
                        ops.push({
                            dbi: DBI_SUBS_BY_REQ,
                            op: OP_PUT,
                            key: subReqKeyBuf(write.value.conversationId, write.value.requestId),
                            value: u64be(write.value.id),
                        });
                    }

                    break;
                }

                case "document.create":
                case "document.copy":
                case "document.change":
                case "document.retire":
                    break;
            }
        }

        for (const [id, action] of actions) {
            const content = action.content;
            let record: DocumentRecord;

            if (action.create !== undefined) {
                record = {
                    ...action.create,
                    createdAt: seq,
                    ...(action.retire ? { retiredAt: seq } : {}),
                } as DocumentRecord;
                claim(id, "document");
                overlay.documents.set(id, record);
                const addrKey = addressKey(record);

                if (!action.retire) {
                    overlay.currentDocByAddr.set(addrKey, id);
                }

                const recBuf = encodeJsonBuf(record);

                ops.push({ dbi: DBI_DOCUMENTS, op: OP_PUT, key: u64be(id), value: recBuf });
                ops.push({
                    dbi: DBI_DOC_BY_ADDR,
                    op: OP_PUT,
                    key: docAddrKeyBuf(addrKey, seq, id),
                    value: u64be(id),
                });
                ops.push({
                    dbi: DBI_DOC_BY_SCOPE,
                    op: OP_PUT,
                    key: docScopeKeyBuf(record.scope, id),
                    value: recBuf,
                });
            } else {
                record = this.#getDocumentRecord(overlay, id)!;
            }

            if (content !== undefined) {
                if (content.kind === "base" && isCurrentOnly(record)) {
                    overlay.docRevsCleared.add(id);
                    overlay.docRevsAdded.delete(id);
                    ops.push({ dbi: DBI_DOC_REVS, op: OP_DEL_PREFIX, key: u64be(id) });
                }

                const revObj: StoredDocRev =
                    content.kind === "base"
                        ? { kind: "base", version: content.version, content: content.value }
                        : { kind: "delta", version: content.version, content: content.ops };
                let list = overlay.docRevsAdded.get(id);

                if (list === undefined) {
                    list = [];
                    overlay.docRevsAdded.set(id, list);
                }

                list.push({ seq, rev: revObj });
                ops.push({
                    dbi: DBI_DOC_REVS,
                    op: OP_PUT,
                    key: u64pair(id, seq),
                    value: encodeDocRev(content),
                });
            }

            if (action.retire) {
                if (action.create === undefined) {
                    record = { ...record, retiredAt: seq };
                    overlay.documents.set(id, record);
                    const addrKey = addressKey(record);

                    if (
                        overlay.currentDocByAddr.get(addrKey) === id ||
                        !overlay.currentDocByAddr.has(addrKey)
                    ) {
                        overlay.currentDocByAddr.set(addrKey, null);
                    }

                    const recBuf = encodeJsonBuf(record);

                    ops.push({ dbi: DBI_DOCUMENTS, op: OP_PUT, key: u64be(id), value: recBuf });
                    ops.push({
                        dbi: DBI_DOC_BY_SCOPE,
                        op: OP_PUT,
                        key: docScopeKeyBuf(record.scope, id),
                        value: recBuf,
                    });
                }

                if (isCurrentOnly(record)) {
                    overlay.docRevsCleared.add(id);
                    overlay.docRevsAdded.delete(id);
                    ops.push({ dbi: DBI_DOC_REVS, op: OP_DEL_PREFIX, key: u64be(id) });
                }
            }
        }
    }

    async mintId<I extends Id<string>>(): Promise<I> {
        this.#assertOpen();

        if (!Number.isSafeInteger(this.#nextId)) {
            throw new Error("ID space is exhausted");
        }

        return idFrom<I>(this.#nextId++);
    }

    #readConversationSync(id: number): ConversationRecord | undefined {
        const b = this.#native.get(this.#handle, DBI_CONVERSATIONS, u64be(id));

        return b === undefined ? undefined : parseJsonBuf<ConversationRecord>(b);
    }

    async conversation(
        id: ConversationId,
        _context: Context,
    ): Promise<ConversationRecord | undefined> {
        this.#assertOpen();

        return this.#readConversationSync(id);
    }

    async scanConversations(
        query: ConversationQuery,
        limit: number,
        cursor: Cursor | undefined,
        _context: Context,
    ): Promise<Page<ConversationRecord, Cursor>> {
        this.#assertOpen();
        const start = scanStart(query.order, cursor, "ascending");
        const reverse = start.order === "descending";
        const lo = !reverse && start.after !== undefined ? u64be(start.after + 1) : null;
        const hi =
            reverse && start.after !== undefined
                ? start.after <= 0
                    ? null
                    : u64be(start.after - 1)
                : null;

        if (reverse && start.after !== undefined && start.after <= 0) {
            return { items: [] };
        }

        const hasFilter =
            query.ownerConversationId !== undefined || query.ownerTaskId !== undefined;
        const rows = this.#native.scan(
            this.#handle,
            DBI_CONVERSATIONS,
            lo,
            hi,
            reverse,
            hasFilter ? 0 : limit + 1,
        );
        const out: ConversationRecord[] = [];

        for (const row of rows) {
            const rec = parseJsonBuf<ConversationRecord>(row.value);

            if (
                query.ownerConversationId !== undefined &&
                rec.owner?.conversationId !== query.ownerConversationId
            ) {
                continue;
            }

            if (query.ownerTaskId !== undefined && rec.owner?.taskId !== query.ownerTaskId) {
                continue;
            }

            out.push(rec);

            if (out.length > limit) {
                break;
            }
        }

        return makePage(out, limit, start.order);
    }

    entry(id: EntryId, context: Context): Promise<StoredEntry | undefined>;
    entry(
        conversationId: ConversationId,
        id: EntryId,
        context: Context,
    ): Promise<StoredEntry | undefined>;
    async entry(
        idOrConversationId: EntryId | ConversationId,
        idOrContext: EntryId | Context,
        context?: Context,
    ): Promise<StoredEntry | undefined> {
        this.#assertOpen();
        const id =
            context === undefined
                ? (idOrConversationId as number)
                : typeof idOrContext === "number"
                  ? idOrContext
                  : undefined;

        if (id === undefined) {
            throw new StorageRequestError("Storage.entry() requires an entry ID");
        }

        let conversation: ConversationRecord | undefined;

        if (context !== undefined) {
            const convId = idOrConversationId as number;

            conversation = this.#readConversationSync(convId);

            if (conversation === undefined) {
                throw new StorageRequestError(`Unknown conversation: ${convId}`);
            }
        }

        const b = this.#native.get(this.#handle, DBI_ENTRIES, u64be(id));

        if (b === undefined) {
            return undefined;
        }

        const stored = parseJsonBuf<{ commitSeq: number; record: EntryRecord }>(b);

        if (conversation !== undefined) {
            let upperEntryId = Number.POSITIVE_INFINITY;

            while (conversation.id !== stored.record.conversationId) {
                if (conversation.parent === undefined) {
                    return undefined;
                }

                upperEntryId = Math.min(upperEntryId, conversation.parent.at);
                conversation = this.#readConversationSync(conversation.parent.conversationId);

                if (conversation === undefined) {
                    return undefined;
                }
            }

            if (stored.record.id > upperEntryId) {
                return undefined;
            }
        }

        return { entry: stored.record, commitSeq: seqFrom(stored.commitSeq) };
    }

    async findLatestHeadMarker(
        conversationId: ConversationId,
        atOrBeforeEntryId: EntryId | undefined,
        _context: Context,
    ): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
        this.#assertOpen();
        let conversation = this.#readConversationSync(conversationId);

        if (conversation === undefined) {
            throw new StorageRequestError(`Unknown conversation: ${conversationId}`);
        }

        let upper: number | undefined = atOrBeforeEntryId;

        while (true) {
            if (upper === undefined || upper >= 0) {
                const lo = u64pair(conversation.id, 0);
                const hi = u64pair(conversation.id, upper ?? Number.MAX_SAFE_INTEGER);
                const rows = this.#native.scan(this.#handle, DBI_ENTRY_HEADS, lo, hi, true, 1);

                if (rows.length > 0) {
                    return parseJsonBuf<EntryRecord & { readonly head: EntryId }>(rows[0]!.value);
                }
            }

            if (conversation.parent === undefined) {
                return undefined;
            }

            upper =
                upper === undefined
                    ? conversation.parent.at
                    : Math.min(upper, conversation.parent.at);
            conversation = this.#readConversationSync(conversation.parent.conversationId);

            if (conversation === undefined) {
                return undefined;
            }
        }
    }

    async scanEntries(
        query: EntryQuery,
        limit: number,
        cursor: Cursor | undefined,
        _context: Context,
    ): Promise<Page<EntryRecord, Cursor>> {
        this.#assertOpen();
        const { order, after } = scanStart(query.order, cursor, "descending");
        let conversation = this.#readConversationSync(query.conversationId);

        if (conversation === undefined) {
            throw new StorageRequestError(`Unknown conversation: ${query.conversationId}`);
        }

        if (order === "ascending") {
            const segments: Array<{ conversationId: number; upper: number | undefined }> = [];
            let upper: number | undefined = query.maxEntryId;

            while (true) {
                segments.push({ conversationId: conversation.id, upper });

                if (conversation.parent === undefined) {
                    break;
                }

                upper =
                    upper === undefined
                        ? conversation.parent.at
                        : Math.min(upper, conversation.parent.at);

                if (query.minEntryId !== undefined && upper < query.minEntryId) {
                    break;
                }

                conversation = this.#readConversationSync(conversation.parent.conversationId)!;
            }

            let lower: number | undefined = query.minEntryId;

            if (after !== undefined) {
                lower = Math.max(lower ?? after + 1, after + 1);
            }

            const values: EntryRecord[] = [];

            for (const seg of segments.reverse()) {
                const segLo = Math.max(0, lower ?? 0);
                const segHi = seg.upper ?? Number.MAX_SAFE_INTEGER;

                if (segLo > segHi) {
                    continue;
                }

                const rows = this.#native.scan(
                    this.#handle,
                    DBI_ENTRIES_BY_CONV,
                    u64pair(seg.conversationId, segLo),
                    u64pair(seg.conversationId, segHi),
                    false,
                    limit + 1 - values.length,
                );

                for (const r of rows) {
                    values.push(parseJsonBuf<EntryRecord>(r.value));
                }

                if (values.length > limit) {
                    break;
                }
            }

            return makePage(values, limit, "ascending");
        }

        // Descending
        let upper: number | undefined = query.maxEntryId;

        if (after !== undefined) {
            upper = Math.min(upper ?? Number.MAX_SAFE_INTEGER, after - 1);
        }

        const values: EntryRecord[] = [];

        while (true) {
            const segLo = Math.max(0, query.minEntryId ?? 0);
            const segHi = upper ?? Number.MAX_SAFE_INTEGER;

            if (segLo <= segHi && segHi >= 0) {
                const rows = this.#native.scan(
                    this.#handle,
                    DBI_ENTRIES_BY_CONV,
                    u64pair(conversation.id, segLo),
                    u64pair(conversation.id, segHi),
                    true,
                    limit + 1 - values.length,
                );

                for (const r of rows) {
                    values.push(parseJsonBuf<EntryRecord>(r.value));
                }
            }

            if (values.length > limit || conversation.parent === undefined) {
                break;
            }

            upper =
                upper === undefined
                    ? conversation.parent.at
                    : Math.min(upper, conversation.parent.at);

            if (query.minEntryId !== undefined && upper < query.minEntryId) {
                break;
            }

            conversation = this.#readConversationSync(conversation.parent.conversationId)!;
        }

        return makePage(values, limit, "descending");
    }

    async task(id: TaskId, _context: Context): Promise<StoredTask | undefined> {
        this.#assertOpen();
        const b = this.#native.get(this.#handle, DBI_TASKS, u64be(id));

        return b === undefined ? undefined : parseJsonBuf<StoredTask>(b);
    }

    async scanTasks(
        query: TaskQuery,
        limit: number,
        cursor: Cursor | undefined,
        _context: Context,
    ): Promise<Page<StoredTask, Cursor>> {
        this.#assertOpen();
        const start = scanStart(query.order, cursor, "ascending");
        const reverse = start.order === "descending";

        if (reverse && start.after !== undefined && start.after <= 0) {
            return { items: [] };
        }

        const hasSecondaryFilter =
            query.kind !== undefined ||
            query.status !== undefined ||
            query.abortRequested !== undefined ||
            query.background !== undefined;

        let rows: Array<{ key: Buffer; value: Buffer }>;

        if (query.conversationId !== undefined) {
            const segLo = !reverse && start.after !== undefined ? Math.max(0, start.after + 1) : 0;
            const segHi =
                reverse && start.after !== undefined ? start.after - 1 : Number.MAX_SAFE_INTEGER;

            rows =
                segLo <= segHi
                    ? this.#native.scan(
                          this.#handle,
                          DBI_TASKS_BY_CONV,
                          u64pair(query.conversationId, segLo),
                          u64pair(query.conversationId, segHi),
                          reverse,
                          hasSecondaryFilter ? 0 : limit + 1,
                      )
                    : [];
        } else {
            const lo =
                !reverse && start.after !== undefined ? u64be(Math.max(0, start.after + 1)) : null;
            const hi = reverse && start.after !== undefined ? u64be(start.after - 1) : null;

            rows = this.#native.scan(
                this.#handle,
                DBI_TASKS,
                lo,
                hi,
                reverse,
                hasSecondaryFilter ? 0 : limit + 1,
            );
        }

        const out: StoredTask[] = [];

        for (const r of rows) {
            const t = parseJsonBuf<StoredTask>(r.value);

            if (query.kind !== undefined && t.kind !== query.kind) {
                continue;
            }

            if (query.status !== undefined && t.state.status !== query.status) {
                continue;
            }

            if (query.abortRequested !== undefined && t.abortRequested !== query.abortRequested) {
                continue;
            }

            if (query.background !== undefined && Boolean(t.background) !== query.background) {
                continue;
            }

            out.push(t);

            if (out.length > limit) {
                break;
            }
        }

        return makePage(out, limit, start.order);
    }

    async submission(id: SubmissionId, _context: Context): Promise<SubmissionRecord | undefined> {
        this.#assertOpen();
        const b = this.#native.get(this.#handle, DBI_SUBMISSIONS, u64be(id));

        return b === undefined ? undefined : parseJsonBuf<SubmissionRecord>(b);
    }

    async scanSubmissions(
        query: SubmissionQuery,
        limit: number,
        cursor: Cursor | undefined,
        _context: Context,
    ): Promise<Page<SubmissionRecord, Cursor>> {
        this.#assertOpen();
        const start = scanStart(query.order, cursor, "ascending");
        const reverse = start.order === "descending";

        if (reverse && start.after !== undefined && start.after <= 0) {
            return { items: [] };
        }

        const hasStatus = query.status !== undefined;

        let rows: Array<{ key: Buffer; value: Buffer }>;

        if (query.conversationId !== undefined) {
            const segLo = !reverse && start.after !== undefined ? Math.max(0, start.after + 1) : 0;
            const segHi =
                reverse && start.after !== undefined ? start.after - 1 : Number.MAX_SAFE_INTEGER;

            rows =
                segLo <= segHi
                    ? this.#native.scan(
                          this.#handle,
                          DBI_SUBS_BY_CONV,
                          u64pair(query.conversationId, segLo),
                          u64pair(query.conversationId, segHi),
                          reverse,
                          hasStatus ? 0 : limit + 1,
                      )
                    : [];
        } else {
            const lo =
                !reverse && start.after !== undefined ? u64be(Math.max(0, start.after + 1)) : null;
            const hi = reverse && start.after !== undefined ? u64be(start.after - 1) : null;

            rows = this.#native.scan(
                this.#handle,
                DBI_SUBMISSIONS,
                lo,
                hi,
                reverse,
                hasStatus ? 0 : limit + 1,
            );
        }

        const out: SubmissionRecord[] = [];

        for (const r of rows) {
            const sub = parseJsonBuf<SubmissionRecord>(r.value);

            if (query.status !== undefined && sub.status !== query.status) {
                continue;
            }

            out.push(sub);

            if (out.length > limit) {
                break;
            }
        }

        return makePage(out, limit, start.order);
    }

    async submissionByRequest(
        conversationId: ConversationId,
        requestId: string,
        _context: Context,
    ): Promise<SubmissionRecord | undefined> {
        this.#assertOpen();
        const idBuf = this.#native.get(
            this.#handle,
            DBI_SUBS_BY_REQ,
            subReqKeyBuf(conversationId, requestId),
        );

        if (idBuf === undefined) {
            return undefined;
        }

        const b = this.#native.get(this.#handle, DBI_SUBMISSIONS, idBuf);

        return b === undefined ? undefined : parseJsonBuf<SubmissionRecord>(b);
    }

    async findDocument(
        address: DocumentAddress,
        at: DocumentPoint,
        _context: Context,
    ): Promise<DocumentRecord | undefined> {
        this.#assertOpen();
        const { lo, hi } = docAddrBounds(addressKey(address));
        const rows = this.#native.scan(this.#handle, DBI_DOC_BY_ADDR, lo, hi, true, 0);

        for (const row of rows) {
            const docBuf = this.#native.get(this.#handle, DBI_DOCUMENTS, row.value);

            if (docBuf === undefined) {
                continue;
            }

            const rec = parseJsonBuf<DocumentRecord>(docBuf);

            if (isAliveAt(rec, at)) {
                return rec;
            }
        }

        return undefined;
    }

    async document(
        id: DocumentId,
        at: DocumentPoint,
        _context: Context,
    ): Promise<StoredDocument | undefined> {
        this.#assertOpen();
        const upper = at === "current" ? Number.MAX_SAFE_INTEGER : at;
        // Single atomic MDBX_TXN_RDONLY snapshot across documents + doc_revs!
        const res = this.#native.readDocument(this.#handle, u64be(id), u64be(upper));

        if (res === undefined) {
            return undefined;
        }

        const record = parseJsonBuf<DocumentRecord>(res.record);

        if (at !== "current" && isCurrentOnly(record)) {
            throw new StorageRequestError(`Document ${id} does not retain historical content`);
        }

        if (!isAliveAt(record, at)) {
            return undefined;
        }

        if (res.base === null) {
            throw new Error(`Document ${id} is missing a required base`);
        }

        const base = parseJsonBuf<StoredDocRev>(res.base);
        let value = base.content as JsonObject;

        for (const dbuf of res.deltas) {
            const d = parseJsonBuf<StoredDocRev>(dbuf);

            if (d.kind !== "delta" || d.version !== base.version) {
                throw new Error(`Document ${id} crosses a stored version boundary without a base`);
            }

            value = apply(value, d.content as never) as JsonObject;
        }

        return { record, version: base.version, value, deltasSinceBase: res.deltas.length };
    }

    async scanDocuments(
        query: DocumentQuery,
        limit: number,
        cursor: Cursor | undefined,
        _context: Context,
    ): Promise<Page<DocumentRecord, Cursor>> {
        this.#assertOpen();
        const after = cursorId(cursor);
        const startId = after === undefined ? 0 : Math.max(0, after + 1);
        const lo = docScopeKeyBuf(query.scope, startId);
        const hi = docScopeKeyBuf(query.scope, Number.MAX_SAFE_INTEGER);
        const rows = this.#native.scan(this.#handle, DBI_DOC_BY_SCOPE, lo, hi, false, 0);
        const out: DocumentRecord[] = [];

        for (const r of rows) {
            const rec = parseJsonBuf<DocumentRecord>(r.value);

            if (query.kind !== undefined && rec.kind !== query.kind) {
                continue;
            }

            if (!isAliveAt(rec, query.at)) {
                continue;
            }

            out.push(rec);

            if (out.length > limit) {
                break;
            }
        }

        return makePage(out, limit, "ascending");
    }

    close(_context: Context): Promise<void> {
        if (this.#closing === undefined) {
            this.#closed = true;
            this.#closing = this.#closeInternal();
        }

        return this.#closing;
    }

    async #closeInternal(): Promise<void> {
        while (this.#inFlight !== undefined || this.#queue.length > 0) {
            if (this.#inFlight !== undefined) {
                await this.#inFlight;
            } else {
                this.#pump();
            }
        }

        this.#native.close(this.#handle);
    }

    /** Bulk-load helper used by SQLite -> MDBX migration. */
    bulkLoadRaw(ops: NativeWriteOp[], nextId: number, nextSeq: number): void {
        this.#assertOpen();
        const allOps: NativeWriteOp[] = [
            ...ops,
            {
                dbi: DBI_META,
                op: OP_PUT,
                key: META_KEY,
                value: encodeJsonBuf({ nextId, nextSeq }),
            },
        ];

        this.#native.commitOpsSync(this.#handle, allOps);
        this.#nextId = nextId;
        this.#nextSeq = nextSeq;
    }
}

export const MDBX_DBIS = {
    META: DBI_META,
    RECORD_IDS: DBI_RECORD_IDS,
    CONVERSATIONS: DBI_CONVERSATIONS,
    ENTRIES: DBI_ENTRIES,
    ENTRIES_BY_CONV: DBI_ENTRIES_BY_CONV,
    ENTRY_HEADS: DBI_ENTRY_HEADS,
    TASKS: DBI_TASKS,
    TASKS_BY_CONV: DBI_TASKS_BY_CONV,
    SUBMISSIONS: DBI_SUBMISSIONS,
    SUBS_BY_CONV: DBI_SUBS_BY_CONV,
    SUBS_BY_REQ: DBI_SUBS_BY_REQ,
    DOCUMENTS: DBI_DOCUMENTS,
    DOC_REVS: DBI_DOC_REVS,
    DOC_BY_ADDR: DBI_DOC_BY_ADDR,
    DOC_BY_SCOPE: DBI_DOC_BY_SCOPE,
} as const;

export const MDBX_HELPERS = {
    OP_PUT,
    u64be,
    u64pair,
    encodeJsonBuf,
    addressKey,
    docAddrKeyBuf,
    docScopeKeyBuf,
    subReqKeyBuf,
    encodeDocRev,
} as const;
