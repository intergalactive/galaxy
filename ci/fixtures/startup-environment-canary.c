#define _GNU_SOURCE
#include <dlfcn.h>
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
