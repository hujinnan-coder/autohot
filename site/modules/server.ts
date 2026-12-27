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

/** 通用模块测试可单独安装基础组，避免测试结果依赖本站的信源清单。 */
export const BASE_SERVER_MODULES: readonly ServerModule[] = [following, labeling, weiboMonitor, readerAccounts, traffic];
/** API、worker 和运维脚本共用同一组规则，包括高管及官方账号的精选席位策略。 */
export const SERVER_MODULES: readonly ServerModule[] = [...BASE_SERVER_MODULES, selectionPolicy];
