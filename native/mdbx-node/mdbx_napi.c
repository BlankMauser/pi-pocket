#define NAPI_VERSION 8
#include <node_api.h>
#include "mdbx.h"
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

#define NUM_DBIS 15

static const char *DBI_NAMES[NUM_DBIS] = {
    "meta",
    "record_ids",
    "conversations",
    "entries",
    "entries_by_conv",
    "entry_heads",
    "tasks",
    "tasks_by_conv",
    "submissions",
    "subs_by_conv",
    "subs_by_req",
    "documents",
    "doc_revs",
    "doc_by_addr",
    "doc_by_scope",
};

static int mdbx_ok(int rc) {
    return rc == MDBX_SUCCESS || rc == MDBX_RESULT_TRUE;
}

typedef struct {
    MDBX_env *env;
    MDBX_dbi dbis[NUM_DBIS];
    int closed;
} MdbxHandle;

static void throw_mdbx_err(napi_env env, const char *where, int rc) {
    char buf[256];
    snprintf(buf, sizeof(buf), "%s: %s (%d)", where, mdbx_strerror(rc), rc);
    napi_throw_error(env, "MDBX_ERROR", buf);
}

static void handle_finalize(napi_env env, void *data, void *hint) {
    (void)env;
    (void)hint;
    MdbxHandle *h = (MdbxHandle *)data;
    if (h) {
        if (!h->closed && h->env) {
            mdbx_env_close_ex(h->env, false);
            h->env = NULL;
            h->closed = 1;
        }
        free(h);
    }
}

static MdbxHandle *get_handle(napi_env env, napi_value val) {
    void *data = NULL;
    if (napi_get_value_external(env, val, &data) != napi_ok || !data) {
        napi_throw_type_error(env, NULL, "Invalid MDBX handle");
        return NULL;
    }
    MdbxHandle *h = (MdbxHandle *)data;
    if (h->closed || !h->env) {
        napi_throw_error(env, "MDBX_CLOSED", "MDBX environment is closed");
        return NULL;
    }
    return h;
}

static int cmp_bytes(const uint8_t *a, size_t alen, const uint8_t *b, size_t blen) {
    size_t m = alen < blen ? alen : blen;
    int c = m > 0 ? memcmp(a, b, m) : 0;
    if (c != 0) return c;
    return alen < blen ? -1 : (alen > blen ? 1 : 0);
}

/* version() -> string */
static napi_value fn_version(napi_env env, napi_callback_info info) {
    (void)info;
    const char *v = mdbx_version.git.describe ? mdbx_version.git.describe : "unknown";
    napi_value out;
    napi_create_string_utf8(env, v, NAPI_AUTO_LENGTH, &out);
    return out;
}

/* open(dir, syncMode=0, maxReaders=512, sizeUpperMb=4096) -> External<MdbxHandle> */
static napi_value fn_open(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value args[4];
    napi_get_cb_info(env, info, &argc, args, NULL, NULL);
    if (argc < 1) {
        napi_throw_type_error(env, NULL, "open(dir[, syncMode, maxReaders, sizeUpperMb]) requires dir");
        return NULL;
    }

    size_t path_len = 0;
    napi_get_value_string_utf8(env, args[0], NULL, 0, &path_len);
    char *path = (char *)malloc(path_len + 1);
    if (!path) {
        napi_throw_error(env, "ENOMEM", "Out of memory");
        return NULL;
    }
    napi_get_value_string_utf8(env, args[0], path, path_len + 1, &path_len);

    int32_t sync_mode = 0;
    int32_t max_readers = 512;
    int64_t size_upper_mb = 4096;
    if (argc >= 2) napi_get_value_int32(env, args[1], &sync_mode);
    if (argc >= 3) napi_get_value_int32(env, args[2], &max_readers);
    if (argc >= 4) napi_get_value_int64(env, args[3], &size_upper_mb);

    MdbxHandle *h = (MdbxHandle *)calloc(1, sizeof(MdbxHandle));
    if (!h) {
        free(path);
        napi_throw_error(env, "ENOMEM", "Out of memory");
        return NULL;
    }

    int rc = mdbx_env_create(&h->env);
    if (!mdbx_ok(rc)) {
        free(path);
        free(h);
        throw_mdbx_err(env, "mdbx_env_create", rc);
        return NULL;
    }

    rc = mdbx_env_set_option(h->env, MDBX_opt_max_db, 24);
    if (!mdbx_ok(rc)) {
        mdbx_env_close_ex(h->env, true);
        free(path);
        free(h);
        throw_mdbx_err(env, "mdbx_env_set_option(max_db)", rc);
        return NULL;
    }

    rc = mdbx_env_set_option(h->env, MDBX_opt_max_readers, (uint64_t)(max_readers > 0 ? max_readers : 512));
    if (!mdbx_ok(rc)) {
        mdbx_env_close_ex(h->env, true);
        free(path);
        free(h);
        throw_mdbx_err(env, "mdbx_env_set_option(max_readers)", rc);
        return NULL;
    }

    intptr_t upper = (intptr_t)(size_upper_mb > 0 ? size_upper_mb : 4096) * 1024 * 1024;
    intptr_t step = 4 * 1024 * 1024;
    rc = mdbx_env_set_geometry(h->env, 64 * 1024, -1, upper, step, -1, -1);
    if (!mdbx_ok(rc)) {
        mdbx_env_close_ex(h->env, true);
        free(path);
        free(h);
        throw_mdbx_err(env, "mdbx_env_set_geometry", rc);
        return NULL;
    }

    MDBX_env_flags_t flags = MDBX_NOSTICKYTHREADS | MDBX_LIFORECLAIM;
    if (sync_mode == 0) {
        flags |= MDBX_SYNC_DURABLE;
    } else if (sync_mode == 1) {
        flags |= MDBX_NOMETASYNC;
    } else if (sync_mode == 2) {
        flags |= MDBX_SAFE_NOSYNC;
    } else {
        mdbx_env_close_ex(h->env, true);
        free(path);
        free(h);
        napi_throw_range_error(env, NULL, "syncMode must be 0 (DURABLE), 1 (NOMETASYNC), or 2 (SAFE_NOSYNC)");
        return NULL;
    }

    rc = mdbx_env_open(h->env, path, flags, 0644);
    free(path);
    if (!mdbx_ok(rc)) {
        mdbx_env_close_ex(h->env, true);
        free(h);
        throw_mdbx_err(env, "mdbx_env_open", rc);
        return NULL;
    }

    MDBX_txn *txn = NULL;
    rc = mdbx_txn_begin_ex(h->env, NULL, MDBX_TXN_READWRITE, &txn, NULL);
    if (!mdbx_ok(rc)) {
        mdbx_env_close_ex(h->env, true);
        free(h);
        throw_mdbx_err(env, "mdbx_txn_begin_ex(init)", rc);
        return NULL;
    }

    for (int i = 0; i < NUM_DBIS; i++) {
        rc = mdbx_dbi_open(txn, DBI_NAMES[i], MDBX_CREATE, &h->dbis[i]);
        if (!mdbx_ok(rc)) {
            mdbx_txn_abort(txn);
            mdbx_env_close_ex(h->env, true);
            free(h);
            throw_mdbx_err(env, "mdbx_dbi_open", rc);
            return NULL;
        }
    }

    rc = mdbx_txn_commit_ex(txn, NULL);
    if (!mdbx_ok(rc)) {
        mdbx_env_close_ex(h->env, true);
        free(h);
        throw_mdbx_err(env, "mdbx_txn_commit_ex(init)", rc);
        return NULL;
    }

    napi_value ext;
    napi_create_external(env, h, handle_finalize, NULL, &ext);
    return ext;
}

/* close(handle) */
static napi_value fn_close(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    napi_get_cb_info(env, info, &argc, args, NULL, NULL);
    void *data = NULL;
    if (argc >= 1 && napi_get_value_external(env, args[0], &data) == napi_ok && data) {
        MdbxHandle *h = (MdbxHandle *)data;
        if (!h->closed && h->env) {
            mdbx_env_close_ex(h->env, false);
            h->env = NULL;
            h->closed = 1;
        }
    }
    napi_value undef;
    napi_get_undefined(env, &undef);
    return undef;
}

/* get(handle, dbiIdx, keyBuf) -> Buffer | undefined */
static napi_value fn_get(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3];
    napi_get_cb_info(env, info, &argc, args, NULL, NULL);
    MdbxHandle *h = get_handle(env, args[0]);
    if (!h) return NULL;

    int32_t dbi_idx = 0;
    napi_get_value_int32(env, args[1], &dbi_idx);
    if (dbi_idx < 0 || dbi_idx >= NUM_DBIS) {
        napi_throw_range_error(env, NULL, "Invalid DBI index");
        return NULL;
    }

    void *kdata = NULL;
    size_t klen = 0;
    napi_get_buffer_info(env, args[2], &kdata, &klen);

    MDBX_txn *txn = NULL;
    int rc = mdbx_txn_begin_ex(h->env, NULL, MDBX_TXN_RDONLY, &txn, NULL);
    if (!mdbx_ok(rc)) {
        throw_mdbx_err(env, "mdbx_txn_begin(RO)", rc);
        return NULL;
    }

    MDBX_val k = { kdata, klen };
    MDBX_val v = { NULL, 0 };
    rc = mdbx_get(txn, h->dbis[dbi_idx], &k, &v);
    napi_value out = NULL;
    if (rc == MDBX_SUCCESS) {
        napi_create_buffer_copy(env, v.iov_len, v.iov_base, NULL, &out);
    } else if (rc == MDBX_NOTFOUND) {
        napi_get_undefined(env, &out);
    } else {
        mdbx_txn_abort(txn);
        throw_mdbx_err(env, "mdbx_get", rc);
        return NULL;
    }
    mdbx_txn_abort(txn);
    return out;
}

/* scan(handle, dbiIdx, loBuf|null, hiBuf|null, reverse, limit) -> [{ key: Buffer, value: Buffer }] */
static napi_value fn_scan(napi_env env, napi_callback_info info) {
    size_t argc = 6;
    napi_value args[6];
    napi_get_cb_info(env, info, &argc, args, NULL, NULL);
    MdbxHandle *h = get_handle(env, args[0]);
    if (!h) return NULL;

    int32_t dbi_idx = 0;
    napi_get_value_int32(env, args[1], &dbi_idx);
    if (dbi_idx < 0 || dbi_idx >= NUM_DBIS) {
        napi_throw_range_error(env, NULL, "Invalid DBI index");
        return NULL;
    }

    napi_valuetype lo_t, hi_t;
    napi_typeof(env, args[2], &lo_t);
    napi_typeof(env, args[3], &hi_t);

    void *lo_data = NULL;
    size_t lo_len = 0;
    int has_lo = (lo_t != napi_null && lo_t != napi_undefined);
    if (has_lo) napi_get_buffer_info(env, args[2], &lo_data, &lo_len);

    void *hi_data = NULL;
    size_t hi_len = 0;
    int has_hi = (hi_t != napi_null && hi_t != napi_undefined);
    if (has_hi) napi_get_buffer_info(env, args[3], &hi_data, &hi_len);

    bool reverse = false;
    int32_t limit = 0;
    napi_get_value_bool(env, args[4], &reverse);
    napi_get_value_int32(env, args[5], &limit);

    MDBX_txn *txn = NULL;
    int rc = mdbx_txn_begin_ex(h->env, NULL, MDBX_TXN_RDONLY, &txn, NULL);
    if (!mdbx_ok(rc)) {
        throw_mdbx_err(env, "mdbx_txn_begin(scan)", rc);
        return NULL;
    }

    MDBX_cursor *cur = NULL;
    rc = mdbx_cursor_open(txn, h->dbis[dbi_idx], &cur);
    if (!mdbx_ok(rc)) {
        mdbx_txn_abort(txn);
        throw_mdbx_err(env, "mdbx_cursor_open(scan)", rc);
        return NULL;
    }

    MDBX_val k = { NULL, 0 };
    MDBX_val v = { NULL, 0 };

    if (!reverse) {
        if (has_lo) {
            k.iov_base = lo_data;
            k.iov_len = lo_len;
            rc = mdbx_cursor_get(cur, &k, &v, MDBX_SET_RANGE);
        } else {
            rc = mdbx_cursor_get(cur, &k, &v, MDBX_FIRST);
        }
    } else {
        if (has_hi) {
            k.iov_base = hi_data;
            k.iov_len = hi_len;
            rc = mdbx_cursor_get(cur, &k, &v, MDBX_SET_RANGE);
            if (rc == MDBX_NOTFOUND) {
                rc = mdbx_cursor_get(cur, &k, &v, MDBX_LAST);
            } else if (rc == MDBX_SUCCESS) {
                if (cmp_bytes((const uint8_t *)k.iov_base, k.iov_len, (const uint8_t *)hi_data, hi_len) > 0) {
                    rc = mdbx_cursor_get(cur, &k, &v, MDBX_PREV);
                }
            }
        } else {
            rc = mdbx_cursor_get(cur, &k, &v, MDBX_LAST);
        }
    }

    napi_value arr;
    napi_create_array(env, &arr);
    uint32_t out_idx = 0;

    while (rc == MDBX_SUCCESS && (limit <= 0 || (int32_t)out_idx < limit)) {
        if (!reverse && has_hi) {
            if (cmp_bytes((const uint8_t *)k.iov_base, k.iov_len, (const uint8_t *)hi_data, hi_len) > 0) {
                break;
            }
        }
        if (reverse && has_lo) {
            if (cmp_bytes((const uint8_t *)k.iov_base, k.iov_len, (const uint8_t *)lo_data, lo_len) < 0) {
                break;
            }
        }

        napi_value item, kbuf, vbuf;
        napi_create_object(env, &item);
        napi_create_buffer_copy(env, k.iov_len, k.iov_base, NULL, &kbuf);
        napi_create_buffer_copy(env, v.iov_len, v.iov_base, NULL, &vbuf);
        napi_set_named_property(env, item, "key", kbuf);
        napi_set_named_property(env, item, "value", vbuf);
        napi_set_element(env, arr, out_idx++, item);

        rc = mdbx_cursor_get(cur, &k, &v, reverse ? MDBX_PREV : MDBX_NEXT);
    }

    mdbx_cursor_close(cur);
    mdbx_txn_abort(txn);

    if (rc != MDBX_SUCCESS && rc != MDBX_NOTFOUND) {
        throw_mdbx_err(env, "mdbx_cursor_get(scan)", rc);
        return NULL;
    }
    return arr;
}

/* readDocument(handle, docIdBuf8, upperSeqBuf8) -> { record: Buffer, base: Buffer|null, deltas: Buffer[] } | undefined
 * Atomic single-RO-snapshot read of document metadata + latest base <= upperSeq + ascending delta tail.
 * Each doc_revs value is prefixed with 1 byte: 0x00 = base, 0x01 = delta.
 */
static napi_value fn_read_document(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3];
    napi_get_cb_info(env, info, &argc, args, NULL, NULL);
    MdbxHandle *h = get_handle(env, args[0]);
    if (!h) return NULL;

    void *id_data = NULL;
    size_t id_len = 0;
    napi_get_buffer_info(env, args[1], &id_data, &id_len);
    void *seq_data = NULL;
    size_t seq_len = 0;
    napi_get_buffer_info(env, args[2], &seq_data, &seq_len);
    if (id_len != 8 || seq_len != 8) {
        napi_throw_range_error(env, NULL, "docIdBuf and upperSeqBuf must be 8 bytes");
        return NULL;
    }

    MDBX_txn *txn = NULL;
    int rc = mdbx_txn_begin_ex(h->env, NULL, MDBX_TXN_RDONLY, &txn, NULL);
    if (!mdbx_ok(rc)) {
        throw_mdbx_err(env, "mdbx_txn_begin(readDocument)", rc);
        return NULL;
    }

    /* 1. Read document metadata from DBI 11 ("documents") */
    MDBX_val dk = { id_data, 8 };
    MDBX_val dv = { NULL, 0 };
    rc = mdbx_get(txn, h->dbis[11], &dk, &dv);
    if (rc == MDBX_NOTFOUND) {
        mdbx_txn_abort(txn);
        napi_value undef;
        napi_get_undefined(env, &undef);
        return undef;
    }
    if (rc != MDBX_SUCCESS) {
        mdbx_txn_abort(txn);
        throw_mdbx_err(env, "mdbx_get(documents)", rc);
        return NULL;
    }

    napi_value rec_buf;
    napi_create_buffer_copy(env, dv.iov_len, dv.iov_base, NULL, &rec_buf);

    /* 2. Walk DBI 12 ("doc_revs") backwards from docId||upperSeq until base (first byte == 0) */
    uint8_t hi_key[16];
    memcpy(hi_key, id_data, 8);
    memcpy(hi_key + 8, seq_data, 8);

    MDBX_cursor *cur = NULL;
    rc = mdbx_cursor_open(txn, h->dbis[12], &cur);
    if (!mdbx_ok(rc)) {
        mdbx_txn_abort(txn);
        throw_mdbx_err(env, "mdbx_cursor_open(doc_revs)", rc);
        return NULL;
    }

    MDBX_val rk = { hi_key, 16 };
    MDBX_val rv = { NULL, 0 };
    rc = mdbx_cursor_get(cur, &rk, &rv, MDBX_SET_RANGE);
    if (rc == MDBX_NOTFOUND) {
        rc = mdbx_cursor_get(cur, &rk, &rv, MDBX_LAST);
    } else if (rc == MDBX_SUCCESS) {
        if (cmp_bytes((const uint8_t *)rk.iov_base, rk.iov_len, hi_key, 16) > 0) {
            rc = mdbx_cursor_get(cur, &rk, &rv, MDBX_PREV);
        }
    }

    size_t cap = 16;
    size_t delta_count = 0;
    napi_value *deltas_rev = (napi_value *)malloc(cap * sizeof(napi_value));
    napi_value base_buf = NULL;

    while (rc == MDBX_SUCCESS) {
        if (rk.iov_len != 16 || memcmp(rk.iov_base, id_data, 8) != 0) {
            break;
        }
        const uint8_t *vp = (const uint8_t *)rv.iov_base;
        if (rv.iov_len >= 1) {
            napi_value payload;
            napi_create_buffer_copy(env, rv.iov_len - 1, vp + 1, NULL, &payload);
            if (vp[0] == 0) {
                base_buf = payload;
                break;
            } else {
                if (delta_count == cap) {
                    cap *= 2;
                    deltas_rev = (napi_value *)realloc(deltas_rev, cap * sizeof(napi_value));
                }
                deltas_rev[delta_count++] = payload;
            }
        }
        rc = mdbx_cursor_get(cur, &rk, &rv, MDBX_PREV);
    }

    mdbx_cursor_close(cur);
    mdbx_txn_abort(txn);

    if (rc != MDBX_SUCCESS && rc != MDBX_NOTFOUND) {
        free(deltas_rev);
        throw_mdbx_err(env, "mdbx_cursor_get(doc_revs)", rc);
        return NULL;
    }

    napi_value out;
    napi_create_object(env, &out);
    napi_set_named_property(env, out, "record", rec_buf);
    if (base_buf) {
        napi_set_named_property(env, out, "base", base_buf);
    } else {
        napi_value null_val;
        napi_get_null(env, &null_val);
        napi_set_named_property(env, out, "base", null_val);
    }

    napi_value deltas_arr;
    napi_create_array_with_length(env, delta_count, &deltas_arr);
    for (size_t i = 0; i < delta_count; i++) {
        /* Reverse so deltas are in ascending seq order */
        napi_set_element(env, deltas_arr, (uint32_t)i, deltas_rev[delta_count - 1 - i]);
    }
    free(deltas_rev);
    napi_set_named_property(env, out, "deltas", deltas_arr);
    return out;
}

/* ---------- Write Ops (Sync & Async off-main-thread via libuv) ---------- */

typedef struct {
    int32_t dbi_idx;
    int32_t op; /* 0 = PUT, 1 = DEL, 2 = DEL_PREFIX */
    uint8_t *key;
    size_t key_len;
    uint8_t *val;
    size_t val_len;
} WriteOp;

static void free_ops(WriteOp *ops, size_t count) {
    if (!ops) return;
    for (size_t i = 0; i < count; i++) {
        free(ops[i].key);
        free(ops[i].val);
    }
    free(ops);
}

static int parse_ops(napi_env env, napi_value arr, WriteOp **out_ops, size_t *out_count) {
    uint32_t len = 0;
    if (napi_get_array_length(env, arr, &len) != napi_ok) {
        napi_throw_type_error(env, NULL, "ops must be an array");
        return -1;
    }
    WriteOp *ops = (WriteOp *)calloc(len > 0 ? len : 1, sizeof(WriteOp));
    if (!ops) {
        napi_throw_error(env, "ENOMEM", "Out of memory");
        return -1;
    }
    for (uint32_t i = 0; i < len; i++) {
        napi_value item, v_dbi, v_op, v_key, v_val;
        napi_get_element(env, arr, i, &item);
        napi_get_named_property(env, item, "dbi", &v_dbi);
        napi_get_named_property(env, item, "op", &v_op);
        napi_get_named_property(env, item, "key", &v_key);
        napi_get_value_int32(env, v_dbi, &ops[i].dbi_idx);
        napi_get_value_int32(env, v_op, &ops[i].op);
        if (ops[i].dbi_idx < 0 || ops[i].dbi_idx >= NUM_DBIS) {
            free_ops(ops, len);
            napi_throw_range_error(env, NULL, "Invalid DBI index in write op");
            return -1;
        }
        void *kd = NULL;
        size_t kl = 0;
        napi_get_buffer_info(env, v_key, &kd, &kl);
        ops[i].key = (uint8_t *)malloc(kl > 0 ? kl : 1);
        if (kl > 0) memcpy(ops[i].key, kd, kl);
        ops[i].key_len = kl;

        if (ops[i].op == 0) {
            napi_get_named_property(env, item, "value", &v_val);
            void *vd = NULL;
            size_t vl = 0;
            napi_get_buffer_info(env, v_val, &vd, &vl);
            ops[i].val = (uint8_t *)malloc(vl > 0 ? vl : 1);
            if (vl > 0) memcpy(ops[i].val, vd, vl);
            ops[i].val_len = vl;
        }
    }
    *out_ops = ops;
    *out_count = len;
    return 0;
}

static int apply_write_ops(MdbxHandle *h, const WriteOp *ops, size_t count) {
    MDBX_txn *txn = NULL;
    int rc = mdbx_txn_begin_ex(h->env, NULL, MDBX_TXN_READWRITE, &txn, NULL);
    if (!mdbx_ok(rc)) return rc;

    for (size_t i = 0; i < count; i++) {
        const WriteOp *w = &ops[i];
        MDBX_dbi dbi = h->dbis[w->dbi_idx];
        if (w->op == 0) {
            MDBX_val k = { w->key, w->key_len };
            MDBX_val v = { w->val, w->val_len };
            rc = mdbx_put(txn, dbi, &k, &v, MDBX_UPSERT);
            if (!mdbx_ok(rc)) {
                mdbx_txn_abort(txn);
                return rc;
            }
        } else if (w->op == 1) {
            MDBX_val k = { w->key, w->key_len };
            rc = mdbx_del(txn, dbi, &k, NULL);
            if (!mdbx_ok(rc) && rc != MDBX_NOTFOUND) {
                mdbx_txn_abort(txn);
                return rc;
            }
        } else if (w->op == 2) {
            /* DEL_PREFIX */
            MDBX_cursor *cur = NULL;
            rc = mdbx_cursor_open(txn, dbi, &cur);
            if (!mdbx_ok(rc)) {
                mdbx_txn_abort(txn);
                return rc;
            }
            MDBX_val k = { w->key, w->key_len };
            MDBX_val v = { NULL, 0 };
            rc = mdbx_cursor_get(cur, &k, &v, MDBX_SET_RANGE);
            while (rc == MDBX_SUCCESS) {
                if (k.iov_len < w->key_len || memcmp(k.iov_base, w->key, w->key_len) != 0) {
                    break;
                }
                rc = mdbx_cursor_del(cur, MDBX_CURRENT);
                if (!mdbx_ok(rc)) {
                    mdbx_cursor_close(cur);
                    mdbx_txn_abort(txn);
                    return rc;
                }
                rc = mdbx_cursor_get(cur, &k, &v, MDBX_GET_CURRENT);
                if (rc == MDBX_NOTFOUND) break;
                if (rc != MDBX_SUCCESS) {
                    /* Some MDBX versions advance or need NEXT after cursor_del */
                    rc = mdbx_cursor_get(cur, &k, &v, MDBX_SET_RANGE);
                }
            }
            mdbx_cursor_close(cur);
        }
    }

    rc = mdbx_txn_commit_ex(txn, NULL);
    return mdbx_ok(rc) ? MDBX_SUCCESS : rc;
}

/* commitOpsSync(handle, ops) */
static napi_value fn_commit_ops_sync(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    napi_get_cb_info(env, info, &argc, args, NULL, NULL);
    MdbxHandle *h = get_handle(env, args[0]);
    if (!h) return NULL;

    WriteOp *ops = NULL;
    size_t count = 0;
    if (parse_ops(env, args[1], &ops, &count) != 0) return NULL;

    int rc = apply_write_ops(h, ops, count);
    free_ops(ops, count);
    if (rc != MDBX_SUCCESS) {
        throw_mdbx_err(env, "commitOpsSync", rc);
        return NULL;
    }

    napi_value undef;
    napi_get_undefined(env, &undef);
    return undef;
}

typedef struct {
    MdbxHandle *handle;
    napi_ref handle_ref;
    WriteOp *ops;
    size_t count;
    int rc;
    napi_deferred deferred;
    napi_async_work work;
} CommitWork;

static void commit_execute(napi_env env, void *data) {
    (void)env;
    CommitWork *cw = (CommitWork *)data;
    if (cw->handle->closed || !cw->handle->env) {
        cw->rc = MDBX_EINVAL;
        return;
    }
    cw->rc = apply_write_ops(cw->handle, cw->ops, cw->count);
}

static void commit_complete(napi_env env, napi_status status, void *data) {
    CommitWork *cw = (CommitWork *)data;
    if (status != napi_ok) {
        napi_value err, msg;
        napi_create_string_utf8(env, "Async work cancelled", NAPI_AUTO_LENGTH, &msg);
        napi_create_error(env, NULL, msg, &err);
        napi_reject_deferred(env, cw->deferred, err);
    } else if (cw->rc != MDBX_SUCCESS) {
        char buf[256];
        snprintf(buf, sizeof(buf), "commitOpsAsync: %s (%d)", mdbx_strerror(cw->rc), cw->rc);
        napi_value err, msg;
        napi_create_string_utf8(env, buf, NAPI_AUTO_LENGTH, &msg);
        napi_create_error(env, NULL, msg, &err);
        napi_reject_deferred(env, cw->deferred, err);
    } else {
        napi_value undef;
        napi_get_undefined(env, &undef);
        napi_resolve_deferred(env, cw->deferred, undef);
    }
    napi_delete_async_work(env, cw->work);
    napi_delete_reference(env, cw->handle_ref);
    free_ops(cw->ops, cw->count);
    free(cw);
}

/* commitOpsAsync(handle, ops) -> Promise<void> */
static napi_value fn_commit_ops_async(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    napi_get_cb_info(env, info, &argc, args, NULL, NULL);
    MdbxHandle *h = get_handle(env, args[0]);
    if (!h) return NULL;

    WriteOp *ops = NULL;
    size_t count = 0;
    if (parse_ops(env, args[1], &ops, &count) != 0) return NULL;

    CommitWork *cw = (CommitWork *)calloc(1, sizeof(CommitWork));
    if (!cw) {
        free_ops(ops, count);
        napi_throw_error(env, "ENOMEM", "Out of memory");
        return NULL;
    }
    cw->handle = h;
    cw->ops = ops;
    cw->count = count;
    napi_create_reference(env, args[0], 1, &cw->handle_ref);

    napi_value promise;
    napi_create_promise(env, &cw->deferred, &promise);

    napi_value resource_name;
    napi_create_string_utf8(env, "mdbx_commit_async", NAPI_AUTO_LENGTH, &resource_name);
    napi_create_async_work(env, NULL, resource_name, commit_execute, commit_complete, cw, &cw->work);
    napi_queue_async_work(env, cw->work);

    return promise;
}

static napi_value init_module(napi_env env, napi_value exports) {
    mdbx_setup_debug(MDBX_LOG_FATAL, MDBX_DBG_DONTCHANGE, NULL);
    napi_property_descriptor props[] = {
        { "version", NULL, fn_version, NULL, NULL, NULL, napi_default, NULL },
        { "open", NULL, fn_open, NULL, NULL, NULL, napi_default, NULL },
        { "close", NULL, fn_close, NULL, NULL, NULL, napi_default, NULL },
        { "get", NULL, fn_get, NULL, NULL, NULL, napi_default, NULL },
        { "scan", NULL, fn_scan, NULL, NULL, NULL, napi_default, NULL },
        { "readDocument", NULL, fn_read_document, NULL, NULL, NULL, napi_default, NULL },
        { "commitOpsSync", NULL, fn_commit_ops_sync, NULL, NULL, NULL, napi_default, NULL },
        { "commitOpsAsync", NULL, fn_commit_ops_async, NULL, NULL, NULL, napi_default, NULL },
    };
    napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
    return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init_module)
