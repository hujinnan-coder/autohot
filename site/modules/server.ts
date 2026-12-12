// The backend of the site's modules, installed by the api and the worker when they start (site/modules/index.ts).
import type { ServerModule } from "@aihot/backend/modules";
import following from "@aihot/following/server";
import labeling from "@aihot/labeling/server";
import weiboMonitor from "@aihot/weibo-monitor/server";
import readerAccounts from "@aihot/reader-accounts/server";
import traffic from "@aihot/traffic/server";
import { defineServerModule } from "@aihot/backend/modules";
import { INDEPENDENT_SELECTED_SOURCES } from "../selection-policy.ts";

/** 当事人与权威媒体的报道保住精选席位：聚合帖压不掉它们，它们后到过线时撤下先上的同新闻博主帖。 */
const selectionPolicy = defineServerModule({
  name: "selection-policy",
  independentSelectedSources: INDEPENDENT_SELECTED_SOURCES,
});

export const SERVER_MODULES: readonly ServerModule[] = [following, labeling, weiboMonitor, readerAccounts, traffic];

/** 与 SERVER_MODULES 分开安装：清单里 145 个生产源 id 一旦进共享列表，并发测试共享进程状态会被污染
 *  （openapi/topics 等用例装真实列表，其它文件的面卡压制断言全部受扰）。仅 api 与 worker 入口安装。 */
export const SELECTION_POLICY_MODULE: readonly ServerModule[] = [selectionPolicy];
