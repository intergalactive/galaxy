#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

#ifdef __linux__
#include <poll.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#elif defined(__APPLE__)
#include <libproc.h>
#endif

#if defined(__GNUC__) || defined(__clang__)
#define S3_EXPORT __attribute__((visibility("default")))
#else
#define S3_EXPORT
#endif

#ifdef __linux__
static size_t format_int32_ascii(int32_t value, char out_buf[16]) {
    char rev[16];
    size_t rev_len = 0;
    size_t out_len = 0;
    uint32_t mag;

    if (value < 0) {
        out_buf[out_len++] = '-';
        mag = (uint32_t)(-(int64_t)value);
    } else {
        mag = (uint32_t)value;
    }

    do {
        rev[rev_len++] = (char)('0' + (mag % 10U));
        mag /= 10U;
    } while (mag > 0U && rev_len < sizeof(rev));

    while (rev_len > 0U) {
        out_buf[out_len++] = rev[--rev_len];
    }
    return out_len;
}
#endif

static void write_err_and_exit(int err_fd, int32_t err_code) {
    if (err_code <= 0) {
        err_code = EIO;
    }
    const uint8_t *ptr = (const uint8_t *)&err_code;
    size_t remaining = sizeof(err_code);
    while (remaining > 0U) {
        ssize_t n = write(err_fd, ptr, remaining);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            break;
        }
        if (n == 0) {
            break;
        }
        ptr += (size_t)n;
        remaining -= (size_t)n;
    }
    close(err_fd);
    _exit(127);
}

static int move_above_stdio(int *fd) {
    if (*fd <= STDERR_FILENO) {
        int moved = fcntl(*fd, F_DUPFD_CLOEXEC, STDERR_FILENO + 1);
        if (moved < 0) {
            return errno;
        }
        close(*fd);
        *fd = moved;
    }
    return 0;
}

#ifndef __linux__
static int create_cloexec_pipe(int fds[2]) {
    if (pipe(fds) != 0) {
        return errno;
    }
    if (fcntl(fds[0], F_SETFD, FD_CLOEXEC) != 0 || fcntl(fds[1], F_SETFD, FD_CLOEXEC) != 0) {
        int err = errno;
        close(fds[0]);
        close(fds[1]);
        return err;
    }
    int err = move_above_stdio(&fds[1]);
    if (err != 0) {
        close(fds[0]);
        close(fds[1]);
    }
    return err;
}
#endif

#ifdef __linux__
/* Kernel getdents64 ABI, independent of libc's optional struct dirent64 alias. */
struct s3_linux_dirent64 {
    uint64_t ino;
    int64_t off;
    uint16_t reclen;
    uint8_t type;
    char name[];
};

static int close_proc_fds(int err_fd) {
    int dir_fd = open("/proc/self/fd", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (dir_fd < 0) {
        return errno;
    }

    /* No opendir/readdir after fork: use the kernel's directory records directly. */
    _Alignas(struct s3_linux_dirent64) unsigned char buf[4096];
    for (;;) {
        long n = syscall(SYS_getdents64, dir_fd, buf, sizeof(buf));
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            return errno;
        }
        if (n == 0) {
            return close(dir_fd) == 0 ? 0 : errno;
        }
        for (long pos = 0; pos < n;) {
            const struct s3_linux_dirent64 *entry = (const struct s3_linux_dirent64 *)(buf + pos);
            pos += entry->reclen;
            const char *name = entry->name;
            if (*name == '.') {
                continue;
            }
            int fd = 0;
            while (*name >= '0' && *name <= '9') {
                fd = fd * 10 + (*name++ - '0');
            }
            if (*name != '\0') {
                return EIO;
            }
            if (fd > STDERR_FILENO && fd != err_fd && fd != dir_fd && close(fd) != 0) {
                return errno;
            }
        }
    }
}
#endif

/* A descriptor opened before a limit was lowered can exceed even the current hard limit.
 * Inspect the child's actual table, and fail the spawn if we cannot account for it. */
static int close_inherited_fds(int err_fd) {
#ifdef __linux__
#ifdef SYS_close_range
    if ((err_fd == 3 || syscall(SYS_close_range, 3U, (unsigned int)err_fd - 1U, 0U) == 0) &&
        syscall(SYS_close_range, (unsigned int)err_fd + 1U, ~0U, 0U) == 0) {
        return 0;
    }
#endif
    return close_proc_fds(err_fd);
#elif defined(__APPLE__)
    /* Darwin's proc_pidinfo is a direct __proc_info wrapper. Use only stack storage
     * and repeat full batches until the remaining entries all fit. */
    struct proc_fdinfo entries[128];
    for (;;) {
        int bytes = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, entries, sizeof(entries));
        if (bytes <= 0) {
            return errno != 0 ? errno : EIO;
        }
        for (size_t i = 0; i < (size_t)bytes / sizeof(entries[0]); ++i) {
            int fd = entries[i].proc_fd;
            if (fd > STDERR_FILENO && fd != err_fd && close(fd) != 0) {
                return errno;
            }
        }
        if ((size_t)bytes < sizeof(entries)) {
            return 0;
        }
    }
#endif
}

S3_EXPORT int32_t s3_pty_set_nonblocking(int32_t fd) {
    int flags = fcntl(fd, F_GETFL);
    if (flags < 0 || fcntl(fd, F_SETFL, flags | O_NONBLOCK) != 0) {
        return errno;
    }
    return 0;
}

S3_EXPORT int32_t s3_pty_pidfd_open(int32_t pid) {
#if defined(__linux__) && defined(SYS_pidfd_open)
    return (int32_t)syscall(SYS_pidfd_open, pid, 0U);
#else
    (void)pid;
    errno = ENOSYS;
    return -1;
#endif
}

S3_EXPORT int32_t s3_pty_pidfd_send_signal(int32_t pidfd, int32_t sig) {
#if defined(__linux__) && defined(SYS_pidfd_send_signal)
    return (int32_t)syscall(SYS_pidfd_send_signal, pidfd, sig, NULL, 0U);
#else
    (void)pidfd;
    (void)sig;
    errno = ENOSYS;
    return -1;
#endif
}

/* siginfo_t has different layouts on Linux and Darwin. Report a waitpid-style
 * status while WNOWAIT still reserves the root's PID for session discovery. */
S3_EXPORT int32_t s3_pty_wait_status(const siginfo_t *info, int32_t pid, int32_t *status) {
    if (info->si_pid != pid) {
        return ECHILD;
    }
    switch (info->si_code) {
        case CLD_EXITED:
            *status = (info->si_status & 0xff) << 8;
            return 0;
        case CLD_KILLED:
        case CLD_DUMPED:
            *status = (info->si_status & 0x7f) | (info->si_code == CLD_DUMPED ? 0x80 : 0);
            return 0;
        default:
            return EINVAL;
    }
}

static size_t read_exact(int fd, void *data, size_t size) {
    size_t got = 0;
    while (got < size) {
        ssize_t n = read(fd, (uint8_t *)data + got, size - got);
        if (n < 0 && errno == EINTR) {
            continue;
        }
        if (n <= 0) {
            break;
        }
        got += (size_t)n;
    }
    return got;
}

S3_EXPORT int32_t s3_pty_read_supervised_status(int32_t fd, int32_t *status) {
    return read_exact(fd, status, sizeof(*status)) == sizeof(*status) ? 0 : EIO;
}

S3_EXPORT int32_t s3_pty_signal_reserved(int32_t fd, int32_t sig, int32_t include_root) {
#ifdef __linux__
    int32_t command[] = { sig, include_root };
    ssize_t n;
    do {
        n = send(fd, command, sizeof(command), MSG_NOSIGNAL | MSG_DONTWAIT);
    } while (n < 0 && errno == EINTR);
    return n == (ssize_t)sizeof(command) ? 0 : errno;
#else
    (void)fd;
    (void)sig;
    (void)include_root;
    return ENOSYS;
#endif
}

S3_EXPORT int32_t s3_pty_set_process_group(int32_t group) {
    return setpgid(0, (pid_t)group) == 0 ? 0 : errno;
}

#ifdef __linux__
static int send_value(int fd, int32_t value, int pidfd) {
    union {
        struct cmsghdr align;
        char bytes[CMSG_SPACE(sizeof(int))];
    } control = {0};
    struct iovec vec = { .iov_base = &value, .iov_len = sizeof(value) };
    struct msghdr msg = { .msg_iov = &vec, .msg_iovlen = 1 };
    if (pidfd >= 0) {
        msg.msg_control = control.bytes;
        msg.msg_controllen = sizeof(control.bytes);
        struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
        cmsg->cmsg_level = SOL_SOCKET;
        cmsg->cmsg_type = SCM_RIGHTS;
        cmsg->cmsg_len = CMSG_LEN(sizeof(pidfd));
        memcpy(CMSG_DATA(cmsg), &pidfd, sizeof(pidfd));
    }
    ssize_t n;
    do {
        n = sendmsg(fd, &msg, MSG_NOSIGNAL);
    } while (n < 0 && errno == EINTR);
    return n == (ssize_t)sizeof(value);
}

static int receive_command(int fd, int32_t *pid, int32_t *pidfd) {
    union {
        struct cmsghdr align;
        char bytes[CMSG_SPACE(sizeof(int))];
    } control;
    struct iovec vec = { .iov_base = pid, .iov_len = sizeof(*pid) };
    struct msghdr msg = {
        .msg_iov = &vec, .msg_iovlen = 1,
        .msg_control = control.bytes, .msg_controllen = sizeof(control.bytes)
    };
    ssize_t n;
    do {
        n = recvmsg(fd, &msg, MSG_CMSG_CLOEXEC);
    } while (n < 0 && errno == EINTR);
    if (n <= 0) {
        return 0;
    }

    struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
    int received = -1;
    if (cmsg != NULL && cmsg->cmsg_level == SOL_SOCKET &&
        cmsg->cmsg_type == SCM_RIGHTS && cmsg->cmsg_len == CMSG_LEN(sizeof(received))) {
        memcpy(&received, CMSG_DATA(cmsg), sizeof(received));
    }
    if (n != (ssize_t)sizeof(*pid) || (msg.msg_flags & MSG_TRUNC) || *pid <= 1) {
        if (received >= 0) {
            close(received);
        }
        return 0;
    }
    *pidfd = received;
    return 1;
}

static void reap_child_nohang(pid_t child) {
    while (waitpid(child, NULL, WNOHANG) < 0 && errno == EINTR) {
    }
}

static int observe_root_exit(pid_t root, int32_t *status) {
    for (;;) {
        siginfo_t info = {0};
        if (waitid(P_ALL, 0, &info, WEXITED | WNOWAIT | WNOHANG) != 0) {
            if (errno == EINTR) {
                continue;
            }
            return -1;
        }
        if (info.si_pid == 0) {
            return 0;
        }
        if (info.si_pid == root) {
            return s3_pty_wait_status(&info, (int32_t)root, status) == 0 ? 1 : -1;
        }
        reap_child_nohang(info.si_pid);
    }
}

static void reap_adopted_children(pid_t root) {
    /* P_ALL can keep returning the reserved zombie. Enumerate direct children
     * instead and wait on each non-root PID, including jobs in other sessions. */
    int fd = open("/proc/thread-self/children", O_RDONLY | O_CLOEXEC);
    if (fd < 0) {
        return;
    }
    pid_t child = 0;
    char buf[256];
    for (;;) {
        ssize_t n = read(fd, buf, sizeof(buf));
        if (n < 0 && errno == EINTR) {
            continue;
        }
        if (n <= 0) {
            break;
        }
        for (ssize_t i = 0; i < n; ++i) {
            if (buf[i] >= '0' && buf[i] <= '9') {
                child = child * 10 + (buf[i] - '0');
            } else {
                if (child > 1 && child != root) {
                    reap_child_nohang(child);
                }
                child = 0;
            }
        }
    }
    close(fd);
    if (child > 1 && child != root) {
        reap_child_nohang(child);
    }
}

static void hold_reservation(pid_t root, int channel) {
    struct pollfd request = { .fd = channel, .events = POLLIN };
    int reported = 0;
    for (;;) {
        if (!reported) {
            int32_t status;
            int result = observe_root_exit(root, &status);
            if (result < 0 || (result > 0 && !send_value(channel, status, -1))) {
                return;
            }
            reported = result > 0;
        } else {
            reap_adopted_children(root);
        }
        int rc = poll(&request, 1, 10);
        if (rc < 0 && errno != EINTR) {
            return;
        }
        if (rc > 0) {
            int32_t command[2];
            ssize_t n;
            do {
                n = recv(channel, command, sizeof(command), MSG_TRUNC);
            } while (n < 0 && errno == EINTR);
            // Only the supervisor can issue numeric signals: it still owns the
            // unreaped root while executing this request.
            if (n != (ssize_t)sizeof(command) ||
                (command[0] != SIGTERM && command[0] != SIGKILL)) {
                return;
            }
            int signal_root = command[1] &&
                (command[0] == SIGKILL || getpgid(root) != root);
            (void)kill(-root, command[0]);
            if (signal_root) {
                (void)kill(root, command[0]);
            }
        }
    }
}

static _Noreturn void supervise_command(pid_t pid, int channel) {
    // The supervisor must not keep the PTY or any host pipes/sockets open.
    int close_err = close_inherited_fds(channel);
    for (int fd = STDIN_FILENO; fd <= STDERR_FILENO; ++fd) {
        if (fd != channel) {
            close(fd);
        }
    }

    // Open while this process still owns the child's wait state; the host
    // never has to open a pidfd from a potentially stale PID.
    int pidfd = close_err == 0 ? s3_pty_pidfd_open((int32_t)pid) : -1;
    int started = close_err == 0 && send_value(channel, (int32_t)pid, pidfd);
    if (pidfd >= 0) {
        close(pidfd);
    }
    if (!started) {
        (void)kill(pid, SIGKILL);
    } else {
        hold_reservation(pid, channel);
    }

    close(channel);
    // All children here belong to this session. Even if Dispose releases a
    // surviving escaped descendant, stay its reaper until it exits.
    while (waitpid(-1, NULL, 0) > 0 || errno == EINTR) {
    }
    _exit(0);
}
#endif

S3_EXPORT int32_t s3_pty_darwin_proc_info(
    int32_t pid,
    int32_t *out_ppid,
    int32_t *out_pgid,
    int32_t *out_is_zombie,
    uint64_t *out_start_sec,
    uint64_t *out_start_usec
) {
#ifdef __APPLE__
    if (pid <= 1 || out_ppid == NULL || out_pgid == NULL ||
        out_is_zombie == NULL || out_start_sec == NULL || out_start_usec == NULL) {
        return -1;
    }
    struct proc_bsdinfo bsd;
    memset(&bsd, 0, sizeof(bsd));
    errno = 0;
    int bytes = proc_pidinfo(pid, PROC_PIDTBSDINFO, 1, &bsd, (int)sizeof(bsd));
    if (bytes < (int)sizeof(bsd)) {
        return bytes <= 0 && errno != 0 ? errno : EIO;
    }
    *out_ppid = (int32_t)bsd.pbi_ppid;
    *out_pgid = (int32_t)bsd.pbi_pgid;
    /* SZOMB == 5 in XNU <sys/proc.h>. */
    *out_is_zombie = (bsd.pbi_status == 5U) ? 1 : 0;
    *out_start_sec = bsd.pbi_start_tvsec;
    *out_start_usec = bsd.pbi_start_tvusec;
    return 0;
#else
    (void)pid;
    (void)out_ppid;
    (void)out_pgid;
    (void)out_is_zombie;
    (void)out_start_sec;
    (void)out_start_usec;
    return -1;
#endif
}

S3_EXPORT int32_t s3_pty_darwin_short_status(int32_t pid, int32_t *out_is_zombie) {
#ifdef __APPLE__
    struct proc_bsdshortinfo bsd;
    errno = 0;
    int bytes = proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 1, &bsd, (int)sizeof(bsd));
    if (bytes < (int)sizeof(bsd)) {
        return bytes <= 0 && errno != 0 ? errno : EIO;
    }
    *out_is_zombie = (bsd.pbsi_status == 5U) ? 1 : 0; /* XNU SZOMB */
    return 0;
#else
    (void)pid;
    (void)out_is_zombie;
    return -1;
#endif
}

S3_EXPORT int32_t s3_pty_darwin_list_pids(
    int32_t mode,
    int32_t filter_id,
    int32_t *out_pids,
    int32_t capacity
) {
#ifdef __APPLE__
    _Static_assert(sizeof(int) == sizeof(int32_t), "Expected 32-bit int for proc_listpids.");
    /* mode: 0 = PROC_ALL_PIDS, 1 = PROC_PPID_ONLY, 2 = PROC_PGRP_ONLY */
    uint32_t type = PROC_ALL_PIDS;
    uint32_t typeinfo = 0U;
    if (mode == 1) {
        type = PROC_PPID_ONLY;
        typeinfo = (uint32_t)filter_id;
    } else if (mode == 2) {
        type = PROC_PGRP_ONLY;
        typeinfo = (uint32_t)filter_id;
    } else if (mode != 0) {
        return -1;
    }
    if (out_pids == NULL || capacity <= 0) {
        errno = 0;
        int needed_bytes = proc_listpids(type, typeinfo, NULL, 0);
        if (needed_bytes < 0 || (needed_bytes == 0 && errno != 0)) {
            return -1;
        }
        return (int32_t)(needed_bytes / (int)sizeof(int));
    }
    if (capacity > INT32_MAX / (int32_t)sizeof(int)) {
        return -1;
    }
    int byte_cap = (int)(capacity * (int32_t)sizeof(int));
    errno = 0;
    int bytes = proc_listpids(type, typeinfo, out_pids, byte_cap);
    if (bytes < 0 || (bytes == 0 && errno != 0)) {
        return -1;
    }
    return (int32_t)(bytes / (int)sizeof(int));
#else
    (void)mode;
    (void)filter_id;
    (void)out_pids;
    (void)capacity;
    return 0;
#endif
}

/*
 * Async-signal-safe PTY child spawner:
 * - Parent prepares all arguments and strings before fork(). On Linux a
 *   per-session subreaper forks the actual command and reports its PID/status.
 * - Child uses async-signal-safe operations and direct platform syscalls:
 *   setsid() -> open(slave, O_RDWR) -> ioctl(TIOCSCTTY, 0) -> dup2(0/1/2) ->
 *   close extraneous fds -> reset signals & sigmask -> chdir(cwd) ->
 *   Linux /proc/self/oom_score_adj -> execve(exec_path, argv, envp).
 * - A close-on-exec descriptor reports exact pre-exec/execve errno to the
 *   parent. On Linux the socket also gates exec until ownership is transferred.
 */
S3_EXPORT int32_t s3_pty_spawn(
    const char *exec_path,
    char *const argv[],
    char *const envp[],
    const char *cwd,
    const char *slave_path,
    int32_t master_fd,
    int32_t keepalive_slave_fd,
    int32_t acquire_controlling_terminal,
    int32_t oom_score_adj,
    int32_t apply_oom_score_adj,
    int32_t abort_before_pid_transfer,
    int32_t *out_pid,
    int32_t *out_supervisor_pid,
    int32_t *out_channel,
    int32_t *out_pidfd
) {
    if (exec_path == NULL || argv == NULL || envp == NULL || slave_path == NULL) {
        return EINVAL;
    }
    *out_pid = 0;
    *out_supervisor_pid = 0;
    *out_channel = -1;
    *out_pidfd = -1;

    int nonblocking_err = s3_pty_set_nonblocking(master_fd);
    if (nonblocking_err != 0) {
        return nonblocking_err;
    }

#ifdef __linux__
    char oom_buf[16];
    size_t oom_len = 0;
    if (apply_oom_score_adj != 0) {
        int32_t clamped = oom_score_adj;
        if (clamped < -1000) {
            clamped = -1000;
        } else if (clamped > 1000) {
            clamped = 1000;
        }
        oom_len = format_int32_ascii(clamped, oom_buf);
    }
#else
    (void)oom_score_adj;
    (void)apply_oom_score_adj;
    (void)abort_before_pid_transfer;
#endif

    int errpipe[2] = {-1, -1};
#ifdef __linux__
    /* Also carry the host's exec permit in the opposite direction. */
    if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, errpipe) != 0) {
        return errno;
    }
    int gate_err = move_above_stdio(&errpipe[1]);
    if (gate_err != 0) {
        close(errpipe[0]);
        close(errpipe[1]);
        return gate_err;
    }
#else
    int pipe_err = create_cloexec_pipe(errpipe);
    if (pipe_err != 0) {
        return pipe_err;
    }
#endif

#ifdef __linux__
    int channel[2];
    if (socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, channel) != 0) {
        int err = errno;
        close(errpipe[0]);
        close(errpipe[1]);
        return err;
    }
    int channel_err = move_above_stdio(&channel[1]);
    if (channel_err != 0) {
        close(channel[0]);
        close(channel[1]);
        close(errpipe[0]);
        close(errpipe[1]);
        return channel_err;
    }
#endif

    pid_t pid = fork();
    if (pid < 0) {
        int err = errno;
        close(errpipe[0]);
        close(errpipe[1]);
#ifdef __linux__
        close(channel[0]);
        close(channel[1]);
#endif
        return err;
    }

    if (pid == 0) {
        close(errpipe[0]);

#ifdef __linux__
        close(channel[0]);
        sigset_t blocked;
        sigfillset(&blocked);
        struct sigaction child_action = { .sa_handler = SIG_DFL };
        sigemptyset(&child_action.sa_mask);
        if (sigprocmask(SIG_SETMASK, &blocked, NULL) != 0 ||
            sigaction(SIGCHLD, &child_action, NULL) != 0 ||
            prctl(PR_SET_CHILD_SUBREAPER, 1L, 0L, 0L, 0L) != 0) {
            write_err_and_exit(errpipe[1], errno);
        }
        pid_t command = fork();
        if (command < 0) {
            write_err_and_exit(errpipe[1], errno);
        }
        if (command > 0) {
            close(errpipe[1]);
            if (abort_before_pid_transfer) {
                _exit(1);
            }
            supervise_command(command, channel[1]);
        }
        close(channel[1]);
        uint8_t permit = 0;
        if (read_exact(errpipe[1], &permit, sizeof(permit)) != sizeof(permit) || permit != 1) {
            write_err_and_exit(errpipe[1], ECANCELED);
        }
#endif

        if (master_fd >= 0 && master_fd != errpipe[1]) {
            close(master_fd);
        }
        /* Give both modes a dedicated group. A stdio-only root must not be a
         * session leader: a later tty open by the program can implicitly
         * acquire the terminal and trigger XNU's revoke-all on root exit. */
        if ((acquire_controlling_terminal ? setsid() : setpgid(0, 0)) < 0) {
            write_err_and_exit(errpipe[1], errno);
        }

        /* Stdio-only sessions reuse the parent's already-open slave. */
        int sfd = keepalive_slave_fd;
        if (acquire_controlling_terminal) {
            close(keepalive_slave_fd);
            sfd = open(slave_path, O_RDWR);
            if (sfd < 0 || ioctl(sfd, TIOCSCTTY, 0) < 0) {
                write_err_and_exit(errpipe[1], errno);
            }
        } else if (sfd <= STDERR_FILENO && fcntl(sfd, F_SETFD, 0) < 0) {
            write_err_and_exit(errpipe[1], errno);
        }

        if (dup2(sfd, STDIN_FILENO) < 0 ||
            dup2(sfd, STDOUT_FILENO) < 0 ||
            dup2(sfd, STDERR_FILENO) < 0) {
            write_err_and_exit(errpipe[1], errno);
        }
        if (sfd > STDERR_FILENO) {
            close(sfd);
        }

        int close_err = close_inherited_fds(errpipe[1]);
        if (close_err != 0) {
            write_err_and_exit(errpipe[1], close_err);
        }

        struct sigaction sa;
        memset(&sa, 0, sizeof(sa));
        sa.sa_handler = SIG_DFL;
        sigemptyset(&sa.sa_mask);
        static const int reset_sigs[] = {
            SIGHUP, SIGINT, SIGQUIT, SIGPIPE, SIGALRM,
            SIGTERM, SIGCHLD, SIGTSTP, SIGTTIN, SIGTTOU
        };
        for (size_t i = 0; i < sizeof(reset_sigs) / sizeof(reset_sigs[0]); ++i) {
            (void)sigaction(reset_sigs[i], &sa, NULL);
        }
        sigset_t empty_mask;
        sigemptyset(&empty_mask);
        (void)sigprocmask(SIG_SETMASK, &empty_mask, NULL);

        if (cwd != NULL && cwd[0] != '\0') {
            if (chdir(cwd) < 0) {
                write_err_and_exit(errpipe[1], errno);
            }
        }

#ifdef __linux__
        if (apply_oom_score_adj != 0 && oom_len > 0U) {
            int ofd = open("/proc/self/oom_score_adj", O_WRONLY);
            if (ofd < 0) {
                write_err_and_exit(errpipe[1], errno);
            }
            ssize_t written = write(ofd, oom_buf, oom_len);
            int werr = errno;
            close(ofd);
            if (written != (ssize_t)oom_len) {
                write_err_and_exit(errpipe[1], werr != 0 ? werr : EIO);
            }
        }
#endif

        execve(exec_path, argv, envp);
        write_err_and_exit(errpipe[1], errno);
    }

    close(errpipe[1]);
#ifdef __linux__
    close(channel[1]);
    int32_t command_pid;
    int received = receive_command(channel[0], &command_pid, out_pidfd);
    uint8_t permit = 1;
    ssize_t sent = 0;
    if (received) {
        do {
            sent = send(errpipe[0], &permit, sizeof(permit), MSG_NOSIGNAL);
        } while (sent < 0 && errno == EINTR);
    }
    if (sent != (ssize_t)sizeof(permit)) {
        /* Release a still-gated command before waiting for its startup error. */
        (void)shutdown(errpipe[0], SHUT_WR);
    }
#endif

    int32_t child_err = 0;
    size_t got = read_exact(errpipe[0], &child_err, sizeof(child_err));
    close(errpipe[0]);

#ifdef __linux__
    if (received && sent == (ssize_t)sizeof(permit) && got == 0) {
        *out_pid = command_pid;
        *out_supervisor_pid = (int32_t)pid;
        *out_channel = channel[0];
        return 0;
    }
    if (*out_pidfd >= 0) {
        close(*out_pidfd);
        *out_pidfd = -1;
    }
    close(channel[0]);
    while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {
    }
    return child_err != 0 ? child_err : EIO;
#else
    if (got > 0U) {
        int st = 0;
        while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {
        }
        return child_err != 0 ? child_err : EIO;
    }

    *out_pid = (int32_t)pid;
    return 0;
#endif
}
