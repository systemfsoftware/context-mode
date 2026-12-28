#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <sys/types.h>

// Signals the process group led by pgid. Returns 0 on success or -errno.
// Only group signalling lives here: spawn_io gives the child its own group,
// and std.sys.Process.kill refuses negative pids.
int32_t cm_proc_kill_group(int64_t pgid, int32_t sig) {
    if (pgid <= 0 || pgid > 2147483647LL) return -EINVAL;
    if (kill(-(pid_t)pgid, sig) == 0) return 0;
    return -errno;
}
