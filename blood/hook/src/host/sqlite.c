#define _GNU_SOURCE
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "sqlite3.c"

static sqlite3 *cm_db(uint64_t handle) {
    return (sqlite3 *)(uintptr_t)handle;
}

static sqlite3_stmt *cm_stmt(uint64_t handle) {
    return (sqlite3_stmt *)(uintptr_t)handle;
}

uint64_t cm_sqlite_open(const uint8_t *path_data, size_t path_len, uint8_t *err_out, size_t err_cap) {
    if (err_out != NULL && err_cap > 0) err_out[0] = 0;
    if (path_data == NULL || path_len == 0 || memchr(path_data, 0, path_len) != NULL) {
        if (err_out != NULL && err_cap > 0) snprintf((char *)err_out, err_cap, "invalid database path");
        return 0;
    }
    char *path = (char *)malloc(path_len + 1);
    if (path == NULL) {
        if (err_out != NULL && err_cap > 0) snprintf((char *)err_out, err_cap, "out of memory");
        return 0;
    }
    memcpy(path, path_data, path_len);
    path[path_len] = 0;
    sqlite3 *db = NULL;
    int rc = sqlite3_open_v2(path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, NULL);
    free(path);
    if (rc != SQLITE_OK) {
        if (err_out != NULL && err_cap > 0) snprintf((char *)err_out, err_cap, "%s", db ? sqlite3_errmsg(db) : "open failed");
        if (db != NULL) sqlite3_close(db);
        return 0;
    }
    return (uint64_t)(uintptr_t)db;
}

int32_t cm_sqlite_close(uint64_t handle) {
    if (handle == 0) return SQLITE_OK;
    return sqlite3_close(cm_db(handle));
}

int32_t cm_sqlite_keep_wal_on_close(uint64_t handle) {
    if (handle == 0) return SQLITE_MISUSE;
    return sqlite3_db_config(cm_db(handle), SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, 1, (int *)0);
}

int32_t cm_sqlite_busy_timeout(uint64_t handle, int32_t ms) {
    if (handle == 0) return SQLITE_MISUSE;
    return sqlite3_busy_timeout(cm_db(handle), ms);
}

int32_t cm_sqlite_exec(uint64_t handle, const uint8_t *sql_data, size_t sql_len) {
    if (handle == 0) return SQLITE_MISUSE;
    if (sql_data == NULL && sql_len != 0) return SQLITE_MISUSE;
    if (memchr(sql_data, 0, sql_len) != NULL) return SQLITE_MISUSE;
    char *sql = (char *)malloc(sql_len + 1);
    if (sql == NULL) return SQLITE_NOMEM;
    if (sql_len > 0) memcpy(sql, sql_data, sql_len);
    sql[sql_len] = 0;
    char *msg = NULL;
    int rc = sqlite3_exec(cm_db(handle), sql, NULL, NULL, &msg);
    if (msg != NULL) sqlite3_free(msg);
    free(sql);
    return rc;
}

uint64_t cm_sqlite_prepare(uint64_t handle, const uint8_t *sql_data, size_t sql_len) {
    if (handle == 0) return 0;
    if (sql_data == NULL && sql_len != 0) return 0;
    if (sql_len > 2147483647u) return 0;
    sqlite3_stmt *stmt = NULL;
    const char *sql = sql_data == NULL ? "" : (const char *)sql_data;
    int rc = sqlite3_prepare_v2(cm_db(handle), sql, (int)sql_len, &stmt, NULL);
    if (rc != SQLITE_OK) return 0;
    return (uint64_t)(uintptr_t)stmt;
}

int32_t cm_sqlite_bind_int64(uint64_t stmt, int32_t idx, int64_t value) {
    if (stmt == 0) return SQLITE_MISUSE;
    return sqlite3_bind_int64(cm_stmt(stmt), idx, value);
}

int32_t cm_sqlite_bind_text(uint64_t stmt, int32_t idx, const uint8_t *data, size_t len) {
    if (stmt == 0) return SQLITE_MISUSE;
    if (len > 2147483647u) return SQLITE_TOOBIG;
    const char *p = (data != NULL && len > 0) ? (const char *)data : "";
    return sqlite3_bind_text(cm_stmt(stmt), idx, p, (int)len, SQLITE_TRANSIENT);
}

int32_t cm_sqlite_bind_blob(uint64_t stmt, int32_t idx, const uint8_t *data, size_t len) {
    if (stmt == 0) return SQLITE_MISUSE;
    if (len > 2147483647u) return SQLITE_TOOBIG;
    const void *p = (data != NULL && len > 0) ? (const void *)data : (const void *)"";
    return sqlite3_bind_blob(cm_stmt(stmt), idx, p, (int)len, SQLITE_TRANSIENT);
}

int32_t cm_sqlite_bind_null(uint64_t stmt, int32_t idx) {
    if (stmt == 0) return SQLITE_MISUSE;
    return sqlite3_bind_null(cm_stmt(stmt), idx);
}

int32_t cm_sqlite_step(uint64_t stmt) {
    if (stmt == 0) return SQLITE_MISUSE;
    return sqlite3_step(cm_stmt(stmt));
}

int32_t cm_sqlite_reset(uint64_t stmt) {
    if (stmt == 0) return SQLITE_MISUSE;
    return sqlite3_reset(cm_stmt(stmt));
}

int32_t cm_sqlite_finalize(uint64_t stmt) {
    if (stmt == 0) return SQLITE_OK;
    return sqlite3_finalize(cm_stmt(stmt));
}

int32_t cm_sqlite_column_type(uint64_t stmt, int32_t col) {
    if (stmt == 0) return SQLITE_NULL;
    return sqlite3_column_type(cm_stmt(stmt), col);
}

int64_t cm_sqlite_column_int64(uint64_t stmt, int32_t col) {
    if (stmt == 0) return 0;
    return sqlite3_column_int64(cm_stmt(stmt), col);
}

double cm_sqlite_column_double(uint64_t stmt, int32_t col) {
    if (stmt == 0) return 0.0;
    return sqlite3_column_double(cm_stmt(stmt), col);
}

int64_t cm_sqlite_column_bytes(uint64_t stmt, int32_t col) {
    if (stmt == 0) return 0;
    return sqlite3_column_bytes(cm_stmt(stmt), col);
}

int64_t cm_sqlite_column_text(uint64_t stmt, int32_t col, uint8_t *out, size_t cap) {
    if (stmt == 0) return 0;
    const unsigned char *p = sqlite3_column_text(cm_stmt(stmt), col);
    int n = sqlite3_column_bytes(cm_stmt(stmt), col);
    if (p == NULL || n <= 0) return 0;
    if (out != NULL && cap > 0) {
        size_t copy = (size_t)n < cap ? (size_t)n : cap;
        memcpy(out, p, copy);
    }
    return (int64_t)n;
}

int64_t cm_sqlite_column_blob(uint64_t stmt, int32_t col, uint8_t *out, size_t cap) {
    if (stmt == 0) return 0;
    const void *p = sqlite3_column_blob(cm_stmt(stmt), col);
    int n = sqlite3_column_bytes(cm_stmt(stmt), col);
    if (p == NULL || n <= 0) return 0;
    if (out != NULL && cap > 0) {
        size_t copy = (size_t)n < cap ? (size_t)n : cap;
        memcpy(out, p, copy);
    }
    return (int64_t)n;
}

int64_t cm_sqlite_last_insert_rowid(uint64_t handle) {
    if (handle == 0) return 0;
    return sqlite3_last_insert_rowid(cm_db(handle));
}

int64_t cm_sqlite_changes(uint64_t handle) {
    if (handle == 0) return 0;
    return sqlite3_changes64(cm_db(handle));
}

int32_t cm_sqlite_errcode(uint64_t handle) {
    if (handle == 0) return SQLITE_MISUSE;
    return sqlite3_extended_errcode(cm_db(handle));
}

int64_t cm_sqlite_errmsg(uint64_t handle, uint8_t *out, size_t cap) {
    if (handle == 0) return 0;
    const char *msg = sqlite3_errmsg(cm_db(handle));
    if (msg == NULL) return 0;
    size_t n = strlen(msg);
    if (out != NULL && cap > 0) {
        size_t copy = n < cap ? n : cap;
        memcpy(out, msg, copy);
        if (copy < cap) out[copy] = 0;
    }
    return (int64_t)n;
}
