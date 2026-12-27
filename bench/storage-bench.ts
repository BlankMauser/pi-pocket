/**
 * Comprehensive Pi Pocket Storage Benchmark Suite
 *
 * Compares:
 *   - sqlite          (stock Pi Pocket: node:sqlite WAL, synchronous=NORMAL, main-thread serialized)
 *   - sqlite-full     (stock Pi Pocket + PRAGMA synchronous=FULL, main-thread serialized)
 *   - sqlite-group    (new: WAL, synchronous=FULL, worker_threads group commit + unblocked WAL reader)
 *   - mdbx            (new: Mithril-mine/libmdbx v0.14.4, MDBX_SYNC_DURABLE, off-thread group commit)
 *   - mdbx-nometasync (new: Mithril-mine/libmdbx v0.14.4, MDBX_NOMETASYNC, off-thread group commit)
 *
 * Suites:
 *   A. Official @earendil-works/pi-durable Read/Write Benchmarks + Concurrent Burst Group Commit
 *   B. Real PocketApp Multi-Session Agent Workload (S=1, 10, 25 concurrent sessions + live UI reads + event-loop delay)
 *   C. Multi-Process Concurrent Writers + Readers (P=4 and P=8 writer processes + 2 reader processes)
 *   D. SIGKILL Crash Durability Verification (5 rounds per durable backend, 0 lost ACKs)
 */
import { spawn } from "node:child_process";
import {
    appendFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxText,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
    ROOT_CONVERSATION_ID,
    type ConversationId,
    type EntryId,
    type Storage,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
    STORAGE_READ_BENCHMARKS,
    STORAGE_WRITE_BENCHMARKS,
    TIMING_SCALE,
    commitWrites,
    seedStorageBenchmark,
    seedStorageWriteBenchmark,
} from "@earendil-works/pi-durable/testing";

// Isolate PocketApp environment BEFORE importing PocketApp
const benchRoot = mkdtempSync(join(tmpdir(), "pi-pocket-bench-"));

process.env.PI_CODING_AGENT_DIR = join(benchRoot, "agent");
process.env.PI_POCKET_GUARD = "off";
process.env.PI_POCKET_DIR = join(benchRoot, "pocket");
mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
const workDir = join(benchRoot, "work");
const homeDir = join(benchRoot, "home");

mkdirSync(workDir, { recursive: true });
mkdirSync(homeDir, { recursive: true });

const { PocketApp } = await import("../src/server/app.ts");
const { MdbxStorage, mdbxVersion } = await import("../src/server/storage/mdbx-storage.ts");
const { GroupCommitSqliteStorage } = await import("../src/server/storage/sqlite-group-storage.ts");

import type { StorageBackend } from "../src/server/storage/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(HERE, "results", "2026-12-26");

mkdirSync(RESULTS_DIR, { recursive: true });
const JSONL_PATH = join(RESULTS_DIR, "results.jsonl");

const ALL_BACKENDS: readonly StorageBackend[] = [
    "sqlite",
    "sqlite-full",
    "sqlite-group",
    "mdbx",
    "mdbx-nometasync",
];

const onlyArg = process.argv.find((a) => a.startsWith("--only="))?.slice("--only=".length);
const suites = new Set(onlyArg ? onlyArg.split(",") : ["a", "b", "c", "d"]);

function currentLoad() {
    const [load1, load5, load15] = loadavg();

    return {
        load1: Number(load1!.toFixed(2)),
        load5: Number(load5!.toFixed(2)),
        load15: Number(load15!.toFixed(2)),
    };
}

function recordResult(row: Record<string, unknown>) {
    const entry = {
        timestamp: new Date().toISOString(),
        ...currentLoad(),
        ...row,
    };

    appendFileSync(JSONL_PATH, `${JSON.stringify(entry)}\n`);
}

function quantile(sorted: readonly number[], q: number): number {
    if (sorted.length === 0) {
        return 0;
    }

    const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))));

    return sorted[idx]!;
}

function summarize(samples: readonly number[]) {
    const s = [...samples].sort((a, b) => a - b);
    const sum = s.reduce((a, b) => a + b, 0);

    return {
        n: s.length,
        mean: s.length ? sum / s.length : 0,
        p50: quantile(s, 0.5),
        p95: quantile(s, 0.95),
        p99: quantile(s, 0.99),
        max: s.length ? s[s.length - 1]! : 0,
    };
}

function dirSizeBytes(p: string): number {
    if (!existsSync(p)) {
        return 0;
    }

    const st = statSync(p);

    if (st.isFile()) {
        return st.size;
    }

    let total = 0;

    for (const entry of readdirSync(p)) {
        total += dirSizeBytes(join(p, entry));
    }

    return total;
}

function dbSizeBytes(dataDir: string, backend: StorageBackend): number {
    if (backend === "mdbx" || backend === "mdbx-nometasync") {
        return dirSizeBytes(join(dataDir, "pocket.mdbx"));
    }

    let total = 0;

    for (const name of ["pocket.sqlite", "pocket.sqlite-wal", "pocket.sqlite-shm"]) {
        const fp = join(dataDir, name);

        if (existsSync(fp)) {
            total += statSync(fp).size;
        }
    }

    return total;
}

async function openRawStorage(
    dir: string,
    backend: StorageBackend,
): Promise<{
    storage: Storage;
    stats?: () => { syncs: number; groupCommits: number; batchesCommitted: number };
}> {
    mkdirSync(dir, { recursive: true });

    if (backend === "mdbx" || backend === "mdbx-nometasync") {
        const s = await MdbxStorage.open(join(dir, "pocket.mdbx"), {
            syncMode: backend === "mdbx-nometasync" ? "nometasync" : "durable",
        });

        return { storage: s, stats: () => s.stats() };
    }

    if (backend === "sqlite-group") {
        const s = await GroupCommitSqliteStorage.open(join(dir, "pocket.sqlite"), {
            syncMode: "FULL",
        });

        return { storage: s, stats: () => s.stats() };
    }

    const db = await openNodeSqliteDatabase(join(dir, "pocket.sqlite"));

    if (backend === "sqlite-full") {
        await db.exec("PRAGMA synchronous = FULL");
    }

    const s = await SqliteStorage.open(db);

    return { storage: s };
}

function fmt(n: number, d = 2): string {
    return n.toFixed(d);
}

// ============================================================================
// Bench A: Official pi-durable Storage Benchmarks + Concurrent Burst Writes
// ============================================================================
async function runBenchA() {
    console.log("\n=== BENCH A: Official @earendil-works/pi-durable Storage Benchmarks ===");
    const ctx = BACKGROUND_CONTEXT;

    for (const backend of ALL_BACKENDS) {
        // A1: Read benchmarks on TIMING_SCALE
        const readDir = mkdtempSync(join(benchRoot, `benchA-read-${backend}-`));

        try {
            // Seed with fast sync or backend itself
            const { storage } = await openRawStorage(readDir, backend);
            const tSeed0 = performance.now();
            const dataset = await seedStorageBenchmark(storage, TIMING_SCALE);
            const seedMs = performance.now() - tSeed0;

            console.log(
                `\n[${backend}] seeded TIMING_SCALE in ${fmt(seedMs, 0)} ms (load1=${currentLoad().load1})`,
            );
            recordResult({
                bench: "A_seed",
                backend,
                seedMs,
                diskBytes: dbSizeBytes(readDir, backend),
            });

            for (const bm of STORAGE_READ_BENCHMARKS) {
                const iters = bm.name.includes("1024") ? 60 : 200;
                const warmup = 15;

                for (let i = 0; i < warmup; i++) {
                    const got = await bm.run(storage, dataset);

                    if (got !== bm.expected(dataset)) {
                        throw new Error(
                            `Read bench ${bm.name} mismatch: ${got} vs ${bm.expected(dataset)}`,
                        );
                    }
                }

                const samplesUs: number[] = [];

                for (let i = 0; i < iters; i++) {
                    const t0 = performance.now();

                    await bm.run(storage, dataset);
                    samplesUs.push((performance.now() - t0) * 1000);
                }

                const st = summarize(samplesUs);

                console.log(
                    `  [read] ${bm.name.padEnd(40)} p50=${fmt(st.p50, 1).padStart(7)} us  p99=${fmt(st.p99, 1).padStart(7)} us`,
                );
                recordResult({
                    bench: "A_read",
                    name: bm.name,
                    backend,
                    unit: "us",
                    ...st,
                });
            }

            await storage.close(ctx);
        } finally {
            rmSync(readDir, { recursive: true, force: true });
        }

        // A2: Write benchmarks
        const writeDir = mkdtempSync(join(benchRoot, `benchA-write-${backend}-`));

        try {
            const { storage } = await openRawStorage(writeDir, backend);

            await seedStorageWriteBenchmark(storage);

            for (const bm of STORAGE_WRITE_BENCHMARKS) {
                const iters = 40;

                for (let i = 0; i < 5; i++) {
                    await bm.run(storage);
                }

                const samplesMs: number[] = [];

                for (let i = 0; i < iters; i++) {
                    const t0 = performance.now();

                    await bm.run(storage);
                    samplesMs.push(performance.now() - t0);
                }

                const st = summarize(samplesMs);

                console.log(
                    `  [write] ${bm.name.padEnd(39)} p50=${fmt(st.p50, 2).padStart(7)} ms  p99=${fmt(st.p99, 2).padStart(7)} ms`,
                );
                recordResult({
                    bench: "A_write",
                    name: bm.name,
                    backend,
                    unit: "ms",
                    ...st,
                });
            }

            // A3: Concurrent burst writes (C=16 and C=64 parallel commitWrites)
            for (const concurrency of [16, 64]) {
                const rounds = 6;
                const wallMsSamples: number[] = [];
                const latMsSamples: number[] = [];
                const beforeStats =
                    backend === "mdbx" || backend === "mdbx-nometasync"
                        ? (storage as InstanceType<typeof MdbxStorage>).stats()
                        : backend === "sqlite-group"
                          ? (storage as InstanceType<typeof GroupCommitSqliteStorage>).stats()
                          : undefined;

                for (let r = 0; r < rounds; r++) {
                    const tWall0 = performance.now();

                    await Promise.all(
                        Array.from({ length: concurrency }, async (_, j) => {
                            const id = await storage.mintId<EntryId>();
                            const t0 = performance.now();

                            await commitWrites(
                                storage,
                                [
                                    {
                                        type: "entry",
                                        value: {
                                            id,
                                            conversationId: ROOT_CONVERSATION_ID,
                                            kind: "benchmark.burst",
                                            data: { r, j, text: "x".repeat(384) },
                                        },
                                    },
                                ],
                                ctx,
                            );
                            latMsSamples.push(performance.now() - t0);
                        }),
                    );
                    wallMsSamples.push(performance.now() - tWall0);
                }

                const afterStats =
                    backend === "mdbx" || backend === "mdbx-nometasync"
                        ? (storage as InstanceType<typeof MdbxStorage>).stats()
                        : backend === "sqlite-group"
                          ? (storage as InstanceType<typeof GroupCommitSqliteStorage>).stats()
                          : undefined;
                const totalOps = rounds * concurrency;
                const totalWallMs = wallMsSamples.reduce((a, b) => a + b, 0);
                const opsPerSec = (totalOps / totalWallMs) * 1000;
                const st = summarize(latMsSamples);
                const deltaSyncs =
                    beforeStats && afterStats ? afterStats.syncs - beforeStats.syncs : undefined;

                console.log(
                    `  [burst C=${String(concurrency).padEnd(2)}] ${fmt(opsPerSec, 0).padStart(6)} commits/s  p50=${fmt(st.p50, 2)} ms  p99=${fmt(st.p99, 2)} ms` +
                        (deltaSyncs !== undefined ? `  syncs=${deltaSyncs}/${totalOps}` : ""),
                );
                recordResult({
                    bench: "A_burst",
                    backend,
                    concurrency,
                    totalOps,
                    totalWallMs,
                    opsPerSec,
                    syncs: deltaSyncs,
                    unit: "ms",
                    ...st,
                });
            }

            await storage.close(ctx);
        } finally {
            rmSync(writeDir, { recursive: true, force: true });
        }
    }
}

// ============================================================================
// Bench B: Real PocketApp Multi-Session Concurrent Agent Workload
// ============================================================================
function lastTextOf(contextObj: { messages: readonly { role: string; content: unknown }[] }) {
    const last = contextObj.messages.findLast((m) => m.role !== "system")!;
    const content =
        typeof last.content === "string"
            ? [{ type: "text", text: last.content }]
            : (last.content as { type: string; text?: string }[]);

    return {
        role: last.role,
        text: content.flatMap((p) => (p.type === "text" ? [p.text ?? ""] : [])).join(""),
    };
}

const benchRoute: FauxResponseStep = (ctxObj) => {
    const { role, text } = lastTextOf(ctxObj as never);

    if (role === "toolResult") {
        return fauxAssistantMessage([
            fauxText(`Completed artifact update cleanly. Summary: ${text.slice(0, 80)}`),
        ]);
    }

    return fauxAssistantMessage(
        [
            fauxToolCall("artifact", {
                id: "session-note",
                title: "Session Note",
                type: "markdown",
                content: `# Note\n\nUpdated for prompt: ${text}\n\n${"details ".repeat(24)}`,
            }),
        ],
        { stopReason: "toolUse" },
    );
};

function makeBenchModel() {
    const faux = fauxProvider({
        tokensPerSecond: 20_000,
        models: [{ id: "faux-1" }],
    });

    faux.setResponses(Array.from({ length: 4000 }, () => benchRoute));

    return faux;
}

async function runBenchB() {
    console.log("\n=== BENCH B: Real PocketApp Multi-Session Agent Workload ===");
    const ctx = BACKGROUND_CONTEXT;
    const sessionCounts = [1, 10, 25];
    const turnsPerSession = 3;

    for (const sessionsCount of sessionCounts) {
        console.log(
            `\n--- S=${sessionsCount} concurrent sessions x ${turnsPerSession} tool-call turns ---`,
        );

        for (const backend of ALL_BACKENDS) {
            const dataDir = mkdtempSync(join(benchRoot, `benchB-S${sessionsCount}-${backend}-`));
            const model = makeBenchModel();
            const app = await PocketApp.open({
                dataDir,
                defaultCwd: workDir,
                supervised: false,
                log: () => {},
                configureModels: (models) => models.registerNativeProvider(model.provider),
                home: homeDir,
                storageBackend: backend,
            });

            try {
                const ownerUser = app.config.users.find((u) => u.role === "owner")!;

                app.config.lastModel = {
                    provider: "faux",
                    modelId: "faux-1",
                    thinkingLevel: "off",
                };

                // Create sessions up front
                const sessionIds: ConversationId[] = [];

                for (let i = 0; i < sessionsCount; i++) {
                    const { id } = await app.commands.createSession(ownerUser, { cwd: workDir });

                    await app.commands.configure(id, ownerUser, {
                        model: { provider: "faux", modelId: "faux-1" },
                        thinkingLevel: "off",
                    });
                    sessionIds.push(id);
                }

                // Warmup 1 turn on session 0 so caches/JIT settle
                {
                    const { submissionId } = await app.commands.submit(sessionIds[0]!, ownerUser, {
                        text: "warmup-turn",
                        requestId: crypto.randomUUID(),
                    });

                    await (await app.harness.submission(submissionId, ctx))!.wait(ctx);
                }

                const statsBefore = app.storageStats();
                const elMonitor = monitorEventLoopDelay({ resolution: 1 });

                elMonitor.enable();

                // Background live UI reader polling conversation context while agents hammer storage
                let stopReader = false;
                const readLatenciesMs: number[] = [];
                const readerLoop = (async () => {
                    let idx = 0;

                    while (!stopReader) {
                        const targetId = sessionIds[idx++ % sessionIds.length]!;
                        const t0 = performance.now();
                        const conv = await app.harness.conversation(targetId, ctx);

                        if (conv !== undefined) {
                            await conv.context(ctx);
                        }

                        readLatenciesMs.push(performance.now() - t0);
                        await new Promise((r) => setTimeout(r, 5));
                    }
                })();

                const turnLatenciesMs: number[] = [];
                const tWall0 = performance.now();

                await Promise.all(
                    sessionIds.map(async (id, sIdx) => {
                        for (let t = 0; t < turnsPerSession; t++) {
                            const t0 = performance.now();
                            const { submissionId } = await app.commands.submit(id, ownerUser, {
                                text: `session-${sIdx}-turn-${t}`,
                                requestId: crypto.randomUUID(),
                            });

                            await (await app.harness.submission(submissionId, ctx))!.wait(ctx);
                            turnLatenciesMs.push(performance.now() - t0);
                        }
                    }),
                );
                const wallMs = performance.now() - tWall0;

                stopReader = true;
                await readerLoop;

                elMonitor.disable();
                const statsAfter = app.storageStats();
                const totalTurns = sessionsCount * turnsPerSession;
                const turnsPerSec = (totalTurns / wallMs) * 1000;
                const turnStats = summarize(turnLatenciesMs);
                const readStats = summarize(readLatenciesMs);
                const elP50Ms = elMonitor.percentile(50) / 1e6;
                const elP99Ms = elMonitor.percentile(99) / 1e6;
                const elMaxMs = elMonitor.max / 1e6;
                const rssMb = process.memoryUsage().rss / (1024 * 1024);
                const diskBytes = dbSizeBytes(dataDir, backend);
                const deltaSyncs =
                    statsBefore && statsAfter ? statsAfter.syncs - statsBefore.syncs : undefined;
                const deltaBatches =
                    statsBefore && statsAfter
                        ? statsAfter.batchesCommitted - statsBefore.batchesCommitted
                        : undefined;
                const coalesceRatio =
                    deltaSyncs && deltaBatches ? deltaBatches / Math.max(1, deltaSyncs) : undefined;

                console.log(
                    `  ${backend.padEnd(16)} wall=${fmt(wallMs, 0).padStart(5)}ms  ${fmt(turnsPerSec, 1).padStart(5)} turns/s  ` +
                        `turn p50=${fmt(turnStats.p50, 1)}ms p99=${fmt(turnStats.p99, 1)}ms  ` +
                        `UI-read p99=${fmt(readStats.p99, 2)}ms  EL-stall p99=${fmt(elP99Ms, 1)}ms max=${fmt(elMaxMs, 1)}ms` +
                        (deltaSyncs !== undefined
                            ? `  syncs=${deltaSyncs} batches=${deltaBatches} (${fmt(coalesceRatio!, 2)}x)`
                            : ""),
                );

                recordResult({
                    bench: "B_pocketapp",
                    backend,
                    sessions: sessionsCount,
                    turnsPerSession,
                    totalTurns,
                    wallMs,
                    turnsPerSec,
                    turnLatMs: turnStats,
                    uiReadLatMs: readStats,
                    eventLoopDelayMs: { p50: elP50Ms, p99: elP99Ms, max: elMaxMs },
                    syncs: deltaSyncs,
                    batchesCommitted: deltaBatches,
                    coalesceRatio,
                    rssMb,
                    diskBytes,
                });
            } finally {
                await app.close();
                rmSync(dataDir, { recursive: true, force: true });
            }
        }
    }
}

// ============================================================================
// Bench C: Multi-Process Concurrent Writers + Readers (P=4 and P=8)
// ============================================================================
function spawnMpWorker(args: string[]): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [join(HERE, "mp-worker.ts"), ...args], {
            stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";

        child.stdout.on("data", (d) => (out += String(d)));
        child.stderr.on("data", (d) => (err += String(d)));
        child.on("close", (code) => {
            if (code !== 0) {
                reject(new Error(`mp-worker exited ${code}: ${err}`));

                return;
            }

            const lines = out.trim().split("\n");

            resolve(JSON.parse(lines[lines.length - 1]!) as Record<string, unknown>);
        });
    });
}

async function runBenchC() {
    console.log("\n=== BENCH C: Multi-Process Concurrent Writers + Readers ===");
    const engines = ["sqlite-normal", "sqlite-full", "mdbx", "mdbx-nometasync"] as const;
    const processCounts = [4, 8];
    const txnsPerWriter = 100;

    for (const writers of processCounts) {
        console.log(
            `\n--- P=${writers} writer processes x ${txnsPerWriter} txns + 2 reader processes ---`,
        );

        for (const engine of engines) {
            const dir = mkdtempSync(join(benchRoot, `benchC-P${writers}-${engine}-`));
            const stopFile = join(dir, "STOP");

            try {
                let targetPath: string;

                if (engine === "sqlite-full" || engine === "sqlite-normal") {
                    targetPath = join(dir, "pocket.sqlite");
                    const db = new DatabaseSync(targetPath);

                    db.exec("PRAGMA journal_mode = WAL");
                    db.exec(
                        "CREATE TABLE mp_entries (id INTEGER PRIMARY KEY, conv_id INTEGER NOT NULL, worker_id INTEGER NOT NULL, payload TEXT NOT NULL)",
                    );
                    db.exec("CREATE INDEX mp_entries_conv ON mp_entries (conv_id, id)");
                    db.close();
                } else {
                    targetPath = join(dir, "pocket.mdbx");
                    // Pre-create env once so child processes don't race on initial dir/DBI creation
                    const s = await MdbxStorage.open(targetPath, {
                        syncMode: engine === "mdbx-nometasync" ? "nometasync" : "durable",
                    });

                    await s.close(BACKGROUND_CONTEXT);
                }

                // Start 2 reader processes
                const readerPromises = [0, 1].map((rId) =>
                    spawnMpWorker(["mp-reader", engine, targetPath, String(rId), "0", stopFile]),
                );

                // Start P writer processes concurrently
                const tWall0 = performance.now();
                const writerResults = await Promise.all(
                    Array.from({ length: writers }, (_, wId) =>
                        spawnMpWorker([
                            "mp-writer",
                            engine,
                            targetPath,
                            String(wId),
                            String(txnsPerWriter),
                            stopFile,
                        ]),
                    ),
                );
                const wallMs = performance.now() - tWall0;

                writeFileSync(stopFile, "1");
                const readerResults = await Promise.all(readerPromises);

                const allWriteUs: number[] = [];
                let totalCompleted = 0;
                let totalBusy = 0;
                let totalErrors = 0;

                for (const wr of writerResults) {
                    totalCompleted += wr.completed as number;
                    totalBusy += wr.busyRetries as number;
                    totalErrors += wr.errors as number;
                    allWriteUs.push(...(wr.latenciesUs as number[]));
                }

                const allReadUs: number[] = [];
                let totalReads = 0;
                let readErrors = 0;

                for (const rr of readerResults) {
                    totalReads += rr.completed as number;
                    readErrors += rr.errors as number;
                    allReadUs.push(...(rr.latenciesUs as number[]));
                }

                const wStats = summarize(allWriteUs.map((u) => u / 1000)); // ms
                const rStats = summarize(allReadUs); // us
                const writeTps = (totalCompleted / wallMs) * 1000;

                console.log(
                    `  ${engine.padEnd(16)} ${fmt(writeTps, 0).padStart(6)} txn/s  ` +
                        `write p50=${fmt(wStats.p50, 2)}ms p99=${fmt(wStats.p99, 2)}ms max=${fmt(wStats.max, 1)}ms  ` +
                        `busy=${totalBusy} err=${totalErrors}  ` +
                        `reads=${totalReads} read-p99=${fmt(rStats.p99, 0)}us`,
                );
                recordResult({
                    bench: "C_multiprocess",
                    engine,
                    writers,
                    readers: 2,
                    txnsPerWriter,
                    totalCompleted,
                    wallMs,
                    writeTps,
                    busyRetries: totalBusy,
                    writeErrors: totalErrors,
                    writeLatMs: wStats,
                    totalReads,
                    readErrors,
                    readLatUs: rStats,
                });
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        }
    }
}

// ============================================================================
// Bench D: SIGKILL Crash Durability Verification
// ============================================================================
async function runBenchD() {
    console.log("\n=== BENCH D: SIGKILL Crash Durability Test ===");
    const ctx = BACKGROUND_CONTEXT;

    for (const backend of ["sqlite-group", "mdbx"] as const) {
        const rounds = 5;
        let totalAcked = 0;
        let totalLost = 0;

        for (let round = 0; round < rounds; round++) {
            const dir = mkdtempSync(join(benchRoot, `benchD-${backend}-r${round}-`));
            const targetPath = join(dir, backend === "mdbx" ? "pocket.mdbx" : "pocket.sqlite");

            try {
                const ackedIds: number[] = [];
                const killAt = 12 + round * 5; // kill after 12, 17, 22, 27, 32 durable ACKs

                await new Promise<void>((resolve, reject) => {
                    const child = spawn(
                        process.execPath,
                        [join(HERE, "mp-worker.ts"), "crash-writer", backend, targetPath, "300"],
                        { stdio: ["ignore", "pipe", "pipe"] },
                    );
                    let buf = "";
                    let killed = false;

                    child.stdout.on("data", (chunk) => {
                        buf += String(chunk);
                        let nl: number;

                        while ((nl = buf.indexOf("\n")) !== -1) {
                            const line = buf.slice(0, nl).trim();

                            buf = buf.slice(nl + 1);

                            if (line.startsWith("ACK ")) {
                                ackedIds.push(Number(line.slice(4)));

                                if (!killed && ackedIds.length >= killAt) {
                                    killed = true;
                                    child.kill("SIGKILL");
                                }
                            }
                        }
                    });
                    child.on("close", () => resolve());
                    child.on("error", reject);
                });

                // Reopen fresh and verify EVERY acknowledged ID exists on disk!
                const storage =
                    backend === "mdbx"
                        ? await MdbxStorage.open(targetPath, { syncMode: "durable" })
                        : await GroupCommitSqliteStorage.open(targetPath, { syncMode: "FULL" });

                try {
                    let lost = 0;

                    for (const id of ackedIds) {
                        const got = await storage.entry(id as EntryId, ctx);

                        if (got === undefined) {
                            lost++;
                        }
                    }

                    totalAcked += ackedIds.length;
                    totalLost += lost;

                    if (lost > 0) {
                        throw new Error(
                            `DURABILITY FAILURE on ${backend} round ${round}: lost ${lost}/${ackedIds.length} ACKed commits!`,
                        );
                    }
                } finally {
                    await storage.close(ctx);
                }
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        }

        console.log(
            `  ${backend.padEnd(16)} ${rounds}/${rounds} SIGKILL rounds PASSED  acked=${totalAcked}  lost=${totalLost}`,
        );
        recordResult({
            bench: "D_sigkill",
            backend,
            rounds,
            totalAcked,
            totalLost,
            passed: totalLost === 0,
        });
    }
}

console.log(
    `Pi Pocket Storage Benchmark Suite | Node ${process.version} | ${cpus().length} vCPU | libmdbx ${mdbxVersion()} | load1=${currentLoad().load1}`,
);
console.log(`Raw JSONL output: ${JSONL_PATH}`);

// Truncate previous run for clean dataset
if (!onlyArg) {
    writeFileSync(JSONL_PATH, "");
}

try {
    if (suites.has("a")) {
        await runBenchA();
    }

    if (suites.has("b")) {
        await runBenchB();
    }

    if (suites.has("c")) {
        await runBenchC();
    }

    if (suites.has("d")) {
        await runBenchD();
    }

    console.log("\nAll requested benchmark suites completed cleanly.");
} finally {
    rmSync(benchRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
