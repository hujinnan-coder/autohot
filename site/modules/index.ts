// The modules this site runs (modules/<name>/, see docs/architecture.md). A module has a line in each list
// it has an entry for: here for its addresses (module.ts), in server.ts for its backend, in web.ts for its
// pages' parts. Each list keeps the order its entries appear in on the site.
import type { ModuleDeclaration } from "@aihot/contracts/modules";
import labeling from "@aihot/labeling/module";
import following from "@aihot/following/module";
import readerAccounts from "@aihot/reader-accounts/module";
import traffic from "@aihot/traffic/module";

export const MODULES: readonly ModuleDeclaration[] = [following, labeling, readerAccounts, traffic];
