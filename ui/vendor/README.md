# Embedded browser dependencies

Vibdle serves the following upstream distribution files from the executable. No package manager or CDN is needed at runtime. Keep the matching license notices with both the sources and the packaged application. The integrity fields identify the npm tarballs.

## marked 17.0.6

[Upstream archive](https://registry.npmjs.org/marked/-/marked-17.0.6.tgz) · [License](marked-LICENSE.txt)

`sha512-gB0gkNafnonOw0obSTEGZTT86IuhILt2Wfx0mWH/1Au83kybTayroZ/V6nS25mN7u8ASy+5fMhgB3XPNrOZdmA==`

- `lib/marked.umd.js`

## dompurify 3.4.13

[Upstream archive](https://registry.npmjs.org/dompurify/-/dompurify-3.4.13.tgz) · [License](dompurify-LICENSE.txt)

`sha512-2vmYIoqjze2d+kakP8S/nS5shfsl587kzwEjcGlTdiksUVgFHnFCsLYDVj/JNqJVOQZGSYBTmuycv0PodwmnMQ==`

- `dist/purify.min.js`

Vibdle distributes this unmodified file under the Apache 2.0 option of DOMPurify's dual license.

## pdfjs-dist 6.5.438

[Upstream archive](https://registry.npmjs.org/pdfjs-dist/-/pdfjs-dist-6.5.438.tgz) · [License](pdfjs-dist-LICENSE.txt)

`sha512-vg8Pw1x+AFKy4AMDvhuWl5cOYV8d698UoEANoFFhc79hqXDnZQqnOXoxw3HG907WHOg1JYOvLhP756boddFxpA==`

- `legacy/build/pdf.min.mjs`
- `legacy/build/pdf.worker.min.mjs`

Keep the [additional PDF.js notices](pdfjs-bundled-LICENSE.txt) with both bundles. The matching archive's `legacy/build/pdf.mjs.map` and `legacy/build/pdf.worker.mjs.map` identify the MurmurHash3 implementation, the Xpdf-based Flate decoder, the Brotli decoder, and JavaScript adapters for JBIG2, OpenJPEG and qcms. The notices include the source headers and the corresponding `wasm/LICENSE_*` texts. Vibdle does not distribute the separate WebAssembly binaries, standalone fallback scripts, fonts, CMaps or ICC profiles.

### core-js 3.51.0 (bundled with PDF.js)

Both legacy builds above include code from core-js. Keep the [MIT copyright and permission notice](core-js-LICENSE.txt) with both bundles and with every packaged executable. The [upstream license](https://github.com/zloirock/core-js/blob/v3.51.0/LICENSE) corresponds to the version embedded in those files.
