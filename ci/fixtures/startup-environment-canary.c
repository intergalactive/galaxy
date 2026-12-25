#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

char *getenv(const char *name)
{
    char *(*native_getenv)(const char *) = dlsym(RTLD_NEXT, "getenv");
    if (native_getenv == NULL)
        abort();

    char *value = native_getenv(name);
    // The wrapper reads this knob after preparing startup settings and before
    // starting the host. A warm managed cache never reaches this native read.
    if (strcmp(name, "GALAXY_RUNTIME_PROCESS_FILE_LOGGING") == 0 &&
        value != NULL && strcmp(value, "0") == 0)
    {
        if (setenv(name, "1", 1) != 0)
            abort();
        const char marker[] = "startup environment canary mutated\n";
        if (write(STDERR_FILENO, marker, sizeof(marker) - 1) != sizeof(marker) - 1)
            abort();
        return native_getenv(name);
    }

    return value;
}

static int matches(const char *name, const char *expected)
{
    const char *value = getenv(name);
    return value != NULL && strcmp(value, expected) == 0;
}

__attribute__((constructor))
static void observe_supervisor_environment(int argc, char **argv)
{
    if (argc != 3 || strcmp(argv[1], "--galaxy-containment-supervisor") != 0)
        return;

    const char *pid_file = getenv("GALAXY_STARTUP_SUPERVISOR_PID_FILE");
    FILE *record = pid_file == NULL ? NULL : fopen(pid_file, "wx");
    if (record == NULL || fprintf(record, "%ld\n", (long)getpid()) < 0 || fclose(record) != 0)
    {
        fputs("Could not record the startup supervisor PID.\n", stderr);
        _exit(125);
    }

    const char *temp = getenv("TMPDIR");
    if (temp != NULL && matches("HTTP_PROXY", "http://proxy.test:8080") &&
        matches("HTTPS_PROXY", "http://proxy.test:8080") && getenv("https_proxy") == NULL &&
        matches("GALAXY_PROXY_KERBEROS_SPN", "HTTP@proxy.test"))
    {
        fprintf(stderr, "Startup supervisor inherited proxy settings and TMPDIR: %s\n", temp);
    }
}
