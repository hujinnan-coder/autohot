import "../../../tests/local-network.mjs";
import { chromium, firefox, webkit } from "@playwright/test";

// Keep the browser cache enabled (request routing disables it). Nonlocal
// navigations go to a closed loopback port, never to a publisher.
for (const engine of [chromium, firefox, webkit]) {
  const launch = engine.launch.bind(engine);
  engine.launch = options => launch({ ...options, proxy: { server: "http://127.0.0.1:1", bypass: "127.0.0.1,localhost" } });
}
