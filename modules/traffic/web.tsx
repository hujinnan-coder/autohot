// 流量：页面自己报告"我被打开了"（web/tracker.js，每页 <head> 里的一段脚本）。
import { defineWebModule } from "@aihot/web/modules";
import tracker from "./web/tracker.js?raw";

export default defineWebModule({
  name: "traffic",
  root: { bootScript: tracker },
});
