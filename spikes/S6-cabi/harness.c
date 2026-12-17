#if !defined(_WIN32) && !defined(__APPLE__)
#define _POSIX_C_SOURCE 200809L
#endif

#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#ifdef _MSC_VER
#pragma comment(lib, "shell32.lib")
#endif
#else
#include <dlfcn.h>
#include <pthread.h>
#include <time.h>
#endif

typedef void (*bytes_cb)(void* user_data, const uint8_t* bytes, size_t len);

typedef uint32_t (*fn_host_start)(
    const uint8_t* argv_ptr, size_t argv_len,
    const uint8_t* env_ptr, size_t env_len);
typedef uint8_t (*fn_host_shutdown)(uint32_t server_id);
typedef uint32_t (*fn_connection_open)(
    uint32_t server_id,
    bytes_cb on_outbound,
    void* user_data,
    const uint8_t* ext_src_ptr, size_t ext_src_len,
    const uint8_t* ext_name_ptr, size_t ext_name_len,
    const uint8_t* tok_ptr, size_t tok_len);
typedef uint8_t (*fn_connection_write)(
    uint32_t connection_id,
    const uint8_t* bytes_ptr, size_t bytes_len);
typedef uint8_t (*fn_connection_close)(uint32_t connection_id);

typedef struct {
    fn_host_start host_start;
    fn_host_shutdown host_shutdown;
    fn_connection_open connection_open;
    fn_connection_write connection_write;
    fn_connection_close connection_close;
} galaxy_api_t;

#ifdef _WIN32
typedef DWORD thread_id_t;
typedef CRITICAL_SECTION mutex_t;
typedef CONDITION_VARIABLE cond_t;

static thread_id_t current_thread_id(void) {
    return GetCurrentThreadId();
}

static int thread_ids_equal(thread_id_t a, thread_id_t b) {
    return a == b;
}

static void mutex_init(mutex_t* m) { InitializeCriticalSection(m); }
static void mutex_destroy(mutex_t* m) { DeleteCriticalSection(m); }
static void mutex_lock(mutex_t* m) { EnterCriticalSection(m); }
static void mutex_unlock(mutex_t* m) { LeaveCriticalSection(m); }
static void cond_init(cond_t* c) { InitializeConditionVariable(c); }
static void cond_destroy(cond_t* c) { (void)c; }
static void cond_broadcast(cond_t* c) { WakeAllConditionVariable(c); }

static int cond_wait_ms(cond_t* c, mutex_t* m, unsigned int timeout_ms) {
    if (SleepConditionVariableCS(c, m, (DWORD)timeout_ms)) {
        return 1;
    }
    return 0;
}

static int load_api(const char* lib_path, galaxy_api_t* api) {
    HMODULE mod = NULL;
    int wargc = 0;
    LPWSTR* wargv = CommandLineToArgvW(GetCommandLineW(), &wargc);
    if (wargv != NULL && wargc >= 3) {
        mod = LoadLibraryW(wargv[1]);
        LocalFree(wargv);
    } else {
        if (wargv != NULL) {
            LocalFree(wargv);
        }
        int wide_len = MultiByteToWideChar(CP_ACP, 0, lib_path, -1, NULL, 0);
        if (wide_len <= 0) {
            fprintf(stderr, "MultiByteToWideChar length failed for '%s'\n", lib_path);
            return 0;
        }
        wchar_t* wpath = (wchar_t*)malloc((size_t)wide_len * sizeof(wchar_t));
        if (!wpath) {
            fprintf(stderr, "Out of memory allocating wide path\n");
            return 0;
        }
        if (MultiByteToWideChar(CP_ACP, 0, lib_path, -1, wpath, wide_len) <= 0) {
            fprintf(stderr, "MultiByteToWideChar conversion failed for '%s'\n", lib_path);
            free(wpath);
            return 0;
        }
        mod = LoadLibraryW(wpath);
        free(wpath);
    }
    if (!mod) {
        fprintf(stderr, "LoadLibraryW failed for '%s' (err=%lu)\n",
                lib_path, (unsigned long)GetLastError());
        return 0;
    }

    FARPROC p_start = GetProcAddress(mod, "galaxy_runtime_host_start");
    FARPROC p_shutdown = GetProcAddress(mod, "galaxy_runtime_host_shutdown");
    FARPROC p_open = GetProcAddress(mod, "galaxy_runtime_connection_open");
    FARPROC p_write = GetProcAddress(mod, "galaxy_runtime_connection_write");
    FARPROC p_close = GetProcAddress(mod, "galaxy_runtime_connection_close");
    if (!p_start || !p_shutdown || !p_open || !p_write || !p_close) {
        fprintf(stderr, "GetProcAddress failed to resolve one or more galaxy_runtime_* exports\n");
        return 0;
    }

    memcpy(&api->host_start, &p_start, sizeof(api->host_start));
    memcpy(&api->host_shutdown, &p_shutdown, sizeof(api->host_shutdown));
    memcpy(&api->connection_open, &p_open, sizeof(api->connection_open));
    memcpy(&api->connection_write, &p_write, sizeof(api->connection_write));
    memcpy(&api->connection_close, &p_close, sizeof(api->connection_close));
    return 1;
}
#else
typedef pthread_t thread_id_t;
typedef pthread_mutex_t mutex_t;
typedef pthread_cond_t cond_t;

static thread_id_t current_thread_id(void) {
    return pthread_self();
}

static int thread_ids_equal(thread_id_t a, thread_id_t b) {
    return pthread_equal(a, b) != 0;
}

static void mutex_init(mutex_t* m) { pthread_mutex_init(m, NULL); }
static void mutex_destroy(mutex_t* m) { pthread_mutex_destroy(m); }
static void mutex_lock(mutex_t* m) { pthread_mutex_lock(m); }
static void mutex_unlock(mutex_t* m) { pthread_mutex_unlock(m); }
static void cond_init(cond_t* c) { pthread_cond_init(c, NULL); }
static void cond_destroy(cond_t* c) { pthread_cond_destroy(c); }
static void cond_broadcast(cond_t* c) { pthread_cond_broadcast(c); }

static int cond_wait_ms(cond_t* c, mutex_t* m, unsigned int timeout_ms) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    ts.tv_sec += (time_t)(timeout_ms / 1000u);
    ts.tv_nsec += (long)(timeout_ms % 1000u) * 1000000L;
    if (ts.tv_nsec >= 1000000000L) {
        ts.tv_sec += 1;
        ts.tv_nsec -= 1000000000L;
    }
    int rc = pthread_cond_timedwait(c, m, &ts);
    return rc == 0 ? 1 : 0;
}

static int load_api(const char* lib_path, galaxy_api_t* api) {
    void* handle = dlopen(lib_path, RTLD_NOW | RTLD_LOCAL);
    if (!handle) {
        fprintf(stderr, "dlopen failed for '%s': %s\n", lib_path, dlerror());
        return 0;
    }

    void* p_start = dlsym(handle, "galaxy_runtime_host_start");
    void* p_shutdown = dlsym(handle, "galaxy_runtime_host_shutdown");
    void* p_open = dlsym(handle, "galaxy_runtime_connection_open");
    void* p_write = dlsym(handle, "galaxy_runtime_connection_write");
    void* p_close = dlsym(handle, "galaxy_runtime_connection_close");
    if (!p_start || !p_shutdown || !p_open || !p_write || !p_close) {
        fprintf(stderr, "dlsym failed to resolve one or more galaxy_runtime_* exports\n");
        return 0;
    }

    memcpy(&api->host_start, &p_start, sizeof(api->host_start));
    memcpy(&api->host_shutdown, &p_shutdown, sizeof(api->host_shutdown));
    memcpy(&api->connection_open, &p_open, sizeof(api->connection_open));
    memcpy(&api->connection_write, &p_write, sizeof(api->connection_write));
    memcpy(&api->connection_close, &p_close, sizeof(api->connection_close));
    return 1;
}
#endif

static void poison_buffer(uint8_t* buf, size_t len) {
    volatile uint8_t* p = (volatile uint8_t*)buf;
    for (size_t i = 0; i < len; ++i) {
        p[i] = 0xAAu;
    }
}

static int write_chunk_and_poison(
    const galaxy_api_t* api,
    uint32_t conn_id,
    const char* text) {
    size_t len = strlen(text);
    size_t alloc_len = len > 0 ? len : 1;
    uint8_t* buf = (uint8_t*)malloc(alloc_len);
    if (!buf) {
        fprintf(stderr, "Out of memory allocating chunk buffer\n");
        return 0;
    }
    memcpy(buf, text, len);
    uint8_t rc = api->connection_write(conn_id, buf, len);
    poison_buffer(buf, alloc_len);
    free(buf);
    return rc == 1;
}

/* ---------- Scenario 1: ping-and-thread ---------- */

#define MAX_FRAMES 8
#define MAX_FRAME_BYTES 256

typedef struct {
    uint32_t magic;
    mutex_t mu;
    cond_t cv;
    thread_id_t caller_thread;
    thread_id_t first_cb_thread;
    int has_cb_thread;
    int same_cb_thread_ok;
    int non_caller_thread_ok;
    int user_data_ok;
    int active_callbacks;
    int max_concurrent_callbacks;
    int count;
    size_t lengths[MAX_FRAMES];
    uint8_t frames[MAX_FRAMES][MAX_FRAME_BYTES];
} ping_ctx_t;

#define PING_CTX_MAGIC 0x5A617836u

static void on_ping_outbound(void* user_data, const uint8_t* bytes, size_t len) {
    ping_ctx_t* ctx = (ping_ctx_t*)user_data;
    thread_id_t tid = current_thread_id();

    mutex_lock(&ctx->mu);
    if (ctx->magic != PING_CTX_MAGIC) {
        ctx->user_data_ok = 0;
    }
    ctx->active_callbacks += 1;
    if (ctx->active_callbacks > ctx->max_concurrent_callbacks) {
        ctx->max_concurrent_callbacks = ctx->active_callbacks;
    }

    if (thread_ids_equal(tid, ctx->caller_thread)) {
        ctx->non_caller_thread_ok = 0;
    }
    if (!ctx->has_cb_thread) {
        ctx->first_cb_thread = tid;
        ctx->has_cb_thread = 1;
    } else if (!thread_ids_equal(tid, ctx->first_cb_thread)) {
        ctx->same_cb_thread_ok = 0;
    }

    if (ctx->count < MAX_FRAMES && len < MAX_FRAME_BYTES && bytes != NULL) {
        memcpy(ctx->frames[ctx->count], bytes, len);
        ctx->frames[ctx->count][len] = 0;
        ctx->lengths[ctx->count] = len;
    }
    ctx->count += 1;
    ctx->active_callbacks -= 1;
    cond_broadcast(&ctx->cv);
    mutex_unlock(&ctx->mu);
}

static int run_ping_and_thread(const galaxy_api_t* api) {
    ping_ctx_t ctx;
    memset(&ctx, 0, sizeof(ctx));
    ctx.magic = PING_CTX_MAGIC;
    mutex_init(&ctx.mu);
    cond_init(&ctx.cv);
    ctx.caller_thread = current_thread_id();
    ctx.same_cb_thread_ok = 1;
    ctx.non_caller_thread_ok = 1;
    ctx.user_data_ok = 1;

    if (api->host_shutdown(999999u) != 0) {
        fprintf(stderr, "Expected host_shutdown(999999) == 0\n");
        return 1;
    }
    if (api->connection_open(999999u, on_ping_outbound, &ctx, NULL, 0, NULL, 0, NULL, 0) != 0) {
        fprintf(stderr, "Expected connection_open on unknown server == 0\n");
        return 1;
    }
    if (api->connection_write(999999u, (const uint8_t*)"x", 1) != 0) {
        fprintf(stderr, "Expected connection_write on unknown conn == 0\n");
        return 1;
    }
    if (api->connection_close(999999u) != 0) {
        fprintf(stderr, "Expected connection_close on unknown conn == 0\n");
        return 1;
    }

    const uint8_t argv_bytes[] = "galaxy-s6";
    const uint8_t env_bytes[] = "MODE=spike";
    uint32_t server_id = api->host_start(argv_bytes, sizeof(argv_bytes) - 1, env_bytes, sizeof(env_bytes) - 1);
    if (server_id == 0) {
        fprintf(stderr, "host_start returned 0\n");
        return 1;
    }

    if (api->connection_open(server_id, NULL, &ctx, NULL, 0, NULL, 0, NULL, 0) != 0) {
        fprintf(stderr, "Expected connection_open with NULL callback == 0\n");
        return 1;
    }

    const uint8_t src[] = "c-harness";
    const uint8_t name[] = "s6";
    const uint8_t tok[] = "tok-1";
    uint32_t conn_id = api->connection_open(
        server_id, on_ping_outbound, &ctx,
        src, sizeof(src) - 1,
        name, sizeof(name) - 1,
        tok, sizeof(tok) - 1);
    if (conn_id == 0) {
        fprintf(stderr, "connection_open returned 0\n");
        return 1;
    }

    /* Send Content-Length framed "ping" in 3 chunks, overwriting each buffer with 0xAA immediately. */
    if (!write_chunk_and_poison(api, conn_id, "Content-Len") ||
        !write_chunk_and_poison(api, conn_id, "gth: 4\r\n\r\npi") ||
        !write_chunk_and_poison(api, conn_id, "ng")) {
        fprintf(stderr, "Failed writing 3-chunk framed ping\n");
        return 1;
    }

    /* Send second and third framed messages to prove same dedicated thread and strict FIFO order. */
    if (!write_chunk_and_poison(api, conn_id, "Content-Length: 6\r\n") ||
        !write_chunk_and_poison(api, conn_id, "\r\nsecond") ||
        !write_chunk_and_poison(api, conn_id, "Content-Length: 5\r\n\r\nthird")) {
        fprintf(stderr, "Failed writing follow-up framed messages\n");
        return 1;
    }

    mutex_lock(&ctx.mu);
    while (ctx.count < 3) {
        if (!cond_wait_ms(&ctx.cv, &ctx.mu, 15000u)) {
            fprintf(stderr, "Timed out waiting for 3 echoed frames (got %d)\n", ctx.count);
            mutex_unlock(&ctx.mu);
            return 1;
        }
    }
    mutex_unlock(&ctx.mu);

    const char* exp0 = "Content-Length: 4\r\n\r\nping";
    const char* exp1 = "Content-Length: 6\r\n\r\nsecond";
    const char* exp2 = "Content-Length: 5\r\n\r\nthird";

    if (ctx.lengths[0] != strlen(exp0) || memcmp(ctx.frames[0], exp0, strlen(exp0)) != 0) {
        fprintf(stderr, "Frame 0 mismatch: got '%s' (len=%zu)\n", (const char*)ctx.frames[0], ctx.lengths[0]);
        return 1;
    }
    if (ctx.lengths[1] != strlen(exp1) || memcmp(ctx.frames[1], exp1, strlen(exp1)) != 0) {
        fprintf(stderr, "Frame 1 mismatch: got '%s' (len=%zu)\n", (const char*)ctx.frames[1], ctx.lengths[1]);
        return 1;
    }
    if (ctx.lengths[2] != strlen(exp2) || memcmp(ctx.frames[2], exp2, strlen(exp2)) != 0) {
        fprintf(stderr, "Frame 2 mismatch: got '%s' (len=%zu)\n", (const char*)ctx.frames[2], ctx.lengths[2]);
        return 1;
    }
    if (!ctx.user_data_ok) {
        fprintf(stderr, "Callback received corrupted user_data!\n");
        return 1;
    }
    if (!ctx.non_caller_thread_ok) {
        fprintf(stderr, "Callback ran on caller thread!\n");
        return 1;
    }
    if (!ctx.same_cb_thread_ok) {
        fprintf(stderr, "Callbacks did not all run on the same dedicated outbound thread!\n");
        return 1;
    }
    if (ctx.max_concurrent_callbacks != 1) {
        fprintf(stderr, "Expected max_concurrent_callbacks == 1, got %d\n", ctx.max_concurrent_callbacks);
        return 1;
    }

    if (api->connection_close(conn_id) != 1) {
        fprintf(stderr, "Expected first connection_close == 1\n");
        return 1;
    }
    if (api->connection_close(conn_id) != 0) {
        fprintf(stderr, "Expected second connection_close == 0\n");
        return 1;
    }
    if (write_chunk_and_poison(api, conn_id, "Content-Length: 4\r\n\r\nping")) {
        fprintf(stderr, "Expected connection_write after close == 0\n");
        return 1;
    }
    if (api->host_shutdown(server_id) != 1) {
        fprintf(stderr, "Expected first host_shutdown == 1\n");
        return 1;
    }
    if (api->host_shutdown(server_id) != 0) {
        fprintf(stderr, "Expected second host_shutdown == 0\n");
        return 1;
    }

    cond_destroy(&ctx.cv);
    mutex_destroy(&ctx.mu);
    printf("PASS ping-and-thread\n");
    fflush(stdout);
    return 0;
}

/* ---------- Scenario 2: reentrant-close ---------- */

typedef struct {
    const galaxy_api_t* api;
    mutex_t mu;
    cond_t cv;
    uint32_t server_id;
    uint32_t conn_id;
    int callback_ran;
    uint8_t reentrant_close_rc;
    uint32_t reentrant_open_rc;
    uint8_t reentrant_shutdown_rc;
} reentrant_ctx_t;

static void on_reentrant_outbound(void* user_data, const uint8_t* bytes, size_t len) {
    (void)bytes;
    (void)len;
    reentrant_ctx_t* ctx = (reentrant_ctx_t*)user_data;

    uint8_t close_rc = ctx->api->connection_close(ctx->conn_id);
    uint32_t open_rc = ctx->api->connection_open(
        ctx->server_id, on_reentrant_outbound, user_data,
        NULL, 0, NULL, 0, NULL, 0);
    uint8_t shutdown_rc = ctx->api->host_shutdown(ctx->server_id);

    mutex_lock(&ctx->mu);
    ctx->reentrant_close_rc = close_rc;
    ctx->reentrant_open_rc = open_rc;
    ctx->reentrant_shutdown_rc = shutdown_rc;
    ctx->callback_ran = 1;
    cond_broadcast(&ctx->cv);
    mutex_unlock(&ctx->mu);
}

static int run_reentrant_close(const galaxy_api_t* api) {
    reentrant_ctx_t ctx;
    memset(&ctx, 0, sizeof(ctx));
    ctx.api = api;
    ctx.reentrant_close_rc = 255u;
    ctx.reentrant_open_rc = 255u;
    ctx.reentrant_shutdown_rc = 255u;
    mutex_init(&ctx.mu);
    cond_init(&ctx.cv);

    ctx.server_id = api->host_start(NULL, 0, NULL, 0);
    if (ctx.server_id == 0) {
        fprintf(stderr, "host_start returned 0\n");
        return 1;
    }

    ctx.conn_id = api->connection_open(
        ctx.server_id, on_reentrant_outbound, &ctx,
        NULL, 0, NULL, 0, NULL, 0);
    if (ctx.conn_id == 0) {
        fprintf(stderr, "connection_open returned 0\n");
        return 1;
    }

    if (!write_chunk_and_poison(api, ctx.conn_id, "Content-Length: 4\r\n\r\nping")) {
        fprintf(stderr, "connection_write failed\n");
        return 1;
    }

    mutex_lock(&ctx.mu);
    while (!ctx.callback_ran) {
        if (!cond_wait_ms(&ctx.cv, &ctx.mu, 15000u)) {
            fprintf(stderr, "Timed out waiting for reentrant callback\n");
            mutex_unlock(&ctx.mu);
            return 1;
        }
    }
    mutex_unlock(&ctx.mu);

    if (ctx.reentrant_close_rc != 0) {
        fprintf(stderr, "Expected reentrant connection_close == 0, got %u\n", (unsigned)ctx.reentrant_close_rc);
        return 1;
    }
    if (ctx.reentrant_open_rc != 0) {
        fprintf(stderr, "Expected reentrant connection_open == 0, got %u\n", (unsigned)ctx.reentrant_open_rc);
        return 1;
    }
    if (ctx.reentrant_shutdown_rc != 0) {
        fprintf(stderr, "Expected reentrant host_shutdown == 0, got %u\n", (unsigned)ctx.reentrant_shutdown_rc);
        return 1;
    }

    /* Retrying close after callback returns must succeed (1) and reclaim connection. */
    uint8_t post_close_rc = api->connection_close(ctx.conn_id);
    if (post_close_rc != 1) {
        fprintf(stderr, "Expected post-callback connection_close == 1, got %u\n", (unsigned)post_close_rc);
        return 1;
    }
    if (api->connection_close(ctx.conn_id) != 0) {
        fprintf(stderr, "Expected subsequent connection_close after reclamation == 0\n");
        return 1;
    }
    if (api->host_shutdown(ctx.server_id) != 1) {
        fprintf(stderr, "Expected host_shutdown == 1\n");
        return 1;
    }

    cond_destroy(&ctx.cv);
    mutex_destroy(&ctx.mu);
    printf("PASS reentrant-close\n");
    fflush(stdout);
    return 0;
}

/* ---------- Scenario 3: blocked-close-timeout ---------- */

typedef struct {
    mutex_t mu;
    cond_t cv;
    int callback_entered;
    int unblock;
    int callback_exited;
    int callback_count;
} blocked_ctx_t;

static void on_blocked_outbound(void* user_data, const uint8_t* bytes, size_t len) {
    (void)bytes;
    (void)len;
    blocked_ctx_t* ctx = (blocked_ctx_t*)user_data;

    mutex_lock(&ctx->mu);
    ctx->callback_count += 1;
    ctx->callback_entered = 1;
    cond_broadcast(&ctx->cv);

    while (!ctx->unblock) {
        cond_wait_ms(&ctx->cv, &ctx->mu, 30000u);
    }

    ctx->callback_exited = 1;
    cond_broadcast(&ctx->cv);
    mutex_unlock(&ctx->mu);
}

static int run_blocked_close_timeout(const galaxy_api_t* api) {
    blocked_ctx_t ctx;
    memset(&ctx, 0, sizeof(ctx));
    mutex_init(&ctx.mu);
    cond_init(&ctx.cv);

    uint32_t server_id = api->host_start(NULL, 0, NULL, 0);
    if (server_id == 0) {
        fprintf(stderr, "host_start returned 0\n");
        return 1;
    }

    uint32_t conn_id = api->connection_open(
        server_id, on_blocked_outbound, &ctx,
        NULL, 0, NULL, 0, NULL, 0);
    if (conn_id == 0) {
        fprintf(stderr, "connection_open returned 0\n");
        return 1;
    }

    if (!write_chunk_and_poison(api, conn_id, "Content-Length: 4\r\n\r\nping")) {
        fprintf(stderr, "connection_write(ping) failed\n");
        return 1;
    }

    mutex_lock(&ctx.mu);
    while (!ctx.callback_entered) {
        if (!cond_wait_ms(&ctx.cv, &ctx.mu, 15000u)) {
            fprintf(stderr, "Timed out waiting for callback to enter barrier\n");
            mutex_unlock(&ctx.mu);
            return 1;
        }
    }
    mutex_unlock(&ctx.mu);

    /* Enqueue an additional frame while callback #1 is blocked; close must discard it. */
    if (!write_chunk_and_poison(api, conn_id, "Content-Length: 10\r\n\r\ndiscard-me")) {
        fprintf(stderr, "connection_write(discard-me) failed\n");
        return 1;
    }

    printf("CALLBACK_BLOCKED\n");
    fflush(stdout);

    /* Blocks up to 5 s on the injected clock; test driver advances clock past 5 s. */
    uint8_t close_rc1 = api->connection_close(conn_id);
    if (close_rc1 != 0) {
        fprintf(stderr, "Expected blocked connection_close timeout to return 0, got %u\n", (unsigned)close_rc1);
        return 1;
    }

    printf("CLOSE_TIMED_OUT\n");
    fflush(stdout);

    /* Writes must already be rejected once close has begun. */
    if (write_chunk_and_poison(api, conn_id, "Content-Length: 4\r\n\r\nlate")) {
        fprintf(stderr, "Expected connection_write while closing to return 0\n");
        return 1;
    }

    /* Release the blocked callback and wait for it to return. */
    mutex_lock(&ctx.mu);
    ctx.unblock = 1;
    cond_broadcast(&ctx.cv);
    while (!ctx.callback_exited) {
        if (!cond_wait_ms(&ctx.cv, &ctx.mu, 15000u)) {
            fprintf(stderr, "Timed out waiting for callback to exit barrier\n");
            mutex_unlock(&ctx.mu);
            return 1;
        }
    }
    mutex_unlock(&ctx.mu);

    /* Retrying close after callback unblocks must return 1 (reclamation point). */
    uint8_t close_rc2 = api->connection_close(conn_id);
    if (close_rc2 != 1) {
        fprintf(stderr, "Expected retry connection_close after unblock == 1, got %u\n", (unsigned)close_rc2);
        return 1;
    }
    if (ctx.callback_count != 1) {
        fprintf(stderr, "Expected queued frame to be discarded (callback_count == 1), got %d\n", ctx.callback_count);
        return 1;
    }
    if (api->connection_close(conn_id) != 0) {
        fprintf(stderr, "Expected third connection_close after reclamation == 0\n");
        return 1;
    }
    if (api->host_shutdown(server_id) != 1) {
        fprintf(stderr, "Expected host_shutdown == 1\n");
        return 1;
    }

    cond_destroy(&ctx.cv);
    mutex_destroy(&ctx.mu);
    printf("PASS blocked-close-timeout\n");
    fflush(stdout);
    return 0;
}

/* ---------- Scenario 4: forced-fault ---------- */

static int run_forced_fault(const galaxy_api_t* api) {
    ping_ctx_t ctx;
    memset(&ctx, 0, sizeof(ctx));
    ctx.magic = PING_CTX_MAGIC;
    mutex_init(&ctx.mu);
    cond_init(&ctx.cv);
    ctx.caller_thread = current_thread_id();
    ctx.same_cb_thread_ok = 1;
    ctx.non_caller_thread_ok = 1;
    ctx.user_data_ok = 1;

    uint32_t server_id = api->host_start(NULL, 0, NULL, 0);
    if (server_id == 0) {
        fprintf(stderr, "host_start returned 0\n");
        return 1;
    }

    uint32_t conn_id = api->connection_open(
        server_id, on_ping_outbound, &ctx,
        NULL, 0, NULL, 0, NULL, 0);
    if (conn_id == 0) {
        fprintf(stderr, "connection_open returned 0\n");
        return 1;
    }

    if (!write_chunk_and_poison(api, conn_id, "Content-Length: 12\r\n\r\nbefore-fault")) {
        fprintf(stderr, "Expected before-fault write == 1\n");
        return 1;
    }

    /* Trigger managed InvalidOperationException inside echo engine. Must return 0 and not crash! */
    const uint8_t fault_frame[] = "Content-Length: 5\r\n\r\nfault";
    uint8_t fault_rc = api->connection_write(conn_id, fault_frame, sizeof(fault_frame) - 1);
    if (fault_rc != 0) {
        fprintf(stderr, "Expected forced fault connection_write == 0, got %u\n", (unsigned)fault_rc);
        return 1;
    }

    /* Process survived; subsequent writes on the same connection must still work cleanly. */
    if (!write_chunk_and_poison(api, conn_id, "Content-Length: 11\r\n\r\nafter-fault")) {
        fprintf(stderr, "Expected after-fault write == 1\n");
        return 1;
    }

    mutex_lock(&ctx.mu);
    while (ctx.count < 2) {
        if (!cond_wait_ms(&ctx.cv, &ctx.mu, 15000u)) {
            fprintf(stderr, "Timed out waiting for before/after fault replies (got %d)\n", ctx.count);
            mutex_unlock(&ctx.mu);
            return 1;
        }
    }
    mutex_unlock(&ctx.mu);

    const char* exp0 = "Content-Length: 12\r\n\r\nbefore-fault";
    const char* exp1 = "Content-Length: 11\r\n\r\nafter-fault";
    if (ctx.lengths[0] != strlen(exp0) || memcmp(ctx.frames[0], exp0, strlen(exp0)) != 0) {
        fprintf(stderr, "before-fault reply mismatch: '%s'\n", (const char*)ctx.frames[0]);
        return 1;
    }
    if (ctx.lengths[1] != strlen(exp1) || memcmp(ctx.frames[1], exp1, strlen(exp1)) != 0) {
        fprintf(stderr, "after-fault reply mismatch: '%s'\n", (const char*)ctx.frames[1]);
        return 1;
    }

    if (api->connection_close(conn_id) != 1) {
        fprintf(stderr, "Expected connection_close == 1 after fault recovery\n");
        return 1;
    }
    if (api->host_shutdown(server_id) != 1) {
        fprintf(stderr, "Expected host_shutdown == 1 after fault recovery\n");
        return 1;
    }

    cond_destroy(&ctx.cv);
    mutex_destroy(&ctx.mu);
    printf("PASS forced-fault\n");
    fflush(stdout);
    return 0;
}

/* ---------- Scenario 5: release-rejects-clock-hook ---------- */

static int run_release_rejects_clock_hook(const galaxy_api_t* api) {
    uint32_t server_id = api->host_start(NULL, 0, NULL, 0);
    if (server_id != 0) {
        fprintf(stderr, "Expected Release host_start with GALAXY_TEST_CLOCK to return 0, got %u\n", (unsigned)server_id);
        return 1;
    }
    printf("PASS release-rejects-clock-hook\n");
    fflush(stdout);
    return 0;
}

/* ---------- Scenario 6: oversized-header ---------- */

static uint8_t send_padded_header_frame(
    const galaxy_api_t* api,
    uint32_t conn_id,
    size_t target_header_len) {
    const char* prefix = "Content-Length: 4\r\nX-Pad: ";
    const char* suffix = "\r\n\r\nping";
    size_t prefix_len = strlen(prefix);
    size_t suffix_len = strlen(suffix);
    if (target_header_len < prefix_len) {
        return 0;
    }
    size_t pad_len = target_header_len - prefix_len;
    size_t total_len = prefix_len + pad_len + suffix_len;
    uint8_t* buf = (uint8_t*)malloc(total_len);
    if (!buf) {
        fprintf(stderr, "Out of memory allocating padded header frame\n");
        return 0;
    }
    memcpy(buf, prefix, prefix_len);
    memset(buf + prefix_len, 'A', pad_len);
    memcpy(buf + prefix_len + pad_len, suffix, suffix_len);

    uint8_t rc = api->connection_write(conn_id, buf, total_len);
    poison_buffer(buf, total_len);
    free(buf);
    return rc;
}

static int run_oversized_header(const galaxy_api_t* api) {
    ping_ctx_t ctx;
    memset(&ctx, 0, sizeof(ctx));
    ctx.magic = PING_CTX_MAGIC;
    mutex_init(&ctx.mu);
    cond_init(&ctx.cv);
    ctx.caller_thread = current_thread_id();
    ctx.same_cb_thread_ok = 1;
    ctx.non_caller_thread_ok = 1;
    ctx.user_data_ok = 1;

    uint32_t server_id = api->host_start(NULL, 0, NULL, 0);
    if (server_id == 0) {
        fprintf(stderr, "host_start returned 0\n");
        return 1;
    }

    uint32_t conn_id = api->connection_open(
        server_id, on_ping_outbound, &ctx,
        NULL, 0, NULL, 0, NULL, 0);
    if (conn_id == 0) {
        fprintf(stderr, "connection_open returned 0\n");
        return 1;
    }

    /* Exact 65536-byte header must succeed. */
    if (send_padded_header_frame(api, conn_id, 65536u) != 1) {
        fprintf(stderr, "Expected exact 65536-byte header frame to succeed\n");
        return 1;
    }

    /* Complete 65537-byte header (> 64 KiB) with terminator must be rejected with 0. */
    if (send_padded_header_frame(api, conn_id, 65537u) != 0) {
        fprintf(stderr, "Expected complete 65537-byte header frame to return 0\n");
        return 1;
    }

    /* Framer must remain cleanly usable after rejecting an oversized complete header. */
    if (!write_chunk_and_poison(api, conn_id, "Content-Length: 4\r\n\r\nping")) {
        fprintf(stderr, "Expected valid frame after oversized header rejection to succeed\n");
        return 1;
    }

    mutex_lock(&ctx.mu);
    while (ctx.count < 2) {
        if (!cond_wait_ms(&ctx.cv, &ctx.mu, 15000u)) {
            fprintf(stderr, "Timed out waiting for 2 valid echoed frames (got %d)\n", ctx.count);
            mutex_unlock(&ctx.mu);
            return 1;
        }
    }
    mutex_unlock(&ctx.mu);

    const char* exp = "Content-Length: 4\r\n\r\nping";
    if (ctx.lengths[0] != strlen(exp) || memcmp(ctx.frames[0], exp, strlen(exp)) != 0 ||
        ctx.lengths[1] != strlen(exp) || memcmp(ctx.frames[1], exp, strlen(exp)) != 0) {
        fprintf(stderr, "Unexpected reply bytes in oversized-header scenario\n");
        return 1;
    }

    if (api->connection_close(conn_id) != 1) {
        fprintf(stderr, "Expected connection_close == 1\n");
        return 1;
    }
    if (api->host_shutdown(server_id) != 1) {
        fprintf(stderr, "Expected host_shutdown == 1\n");
        return 1;
    }

    cond_destroy(&ctx.cv);
    mutex_destroy(&ctx.mu);
    printf("PASS oversized-header\n");
    fflush(stdout);
    return 0;
}

int main(int argc, char** argv) {
    if (argc < 3) {
        fprintf(stderr, "Usage: %s <shared_lib_path> <scenario>\n", argv[0]);
        return 2;
    }

    galaxy_api_t api;
    memset(&api, 0, sizeof(api));
    if (!load_api(argv[1], &api)) {
        return 2;
    }

    const char* scenario = argv[2];
    if (strcmp(scenario, "ping-and-thread") == 0) {
        return run_ping_and_thread(&api);
    }
    if (strcmp(scenario, "reentrant-close") == 0) {
        return run_reentrant_close(&api);
    }
    if (strcmp(scenario, "blocked-close-timeout") == 0) {
        return run_blocked_close_timeout(&api);
    }
    if (strcmp(scenario, "forced-fault") == 0) {
        return run_forced_fault(&api);
    }
    if (strcmp(scenario, "release-rejects-clock-hook") == 0) {
        return run_release_rejects_clock_hook(&api);
    }
    if (strcmp(scenario, "oversized-header") == 0) {
        return run_oversized_header(&api);
    }

    fprintf(stderr, "Unknown scenario: '%s'\n", scenario);
    return 2;
}
