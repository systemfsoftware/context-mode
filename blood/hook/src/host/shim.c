#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <fcntl.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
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
