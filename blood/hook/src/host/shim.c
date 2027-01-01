#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stddef.h>
#include <time.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>

static int32_t write_stdin_tmp(const uint8_t *bytes, size_t len) {
    if (len == 0) return 0;
    if (bytes == NULL) return -EINVAL;
    char path[4096];
    const char *tmp = getenv("TMPDIR");
    if (tmp != NULL && tmp[0] != '\0' && strlen(tmp) + 16 < sizeof(path)) {
        (void)snprintf(path, sizeof(path), "%s/cm-hook-XXXXXX", tmp);
    } else {
        (void)snprintf(path, sizeof(path), "/tmp/cm-hook-XXXXXX");
    }
    int fd = mkstemp(path);
    if (fd < 0) return -errno;
    (void)unlink(path);
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, bytes + off, len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            int e = errno;
            (void)close(fd);
            return -e;
        }
        if (n == 0) {
            (void)close(fd);
            return -EIO;
        }
        off += (size_t)n;
    }
    if (lseek(fd, 0, SEEK_SET) < 0) {
        int e = errno;
        (void)close(fd);
        return -e;
    }
    if (fd == 0) {
        (void)fcntl(0, F_SETFD, 0);
    } else {
        if (dup2(fd, 0) < 0) {
            int e = errno;
            (void)close(fd);
            return -e;
        }
        (void)close(fd);
    }
    return 0;
}

int32_t cm_exec(const uint8_t *spec, size_t spec_len, const uint8_t *stdin_bytes, size_t stdin_len) {
    if (spec == NULL || spec_len == 0 || spec[spec_len - 1] != 0) return -EINVAL;
    char *argv[129];
    size_t argc = 0;
    size_t start = 0;
    for (size_t i = 0; i < spec_len; i++) {
        if (spec[i] == 0) {
            if (argc >= 127) return -E2BIG;
            argv[argc++] = (char *)spec + start;
            start = i + 1;
        }
    }
    argv[argc] = NULL;
    if (argc < 2) return -EINVAL;
    int32_t rc = write_stdin_tmp(stdin_bytes, stdin_len);
    if (rc != 0) return rc;
    execvp(argv[0], argv);
    return -errno;
}

static char *cm_fs_dup(const uint8_t *data, size_t len) {
    if (data == NULL && len != 0) return NULL;
    if (memchr(data, 0, len) != NULL) return NULL;
    char *out = (char *)malloc(len + 1);
    if (out == NULL) return NULL;
    if (len > 0) memcpy(out, data, len);
    out[len] = 0;
    return out;
}

int32_t cm_fs_link(const uint8_t *old_data, size_t old_len, const uint8_t *new_data, size_t new_len) {
    char *oldp = cm_fs_dup(old_data, old_len);
    char *newp = cm_fs_dup(new_data, new_len);
    if (oldp == NULL || newp == NULL) {
        free(oldp);
        free(newp);
        return -EINVAL;
    }
    int rc = link(oldp, newp);
    int e = rc == 0 ? 0 : -errno;
    free(oldp);
    free(newp);
    return e;
}

int32_t cm_fs_rename(const uint8_t *old_data, size_t old_len, const uint8_t *new_data, size_t new_len) {
    char *oldp = cm_fs_dup(old_data, old_len);
    char *newp = cm_fs_dup(new_data, new_len);
    if (oldp == NULL || newp == NULL) {
        free(oldp);
        free(newp);
        return -EINVAL;
    }
    int rc = rename(oldp, newp);
    int e = rc == 0 ? 0 : -errno;
    free(oldp);
    free(newp);
    return e;
}

/* A new empty file with the mode of another. It is private until the mode is set, so a secret never shows. */
int32_t cm_fs_create_like(const uint8_t *new_data, size_t new_len, const uint8_t *like_data, size_t like_len) {
    char *newp = cm_fs_dup(new_data, new_len);
    char *like = cm_fs_dup(like_data, like_len);
    struct stat st;
    int e = newp == NULL || like == NULL ? -EINVAL : 0;
    if (e == 0 && stat(like, &st) != 0) e = -errno;
    int fd = -1;
    if (e == 0 && (fd = open(newp, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600)) < 0) e = -errno;
    if (e == 0 && fchmod(fd, st.st_mode & 0777) != 0) {
        e = -errno;
        (void)unlink(newp);
    }
    if (fd >= 0) (void)close(fd);
    free(newp);
    free(like);
    return e;
}

int32_t cm_fs_rmdir(const uint8_t *path_data, size_t path_len) {
    char *path = cm_fs_dup(path_data, path_len);
    if (path == NULL) return -EINVAL;
    int rc = rmdir(path);
    int e = rc == 0 ? 0 : -errno;
    free(path);
    return e;
}

int32_t cm_fs_unlink(const uint8_t *path_data, size_t path_len) {
    char *path = cm_fs_dup(path_data, path_len);
    if (path == NULL) return -EINVAL;
    int rc = unlink(path);
    int e = rc == 0 ? 0 : -errno;
    free(path);
    return e;
}

int32_t cm_pid_alive(int64_t pid) {
    if (pid <= 0) return 0;
    if (kill((pid_t)pid, 0) == 0) return 1;
    return errno == EPERM ? 1 : 0;
}

int32_t cm_uuid(uint8_t *out, size_t cap) {
    if (out == NULL || cap < 36) return -EINVAL;
    static const char *hex = "0123456789abcdef";
    uint8_t b[16];
    int fd = open("/dev/urandom", O_RDONLY);
    size_t got = 0;
    if (fd >= 0) {
        while (got < sizeof(b)) {
            ssize_t n = read(fd, b + got, sizeof(b) - got);
            if (n < 0) { if (errno == EINTR) continue; break; }
            if (n == 0) break;
            got += (size_t)n;
        }
        close(fd);
    }
    if (got < sizeof(b)) {
        struct timespec ts;
        clock_gettime(CLOCK_REALTIME, &ts);
        uint64_t x = (uint64_t)ts.tv_nsec ^ ((uint64_t)ts.tv_sec << 21) ^ ((uint64_t)getpid() << 7);
        for (size_t i = got; i < sizeof(b); i++) {
            x ^= x << 13; x ^= x >> 7; x ^= x << 17;
            b[i] = (uint8_t)(x & 0xff);
        }
    }
    b[6] = (uint8_t)((b[6] & 0x0f) | 0x40);
    b[8] = (uint8_t)((b[8] & 0x3f) | 0x80);
    size_t o = 0;
    for (int i = 0; i < 16; i++) {
        if (i == 4 || i == 6 || i == 8 || i == 10) out[o++] = '-';
        out[o++] = (uint8_t)hex[b[i] >> 4];
        out[o++] = (uint8_t)hex[b[i] & 0xf];
    }
    out[o] = 0;
    return 0;
}

int64_t cm_strerror(int32_t rc, uint8_t *out, size_t cap) {
    int err = rc < 0 ? -rc : rc;
    const char *msg = strerror(err);
    if (msg == NULL) return -1;
    size_t n = strlen(msg);
    if (out == NULL || cap == 0) return (int64_t)n;
    if (n > cap) n = cap;
    memcpy(out, msg, n);
    return (int64_t)n;
}
