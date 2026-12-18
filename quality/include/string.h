/* Static analysis only. */
#ifndef ANALYSIS_STRING_H
#define ANALYSIS_STRING_H
typedef unsigned long size_t;
void *memmove(void *dst, const void *src, size_t size);
void *memcpy(void *dst, const void *src, size_t size);
void *memset(void *dst, int value, size_t size);
int memcmp(const void *left, const void *right, size_t size);
#endif
