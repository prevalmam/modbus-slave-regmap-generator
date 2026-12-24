"""BARR-C 4.1.c: lowercase ISO C and C++ header names without extensions."""

# Keep each standard's list intact. Removing .h gives four shared names:
# complex, limits, locale and string.
STANDARD_HEADERS = frozenset((
    # C23, WG14 N3220, 7.1.2 paragraph 3.
    # https://open-std.org/JTC1/SC22/WG14/www/docs/n3220.pdf#page=205
    "assert", "complex", "ctype", "errno", "fenv", "float", "inttypes", "iso646",
    "limits", "locale", "math", "setjmp", "signal", "stdalign", "stdarg", "stdatomic",
    "stdbit", "stdbool", "stdckdint", "stddef", "stdint", "stdio", "stdlib",
    "stdnoreturn", "string", "tgmath", "threads", "time", "uchar", "wchar", "wctype",

    # C++23, WG21 N4950, 16.4.2.3 tables 24 and 25.
    # https://www.open-std.org/jtc1/sc22/wg21/docs/papers/2023/n4950.pdf#page=497
    # https://github.com/cplusplus/draft/blob/n4950/source/lib-intro.tex#L975-L1104
    "algorithm", "any", "array", "atomic", "barrier", "bit", "bitset", "charconv",
    "chrono", "codecvt", "compare", "complex", "concepts", "condition_variable",
    "coroutine", "deque", "exception", "execution", "expected", "filesystem",
    "flat_map", "flat_set", "format", "forward_list", "fstream", "functional", "future",
    "generator", "initializer_list", "iomanip", "ios", "iosfwd", "iostream", "istream",
    "iterator", "latch", "limits", "list", "locale", "map", "mdspan", "memory",
    "memory_resource", "mutex", "new", "numbers", "numeric", "optional", "ostream",
    "print", "queue", "random", "ranges", "ratio", "regex", "scoped_allocator",
    "semaphore", "set", "shared_mutex", "source_location", "span", "spanstream",
    "sstream", "stack", "stacktrace", "stdexcept", "stdfloat", "stop_token",
    "streambuf", "string", "string_view", "strstream", "syncstream", "system_error",
    "thread", "tuple", "type_traits", "typeindex", "typeinfo", "unordered_map",
    "unordered_set", "utility", "valarray", "variant", "vector", "version",

    "cassert", "cctype", "cerrno", "cfenv", "cfloat", "cinttypes", "climits", "clocale",
    "cmath", "csetjmp", "csignal", "cstdarg", "cstddef", "cstdint", "cstdio", "cstdlib",
    "cstring", "ctime", "cuchar", "cwchar", "cwctype",

    # Former C++ headers, still reserved by N4950, 16.4.5.3.2 paragraph 4.
    # https://github.com/cplusplus/draft/blob/n4950/source/lib-intro.tex#L2788-L2795
    "ccomplex", "ciso646", "cstdalign", "cstdbool", "ctgmath",
))
