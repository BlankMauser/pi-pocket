export {
    MdbxStorage,
    mdbxVersion,
    type MdbxStorageOptions,
    type MdbxSyncModeName,
} from "./mdbx-storage.ts";
export { migrateSqliteToMdbx, type MigrateSummary } from "./migrate.ts";
export { GroupCommitSqliteStorage, type GroupCommitSqliteOptions } from "./sqlite-group-storage.ts";

export type StorageBackend = "sqlite" | "sqlite-full" | "sqlite-group" | "mdbx" | "mdbx-nometasync";

const VALID_BACKENDS = new Set<string>([
    "sqlite",
    "sqlite-full",
    "sqlite-group",
    "mdbx",
    "mdbx-nometasync",
]);

export function parseStorageBackend(raw: string | undefined): StorageBackend {
    if (raw === undefined || raw.trim() === "") {
        return "sqlite-group";
    }

    const norm = raw.trim().toLowerCase();

    if (!VALID_BACKENDS.has(norm)) {
        throw new Error(
            `Unknown storage backend "${raw}". Expected one of: sqlite, sqlite-full, sqlite-group, mdbx, mdbx-nometasync`,
        );
    }

    return norm as StorageBackend;
}
