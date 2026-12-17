// Precompress immutable text assets once per build. Keep the encoded copies outside the public path.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

const assets = new URL("./build/client/assets/", import.meta.url);
const output = new URL("./build/encoded/", import.meta.url);
mkdirSync(output, { recursive: true });
for (const file of readdirSync(assets)) {
  if (!/\.(js|css|svg)$/.test(file)) continue;
  const body = readFileSync(new URL(file, assets));
  if (body.length < 1024) continue;
  writeFileSync(new URL(file + ".br", output), brotliCompressSync(body, {
    params: { [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT, [constants.BROTLI_PARAM_QUALITY]: 10 },
  }));
  writeFileSync(new URL(file + ".gzip", output), gzipSync(body, { level: 9 }));
}
