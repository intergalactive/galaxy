# QuickJS-NG source and notice

S9 builds [QuickJS-NG v0.18.0](https://github.com/quickjs-ng/quickjs/releases/tag/v0.18.0),
commit [`d7215b0ad3fc2c562e8317fd9bca058fd4863804`](https://github.com/quickjs-ng/quickjs/tree/d7215b0ad3fc2c562e8317fd9bca058fd4863804).
The exact [tag ZIP](https://codeload.github.com/quickjs-ng/quickjs/zip/refs/tags/v0.18.0)
has SHA-256 `f640eeed1c91ceee5c26e6d0b939765c906ef46936db2956b169aff5c3726b7e`.
This hash is for the ZIP bytes, not the tarball or release binaries.

`QuickJs.targets` checks the archive before extraction, including cached copies.
It compiles the four unmodified [core translation units](https://github.com/quickjs-ng/quickjs/blob/d7215b0ad3fc2c562e8317fd9bca058fd4863804/CMakeLists.txt#L273-L279)
(`quickjs.c`, `dtoa.c`, `libregexp.c`, `libunicode.c`) and the local
`s9_quickjs_shim.c` for the current host. No CLI, `quickjs-libc`, or prebuilt
native code is used. Retain this notice with both static and shared distributions.

## [Upstream license](https://github.com/quickjs-ng/quickjs/blob/d7215b0ad3fc2c562e8317fd9bca058fd4863804/LICENSE)

```text
The MIT License (MIT)

Copyright (c) 2017-2026 Fabrice Bellard
Copyright (c) 2017-2024 Charlie Gordon
Copyright (c) 2023-2026 Ben Noordhuis
Copyright (c) 2023-2026 Saúl Ibarra Corretgé

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```
