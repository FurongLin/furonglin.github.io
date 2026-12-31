# Mozilla PDF.js 6.5.438

Vendored from [pdfjs-dist@6.5.438](https://www.npmjs.com/package/pdfjs-dist/v/6.5.438).
The npm archive integrity is
`sha512-vg8Pw1x+AFKy4AMDvhuWl5cOYV8d698UoEANoFFhc79hqXDnZQqnOXoxw3HG907WHOg1JYOvLhP756boddFxpA==`.

The two ES modules come from `legacy/build/` for compatibility with browsers
that lack recent JavaScript APIs. The worker loads resources on demand from
`cmaps/`, `standard_fonts/`, `iccs/` and `wasm/` on the same site.
The viewer, scripting sandbox, QuickJS and optional renderer worker are omitted.
See `LICENSE` and the licenses in each resource directory.
