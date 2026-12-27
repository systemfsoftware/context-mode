#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#include "sqlite3.c"

#define CM_DB_TIMEOUT_MS 5000
#define CM_ERR_CAP 1024

#define CM_ERR_GONE 1
#define CM_ERR_CORRUPT 2
#define CM_ERR_STALE 3
#define CM_ERR_IO 4

typedef struct {
    sqlite3 *db;
    char err[CM_ERR_CAP];
} CmStore;

static void cm_set_err(CmStore *s, const char *msg) {
    if (s == NULL) return;
    snprintf(s->err, sizeof(s->err), "%s", msg ? msg : "");
}

static void cm_set_db_err(CmStore *s) {
    if (s == NULL) return;
    snprintf(s->err, sizeof(s->err), "%s", s->db ? sqlite3_errmsg(s->db) : "database error");
}

static void cm_set_out_err(uint8_t *err, size_t cap, const char *msg) {
    if (err == NULL || cap == 0) return;
    snprintf((char *)err, cap, "%s", msg ? msg : "");
}

static char *cm_slice_dup(const uint8_t *data, size_t len) {
    if (data == NULL && len != 0) return NULL;
    if (memchr(data, 0, len) != NULL) return NULL;
    char *out = (char *)malloc(len + 1);
    if (out == NULL) return NULL;
    if (len > 0) memcpy(out, data, len);
    out[len] = 0;
    return out;
}

static int cm_primary_code(sqlite3 *db) {
    if (db == NULL) return 0;
    return sqlite3_extended_errcode(db) & 0xff;
}

static int cm_is_corrupt(sqlite3 *db) {
    int p = cm_primary_code(db);
    return p == 11 || p == 26;
}

static int cm_mkdirs_parent(const char *path) {
    const size_t n = strlen(path);
    if (n == 0 || n >= 4096) return -1;
    char buf[4096];
    memcpy(buf, path, n + 1);
    char *slash = strrchr(buf, '/');
    if (slash == NULL || slash == buf) return 0;
    *slash = 0;
    for (char *p = buf + 1; *p; p++) {
        if (*p != '/') continue;
        *p = 0;
        if (mkdir(buf, 0700) != 0 && errno != EEXIST) return -1;
        *p = '/';
    }
    if (mkdir(buf, 0700) != 0 && errno != EEXIST) return -1;
    return 0;
}

static void cm_unlink_db_files(const char *path) {
    char buf[4200];
    unlink(path);
    snprintf(buf, sizeof(buf), "%s-wal", path);
    unlink(buf);
    snprintf(buf, sizeof(buf), "%s-shm", path);
    unlink(buf);
}

static void cm_iso_time(int64_t ms, char *out, size_t cap) {
    time_t secs = (time_t)(ms / 1000);
    int rem = (int)(ms % 1000);
    if (rem < 0) rem += 1000;
    struct tm tm;
    gmtime_r(&secs, &tm);
    char base[32];
    strftime(base, sizeof(base), "%Y-%m-%dT%H:%M:%S", &tm);
    snprintf(out, cap, "%s.%03dZ", base, rem);
}

static const char *CM_PRAGMAS =
    "PRAGMA busy_timeout = 5000;\n"
    "PRAGMA journal_mode = WAL;\n";

static const char *CM_DDL_V1 =
    "CREATE TABLE IF NOT EXISTS events (\n"
    "  seq            INTEGER PRIMARY KEY AUTOINCREMENT,\n"
    "  session_id     TEXT NOT NULL,\n"
    "  worktree       TEXT NOT NULL,\n"
    "  agent          TEXT NOT NULL,\n"
    "  kind           TEXT NOT NULL CHECK (kind IN ('prompt','edit','cmd','toolerr','index','cost','decision')),\n"
    "  tool           TEXT,\n"
    "  key            TEXT,\n"
    "  path           TEXT,\n"
    "  ok             INTEGER,\n"
    "  exit_code      INTEGER,\n"
    "  bytes          INTEGER,\n"
    "  body           TEXT,\n"
    "  turn           INTEGER NOT NULL,\n"
    "  sandbox_bytes  INTEGER NOT NULL DEFAULT 0,\n"
    "  returned_bytes INTEGER NOT NULL DEFAULT 0,\n"
    "  created_at     INTEGER NOT NULL,\n"
    "  accessed_at    INTEGER NOT NULL\n"
    ");\n"
    "CREATE INDEX IF NOT EXISTS idx_events_session_kind_seq ON events(session_id, kind, seq);\n"
    "CREATE INDEX IF NOT EXISTS idx_events_session_kind_key_seq ON events(session_id, kind, key, seq);\n"
    "CREATE TABLE IF NOT EXISTS sources (\n"
    "  id          INTEGER PRIMARY KEY AUTOINCREMENT,\n"
    "  session_id  TEXT NOT NULL,\n"
    "  worktree    TEXT NOT NULL,\n"
    "  agent       TEXT NOT NULL,\n"
    "  kind        TEXT NOT NULL CHECK (kind IN ('path','content','url')),\n"
    "  label       TEXT NOT NULL,\n"
    "  bytes_total INTEGER NOT NULL,\n"
    "  chunk_count INTEGER NOT NULL,\n"
    "  created_ts  INTEGER NOT NULL,\n"
    "  created_at  TEXT NOT NULL,\n"
    "  accessed_ts INTEGER NOT NULL\n"
    ");\n"
    "CREATE INDEX IF NOT EXISTS idx_sources_accessed ON sources(accessed_ts);\n"
    "CREATE VIRTUAL TABLE IF NOT EXISTS chunks USING fts5(\n"
    "  source_id UNINDEXED,\n"
    "  session_id UNINDEXED,\n"
    "  worktree UNINDEXED,\n"
    "  agent UNINDEXED,\n"
    "  ord UNINDEXED,\n"
    "  body,\n"
    "  tokenize = 'unicode61 remove_diacritics 2'\n"
    ");\n"
    "CREATE TABLE IF NOT EXISTS meta (\n"
    "  key   TEXT PRIMARY KEY,\n"
    "  value TEXT NOT NULL\n"
    ");\n";

static const char *CM_DDL_V2 =
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_events_cost_session_turn ON events(session_id, turn) WHERE kind = 'cost';\n";

static const char *CM_DDL_V3 =
    "CREATE VIRTUAL TABLE chunks_v3 USING fts5(\n"
    "  source_id UNINDEXED,\n"
    "  session_id UNINDEXED,\n"
    "  worktree UNINDEXED,\n"
    "  agent UNINDEXED,\n"
    "  ord UNINDEXED,\n"
    "  body,\n"
    "  title,\n"
    "  tokenize = 'porter unicode61 remove_diacritics 2'\n"
    ");\n"
    "INSERT INTO chunks_v3(rowid, source_id, session_id, worktree, agent, ord, body, title)\n"
    "  SELECT rowid, source_id, session_id, worktree, agent, ord, body, '' FROM chunks;\n"
    "DROP TABLE chunks;\n"
    "ALTER TABLE chunks_v3 RENAME TO chunks;\n";

static const char *CM_DDL_V4 =
    "CREATE VIRTUAL TABLE chunks_tri USING fts5(\n"
    "  body,\n"
    "  title,\n"
    "  tokenize = 'trigram',\n"
    "  content = ''\n"
    ");\n"
    "INSERT INTO chunks_tri(rowid, body, title) SELECT rowid, body, title FROM chunks;\n"
    "CREATE VIRTUAL TABLE chunks_vocab USING fts5vocab(chunks, 'row');\n";

static const char *CM_DDL_V5 =
    "CREATE VIRTUAL TABLE line_units USING fts5(\n"
    "  body,\n"
    "  source_id UNINDEXED,\n"
    "  session_id UNINDEXED,\n"
    "  ord UNINDEXED,\n"
    "  tokenize = 'porter unicode61 remove_diacritics 2'\n"
    ");\n";

static const char *CM_DDL_V6 =
    "UPDATE sources SET label = replace(label, char(92), '/') WHERE kind = 'path' AND instr(label, char(92)) > 0;\n";

static const char *CM_DDL_V7 =
    "ALTER TABLE sources ADD COLUMN unit_lo INTEGER;\n"
    "ALTER TABLE sources ADD COLUMN unit_hi INTEGER;\n"
    "CREATE INDEX IF NOT EXISTS idx_sources_session ON sources(session_id, id);\n"
    "UPDATE sources SET unit_lo = g.lo, unit_hi = g.hi\n"
    "  FROM (SELECT source_id, MIN(rowid) AS lo, MAX(rowid) AS hi FROM line_units GROUP BY source_id) AS g\n"
    "  WHERE g.source_id = sources.id;\n";

static const char *CM_DDL_V8 =
    "ALTER TABLE events ADD COLUMN subagent TEXT;\n";

static const char *CM_DDL_V9 =
    "ALTER TABLE events ADD COLUMN call_id TEXT;\n"
    "CREATE INDEX IF NOT EXISTS idx_events_call_id ON events(call_id) WHERE call_id IS NOT NULL;\n";

static const char *cm_migration_sql(int version) {
    switch (version) {
        case 1: return CM_DDL_V1;
        case 2: return CM_DDL_V2;
        case 3: return CM_DDL_V3;
        case 4: return CM_DDL_V4;
        case 5: return CM_DDL_V5;
        case 6: return CM_DDL_V6;
        case 7: return CM_DDL_V7;
        case 8: return CM_DDL_V8;
        case 9: return CM_DDL_V9;
        default: return NULL;
    }
}

static int cm_exec_plain(sqlite3 *db, const char *sql) {
    char *msg = NULL;
    int rc = sqlite3_exec(db, sql, NULL, NULL, &msg);
    if (rc != SQLITE_OK) {
        if (msg != NULL) sqlite3_free(msg);
        return rc;
    }
    return SQLITE_OK;
}

static int cm_read_user_version(sqlite3 *db, int *out_version) {
    sqlite3_stmt *st = NULL;
    int rc = sqlite3_prepare_v2(db, "PRAGMA user_version", -1, &st, NULL);
    if (rc != SQLITE_OK) return rc;
    rc = sqlite3_step(st);
    if (rc == SQLITE_ROW) {
        *out_version = sqlite3_column_int(st, 0);
        rc = SQLITE_OK;
    } else if (rc == SQLITE_DONE) {
        *out_version = 0;
        rc = SQLITE_OK;
    }
    sqlite3_finalize(st);
    return rc;
}

static int cm_apply_migrations(sqlite3 *db, int from_version, char *err, size_t err_cap) {
    if (from_version == 9) return 0;
    if (from_version > 9) {
        snprintf(err, err_cap, "context.db schema %d is newer than this build (9)", from_version);
        return -CM_ERR_STALE;
    }
    if (cm_exec_plain(db, CM_PRAGMAS) != SQLITE_OK) {
        snprintf(err, err_cap, "%s", sqlite3_errmsg(db));
        return cm_is_corrupt(db) ? -CM_ERR_CORRUPT : -CM_ERR_IO;
    }
    if (cm_exec_plain(db, "BEGIN IMMEDIATE") != SQLITE_OK) {
        snprintf(err, err_cap, "%s", sqlite3_errmsg(db));
        return -CM_ERR_IO;
    }
    for (int v = 1; v <= 9; v++) {
        if (v <= from_version) continue;
        const char *sql = cm_migration_sql(v);
        if (sql == NULL) continue;
        int rc = cm_exec_plain(db, sql);
        if (rc != SQLITE_OK) {
            snprintf(err, err_cap, "%s", sqlite3_errmsg(db));
            cm_exec_plain(db, "ROLLBACK");
            return cm_is_corrupt(db) ? -CM_ERR_CORRUPT : -CM_ERR_IO;
        }
    }
    if (cm_exec_plain(db, "PRAGMA user_version = 9; COMMIT") != SQLITE_OK) {
        snprintf(err, err_cap, "%s", sqlite3_errmsg(db));
        cm_exec_plain(db, "ROLLBACK");
        return -CM_ERR_IO;
    }
    return 0;
}

static int cm_publish_without_link(const char *tmp, const char *path, char *err, size_t err_cap) {
    char claim[4200];
    snprintf(claim, sizeof(claim), "%s.publish", path);
    struct timespec start;
    clock_gettime(CLOCK_REALTIME, &start);
    for (;;) {
        if (access(path, F_OK) == 0) return 0;
        if (mkdir(claim, 0700) == 0) {
            int rc = 0;
            if (access(path, F_OK) != 0) {
                if (rename(tmp, path) != 0) {
                    snprintf(err, err_cap, "publish context.db: %s", strerror(errno));
                    rc = -CM_ERR_IO;
                }
            }
            rmdir(claim);
            return rc;
        }
        int e = errno;
        if (e != EEXIST && e != EPERM) {
            snprintf(err, err_cap, "publish context.db: %s", strerror(e));
            return -CM_ERR_IO;
        }
        struct timespec now;
        clock_gettime(CLOCK_REALTIME, &now);
        long elapsed = (now.tv_sec - start.tv_sec) * 1000L + (now.tv_nsec - start.tv_nsec) / 1000000L;
        if (elapsed >= CM_DB_TIMEOUT_MS) {
            struct stat st;
            if (stat(claim, &st) == 0 && st.st_mtime < start.tv_sec) rmdir(claim);
            snprintf(err, err_cap, "context.db was not published within %d ms: %s was held; open again", CM_DB_TIMEOUT_MS, claim);
            return -CM_ERR_IO;
        }
        struct timespec wait = {0, 5 * 1000 * 1000};
        nanosleep(&wait, NULL);
    }
}

static int cm_create_atomically(const char *path, char *err, size_t err_cap) {
    char tmp[4200];
    snprintf(tmp, sizeof(tmp), "%s.tmp-XXXXXX", path);
    int fd = mkstemp(tmp);
    if (fd < 0) {
        snprintf(err, err_cap, "create context.db temp: %s", strerror(errno));
        return -CM_ERR_IO;
    }
    close(fd);
    sqlite3 *db = NULL;
    int rc = sqlite3_open_v2(tmp, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, NULL);
    if (rc != SQLITE_OK) {
        snprintf(err, err_cap, "create context.db: %s", db ? sqlite3_errmsg(db) : "open failed");
        if (db) sqlite3_close(db);
        cm_unlink_db_files(tmp);
        return -CM_ERR_IO;
    }
    sqlite3_busy_timeout(db, CM_DB_TIMEOUT_MS);
    int migrated = cm_apply_migrations(db, 0, err, err_cap);
    int close_rc = sqlite3_close(db);
    if (migrated != 0) {
        cm_unlink_db_files(tmp);
        return migrated;
    }
    if (close_rc != SQLITE_OK) {
        snprintf(err, err_cap, "close context.db temp: %s", sqlite3_errstr(close_rc));
        cm_unlink_db_files(tmp);
        return -CM_ERR_IO;
    }
    int linked = link(tmp, path);
    if (linked == 0) {
        unlink(tmp);
        return 0;
    }
    int e = errno;
    if (e == EEXIST) {
        unlink(tmp);
        return 0;
    }
    if (e == EACCES || e == EPERM || e == ENOSYS || e == ENOTSUP || e == EOPNOTSUPP) {
        int out = cm_publish_without_link(tmp, path, err, err_cap);
        if (access(tmp, F_OK) == 0) unlink(tmp);
        return out;
    }
    snprintf(err, err_cap, "publish context.db: %s", strerror(e));
    cm_unlink_db_files(tmp);
    return -CM_ERR_IO;
}

int64_t cm_store_open(const uint8_t *path_data, size_t path_len, uint8_t *err_out, size_t err_cap) {
    char err[CM_ERR_CAP] = "";
    if (path_data == NULL || path_len == 0 || memchr(path_data, 0, path_len) != NULL) {
        cm_set_out_err(err_out, err_cap, "invalid database path");
        return -CM_ERR_IO;
    }
    char *path = cm_slice_dup(path_data, path_len);
    if (path == NULL) {
        cm_set_out_err(err_out, err_cap, "out of memory");
        return -CM_ERR_IO;
    }
    if (cm_mkdirs_parent(path) != 0) {
        snprintf(err, sizeof(err), "create project directory: %s", strerror(errno));
        free(path);
        cm_set_out_err(err_out, err_cap, err);
        return -CM_ERR_IO;
    }
    char wal[4200], shm[4200];
    snprintf(wal, sizeof(wal), "%s-wal", path);
    snprintf(shm, sizeof(shm), "%s-shm", path);
    int exists = access(path, F_OK) == 0;
    if (!exists && (access(wal, F_OK) == 0 || access(shm, F_OK) == 0)) {
        free(path);
        cm_set_out_err(err_out, err_cap, "context.db is missing but its WAL/SHM sibling remains");
        return -CM_ERR_GONE;
    }
    if (!exists) {
        int made = cm_create_atomically(path, err, sizeof(err));
        if (made != 0) {
            free(path);
            cm_set_out_err(err_out, err_cap, err);
            return made;
        }
    }
    sqlite3 *db = NULL;
    int rc = sqlite3_open_v2(path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, NULL);
    if (rc != SQLITE_OK) {
        snprintf(err, sizeof(err), "%s", db ? sqlite3_errmsg(db) : "open failed");
        if (db) sqlite3_close(db);
        free(path);
        cm_set_out_err(err_out, err_cap, err);
        return -CM_ERR_IO;
    }
    sqlite3_busy_timeout(db, CM_DB_TIMEOUT_MS);
    int version = 0;
    rc = cm_read_user_version(db, &version);
    if (rc != SQLITE_OK) {
        int corrupt = cm_is_corrupt(db);
        snprintf(err, sizeof(err), "%s", sqlite3_errmsg(db));
        sqlite3_close(db);
        free(path);
        cm_set_out_err(err_out, err_cap, err);
        return corrupt ? -CM_ERR_CORRUPT : -CM_ERR_IO;
    }
    int made = cm_apply_migrations(db, version, err, sizeof(err));
    if (made != 0) {
        sqlite3_close(db);
        free(path);
        cm_set_out_err(err_out, err_cap, err);
        return made;
    }
    free(path);
    CmStore *s = (CmStore *)calloc(1, sizeof(CmStore));
    if (s == NULL) {
        sqlite3_close(db);
        cm_set_out_err(err_out, err_cap, "out of memory");
        return -CM_ERR_IO;
    }
    s->db = db;
    return (int64_t)(uintptr_t)s;
}

int32_t cm_store_close(uint64_t handle) {
    if (handle == 0) return 0;
    CmStore *s = (CmStore *)(uintptr_t)handle;
    int rc = SQLITE_OK;
    if (s->db != NULL) rc = sqlite3_close(s->db);
    free(s);
    return rc == SQLITE_OK ? 0 : -(int32_t)rc;
}

int64_t cm_store_last_error(uint64_t handle, uint8_t *out, size_t cap) {
    if (handle == 0) {
        if (out && cap > 0) out[0] = 0;
        return -1;
    }
    CmStore *s = (CmStore *)(uintptr_t)handle;
    size_t n = strlen(s->err);
    if (out != NULL && cap > 0) {
        size_t copy = n < cap - 1 ? n : cap - 1;
        memcpy(out, s->err, copy);
        out[copy] = 0;
        return (int64_t)copy;
    }
    return (int64_t)n;
}

int64_t cm_store_user_version(uint64_t handle) {
    if (handle == 0) return -1;
    CmStore *s = (CmStore *)(uintptr_t)handle;
    int version = 0;
    int rc = cm_read_user_version(s->db, &version);
    if (rc != SQLITE_OK) {
        cm_set_db_err(s);
        return -(int64_t)rc;
    }
    return (int64_t)version;
}

static int32_t cm_store_exec(uint64_t handle, const char *sql, int want_error) {
    if (handle == 0) return -1;
    CmStore *s = (CmStore *)(uintptr_t)handle;
    int rc = cm_exec_plain(s->db, sql);
    if (rc != SQLITE_OK) {
        if (want_error) cm_set_db_err(s);
        return -(int32_t)rc;
    }
    return 0;
}

int32_t cm_store_begin(uint64_t handle) { return cm_store_exec(handle, "BEGIN IMMEDIATE", 1); }
int32_t cm_store_commit(uint64_t handle) { return cm_store_exec(handle, "COMMIT", 1); }
int32_t cm_store_rollback(uint64_t handle) { return cm_store_exec(handle, "ROLLBACK", 0); }

static int cm_bind_text_bytes(sqlite3_stmt *st, int idx, const uint8_t *data, size_t len) {
    if (len > 2147483647u) return SQLITE_TOOBIG;
    const char *p = (data != NULL && len > 0) ? (const char *)data : "";
    return sqlite3_bind_text(st, idx, p, (int)len, SQLITE_TRANSIENT);
}

int64_t cm_store_insert_source(
    uint64_t handle,
    const uint8_t *session_id, size_t session_len,
    const uint8_t *worktree, size_t worktree_len,
    const uint8_t *agent, size_t agent_len,
    const uint8_t *kind, size_t kind_len,
    const uint8_t *label, size_t label_len,
    int64_t bytes_total, int64_t chunk_count, int64_t created_ts
) {
    if (handle == 0) return -1;
    CmStore *s = (CmStore *)(uintptr_t)handle;
    sqlite3_stmt *st = NULL;
    int rc = sqlite3_prepare_v2(s->db,
        "INSERT INTO sources(session_id, worktree, agent, kind, label, bytes_total, chunk_count, created_ts, created_at, accessed_ts) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
        -1, &st, NULL);
    if (rc != SQLITE_OK) {
        cm_set_db_err(s);
        return -(int64_t)rc;
    }
    char created_at[64];
    cm_iso_time(created_ts, created_at, sizeof(created_at));
    rc = cm_bind_text_bytes(st, 1, session_id, session_len);
    if (rc == SQLITE_OK) rc = cm_bind_text_bytes(st, 2, worktree, worktree_len);
    if (rc == SQLITE_OK) rc = cm_bind_text_bytes(st, 3, agent, agent_len);
    if (rc == SQLITE_OK) rc = cm_bind_text_bytes(st, 4, kind, kind_len);
    if (rc == SQLITE_OK) rc = cm_bind_text_bytes(st, 5, label, label_len);
    if (rc == SQLITE_OK) rc = sqlite3_bind_int64(st, 6, bytes_total);
    if (rc == SQLITE_OK) rc = sqlite3_bind_int64(st, 7, chunk_count);
    if (rc == SQLITE_OK) rc = sqlite3_bind_int64(st, 8, created_ts);
    if (rc == SQLITE_OK) rc = sqlite3_bind_text(st, 9, created_at, -1, SQLITE_TRANSIENT);
    if (rc == SQLITE_OK) rc = sqlite3_bind_int64(st, 10, created_ts);
    if (rc == SQLITE_OK) rc = sqlite3_step(st);
    int64_t out = 0;
    if (rc == SQLITE_ROW) {
        out = (int64_t)sqlite3_column_int64(st, 0);
        rc = SQLITE_OK;
    } else if (rc == SQLITE_DONE) {
        out = (int64_t)sqlite3_last_insert_rowid(s->db);
        rc = SQLITE_OK;
    }
    if (rc != SQLITE_OK) {
        cm_set_db_err(s);
        out = -(int64_t)rc;
    }
    sqlite3_finalize(st);
    return out;
}

int64_t cm_store_insert_chunk(
    uint64_t handle,
    int64_t source_id,
    const uint8_t *session_id, size_t session_len,
    const uint8_t *worktree, size_t worktree_len,
    const uint8_t *agent, size_t agent_len,
    int64_t ord,
    const uint8_t *body, size_t body_len,
    const uint8_t *title, size_t title_len
) {
    if (handle == 0) return -1;
    CmStore *s = (CmStore *)(uintptr_t)handle;
    sqlite3_stmt *st = NULL;
    int rc = sqlite3_prepare_v2(s->db,
        "INSERT INTO chunks(source_id, session_id, worktree, agent, ord, body, title) VALUES (?, ?, ?, ?, ?, ?, ?)",
        -1, &st, NULL);
    if (rc != SQLITE_OK) {
        cm_set_db_err(s);
        return -(int64_t)rc;
    }
    if (rc == SQLITE_OK) rc = sqlite3_bind_int64(st, 1, source_id);
    if (rc == SQLITE_OK) rc = cm_bind_text_bytes(st, 2, session_id, session_len);
    if (rc == SQLITE_OK) rc = cm_bind_text_bytes(st, 3, worktree, worktree_len);
    if (rc == SQLITE_OK) rc = cm_bind_text_bytes(st, 4, agent, agent_len);
    if (rc == SQLITE_OK) rc = sqlite3_bind_int64(st, 5, ord);
    if (rc == SQLITE_OK) rc = cm_bind_text_bytes(st, 6, body, body_len);
    if (rc == SQLITE_OK) rc = cm_bind_text_bytes(st, 7, title, title_len);
    if (rc == SQLITE_OK) rc = sqlite3_step(st);
    int64_t out = 0;
    if (rc == SQLITE_DONE) {
        out = (int64_t)sqlite3_last_insert_rowid(s->db);
        rc = SQLITE_OK;
    }
    if (rc != SQLITE_OK) {
        cm_set_db_err(s);
        out = -(int64_t)rc;
    }
    sqlite3_finalize(st);
    return out;
}

int32_t cm_store_insert_tri(
    uint64_t handle,
    int64_t rowid,
    const uint8_t *body, size_t body_len,
    const uint8_t *title, size_t title_len
) {
    if (handle == 0) return -1;
    CmStore *s = (CmStore *)(uintptr_t)handle;
    sqlite3_stmt *st = NULL;
    int rc = sqlite3_prepare_v2(s->db,
        "INSERT INTO chunks_tri(rowid, body, title) VALUES (?, ?, ?)",
        -1, &st, NULL);
    if (rc != SQLITE_OK) {
        cm_set_db_err(s);
        return -(int32_t)rc;
    }
    if (rc == SQLITE_OK) rc = sqlite3_bind_int64(st, 1, rowid);
    if (rc == SQLITE_OK) rc = cm_bind_text_bytes(st, 2, body, body_len);
    if (rc == SQLITE_OK) rc = cm_bind_text_bytes(st, 3, title, title_len);
    if (rc == SQLITE_OK) rc = sqlite3_step(st);
    if (rc == SQLITE_DONE) rc = SQLITE_OK;
    if (rc != SQLITE_OK) cm_set_db_err(s);
    sqlite3_finalize(st);
    return rc == SQLITE_OK ? 0 : -(int32_t)rc;
}
