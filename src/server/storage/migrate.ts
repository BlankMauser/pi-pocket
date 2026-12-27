/**
 * Migrate an existing Pi Pocket `pocket.sqlite` database into a `pocket.mdbx` environment.
 * Reads every Durable table from SQLite and bulk-loads all primary + index keys atomically into libmdbx.
 */
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
    ConversationRecord,
    DocumentRecord,
    EntryRecord,
    SubmissionRecord,
    TaskRecord,
} from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord";
import { MDBX_DBIS, MDBX_HELPERS, MdbxStorage } from "./mdbx-storage.ts";

type JsonObject = Record<string, JsonValue>;

export interface MigrateSummary {
    conversations: number;
    entries: number;
    tasks: number;
    submissions: number;
    documents: number;
    documentRevisions: number;
    nextId: number;
    nextSeq: number;
}

export async function migrateSqliteToMdbx(
    sqlitePath: string,
    mdbxDir: string,
): Promise<MigrateSummary> {
    if (!existsSync(sqlitePath)) {
        throw new Error(`SQLite database not found: ${sqlitePath}`);
    }

    const db = new DatabaseSync(sqlitePath, { readOnly: true, timeout: 10_000 });
    const mdbx = await MdbxStorage.open(mdbxDir, { syncMode: "durable" });
    const ctx = BACKGROUND_CONTEXT;

    try {
        const meta = db
            .prepare("SELECT next_id, next_seq FROM durable_metadata WHERE singleton = 1")
            .get() as { next_id: string | number; next_seq: number } | undefined;

        if (meta === undefined) {
            throw new Error("SQLite database is missing durable_metadata");
        }

        const nextId = Number(meta.next_id);
        const nextSeq = Number(meta.next_seq);

        const ops: Array<{ dbi: number; op: 0; key: Buffer; value: Buffer }> = [];

        const recordIds = db.prepare("SELECT id, record_type FROM record_ids").all() as Array<{
            id: number;
            record_type: string;
        }>;

        for (const r of recordIds) {
            ops.push({
                dbi: MDBX_DBIS.RECORD_IDS,
                op: MDBX_HELPERS.OP_PUT,
                key: MDBX_HELPERS.u64be(r.id),
                value: Buffer.from(r.record_type, "utf8"),
            });
        }

        const conversations = db.prepare("SELECT id, record FROM conversations").all() as Array<{
            id: number;
            record: string;
        }>;

        for (const c of conversations) {
            const rec = JSON.parse(c.record) as ConversationRecord;

            ops.push({
                dbi: MDBX_DBIS.CONVERSATIONS,
                op: MDBX_HELPERS.OP_PUT,
                key: MDBX_HELPERS.u64be(rec.id),
                value: MDBX_HELPERS.encodeJsonBuf(rec),
            });
        }

        const entries = db
            .prepare("SELECT id, conversation_id, head, commit_seq, record FROM entries")
            .all() as Array<{
            id: number;
            conversation_id: number;
            head: number | null;
            commit_seq: number;
            record: string;
        }>;

        for (const e of entries) {
            const rec = JSON.parse(e.record) as EntryRecord;
            const recBuf = MDBX_HELPERS.encodeJsonBuf(rec);

            ops.push({
                dbi: MDBX_DBIS.ENTRIES,
                op: MDBX_HELPERS.OP_PUT,
                key: MDBX_HELPERS.u64be(rec.id),
                value: MDBX_HELPERS.encodeJsonBuf({ commitSeq: e.commit_seq, record: rec }),
            });
            ops.push({
                dbi: MDBX_DBIS.ENTRIES_BY_CONV,
                op: MDBX_HELPERS.OP_PUT,
                key: MDBX_HELPERS.u64pair(rec.conversationId, rec.id),
                value: recBuf,
            });

            if (rec.head !== undefined) {
                ops.push({
                    dbi: MDBX_DBIS.ENTRY_HEADS,
                    op: MDBX_HELPERS.OP_PUT,
                    key: MDBX_HELPERS.u64pair(rec.conversationId, rec.id),
                    value: recBuf,
                });
            }
        }

        const tasks = db.prepare("SELECT id, record FROM tasks").all() as Array<{
            id: number;
            record: string;
        }>;

        for (const t of tasks) {
            const rec = JSON.parse(t.record) as TaskRecord<JsonValue, JsonValue, JsonValue>;
            const recBuf = MDBX_HELPERS.encodeJsonBuf(rec);

            ops.push({
                dbi: MDBX_DBIS.TASKS,
                op: MDBX_HELPERS.OP_PUT,
                key: MDBX_HELPERS.u64be(rec.id),
                value: recBuf,
            });
            ops.push({
                dbi: MDBX_DBIS.TASKS_BY_CONV,
                op: MDBX_HELPERS.OP_PUT,
                key: MDBX_HELPERS.u64pair(rec.conversationId, rec.id),
                value: recBuf,
            });
        }

        const submissions = db.prepare("SELECT id, record FROM submissions").all() as Array<{
            id: number;
            record: string;
        }>;

        for (const s of submissions) {
            const rec = JSON.parse(s.record) as SubmissionRecord;
            const recBuf = MDBX_HELPERS.encodeJsonBuf(rec);

            ops.push({
                dbi: MDBX_DBIS.SUBMISSIONS,
                op: MDBX_HELPERS.OP_PUT,
                key: MDBX_HELPERS.u64be(rec.id),
                value: recBuf,
            });
            ops.push({
                dbi: MDBX_DBIS.SUBS_BY_CONV,
                op: MDBX_HELPERS.OP_PUT,
                key: MDBX_HELPERS.u64pair(rec.conversationId, rec.id),
                value: recBuf,
            });

            if (rec.requestId !== undefined) {
                ops.push({
                    dbi: MDBX_DBIS.SUBS_BY_REQ,
                    op: MDBX_HELPERS.OP_PUT,
                    key: MDBX_HELPERS.subReqKeyBuf(rec.conversationId, rec.requestId),
                    value: MDBX_HELPERS.u64be(rec.id),
                });
            }
        }

        const documents = db.prepare("SELECT id, record FROM documents").all() as Array<{
            id: number;
            record: string;
        }>;

        for (const d of documents) {
            const rec = JSON.parse(d.record) as DocumentRecord;
            const recBuf = MDBX_HELPERS.encodeJsonBuf(rec);

            ops.push({
                dbi: MDBX_DBIS.DOCUMENTS,
                op: MDBX_HELPERS.OP_PUT,
                key: MDBX_HELPERS.u64be(rec.id),
                value: recBuf,
            });
            ops.push({
                dbi: MDBX_DBIS.DOC_BY_ADDR,
                op: MDBX_HELPERS.OP_PUT,
                key: MDBX_HELPERS.docAddrKeyBuf(
                    MDBX_HELPERS.addressKey(rec),
                    rec.createdAt,
                    rec.id,
                ),
                value: MDBX_HELPERS.u64be(rec.id),
            });
            ops.push({
                dbi: MDBX_DBIS.DOC_BY_SCOPE,
                op: MDBX_HELPERS.OP_PUT,
                key: MDBX_HELPERS.docScopeKeyBuf(rec.scope, rec.id),
                value: recBuf,
            });
        }

        const revisions = db
            .prepare("SELECT document_id, seq, kind, version, content FROM document_revisions")
            .all() as Array<{
            document_id: number;
            seq: number;
            kind: "base" | "delta";
            version: number;
            content: string;
        }>;

        for (const r of revisions) {
            const parsed = JSON.parse(r.content) as JsonValue;
            const content =
                r.kind === "base"
                    ? ({ kind: "base", version: r.version, value: parsed as JsonObject } as const)
                    : ({ kind: "delta", version: r.version, ops: parsed as never } as const);

            ops.push({
                dbi: MDBX_DBIS.DOC_REVS,
                op: MDBX_HELPERS.OP_PUT,
                key: MDBX_HELPERS.u64pair(r.document_id, r.seq),
                value: MDBX_HELPERS.encodeDocRev(content),
            });
        }

        mdbx.bulkLoadRaw(ops, nextId, nextSeq);

        return {
            conversations: conversations.length,
            entries: entries.length,
            tasks: tasks.length,
            submissions: submissions.length,
            documents: documents.length,
            documentRevisions: revisions.length,
            nextId,
            nextSeq,
        };
    } finally {
        await mdbx.close(ctx);
        db.close();
    }
}
