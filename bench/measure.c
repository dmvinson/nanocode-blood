#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/time.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

/*
 * bench/measure.c — Zero-pollution process latency & peak RSS harness.
 *
 * Uses vfork() + execv() + wait4(pid, &status, 0, &rusage) so the kernel
 * reports the child's true ru_maxrss without inheriting the parent runtime's
 * (Node/Python/Bun) page tables or RSS high-water mark.
 *
 * Usage:
 *   measure [--capture-stdout <file>] [--] <executable> [args...]
 *
 * Output (single JSON line to stdout):
 *   {"exit_code":0,"signal":0,"wall_ms":1.234,"wall_us":1234.5,"user_ms":0.400,"sys_ms":0.800,"max_rss_kb":2048}
 */

static inline double ts_diff_us(const struct timespec *a, const struct timespec *b) {
    int64_t sec = (int64_t)(b->tv_sec - a->tv_sec);
    int64_t nsec = (int64_t)(b->tv_nsec - a->tv_nsec);
    return (double)sec * 1e6 + (double)nsec / 1e3;
}

static inline double tv_to_ms(const struct timeval *tv) {
    return (double)tv->tv_sec * 1e3 + (double)tv->tv_usec / 1e3;
}

int main(int argc, char **argv) {
    const char *capture_path = NULL;
    int argi = 1;

    while (argi < argc) {
        if (strcmp(argv[argi], "--capture-stdout") == 0) {
            if (argi + 1 >= argc) {
                fprintf(stderr, "measure: --capture-stdout requires a path\n");
                return 2;
            }
            capture_path = argv[argi + 1];
            argi += 2;
        } else if (strcmp(argv[argi], "--") == 0) {
            argi++;
            break;
        } else {
            break;
        }
    }

    if (argi >= argc) {
        fprintf(stderr, "Usage: %s [--capture-stdout <file>] [--] <exe> [args...]\n", argv[0]);
        return 2;
    }

    char *exe = argv[argi];
    char **child_argv = &argv[argi];

    int devnull_fd = open("/dev/null", O_RDWR);
    if (devnull_fd < 0) {
        perror("measure: open /dev/null");
        return 2;
    }

    int out_fd = devnull_fd;
    if (capture_path != NULL) {
        out_fd = open(capture_path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
        if (out_fd < 0) {
            perror("measure: open capture file");
            close(devnull_fd);
            return 2;
        }
    }

    struct timespec t0, t1;
    if (clock_gettime(CLOCK_MONOTONIC, &t0) != 0) {
        perror("measure: clock_gettime");
        if (out_fd != devnull_fd) close(out_fd);
        close(devnull_fd);
        return 2;
    }

    pid_t pid = vfork();
    if (pid < 0) {
        perror("measure: vfork");
        if (out_fd != devnull_fd) close(out_fd);
        close(devnull_fd);
        return 2;
    }

    if (pid == 0) {
        /* Child: only async-signal-safe fd ops + execv + _exit */
        dup2(devnull_fd, STDIN_FILENO);
        dup2(out_fd, STDOUT_FILENO);
        dup2(devnull_fd, STDERR_FILENO);
        if (out_fd > STDERR_FILENO && out_fd != devnull_fd) close(out_fd);
        if (devnull_fd > STDERR_FILENO) close(devnull_fd);
        execv(exe, child_argv);
        _exit(127);
    }

    int status = 0;
    struct rusage ru;
    memset(&ru, 0, sizeof(ru));
    pid_t waited;
    do {
        waited = wait4(pid, &status, 0, &ru);
    } while (waited < 0 && errno == EINTR);

    clock_gettime(CLOCK_MONOTONIC, &t1);

    if (out_fd != devnull_fd) close(out_fd);
    close(devnull_fd);

    if (waited < 0) {
        perror("measure: wait4");
        return 2;
    }

    int exit_code = -1;
    int sig = 0;
    if (WIFEXITED(status)) {
        exit_code = WEXITSTATUS(status);
    } else if (WIFSIGNALED(status)) {
        sig = WTERMSIG(status);
    }

    double wall_us = ts_diff_us(&t0, &t1);
    double wall_ms = wall_us / 1000.0;
    double user_ms = tv_to_ms(&ru.ru_utime);
    double sys_ms = tv_to_ms(&ru.ru_stime);

#ifdef __APPLE__
    long max_rss_kb = ru.ru_maxrss / 1024;
#else
    long max_rss_kb = ru.ru_maxrss;
#endif

    printf(
        "{\"exit_code\":%d,\"signal\":%d,\"wall_ms\":%.4f,\"wall_us\":%.2f,\"user_ms\":%.4f,\"sys_ms\":%.4f,\"max_rss_kb\":%ld}\n",
        exit_code, sig, wall_ms, wall_us, user_ms, sys_ms, max_rss_kb
    );
    return 0;
}
