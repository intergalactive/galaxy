#include <stdlib.h>

#ifdef _WIN32
#include <intrin.h>
static volatile long blocks;
static int adjust(int count) { return (int)_InterlockedExchangeAdd(&blocks, count); }
#else
#include <stdatomic.h>
static atomic_int blocks;
static int adjust(int count) { return atomic_fetch_add(&blocks, count); }
#endif

int s8_live_blocks(void) { return adjust(0); }

void *s8_malloc(size_t size) {
    void *ptr = malloc(size);
    if (ptr) adjust(1);
    return ptr;
}

void *s8_calloc(size_t count, size_t size) {
    void *ptr = calloc(count, size);
    if (ptr) adjust(1);
    return ptr;
}

void s8_free(void *ptr) {
    if (ptr) adjust(-1);
    free(ptr);
}

void *s8_realloc(void *ptr, size_t size) {
    if (!ptr) return s8_malloc(size);
    if (size != 0) return realloc(ptr, size);
    s8_free(ptr);
    return NULL;
}
