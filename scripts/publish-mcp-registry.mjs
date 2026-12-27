#!/usr/bin/env node
// Publish or validate the official MCP Registry listing (server.json) using HTTP domain authentication.
// No third-party dependencies. The private key is read from MCP_PRIVATE_KEY_HEX (32-byte Ed25519 seed in hex)
// and never written to disk or logged. Domain proof lives at https://autohot.tech/.well-known/mcp-registry-auth.
import { readFile } from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REGISTRY = process.env.MCP_REGISTRY_URL || "https://registry.modelcontextprotocol.io";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverFile = process.argv.find((a) => a.endsWith(".json")) || path.join(root, "server.json");
const validateOnly = process.argv.includes("--validate-only");

const serverJson = JSON.parse(await readFile(serverFile, "utf8"));
const domain = serverJson.name.split("/")[0].split(".").reverse().join(".");
const seedHex = (process.env.MCP_PRIVATE_KEY_HEX || "").trim();
if (!/^[0-9a-fA-F]{64}$/.test(seedHex)) {
  console.error("MCP_PRIVATE_KEY_HEX must be the 64-char hex Ed25519 seed (never commit it).");
  process.exit(2);
}
const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
const privateKey = crypto.createPrivateKey({ key: Buffer.concat([pkcs8Prefix, Buffer.from(seedHex, "hex")]), format: "der", type: "pkcs8" });

async function post(url, body, token) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const signedTimestamp = crypto.sign(null, Buffer.from(timestamp), privateKey).toString("hex");
const auth = await post(`${REGISTRY}/v0/auth/http`, { domain, timestamp, signed_timestamp: signedTimestamp });
if (auth.status !== 200 || !auth.json?.registry_token) {
  console.error(`HTTP auth failed (${auth.status}): ${auth.text.slice(0, 500)}`);
  process.exit(1);
}
const token = auth.json.registry_token;

if (validateOnly) {
  const v = await post(`${REGISTRY}/v0.1/validate`, serverJson, token);
  console.log(`VALIDATE_STATUS ${v.status}`, v.text.slice(0, 2000));
  process.exit(v.status === 200 && v.json?.valid ? 0 : 1);
}

const pub = await post(`${REGISTRY}/v0/publish`, serverJson, token);
console.log(`PUBLISH_STATUS ${pub.status}`, pub.text.slice(0, 2000));
if (pub.status !== 200 && pub.status !== 201) process.exit(1);
