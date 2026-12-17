#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/resource.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

#ifdef __linux__
#include <sys/syscall.h>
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

static int create_cloexec_pipe(int fds[2]) {
#ifdef __linux__
    if (pipe2(fds, O_CLOEXEC) != 0) {
        return errno;
    }
#else
    if (pipe(fds) != 0) {
        return errno;
    }
    if (fcntl(fds[0], F_SETFD, FD_CLOEXEC) != 0 || fcntl(fds[1], F_SETFD, FD_CLOEXEC) != 0) {
        int err = errno;
        close(fds[0]);
        close(fds[1]);
        return err;
    }
#endif
    if (fds[1] <= 2) {
        int moved = fcntl(fds[1], F_DUPFD_CLOEXEC, 3);
        if (moved < 0) {
            int err = errno;
            close(fds[0]);
            close(fds[1]);
            return err;
        }
        close(fds[1]);
        fds[1] = moved;
    }
    return 0;
}

/*
 * Async-signal-safe PTY child spawner:
 * - Parent prepares all arguments and strings before fork().
 * - Child performs ONLY POSIX async-signal-safe syscalls:
 *   setsid() -> open(slave, O_RDWR) -> ioctl(TIOCSCTTY, 0) -> dup2(0/1/2) ->
 *   close extraneous fds -> reset signals & sigmask -> chdir(cwd) ->
 *   Linux /proc/self/oom_score_adj -> execve(exec_path, argv, envp).
 * - Close-on-exec error pipe reports exact pre-exec/execve errno to parent
 *   without racing against child execution.
 */
S3_EXPORT int32_t s3_pty_spawn(
    const char *exec_path,
    char *const argv[],
    char *const envp[],
    const char *cwd,
    const char *slave_path,
    int32_t master_fd,
    int32_t keepalive_slave_fd,
    int32_t oom_score_adj,
    int32_t apply_oom_score_adj,
    int32_t *out_pid
) {
    if (exec_path == NULL || argv == NULL || envp == NULL || slave_path == NULL || out_pid == NULL) {
        return EINVAL;
    }
    *out_pid = 0;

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
#endif

    int errpipe[2] = {-1, -1};
    int pipe_err = create_cloexec_pipe(errpipe);
    if (pipe_err != 0) {
        return pipe_err;
    }

    int max_fd = 1024;
    struct rlimit rl;
    if (getrlimit(RLIMIT_NOFILE, &rl) == 0 && rl.rlim_cur != RLIM_INFINITY) {
        if (rl.rlim_cur > 65536ULL) {
            max_fd = 65536;
        } else if (rl.rlim_cur > 3ULL) {
            max_fd = (int)rl.rlim_cur;
        }
    }
    if (max_fd <= errpipe[1]) {
        max_fd = errpipe[1] + 1;
    }

    pid_t pid = fork();
    if (pid < 0) {
        int err = errno;
        close(errpipe[0]);
        close(errpipe[1]);
        return err;
    }

    if (pid == 0) {
        close(errpipe[0]);

        if (master_fd >= 0 && master_fd != errpipe[1]) {
            close(master_fd);
        }
        if (keepalive_slave_fd >= 0 && keepalive_slave_fd != errpipe[1] && keepalive_slave_fd != master_fd) {
            close(keepalive_slave_fd);
        }

        if (setsid() < 0) {
            write_err_and_exit(errpipe[1], errno);
        }

        int sfd = open(slave_path, O_RDWR);
        if (sfd < 0) {
            write_err_and_exit(errpipe[1], errno);
        }

        if (ioctl(sfd, TIOCSCTTY, 0) < 0) {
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

        int closed_all = 0;
#if defined(__linux__) && defined(SYS_close_range)
        int cr1 = 0;
        if (errpipe[1] > 3) {
            cr1 = (int)syscall(SYS_close_range, 3U, (unsigned int)(errpipe[1] - 1), 0U);
        }
        int cr2 = (int)syscall(SYS_close_range, (unsigned int)(errpipe[1] + 1), ~0U, 0U);
        if (cr1 == 0 && cr2 == 0) {
            closed_all = 1;
        }
#endif
        if (!closed_all) {
            for (int fd = 3; fd < max_fd; ++fd) {
                if (fd != errpipe[1]) {
                    close(fd);
                }
            }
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

    int32_t child_err = 0;
    uint8_t *dst = (uint8_t *)&child_err;
    size_t got = 0;
    while (got < sizeof(child_err)) {
        ssize_t n = read(errpipe[0], dst + got, sizeof(child_err) - got);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            break;
        }
        if (n == 0) {
            break;
        }
        got += (size_t)n;
    }
    close(errpipe[0]);

    if (got > 0U) {
        int st = 0;
        while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {
        }
        return child_err != 0 ? child_err : EIO;
    }

    *out_pid = (int32_t)pid;
    return 0;
}
