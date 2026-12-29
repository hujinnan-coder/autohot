import { parentPort, workerData } from "node:worker_threads";
import { renderSitemap } from "./sitemap-xml.ts";

const { entries, at, site } = workerData;
const files = renderSitemap(entries, at, site);
const data = new TextEncoder().encode(JSON.stringify(files));
parentPort!.postMessage({ files, data }, [data.buffer]);
