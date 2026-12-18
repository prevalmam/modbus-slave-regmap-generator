/* Static analysis only. */
#ifndef ANALYSIS_STDLIB_H
#define ANALYSIS_STDLIB_H
void *malloc(unsigned long size);
void *calloc(unsigned long count, unsigned long size);
void *realloc(void *ptr, unsigned long size);
void free(void *ptr);
#endif
