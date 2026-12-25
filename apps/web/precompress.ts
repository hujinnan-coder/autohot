// Precompress immutable text assets once per build. Keep the encoded copies outside the public path.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

const assets = new URL("./build/client/assets/", import.meta.url);
const output = new URL("./build/encoded/", import.meta.url);
const compressBrotli = promisify(brotliCompress);
const compressGzip = promisify(gzip);

async function precompress(file: string) {
  if (!/\.(js|css|svg)$/.test(file)) return;
  const body = await readFile(new URL(file, assets));
  if (body.length < 1024) return;
  const br = await compressBrotli(body, {
    params: { [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT, [constants.BROTLI_PARAM_QUALITY]: 10 },
  });
  await writeFile(new URL(file + ".br", output), br);
  await writeFile(new URL(file + ".gzip", output), await compressGzip(body, { level: 9 }));
}

await mkdir(output, { recursive: true });
// Share one iterator across the four default libuv workers. Only four assets can be in memory at once.
const files = (await readdir(assets)).values();
await Promise.all(Array.from({ length: 4 }, async () => {
  for (const file of files) await precompress(file);
}));
