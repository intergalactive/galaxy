// Force-included in the five upstream translation units only. Bash's scanner
// calls calloc/free directly, bypassing ts_set_allocator.
#include <stdlib.h>

void *s8_malloc(size_t size);
void *s8_calloc(size_t count, size_t size);
void *s8_realloc(void *ptr, size_t size);
void s8_free(void *ptr);

#define malloc s8_malloc
#define calloc s8_calloc
#define realloc s8_realloc
#define free s8_free
