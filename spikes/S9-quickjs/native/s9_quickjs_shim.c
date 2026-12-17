#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "quickjs.h"

#ifdef _WIN32
#define S9_API __declspec(dllexport)
#else
#define S9_API __attribute__((visibility("default")))
#endif

typedef int32_t (*interrupt_cb)(void *);
typedef int32_t (*request_cb)(void *, const char *, const char *);

/* JSValues never cross the ABI. Each queued managed request has one pair of
   resolving functions, owned here until delivery (FIFO) or interpreter exit. */
enum { CAPACITY = 32 };
typedef struct {
    JSRuntime *rt;
    JSContext *ctx;
    JSValue root;
    JSValue resolvers[CAPACITY][2];
    unsigned head, count;
    const char *text;
    size_t text_len;
    void *state;
    interrupt_cb interrupt;
    request_cb request;
} interpreter;

static int poll_clock(JSContext *ctx, void *opaque) {
    (void)ctx;
    interpreter *q = opaque;
    return q->interrupt(q->state);
}

static void pop_request(interpreter *q) {
    JS_FreeValue(q->ctx, q->resolvers[q->head][0]);
    JS_FreeValue(q->ctx, q->resolvers[q->head][1]);
    q->head = (q->head + 1) % CAPACITY;
    q->count--;
}

static JSValue host_call(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    interpreter *q = JS_GetContextOpaque(ctx);
    if (argc != 2 || !JS_IsString(argv[0]))
        return JS_ThrowTypeError(ctx, "expected host.call(name, args)");

    JSValue json = JS_JSONStringify(ctx, argv[1], JS_UNDEFINED, JS_UNDEFINED);
    if (JS_IsException(json))
        return JS_EXCEPTION;
    if (JS_IsUndefined(json))
        return JS_ThrowTypeError(ctx, "expected JSON arguments");
    size_t name_len, args_len;
    const char *name = JS_ToCStringLen(ctx, &name_len, argv[0]);
    const char *args = name ? JS_ToCStringLen(ctx, &args_len, json) : NULL;
    JS_FreeValue(ctx, json);
    JSValue promise = JS_EXCEPTION;
    if (name && args) {
        /* Bound copies on the managed heap independently of JS_SetMemoryLimit. */
        if (name_len > 256 || name_len != strlen(name) || args_len > 1024 * 1024 || q->count == CAPACITY) {
            promise = JS_ThrowTypeError(ctx, "invalid or oversized host request");
        } else {
            JSValue *pair = q->resolvers[(q->head + q->count) % CAPACITY];
            promise = JS_NewPromiseCapability(ctx, pair);
            if (!JS_IsException(promise)) {
                if (q->request(q->state, name, args)) {
                    q->count++;
                } else {
                    JS_FreeValue(ctx, pair[0]);
                    JS_FreeValue(ctx, pair[1]);
                    JS_FreeValue(ctx, promise);
                    promise = JS_ThrowInternalError(ctx, "host dispatch failed");
                }
            }
        }
    }
    JS_FreeCString(ctx, name);
    JS_FreeCString(ctx, args);
    return promise;
}

S9_API void s9_close(interpreter *q) {
    if (q->ctx) {
        while (q->count)
            pop_request(q);
        JS_FreeCString(q->ctx, q->text);
        JS_FreeValue(q->ctx, q->root);
        JS_FreeContext(q->ctx);
    }
    if (q->rt)
        JS_FreeRuntime(q->rt);
    free(q);
}

S9_API interpreter *s9_open(uint32_t heap, uint32_t stack, int32_t enable_host,
                           void *state, interrupt_cb interrupt, request_cb request) {
    interpreter *q = calloc(1, sizeof(*q));
    if (!q)
        return NULL;
    q->root = JS_UNDEFINED;
    q->state = state;
    q->interrupt = interrupt;
    q->request = request;
    q->rt = JS_NewRuntime();
    if (!q->rt)
        goto fail;
    JS_SetMemoryLimit(q->rt, heap);
    JS_SetMaxStackSize(q->rt, stack);
    JS_SetCanBlock(q->rt, false);
    /* No quickjs-libc and no module loader: import() rejects even for local files. */
    q->ctx = JS_NewContext(q->rt);
    if (!q->ctx)
        goto fail;
    JS_SetInterruptHandler(q->rt, poll_clock, q);
    JS_SetContextOpaque(q->ctx, q);
    if (enable_host) {
        JSValue global = JS_GetGlobalObject(q->ctx);
        JSValue call = JS_NewCFunction(q->ctx, host_call, "call", 2);
        int ok = !JS_IsException(call) &&
                 JS_SetPropertyStr(q->ctx, global, "__s9Call", call) >= 0;
        JS_FreeValue(q->ctx, global);
        if (!ok)
            goto fail;
    }
    return q;
fail:
    s9_close(q);
    return NULL;
}

static int32_t exception(interpreter *q) {
    JSValue error = JS_GetException(q->ctx);
    q->text = JS_ToCStringLen(q->ctx, &q->text_len, error);
    JS_FreeValue(q->ctx, error);
    return -1;
}

S9_API int32_t s9_start(interpreter *q, const char *setup, const char *script) {
    JSValue init = JS_Eval(q->ctx, setup, strlen(setup), "sandbox.js", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(init))
        return exception(q);
    JS_FreeValue(q->ctx, init);
    q->root = JS_Eval(q->ctx, script, strlen(script), "body.js", JS_EVAL_TYPE_GLOBAL);
    return JS_IsException(q->root) ? exception(q) : 1;
}

/* -1: JS error; 0: suspended on host; 1: pump another turn; 2: JSON result. */
S9_API int32_t s9_step(interpreter *q) {
    JSContext *ctx = q->ctx;
    JSPromiseStateEnum state = JS_PromiseState(ctx, q->root);
    if (state == JS_PROMISE_PENDING) {
        JSContext *job_ctx;
        int rc = JS_ExecutePendingJob(q->rt, &job_ctx);
        if (rc < 0)
            return exception(q);
        if (!rc && !q->count) {
            JS_ThrowInternalError(ctx, "promise has no pending work");
            return exception(q);
        }
        return rc;
    }
    if (state == JS_PROMISE_NOT_A_PROMISE) {
        JS_ThrowTypeError(ctx, "expected an async body");
        return exception(q);
    }
    JSValue result = JS_PromiseResult(ctx, q->root);
    if (state == JS_PROMISE_REJECTED) {
        JS_Throw(ctx, result);
        return exception(q);
    }
    JSValue json = JS_JSONStringify(ctx, result, JS_UNDEFINED, JS_UNDEFINED);
    JS_FreeValue(ctx, result);
    if (JS_IsException(json))
        return exception(q);
    q->text = JS_ToCStringLen(ctx, &q->text_len, JS_IsUndefined(json) ? JS_NULL : json);
    JS_FreeValue(ctx, json);
    return q->text ? 2 : exception(q);
}

S9_API int32_t s9_reply(interpreter *q, int32_t reject, const char *payload) {
    JSContext *ctx = q->ctx;
    JSValue value;
    if (reject) {
        value = JS_NewError(ctx);
        if (JS_IsException(value))
            return exception(q);
        JSValue message = JS_NewString(ctx, payload);
        if (JS_IsException(message) ||
            JS_DefinePropertyValueStr(ctx, value, "message", message,
                                      JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE) < 0) {
            JS_FreeValue(ctx, value);
            return exception(q);
        }
    } else {
        value = JS_ParseJSON(ctx, payload, strlen(payload), "host.json");
        if (JS_IsException(value))
            return exception(q);
    }
    JSValue result = JS_Call(ctx, q->resolvers[q->head][reject != 0], JS_UNDEFINED, 1, &value);
    JS_FreeValue(ctx, value);
    pop_request(q);
    if (JS_IsException(result))
        return exception(q);
    JS_FreeValue(ctx, result);
    return 1;
}

S9_API const char *s9_text(const interpreter *q, size_t *out_len) {
    static const char fallback[] = "InternalError: exception conversion failed";
    *out_len = q->text ? q->text_len : sizeof(fallback) - 1;
    return q->text ? q->text : fallback;
}
