// The backend of the site's modules, installed by the api and the worker when they start (site/modules/index.ts).
import type { ServerModule } from "@aihot/backend/modules";
import following from "@aihot/following/server";
import labeling from "@aihot/labeling/server";
import weiboMonitor from "@aihot/weibo-monitor/server";
import readerAccounts from "@aihot/reader-accounts/server";
import traffic from "@aihot/traffic/server";
import { defineServerModule } from "@aihot/backend/modules";
import { INDEPENDENT_SELECTED_SOURCES } from "../selection-policy.ts";

const selectionPolicy = defineServerModule({
  name: "selection-policy",
  independentSelectedSources: INDEPENDENT_SELECTED_SOURCES,
});

export const SERVER_MODULES: readonly ServerModule[] = [following, labeling, weiboMonitor, readerAccounts, traffic];

/** 由需要站点精选规则的入口单独安装，避免通用模块测试受当事人清单影响。 */
export const SELECTION_POLICY_MODULE: readonly ServerModule[] = [selectionPolicy];
