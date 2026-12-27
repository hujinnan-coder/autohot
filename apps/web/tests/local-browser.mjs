import "../../../tests/local-network.mjs";
import { chromium, firefox, webkit } from "@playwright/test";

// Keep the browser cache enabled (request routing disables it). Nonlocal
// navigations go to a closed loopback port, never to a publisher.
const host = "127.0.0.1";
const port = 1;
const proxy = { server: `http://${host}:${port}`, bypass: `${host},localhost` };
for (const engine of [chromium, firefox, webkit]) {
  const launch = engine.launch.bind(engine);
  engine.launch = options => {
    if (engine !== firefox) return launch({ ...options, proxy });
    // Firefox delegates bypassed requests to its default proxy. Use the same
    // local-only policy there so a system proxy cannot intercept the fixtures.
    const firefoxUserPrefs = {
      ...options?.firefoxUserPrefs,
      "network.proxy.type": 1,
      "network.proxy.http": host,
      "network.proxy.http_port": port,
      "network.proxy.ssl": host,
      "network.proxy.ssl_port": port,
      "network.proxy.no_proxies_on": proxy.bypass,
    };
    return launch({ ...options, proxy, firefoxUserPrefs });
  };
}
