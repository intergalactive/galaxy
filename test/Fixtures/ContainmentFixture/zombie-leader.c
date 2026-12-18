#include <pthread.h>
#include <signal.h>
#include <unistd.h>

static void *worker(void *unused)
{
    (void)unused;
    for (;;) {
        pause();
    }
}

int main(void)
{
    pthread_t thread;
    if (signal(SIGTERM, SIG_IGN) == SIG_ERR || pthread_create(&thread, NULL, worker, NULL) != 0) {
        return 2;
    }
    alarm(30);
    pthread_exit(NULL);
}
