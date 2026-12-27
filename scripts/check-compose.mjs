// Check the effective Compose model before setup can run migrations. Never print the merged environment.
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

let services;
try {
  services = JSON.parse(readFileSync(0, "utf8")).services;
} catch {
  throw new Error("Expected docker compose config --format json on stdin");
}
const setup = services?.setup;
if (!setup?.image || !setup.build?.context) throw new Error("setup needs a local build and an image");
for (const role of ["setup", "api", "worker", "web"]) {
  const service = services[role];
  if (service?.image !== setup.image || !isDeepStrictEqual(service.build, setup.build) || service.pull_policy !== "never") {
    throw new Error(role + " must use the same locally built image and build settings as setup");
  }
  // A multi-platform tag can resolve to different binaries even with the same build context.
  if (service.platform !== setup.platform) throw new Error(role + " must use the same platform as setup");
  if (service.volumes?.some(({ target }) => target === "/app" || target?.startsWith("/app/"))) {
    throw new Error(role + " must not mount over the application");
  }
}
console.log(setup.image);
