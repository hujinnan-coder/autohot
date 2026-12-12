// 流量：后台的「流量」页，看读者从哪里来、读了什么、用什么读。
import { defineModule } from "@aihot/contracts/modules";

export default defineModule({
  name: "traffic",
  pages: [{ path: "traffic", file: "web/admin.tsx", admin: true, nav: "流量" }],
});
