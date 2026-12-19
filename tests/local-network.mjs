// Preload before test files (also in spawned Node workers). A missing or restored
// fetch stub must never reach a provider. Real network fixtures bind to loopback.
import { Socket } from "node:net";

const preload = "--import=" + import.meta.url;
if (!process.env.NODE_OPTIONS?.includes(preload)) {
  process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, preload].filter(Boolean).join(" ");
}
const local = host => ["127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"].includes(host);
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  const host = typeof first === "object" ? first.host : typeof second === "string" ? second : undefined;
  if (host && !local(host)) {
    const denied = () => new Error("Tests only allow loopback connections");
    // The connection-guard fixtures provide their own resolver. Validate
    // every address it returns, including dual-stack and rebinding results.
    if (!host.endsWith(".invalid") || typeof first.lookup !== "function") throw denied();
    const lookup = first.lookup;
    const options = { ...first, lookup(name, opts, done) {
      lookup(name, opts, (error, address, family) => {
        if (error) return done(error);
        const results = Array.isArray(address) ? address.map(item => item.address) : [address];
        if (!results.length || !results.every(local)) return done(denied());
        done(null, address, family);
      });
    } };
    if (Array.isArray(args[0])) args[0][0] = options;
    else args[0] = options;
  }
  return connect.apply(this, args);
};
