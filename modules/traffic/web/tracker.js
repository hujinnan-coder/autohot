(function () {
  var w = window, d = document, n = navigator, l = location, h = history;
  // 后台页面、读者表达了不追踪的意愿、或这个浏览器关掉了统计：什么都不发。
  if (l.pathname.indexOf("/admin") === 0) return;
  try { if (w.localStorage && w.localStorage.getItem("autohot:traffic-off") === "1") return; } catch (e) {}
  if (n.globalPrivacyControl === true || n.doNotTrack === "1" || w.doNotTrack === "1" || n.webdriver === true) return;

  var ENDPOINT = "/api/site/track", MAX_MS = 14400000, VISIT_MS = 1800000;
  var queue = [], path = "", id = "", words = "", shown = 0, told = 0, since = 0, tab = "", tabAt = 0;

  function uid() {
    return n.randomUUID ? n.randomUUID() : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0;
      return (c === "x" ? r : (r & 3) | 8).toString(16);
    });
  }
  // 一次访问：这个标签页里的一个随机号，放会话存储，关掉标签页即清；闲置半小时后换一个。
  // 浏览器不让用会话存储时（比如拦了所有 Cookie），这个号只留在内存里，关掉页面即清。
  function visit() {
    var v, now = Date.now();
    try {
      v = JSON.parse(w.sessionStorage.getItem("autohot:visit") || "null");
      if (!v || !/^[0-9a-f]{32}$/.test(v.id) || now - v.at > VISIT_MS) v = { id: uid().replace(/-/g, ""), at: now };
      v.at = now;
      w.sessionStorage.setItem("autohot:visit", JSON.stringify(v));
      return v.id;
    } catch (e) {
      if (!tab || now - tabAt > VISIT_MS) tab = uid().replace(/-/g, "");
      tabAt = now;
      return tab;
    }
  }
  function send() {
    if (!queue.length) return;
    var body = JSON.stringify({ v: 1, s: visit(), e: queue });
    queue = [];
    var sent = false;
    // 同源 beacon 的 Referer 会带上当前页的查询串，有查询串时直接走可省略来源头的同一份上报。
    if (!l.search && n.sendBeacon) { try { sent = n.sendBeacon(ENDPOINT, new Blob([body], { type: "application/json" })); } catch (e) {} }
    if (!sent) { try { fetch(ENDPOINT, { method: "POST", keepalive: true, referrerPolicy: "no-referrer", headers: { "content-type": "application/json" }, body: body }); } catch (e) {} }
  }
  function visible() { return d.visibilityState === "visible"; }
  // 这一页看了多久：只在看得到的时候计时；离开或切到后台时报一次，回来看接着累计再报。
  // 只报还没报过的：离开页面时浏览器会先后说"看不见了"和"走了"，那是同一段停留。
  function pause() {
    if (since) { shown += Date.now() - since; since = 0; }
    if (shown > told) { queue.push({ k: "en", id: id, p: path, ms: Math.min(shown, MAX_MS) }); told = shown; send(); }
  }
  function resume() { if (!since && visible()) since = Date.now(); }
  // 按字符截到 60 个：按码元截会把一个表情切成两半，服务器收不了。
  function searched() { var q = l.pathname === "/all" ? new URLSearchParams(l.search).get("q") : ""; return q ? Array.from(q.trim()).slice(0, 60).join("") : ""; }
  // 一次落地只认一个固定标记。查询串和片段都写了来源、参数重复或片段夹带其他字段时不猜。
  function landing(page) {
    if (!l.search && !l.hash) return;
    if (d.referrer) {
      if (!page.r || new URL(page.r).hostname.replace(/^www\.|\.$/g, "") === l.hostname.replace(/^www\.|\.$/g, "")) return;
    }
    var sources = new URLSearchParams(l.search).getAll("utm_source");
    if (!sources.length && /^#via=mcp(?:-(?:glama|mcptry|github|pages))?$/.test(l.hash)) page.via = l.hash.slice(5);
    else if (sources.length === 1 && !/^#via=/.test(l.hash) && /^(?:glama|mcptry|github|pages)$/.test(sources[0])) page.via = sources[0];
  }
  function view(kind) {
    var entry = w.performance && performance.getEntriesByType && performance.getEntriesByType("navigation")[0], q = searched();
    path = l.pathname; id = uid(); words = q; shown = 0; told = 0; resume();
    var page = { k: "pv", p: path, id: id, n: kind === 1 && entry && entry.type === "reload" ? 3 : kind, w: w.innerWidth, l: n.language };
    // 来源只在一份文档的第一页上有，而且只报是哪个网站：来源网页的路径和查询串不离开这个浏览器。
    if (kind !== 2 && d.referrer) { try { var ref = new URL(d.referrer); if (/^https?:$/.test(ref.protocol)) page.r = ref.origin; } catch (e) {} }
    // 未命中往返缓存时浏览器重建文档，可能沿用原来的站外来源。这是一次浏览，但没有新引荐。
    if (page.n === 1 && entry && entry.type === "back_forward") page.restored = true;
    else if (page.n === 1) landing(page);
    // 搜索页另外报一次搜的是什么。
    queue.push(page);
    if (q) queue.push({ k: "q", id: id, q: q });
    send();
  }
  // 站内跳转：路由换了地址（只换查询条件不算翻页）。离开的那一页先报停留。
  function changed() {
    setTimeout(function () {
      var q = searched();
      if (l.pathname === path) {
        // 在已经打开的搜索页上换了词：算一次新的搜索，不算新的浏览；词清空后再搜同一个词也算一次。
        if (q && q !== words) { words = q; queue.push({ k: "q", id: uid(), q: q }); send(); }
        else if (!q) words = "";
        return;
      }
      pause();
      if (l.pathname.indexOf("/admin") !== 0) view(2);
    }, 0);
  }
  var push = h.pushState, replace = h.replaceState;
  h.pushState = function () { var out = push.apply(this, arguments); changed(); return out; };
  h.replaceState = function () { var out = replace.apply(this, arguments); changed(); return out; };
  w.addEventListener("popstate", changed);
  d.addEventListener("visibilitychange", function () { if (visible()) resume(); else pause(); });
  w.addEventListener("pagehide", pause);
  // 从往返缓存回来的是同一页，不另算一次浏览，只接着计时。
  w.addEventListener("pageshow", function (event) { if (event.persisted) { path = l.pathname; words = searched(); resume(); } });
  // 点去别的网站：只报目标的主机和路径，查询串和片段不离开这个浏览器。
  d.addEventListener("click", function (event) {
    var a = event.target && event.target.closest ? event.target.closest("a[href]") : null, u;
    if (!a || !path || a.hasAttribute("download")) return;
    try { u = new URL(a.href, l.href); } catch (e) { return; }
    if ((u.protocol !== "http:" && u.protocol !== "https:") || u.host === l.host) return;
    // Sent at once: following the link may take the page away before a timer could.
    queue.push({ k: "ob", id: id, p: path, u: u.origin + (u.pathname === "/" ? "" : u.pathname.slice(0, 200)) });
    send();
  }, true);
  // 预渲染的页面要等真的显示出来才算打开过。
  if (d.prerendering) d.addEventListener("prerenderingchange", function () { view(1); });
  else view(1);
})();
