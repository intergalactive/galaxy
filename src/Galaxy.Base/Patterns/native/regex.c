#include "libregexp.h"
#include "cutils.h"

#include <limits.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define GALAXY_EXPORT __declspec(dllexport)
#else
#define GALAXY_EXPORT __attribute__((visibility("default")))
#endif

#define MAX_PATTERN_UNITS 16384
#define MAX_ENGINE_BYTES (16 * 1024 * 1024)
#define MAX_PARSE_STACK (64 * 1024)

typedef int (*poll_fn)(void *);
typedef struct {
    uintptr_t stack_anchor;
    size_t bytes;
    bool limit_hit;
    poll_fn poll;
    void *state;
} regex_context;

typedef union {
    long double scalar_alignment;
    void *pointer_alignment;
    size_t size;
} allocation;

void *lre_realloc(void *opaque, void *ptr, size_t size)
{
    regex_context *ctx = opaque;
    allocation *old = ptr ? (allocation *)ptr - 1 : NULL;
    size_t old_size = old ? old->size : 0;
    if (!size) {
        free(old);
        ctx->bytes -= old_size;
        return NULL;
    }
    if (size > MAX_ENGINE_BYTES - (ctx->bytes - old_size)) {
        ctx->limit_hit = true;
        return NULL;
    }
    allocation *next = realloc(old, sizeof(*next) + size);
    if (!next) {
        ctx->limit_hit = true;
        return NULL;
    }
    next->size = size;
    ctx->bytes = ctx->bytes - old_size + size;
    return next + 1;
}

bool lre_check_stack_overflow(void *opaque, size_t alloca_size)
{
    regex_context *ctx = opaque;
    uintptr_t frame = (uintptr_t)&ctx;
    size_t used = frame < ctx->stack_anchor ? ctx->stack_anchor - frame : frame - ctx->stack_anchor;
    if (used > MAX_PARSE_STACK || alloca_size > MAX_PARSE_STACK - used) {
        ctx->limit_hit = true;
        return true;
    }
    return false;
}

int lre_check_timeout(void *opaque)
{
    regex_context *ctx = opaque;
    return ctx->poll && ctx->poll(ctx->state);
}

GALAXY_EXPORT int galaxy_regex_compile(const uint16_t *pattern, int length, int flags,
                                      uint8_t **data, int *size)
{
    *data = NULL;
    *size = 0;
    if (length < 0 || length > MAX_PATTERN_UNITS)
        return 2;

    char *utf8 = calloc((size_t)length * 3 + 8, 1);
    if (!utf8)
        return 2;
    bool unicode = (flags & (LRE_FLAG_UNICODE | LRE_FLAG_UNICODE_SETS)) != 0;
    uint8_t *end = (uint8_t *)utf8;
    for (int i = 0; i < length; ++i) {
        uint32_t c = pattern[i];
        // JS strings preserve lone surrogates and combine pairs only under u/v.
        if (unicode && c >= 0xd800 && c <= 0xdbff && i + 1 < length &&
            pattern[i + 1] >= 0xdc00 && pattern[i + 1] <= 0xdfff) {
            c = 0x10000 + ((c - 0xd800) << 10) + (pattern[++i] - 0xdc00);
        }
        end += utf8_encode(end, c);
    }
    *end = '\0';

    regex_context ctx = { .stack_anchor = (uintptr_t)&ctx };
    char error[128];
    *data = lre_compile(size, error, sizeof(error), utf8, end - (uint8_t *)utf8, flags, &ctx);
    free(utf8);
    if (*data)
        return 0;
    if (ctx.limit_hit || !strcmp(error, "too many captures") ||
        !strcmp(error, "group name exceeds resource limit") ||
        !strcmp(error, "too many imbricated quantifiers"))
        return 2;
    return 1;
}

GALAXY_EXPORT void galaxy_regex_free(uint8_t *data)
{
    free((allocation *)data - 1);
}

GALAXY_EXPORT int galaxy_regex_match(const uint8_t *bytecode, const uint16_t *input, int length,
                                    poll_fn poll, void *state)
{
    // lre_exec uses a signed byte length and needs a non-null empty buffer.
    if (length < 0 || length > INT_MAX / 2)
        return LRE_RET_MEMORY_ERROR;
    uint16_t empty = 0;
    regex_context ctx = { .poll = poll, .state = state };
    // At most 255 captures (two slots each) and 255 virtual registers.
    uint8_t *capture[3 * UINT8_MAX];
    return lre_exec(capture, bytecode, (const uint8_t *)(length ? input : &empty), 0, length, 1, &ctx);
}
