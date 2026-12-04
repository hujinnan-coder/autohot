# 部署

## 用 Docker（推荐）

需要一台装了 Docker（带 Compose）的机器。云服务器建议至少 2 核、4 GB 内存，构建镜像时要用到。

```bash
git clone https://github.com/KKKKhazix/AIHOT.git myhot
cd myhot
node scripts/init-env.ts --llm-key <你的模型 API Key>
```

`init-env.ts` 会生成 `.env`，填好随机密钥和管理员密码，并把密码打印一次。机器上没有 Node 的话，把 `.env.example` 复制成 `.env`，自己填 `ADMIN_PASSWORD`（至少 12 位）、`SESSION_SECRET`、`IMG_PROXY_SIGN_SECRET`、`POSTGRES_PASSWORD`（各用 `openssl rand -hex 32` 生成）和 `LLM_API_KEY`。

启动前检查 `.env` 的 `SITE_URL`：本机试用保留 `http://localhost:3000`；部署到服务器时改成读者实际访问的地址。例如通过服务器 IP 访问时（把示例 IP 换成自己的）：

```dotenv
SITE_URL=http://192.0.2.10:3000
```

RSS、分享链接、站点地图和 Agent Markdown 中的绝对链接都使用这个值，不会随浏览器访问的地址自动改变。使用域名和 HTTPS 时按下方「配域名和 HTTPS」设置。

配置完成后启动：

```bash
docker compose up -d --build
```

启动后打开 `http://服务器地址:3000`，后台在 `/admin`，用管理员密码登录。第一次启动会导入 `industry/sources.json` 里的信源，一两分钟后开始出现内容；第一次导入的一百多条资料大约半小时处理完（每条都要预筛、评分、结构化、写标题摘要，再归组）。

这是框架自带的示范配置（18 个信源）的量。换成你自己行业的清单后，第一次导入的条数是启用的信源数乘上每个信源首次带回的条数（默认最多 30 条，见[旧文不刷屏](sources.md#规则旧文不刷屏)），每条至少预筛一次。`.env.example` 的 `COLLECT_ENABLED` 和 `MODEL_CALLS_ENABLED` 默认开着，照它起站就会按清单一次全部开始采集和评分（`autohot` 分支的清单有一千多个信源）。只想先看界面，启动前把这两项改成 `false`；清单很大时，先在后台“信源”页停用大部分信源，再分批打开。

`docker compose` 会起五个容器：`db`（PostgreSQL 17）、`setup`（每次启动先跑数据库迁移和种子数据，然后退出）、`api`、`worker`（抓取、模型处理、定时任务）、`web`（网页）。`web` 只接收网站地址、API 地址等网页配置，通过 HTTP 读取 API；数据库、模型和管理员密钥，以及数据卷，只交给后端容器。

### 在中国大陆的服务器上

- 构建时 npm 走国内镜像：`docker compose build --build-arg NPM_REGISTRY=https://registry.npmmirror.com`，然后 `docker compose up -d`。
- 拉取 Docker 镜像慢，先给 Docker 配置镜像加速。
- 海外信源抓不到时，在 `.env` 里设置 `EGRESS_PROXY_URL`：抓信源和图片时走这个代理，调用模型接口不走。
- 对外提供网站服务需要先完成 ICP 备案，备案号填在 `site/site.ts` 的 `icp`。

### 配域名和 HTTPS

先把域名解析到服务器，然后在 `.env` 里设置：

```bash
SITE_URL=https://example.com
SITE_DOMAIN=example.com
PORT=127.0.0.1:3000        # 3000 端口只给本机的 Caddy 用，不直接对外
TRUST_PROXY=true           # 访客地址从 Caddy 转来的请求头里读
```

Compose 的 `TRUST_PROXY` 默认值是 `true`。`.env` 里显式写的 `TRUST_PROXY=false` 会覆盖它，已经通过 Caddy 或 Nginx 部署的站点需要手动把自己的 `.env` 改为 `TRUST_PROXY=true`，否则所有访客共用一个登录限流键。启用后，Web 的 3000 端口只允许 Caddy 或 Nginx 访问。直连 Web 时在 `.env` 中设为 `TRUST_PROXY=false`。三种部署形态各用哪一组，见下方 [Web 端口谁能连](#web-端口谁能连)。

再用带 HTTPS 的方式启动，Caddy 会自动申请和续期证书：

```bash
docker compose --profile https up -d --build
```

已经有 Nginx 的话，不用 Caddy，把站点反向代理到 `http://127.0.0.1:3000`，带上 `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` 和 `proxy_set_header X-Forwarded-Proto $scheme;`（后台登录按它判断访问是不是 HTTPS，少了它登录 cookie 会丢掉 Secure），并在 `.env` 里设 `TRUST_PROXY=true`。`SITE_URL` 一定要写成读者实际访问的地址：生成的链接、RSS、分享图和 MCP 都用它。

MCP 默认接受 `SITE_URL` 的主机以及 `localhost`、`127.0.0.1`、`[::1]`。额外主机用 `MCP_ALLOWED_HOSTS` 配置，以逗号分隔，例如 `extra.example:8443,[2001:db8::1]`。主机名不区分大小写，IPv6 必须加方括号；可带 0–65535 的十进制端口，匹配时忽略端口。包含路径、用户信息或非法端口的配置不会生效。`127.1` 等别名需要明确列入；此配置只影响 Host 校验，不扩大浏览器 Origin 许可。

站点还有别的访问域名时（比如主地址带 `www`，读者却输入了裸域名），把它写进 `site/site.ts` 的 `DEPLOYMENT.hostRedirects`（小写的主机名，不带端口）：用这个域名打开的任何地址，网页在处理之前都 301 到 `SITE_URL`，路径和查询串原样带过去，不进缓存。`SITE_URL` 自己的主机不受影响。

前面有 Nginx、CDN 这类缓存时，要遵循应用返回的缓存期限（`Cache-Control`）：公开网页、导航数据、API、RSS、条目 Markdown、报告分享图、站点地图，以及接入说明 `/api/v1/agent` 和 `/openapi-v1.json`（五分钟到期后也要重新验证），都不要另加更长的缓存期，不要在到期后离线返回旧内容，也不要在转发旧响应时重新起算它的寿命；不要让代理和 CDN 叠加缓存动态内容。框架不代管自建站的 CDN，也不替它清缓存。

生产环境的 worker 每 10 分钟经站点公网地址各取一次首页和首页时间线接口，两者 200 响应的 `Age` 响应头显示其中任何一个超过 10 分钟没换，就发「读者看到的是旧的站点」告警。站点前面没有 CDN 时没有这个响应头，不会告警。

### Web 端口谁能连

`TRUST_PROXY` 决定网页从哪里读访客地址：`false` 用连接另一端的地址，`true` 用反向代理带来的 `X-Forwarded-For` 的最后一项。选哪一种，看谁能连到网页发布的端口（Compose 里 `PORT` 发布的那个，默认所有网卡的 3000）：

| 谁连网页的端口 | `PORT` | `TRUST_PROXY` | 访客地址 |
|---|---|---|---|
| 读者直连：本机试用，或按服务器 IP 访问 | 不设 | `false` | 连接另一端，可靠 |
| 本机的 Caddy（`--profile https`）或 Nginx | `127.0.0.1:3000` | `true` | 代理带来的地址 |
| CDN 或负载均衡直接回源到网页端口 | 按回源端口，如 `80` | 先读下面两步 | 先读下面两步 |

第三种分两步走。回源直连网页端口而 `TRUST_PROXY=false` 时，所有读者都按 CDN 的回源节点计那些按访客算的限制（后台登录的失败次数、反馈提交）：额度是经过同一个节点的读者共用的，有人输错几次密码，别人也要一起等。要让限流按读者各算各的，需要 `TRUST_PROXY=true`，**但必须先让这个端口只接受 CDN 的请求**。没限制就打开，任何人直连这个端口、带上伪造的 `X-Forwarded-For`，就能绕过按访客的限制，审计记录里的访客地址也不可信。顺序反了，比不动更糟。

限制来源有两种做法，选一种：

- **安全组限来源**：在云平台的安全组或访问控制里，把这个端口的来源限制到 CDN 的回源网段。网段以 CDN 厂商的清单为准，拿不到权威清单就不要猜：猜错等于整站回源被拒。
- **回源密钥**：不需要回源网段，网页自己认 CDN 的请求。CDN 的“回源 HTTP 请求头”和网页各配一半，按这个顺序。动手之前先确认网页容器里 `TRUST_PROXY` 实际是 `false`（`docker exec <网页容器> printenv TRUST_PROXY`）：Compose 的默认值是 `true`，`.env` 里没写就是它，Shell 里的同名变量还会盖掉 `.env`。以后每次重建网页容器，都再看一次实际值。
  1. 先配 CDN，加两条规则，操作都选“设置”（请求里已有同名头时覆盖）：`X-Origin-Pull` 设为密钥（常量，自己生成的长随机值，如 `openssl rand -hex 32`）；`X-Forwarded-For` 设为变量 `client_ip`。第二条不能省：CDN 默认把自己的节点地址追加在读者地址后面，网页取的是最后一项。同一个 CDN 上还有站点的别名（如裸域名）的，每个域名都配；别名直接解析到这台机器、不经 CDN 的不用配，它的跳转不需要密钥（见第 3 步）。各家 CDN 的规则名和变量名可能不同，以它的文档为准。这时网页还不认这个头，配错了也没有影响。
  2. 在服务器上看一次回源请求的头，确认每个域名的回源都带着这两个头，且 `X-Forwarded-For` 里只有读者自己的地址：经 CDN 发一个自带 `X-Forwarded-For` 和 `X-Origin-Pull` 的请求，到源站时两个值都已被 CDN 换掉。只输出“在不在、对不对”：边抓边比对（如 `tcpdump -ni eth0 -A -l -s 0 port 80` 接一个只数请求头的过滤），不要把抓包存成文件，也不要把密钥的值打进终端——回源请求里还有读者的 Cookie 和登录内容。手动请求要带密钥时从容器环境里取（`-H "X-Origin-Pull: $ORIGIN_PULL_SECRET"`），不要把值写进命令。
  3. 再配网页：`.env` 写 `ORIGIN_PULL_SECRET=` 加同一个密钥，重建网页容器。从这时起，网页对不带这个头的请求一律 403，页面、静态文件、跳转和 API 都一样。只有一种例外：别名域名（`site/site.ts` 的 `DEPLOYMENT.hostRedirects`）转向站点自己地址的那个 301 照常回应，因为别名可能直接解析到这台机器、不经过 CDN，而这个跳转不读访客地址。容器的健康检查会自己带上；在网页容器里对回环地址运行 `node scripts/smoke.ts --base http://127.0.0.1:3000` 也会带上（脚本只把密钥发给本机地址）；手动请求要自己加 `-H "X-Origin-Pull: <密钥>"`。重建后先核对下面第 1 条：直连是 403，正式域名和别名经 CDN 都正常。
  4. 最后才把 `TRUST_PROXY` 改成 `true`，再重建一次网页容器，并把第 1 条重新核对一遍。容器里的值以重建后的为准：Shell 里同名的空变量会盖掉 `.env` 里的值，密钥为空等于没有检查。

回滚分两步，顺序不能反：先把 `TRUST_PROXY` 改回 `false` 并重建网页容器，密钥留着没有害处；要撤掉密钥，再删掉 `ORIGIN_PULL_SECRET` 并重建。只删密钥而留着 `true`，就回到了没有限制却相信 `X-Forwarded-For` 的状态。回退到不认这个密钥的旧版本之前，同样先把 `TRUST_PROXY` 改回 `false`。

这套做法管的是谁能连到网页端口，不管回源链路本身：回源走 HTTP 时，密钥和读者的访问内容一样是明文的，能旁路这条链路的人拿到密钥就能直连源站，网页对 CDN 转来的访客地址的信任也跟着失效。回源能走 HTTPS 就走 HTTPS。

上线后核对三件事：

1. 网页实际发布的地址和端口：`docker ps --format '{{.Names}} {{.Ports}}'`。`TRUST_PROXY=true` 时，这个端口应当只有反代或回源网段连得到；设了 `ORIGIN_PULL_SECRET` 的，从服务器外面直连它（带上网站的 Host 头）应当得到 403，经正式入口访问正常。
2. 云平台的入站规则：这个端口只对你预期的来源开放，以实际规则为准，不要默认平台给的安全组够用。
3. 经正式入口访问一次后，后台“审计记录”里登录记录的访客地址是读者各自的地址，不是反代或回源节点的地址。

### 更新

使用读者账号模块的站点更新后，每日维护会永久删除提交已满 90 天的待审申请和决定已满 90 天的已审批申请。读者下一次上报浏览事件时会删除超出每人 20000 条上限的最早记录。详见[读者账号的数据留存](readers.md#数据留存)。

启用读者邮件的站点在执行 `0207`–`0209` 迁移后，已有 `active` 账号也适用不活跃清理。默认未登录或浏览满 30×24 小时后的首个北京时间 11:00 发第一次提醒，3 天后的 09:00 发第二次提醒。两封邮件均成功发送、距第二封至少 60 分钟且期间无活动的账号及相关个人数据，最早在到期日 11:00 永久删除。每周一 11:00 可通过飞书和选填的 `READER_ADMIN_EMAIL` 接收待删除汇总。上线前由站长确认隐私说明。详见[读者账号的数据留存](readers.md#数据留存)。

曾运行过单次提醒版本的站点，只有首次提醒时间的旧记录会在符合不活跃条件时重新进入两次邮件提醒流程。

**2026 年 12 月 4 日的页面整改**没有迁移，没有新的环境变量。`/daily`、`/weekly`、`/monthly` 不再自己渲染最新一期：有报告时 301 到这一期自己的地址（如 `/daily/2026-12-04`），这个跳转带 `no-store`，换期后下一次请求就指向新一期；没有报告时仍是空态页。站点地图和推送清单不再列这三个入口，只列每一期自己的地址；收藏了 `/daily` 的读者照常能打开，多一次跳转。首页与“全部动态”在手机宽度也有一个主标题（只给读屏和搜索引擎用，不占位置）。后台在没有侧栏的宽度（本站 700px 以下）的顶栏右端有账号菜单，可以退出登录。

**2026 年 12 月 4 日的回源密钥**没有迁移，新增一个可选的环境变量 `ORIGIN_PULL_SECRET`，不设时行为与之前完全相同。CDN 直接回源到网页端口的站点可以按 [Web 端口谁能连](#web-端口谁能连) 设置它，让网页只回应 CDN 的请求，然后才打开 `TRUST_PROXY=true`，登录失败次数这类按访客算的限制就按读者各算各的。设了密钥的站点要回退到这一版之前的，先把 `TRUST_PROXY` 改回 `false`：旧版本不认这个密钥，留着 `true` 就是没有限制却相信 `X-Forwarded-For`。

**2026 年 10 月 31 日的引擎同步**有三个数据库迁移（`0090`–`0092`），照下面的命令更新时 setup 会跑它们：信源多一列可选的类别 `selection_class`，反馈多了 `kind`（类型）和 `idea`（归入的建议）两列，都可以为空，旧数据不用改。没有必填的新环境变量。要注意的变化：

- **`industry/selection.ts` 多了 `classes` 和 `browseFloor`**，见 [精选与校准](selection.md#门槛industryselectionts)；自己改过这个文件的，合并时补上这两项，不补通不过类型检查。
  - `classes`：信源类别和它的门槛下限。后台“信源”页可以给官方信源选一个类别，门槛抬到不低于类别的数，只抬不降；不选类别的信源和原来一样。
  - `browseFloor`（默认 40）：浏览“全部动态”（网页列表，`/api/v1/items` 和 `/api/v1/agent/latest` 的 `mode=all`，MCP 最新列表的 `all`，“全部动态”RSS）只出平均分不低于它的资料，没评上分的照常出；带搜索词时仍搜全部。想和原来一样全部列出，设成 `0`。
- **告警**：
  - 新增“大量信源抓取失败”：开着采集时，最近一次抓取失败的信源不少于 50 个、且占最近抓取过的信源 15% 以上，按“读者受影响”一级告警，多半是服务器连外网的线路或代理断了。
  - 选填的 `WEBHOOK_HUB_URL`、`WEBHOOK_HUB_KEY`（协议见 `.env.example`）：配好后（还要 `FEISHU_INTERNAL_ENABLED=true`），“读者受影响”和“今天要处理”两级的告警先交给你自己的自动处理服务，交出去 1 小时（读者受影响）或 3 小时（今天要处理）后还没恢复，或者同一个问题一天里第三次交出去，才发给你；只有你能处理的（比如模型服务拒绝调用、要核对账号或额度）照常立刻发。09:00 的系统日报被它收下就不再发给你。发给你本人的消息也先交给它的 `/tell`，没收下再走飞书。超过 30 分钟送不出去，会告警“自动处理暂时接不到任务”，这期间告警直接发给你。不配置就和原来一样。以前代码里读过、没写进文档的 `AGENT_WEBHOOK_URL`、`AGENT_WEBHOOK_KEY` 不再读取，请求格式也换了，用过的照 `.env.example` 改。
  - 告警群机器人（`FEISHU_ALERT_WEBHOOK_URL`）一次只发一条，等上一条有答复或失败后再隔 600 毫秒发下一条，不会超过飞书自定义机器人的频率限制。
- **模型服务拒绝调用后的暂停**：拒绝之前已经发出的请求后来成功了，不再解除暂停（它可能用掉了最后的额度），只有拒绝之后发出的请求成功才解除。拒绝时也不再顺手删掉其他模型一天前已经过期的暂停记录：两个模型同时被拒会互相等对方的行锁，死锁后丢掉那次拒绝；过期的暂停本就不再生效，留在 `settings` 里，等那个模型下一次调用成功时删掉。
- **图片**：网页上的图片先给 AVIF（`<picture>`，不支持的浏览器照旧用原来的格式）。AVIF 版本由 worker 在后台按需生成，比原来的格式小一成以上才保留，生成好之前先返回原来的格式；图片缓存会多占一些空间。源站拒绝或已删除（401、403、404、410）的图片，失败结果缓存 6 小时，不再每分钟回源。
- **备份**：每个文件只上传一次，放在一个前缀下（见下方 [备份](#备份)）；原来每天都传一份到 `daily/`、周日和每月 1 日再各多传一份。按前缀设过过期规则的，核对一下。没有附件时只传 `.dump`，不再生成空的文件包。
- **反馈后台**：反馈可以标类型（BUG、建议、提问、其他）；建议可以归入一个建议名，同一个需求用同一个名字，“建议池”按提出人数排序。

新增选填的 `PRIVATE_FEED_HOSTS`：信源订阅或列表地址用自建在内网的服务（比如 RSSHub）时，把它的主机名写进去，不必再打开整站的 `ALLOW_PRIVATE_NETWORK_FETCH`，用法见 [信源](sources.md)。不设置时行为不变；无需数据库迁移。

周报、月报的周期内，应有日报齐全且原始正文条目全部为空时，自动跳过该期，避免每半小时重复报错；归档里不会新增空周报或月报。首个周期从全站最早日报开始检查；没有可汇总条目时，若缺失日报、原有条目后来无法公开或正在人工更正，仍保留原有错误。无需数据库迁移或配置修改，升级后下次定时检查生效。

正文原生视频修复会为已有可用视频补播放控件，并去掉空播放器，不写回文章、不调用模型。旧版清洗时已经丢弃的媒体地址无法从存档恢复；升级不批量重新抽取，已有成功正文会跳过抽取，内容哈希相同时重新抽取也可能保留原 HTML。后续新正文按[信源说明](sources.md)保留原生视频，文件继续由浏览器直连原站，签名地址可能过期。

正文插图里的内嵌 SVG 图改为保留原站写的文字说明（见[信源说明](sources.md)），只作用于之后抽取的正文；已存的正文不变，升级不批量重新抽取。

升级后的每日保留任务会永久清除超过 30 天的事件小时热度快照，包括升级前积存的快照。事件页仍展示最近 7 天的趋势。

先按下方 [备份](#备份) 一节备份。构建完成后停止旧服务，再运行迁移和新版服务：

```bash
git pull
docker compose build
docker compose stop api worker web
docker compose run --rm setup && docker compose up -d
```

迁移成功后再启动服务；迁移失败时先查看错误，不要继续启动。使用 HTTPS 配置的站点继续保留 `--profile https`。旧的 API 和 worker 要在迁移前停下：迁移可能删表删列，旧代码还在跑会出错；正常关闭 worker 会等进行中的付费调用收尾（最长三分多钟）。非 Docker 部署也按“备份、构建、停止 API/worker/web、迁移（`scripts/migrate.ts`）、种子数据（`scripts/seed.ts`）、启动”的顺序更新。

新迁移遇到长期占锁会报出文件名和等待超时，先处理占锁事务，再重跑 setup，不要跳过迁移或改写迁移账本。并发索引创建中断可能留下无效索引：核实报错中的对象后，用 `DROP INDEX CONCURRENTLY <索引名>` 清理该失败索引再重跑；有效但定义不同的同名索引须先核对差异。这些保护不改变上述 Docker 更新顺序，跨旧版本升级仍可能执行历史上的破坏性迁移。

下面按时间从新到旧列出每次更新要注意的事。

#### 站点旧副本的巡检（2026 年 12 月 4 日）

没有数据库迁移，没有新的环境变量。更新后要注意的变化：

- **生产环境的巡检多了一项检查。** worker 每 10 分钟经 `SITE_URL` 取一次首页和首页时间线接口（两个不带登录信息的请求），其中任何一个 200 响应的 `Age` 响应头超过 10 分钟，就发「读者看到的是旧的站点」告警。前面没有 CDN 时没有这个响应头，不会告警。worker 容器要能访问站点自己的公网地址。

#### 帖子详情页的标题与原文语言、更新日志窄屏筛选（2026 年 12 月 4 日）

没有数据库迁移，没有新的环境变量。更新后要注意的变化：

- **纯 X 帖的详情页有了标题。** 读屏和搜索引擎能读到帖子标题，页面上看不出变化。显示原文时，正文和原标题标了原文的语言（详情接口多了 `originalLanguage`，原文不是中文时才有），读屏按那种语言读。
- **更新日志在窄屏（手机、竖屏平板）能按类型筛、能按月跳。** 桌面侧栏里的两项，窄屏并成一行放在列表上方。
- **`/Daily`、`/Weekly` 这类大小写变体认作对应的刊物**：以前一律当成日报，现在照常 301 到当期自己的地址。
- 页面上的开关按钮（如事件页的“全部报道／精选报道”）对读屏的说法从“标签页”改为“按下的一组按钮”，和它实际做的事一致；外观不变。

#### 事件页时间线分页、迁移的推送时检查与构建排除规则（2026 年 12 月 4 日）

没有数据库迁移，没有新的环境变量。

- **事件页的报道时间线能翻到最早一篇**：排序、筛选和分页改为对事件的全部报道做，每页 100 篇，超过一页时列表下方出现「上一页」「下一页」。排序、筛选和页码放在地址里（`?order=asc&filter=selected&page=2`），可以直接分享，返回事件页时视图由地址决定；默认地址的返回与之前完全相同，不超过 100 篇报道的事件页面没有任何变化。「精选报道」标签上的计数是全部报道里的精选篇数，不再只数已加载的那一页。接口 `/api/site/stories/:id` 接受同样三个参数，排序或筛选写乱返回 400。
- **迁移的改动一推送就检查**：新增工作流 `.github/workflows/migrations.yml`，只在推送或 PR 改到迁移目录和检查脚本时运行，只跑迁移检查这一步（不装依赖，约半分钟），拿这次推送自己的基线比。新建不到两天就上线、之后又被改写的迁移，改写那次一推就能查出来，不用等夜里；两次改动并在同一次推送里、或者推送前就从本机部署了的，仍然只有夜里的两天回看兜底。夜间检查本身也看得更远了：没有推送基线的定时运行从两天前的提交比起，不再只比上一个提交。完整的检查照旧只在夜里跑。
- **本机构建不再带进本地文件**：`.dockerignore` 排除了 `.codex-worker/`、`.workbuddy/`、`.zcode/`、`.DS_Store`、`._*` 和 `packages/backend/node_modules`。在开发机的工作目录里构建镜像时这些不再进入镜像；在服务器上用 `git archive` 解包构建的站点本来就没有这些文件，行为不变。
- README 与 `.env.example` 补了一句说明：本分支的行业包有一千多个信源，两个安全阀默认开着，另起一套实例会立刻全量采集与评分。

#### 月度金额硬上限与精选日检脚本（2026 年 12 月 4 日）

三个数据库迁移（`0210`–`0212`），照上面的命令更新时 setup 会跑它们；没有必填的新环境变量。

- `0210`：付费回执的每次尝试多两列可空的人民币金额。`reserved_cny` 是发送前预留的费用上界，`settled_cny` 是回执后结算的费用。升级前的记录两列都是空；开启硬上限时，当月已花的那部分另行计入（见下面“保存时”一条）。
- `0211`：给这两列建一个部分索引（`WHERE reserved_cny IS NOT NULL`），并发创建，不锁表。
- `0212`：单价表 `service_prices` 加回可空的 `per_request`（按次计费的服务一次调用最多花多少）。这一列 `0051` 以“没人用”删过，现在硬上限靠它预留；已有站点升级后这一列是空的。

升级后行为不变：硬上限默认关着，付费调用和原来一样只受按次数的限流约束。要打开，按这个顺序：

1. 后台“成本”页的单价表，把在用的服务和模型的单价录齐（表下面能新增行）；按次计费的（Jina、SocialData、大家拉）录“单次上界”，要大于 0。
2. 有美元计价的调用时，在“月度硬上限”里填美元汇率。
3. 填月度硬上限的金额并保存。卡片下面会列出“近 24 小时调过、开着后会被拒发”的服务，补齐之前这些调用一次都不发。

开着之后：

- **保存时把这个月之前的花费一并计入。** 月中开启（或关了再开）时，本月已经返回、没有预留的调用按成本页的口径折成人民币，算作已花；其中没有单价、算不出金额的调用不计入，成本页会标出次数，补上单价后重新保存会按新价重算。本月有美元花费而没填汇率时保存会被拒绝，先填汇率。开启时还没返回的请求，以及结果未知的旧请求，按保存请求时记下的上界开始占用额度；有一笔算不出上界的（缺单价或汇率）时保存会被拒绝，补上后再保存。再保存一次会按当时的单价重算期初。
- **发送前预留，回执后结算。** 按量计费的模型按“输入的字节数加输出上限”算上界，按次的服务按“单次上界”；回执回来后，按量的按用量和单价结算（录了缓存价就按缓存价），不超过预留；回执里没有完整的用量或费用、或者发送后所需单价被撤掉的，按预留额结算。按次的服务按调用方记录的费用结算，可能高于“单次上界”（它是估计值）。关掉硬上限之后才返回的请求照样按回答结算。没开硬上限时发出的请求，在开着之后才返回的，也会按它的上界记账。
- **上界成立的前提。** 文本的 token 数不超过它的字节数；内嵌的图片按字节数算，每张另加 256 token；输出不超过请求里写的上限。算不出上界的请求不发：没有单价、没有单次上界、美元计价但没填汇率，或者模型请求的 `LLM_EXTRA_JSON` 里带了 `max_tokens`、`n`、`tools`、`messages` 这类会改变费用的字段，或提示里放了要供应商自己去取的外链图片。
- **结果不是“供应商拒收”的，预留不退。** 供应商回了 4xx（408 除外）、或者连接根本没建立的，不花钱，预留退回；5xx、408、被供应商过滤截断的回答和结果未知，可能已经花钱，预留一直占着。在途的请求和结果未知的尝试因此都占着额度。结果未知的调用在供应商后台确认没有扣费后，到后台“运行”页核对放行，选“未计费”，它的预留退回；选“已计费”“计费未知”和自动放行的不退。5xx、408 和过滤截断留下的占用没有这个入口，到月底才放。
- **不花钱的调用不受硬上限影响**，即使本月已经超线也照发：本机地址上的向量服务（本机地址如果只是转发到付费服务，硬上限管不到它）、没填 `JINA_API_KEY` 的 Jina 免费档。
- **超过就拒发。** 本月已结算加预留、再加这次的上界超过上限时，这次调用不发送，记一次拒发，一小时后重试（在途的结算后可能退回一部分，也可以调高上限）。告警通道每天最多发一次，而且只在上一回提醒之后又有拒发时才发。算不出上界的同样拒发：没有单价、没有单次上界、美元计价但没填汇率。
- **按北京时间的自然月算**，月初额度自动恢复。所有供应商共用这一个额度。
- 空闲时段的折半不算，所以硬上限会比成本页的“本月已花”先到线。想给折半留余量，把上限设高一点。
- “单次上界”是估计值：调用方记录的费用高过上界时按实际结算，当月合计可能略超上限，这时把上界改高。

硬上限管不到的钱：服务器、对象存储和备份流量；不走回执的支出（启用读者邮件后，SMTP 发信的费用）；各平台按套餐或赠金结算的部分（按单价算会高估，比如 MiMo 的 Token Plan）。这些仍要看成本页的余额跑道和平台账单。

**精选日检**改成了脚本：`docker compose exec worker node scripts/selection-health.ts`，加 `--json` 输出机器可读的结果，加 `--now=<ISO 时间>` 复现某个时刻。原来的 `scripts/selection-health.sql` 删除。昨天和今天按北京时间算，四个卡数指标和首页用同一套读取逻辑，定义见需求文档 `docs/autohot-requirements.md` 第 18 节。

**别名域名跳转改读站点配置**：`site/site.ts` 的 `DEPLOYMENT.hostRedirects` 列出要跳到 `SITE_URL` 的域名（本站是裸域名 `autohot.tech`），判断在 `packages/contracts/src/http-policy.ts` 的 `resolveHostRedirect`。当天早些时候收进 git 的 `apps/web/server.ts` 里写死域名的写法（`93917ad`）被它替换，线上行为不变；`SITE_URL` 自己的主机不会被跳转。

#### 全站升级改造（2026 年 12 月 3 日）

没有迁移，没有必填的新环境变量（`.env.example` 补了 `JINA_BASE_URL`、`DAJIALA_BASE_URL`、`SOCIALDATA_BASE_URL` 和本机直跑用的四个监听地址，都是选填）。依赖升到了当前版本，`nodemailer` 跨了大版本，测试里加了一条真实加载邮件库的冒烟；不用 Docker 的部署先 `npm ci`。升级后要注意的变化：

- **worker 同一时间只有一个**：启动时先取数据库里的单实例锁，上一个 worker 没退出时最多等 540 秒（约等于 compose 给它的 515 秒停止宽限期），再等不到就报错退出，由 Docker 重启。按下面的顺序更新（先 `stop` 再 `up`）碰不到；直接 `up -d --build` 时，新 worker 会等旧的把付费调用和备份收尾，日志里 `another worker is running, waiting for it to exit` 就是在等。锁由一条专用连接持有，不占连接池；`DATABASE_POOL_MAX` 仍要至少设 2（默认 10，不用改），设成 1 时 worker 启动会直接报错。锁的会话一断就发现失锁，另外每 5 秒核对一次，10 秒没有答复也按失锁处理。worker 记录 `worker lost its instance lock` 并拒接新任务，包括已经取到但还没开始的任务。失锁触发停机时，pg-boss 给在途任务 15 秒收尾，超时按失败处理。有重试的队列在 worker 重启后按原策略重试，`fetchSource`、`fetchXShard`、`notify.selected` 这三条队列的本次任务不会重试。数据库不应答等情况让队列关停超过 45 秒时，worker 会记录 `queue drain cut off`，结束持锁会话并以 75 直接退出，由 Docker 重启。来不及记为失败的任务走队列现有的过期恢复流程。正常停止仍给在途任务最多 470 秒收尾，成功时退出码为 0。正常排空途中失锁时立即拒接新任务，按 15 秒收尾加 30 秒清理的窗口缩短硬截止。已启动的 pg-boss 排空由硬截止兜底，退出码沿用首因。被截断的在途付费请求按现有回执的「不确定 → 自动释放」流程处理。
- **web 容器的健康检查**改打经它转发的 `/api/health`：进程和它背后的 API 都好才算健康，不再因为首页渲染慢被判不健康。db、setup、caddy 的日志也加了轮转（每个 10 MB × 3）。
- **微博短帖补到真链接后**，精选同步流（`/api/v1/selected/*`）和 MCP 拿到的原文链接跟着更新，原来停在博主主页。升级前补过链的存量条目要回填一次：`docker compose run --rm --no-deps setup node scripts/backfill-ledger-links.ts` 先看数量和样例（默认只报告），确认后加 `--apply`，条目多时用 `--limit=N` 分批。每条回填都会向同步流追加一次 upsert。
- **后台「运行」页**的问题清单多一类：收到答复超过 30 分钟还停在「已收到」的回执（重试耗尽后卡在这一档，原来看不到）。把相关报道重新排队即可，重试会复用已收到的答复，不再调用模型。
- **关于页**的条目数和 24 小时采集数不再计入未到展示时间的定时内容，「最新精选」只列有席位的报道（与首页一致）；精选总数不变。每周一 09:00 的信源健康周报（`reports.source-health`）里「其中精选 N 条」同样只计公开且已到展示时间的报道。
- **类型检查**覆盖到了 `scripts/`、`industry/`、`site/`（`npm run typecheck` 多跑三个目录），脚本里原有的 5 处类型错误已修；架构守卫把公开路由对 `site/` 的放行收成逐文件，并禁止在 `publication/scope.ts` 之外手写撤稿条件（`visibility = 'public'` 的 11 处是已知欠账，守卫暂不覆盖）。
- **采集与解析**：JSON 列表的 `itemsPath` 取不到数组时，报错指出停在哪一层、那一层有哪些键，响应体里有 `message`/`msg`/`error` 时附上原话；日文「時/分」「午前/午後」的时刻和以「· 」开头的相对时间（如「· 37分钟前」）能读了，日本站点把 `publishedAtUtcOffset` 设成 `+09:00`；夹少量汉字的长篇英文不再被当成中文而漏掉翻译；中文页尾的版权行、「分享：」和相关阅读标题、英文的 Related 推荐卡在正文抽取时去掉（实测 89 个详情页的抽取结果没有变化）。
- **后台改稿**：人工覆写显示标签时保留分析出的 `entity:` 实体标签，编辑自己写了实体标签则照编辑的来；周报月报改栏时，目标栏已有的导读保留，只清空离开那一栏的；事件合并后旧地址一跳到幸存事件，归组决策同步过去。
- **接口与图片**：`/api/ingest/items` 的限流键改读 web 转来的访客地址，限流窗口表超过 5000 条会清理；`/api/img-proxy` 的查询串不合法时返回 400；送给视觉模型的缩略图任一边不超过 10 像素时补白边，不再整张丢掉。

没合进来的：订阅正文的 WordPress 尾注清理（上游 504da0f..b61982f）。实测 8 个源 171 条里 169 条的正文会变，部署后会触发约 170 条重评分与重归组，要先写好存量文本与哈希的归一化脚本再上。原因和两条以后的安全路径见 `docs/plans/upgrade-2026-12.md`。

#### 原文发布时间用于时间线（2026 年 11 月 21 日）

升级后新条目按原文发布时间分天和排序，阅读组按代表自己的原文时间落位。已有站点先停 API 和 worker，再运行一次 `node --env-file=.env scripts/rebuild-timeline.ts`；Docker 部署运行 `docker compose stop api worker` 后执行 `docker compose run --rm --no-deps setup node scripts/rebuild-timeline.ts`。脚本在同一事务中重算旧条目的时间线，并将每条精选的 `sort_at` 重置为自身 `timeline_at`，沿用已保存的评分、回灌标记和公开时间。脚本完成后再启动服务，并确保只运行一个 worker。

#### 后台只用管理员密码登录（2026 年 11 月 15 日）

后台不再提供飞书登录，只剩管理员密码。升级时 `setup` 自动执行两条迁移，删掉数据库里存的飞书身份（`admin_users.feishu_union_id`、`admin_sessions.auth_claims`），不用手动处理。用过飞书登录的，升级前先在 `.env` 设好 `ADMIN_PASSWORD`（至少 12 位），否则有后台页面的站点在生产环境拒绝启动；升级后用密码登录，原来的飞书登录会话自动失效。`FEISHU_LOGIN_APP_ID`、`FEISHU_LOGIN_APP_SECRET`、`ADMIN_FEISHU_UNION_IDS`、`ADMIN_EMAILS` 不再读取，可以从 `.env` 删掉，飞书开放平台上专为登录建的应用也可以停用。飞书的告警、反馈转发和内容推送不受影响。`site/site.ts` 的 `ADMIN` 为 `null`（不挂后台页面）的站点不再提供后台登录，也不再要求设管理员密码。

#### 百度主动推送（2026 年 11 月 8 日）

没有迁移。新增两个可选的环境变量 `BAIDU_PUSH_ENABLED` 和 `BAIDU_PUSH_TOKEN`：站点在百度搜索资源平台验证后，把「普通收录 · API提交」推送地址末尾的 token 填进 `BAIDU_PUSH_TOKEN`，开关设成 `true`，worker 每小时把新出现的页面推给百度。第一次只记下已有页面、不推送（它们靠站点地图），之后每个地址只推一次，不超过百度当天给的配额；连续失败一天会出现在每天的跟进清单里。不用就不填，什么都不会发出去。

#### 站长平台的网站验证（2026 年 11 月 8 日）

没有迁移，没有新的环境变量。`site/site.ts` 新增 `SITE.siteVerification`：百度、必应、360、搜狗、神马、头条等站长平台给的 HTML 标签验证码按“meta 名 → 验证码”填进去，就会出现在首页的 head 里；验证通过后也要留着。自己维护 `site/site.ts` 的站，合并时加上这一行，用不到就写 `siteVerification: {}`；不加的话构建会报找不到 `siteVerification`。

#### 页脚的“由 AIHOT 驱动”（2026 年 11 月 8 日）

没有迁移，没有新的环境变量。`site/site.ts` 新增 `SITE.poweredBy`：填了就在侧栏底部和“我的”页底部显示“由 X 驱动”并链到它的网址，模板默认链回 AIHOT。自己维护 `site/site.ts` 的站，合并时把这一行加上；不想显示就写 `poweredBy: null`。不加这一行构建会报找不到 `poweredBy`。

#### 搜索结果里的标题（2026 年 11 月 8 日）

没有迁移，没有新的环境变量。`site/site.ts` 新增必填的 `SEO_TITLES`：热点榜、全部动态、Agent 接入页、关于页、日报周报月报的最新一期和主题页在搜索结果里的标题，读者会搜的词在前，页面自动在最后接上“ · 站名”；首页仍用 `SITE.homeTitle`。自己维护 `site/site.ts` 的站，合并时把模板里的这一段复制过去，再换成你行业的说法；不加的话构建会报找不到 `SEO_TITLES`。

#### 钉钉内容推送（2026 年 11 月 6 日）

新增一个可选的推送渠道：精选卡片可以推到钉钉群（自定义机器人，markdown 消息，支持加签）。没有迁移必做事项，`setup` 启动时自动执行；已有的飞书推送部署升级后行为不变。要用的话在 `.env` 里设 `DINGTALK_CONTENT_PUSH_ENABLED=true` 和 `DINGTALK_PUSH_WEBHOOK_URL`（机器人开了加签再设 `DINGTALK_PUSH_SECRET`），然后到后台“设置 → 通知目的地”启用“钉钉内容群”，与飞书内容推送互相独立、可同时开。详见 `.env.example` 里的说明。

日报缺期告警按北京时间的具体日期跟踪，跨午夜不会自动恢复；只有对应日报存在才发恢复通知。新缺期检查最近 7 个日历日（含今天），不早于最早的日报或 reports.compose 运行记录；没有历史记录时只检查今天。已告警的日期在这 7 天里一直跟踪，关闭采集/模型或 worker 启动宽限期也不会把缺期当成恢复；超出 7 天仍没有日报的，发一条“没能补出、停止提醒”后不再提醒。旧的 report.daily 状态自动按首次告警时间迁移，保留提醒间隔。出刊后两小时告警、每小时提醒及飞书开关保持不变；无需数据库迁移。自定义 responder 若按旧 `report.daily` 精确匹配，需改为识别 `report.daily:YYYY-MM-DD` 日期键。

#### 读者文字的改用词（2026 年 10 月 9 日）

没有迁移，没有必填的新环境变量。行业包多了 `industry/wording.ts`（读者文字里不用的词，模板里是空的）和提示词 `mend-wording.md`；合并时这两个文件随更新带进来，自己的行业包没有冲突。词表空着就不查、不多调用模型；写了词以后，用了这些词的标题、摘要、推荐理由会多一次模型调用（模型步骤“改用词”，可用选填的 `WORDING_MODEL` 单独选模型）。说明见 [把它改成你的行业](customize.md)。

#### 导航里可以不放某些入口

没有迁移，没有新环境变量。`site/site.ts` 多了 `NAV.hidden`（目前只支持热点榜 `"/hot"` 和主题 `"/topics"`，见 [把它改成你的行业](customize.md)）；框架从 `@aihot/site` 读它，**自己维护 `site/site.ts` 的站，合并时照模板加上 `NAV`**，不加通不过类型检查。模板里是空的，导航和原来一样；隐藏入口不会关闭页面或公开接口。

#### 原帖展示与引擎同步（2026 年 10 月 6 日）

没有新增必填环境变量或数据库迁移。自己维护 `site/site.ts` 的站点需补上 `REPORTS.quiet`，可对照示范配置：日报时段内有资料经过评判、但没有新大事时照常出刊，用这两句做标题与导语；导语的 `{start}`、`{end}` 是时段起止。没有任何资料经过评判仍算采集或判断失败，不伪装成平静的一天。

空正文、纯链接的 X 帖子保留原来的链接、图片和引用，不调用写作或翻译模型；来源允许展示全文时，纯图片帖子也可以显示，现有展示与再分发许可继续生效。已取得实际正文的 X 长文照常处理。旧译文也不会再出现在这些原帖的公开页面里。已生成过错误标题摘要的帖子，可在更新后用 `packages/backend/src/publication/publish.ts` 的 `publishArticle(id)` 重建公开内容，不需要重新调用模型。

MCP 的 `subscriptions/listen` 现在立即返回 HTTP 404 和 JSON-RPC `-32601 Method not found`。服务从不推送变更，普通工具调用照常使用；客户端收到这个回答后不应重试建立常驻订阅。

无需数据库的测试改为 `*.standalone.test.ts`；`npm test` 仍运行全部后端测试，只给需要数据库的文件建副本。可用 `npm run test:standalone` 单独运行这些测试。

#### 社区修复、时间规则与读取优化（2026 年 10 月 4 日）

公开接口版本仍是 4.0.0。没有必填的新环境变量；新增一个选填的 `LLM_REASONING_TOKENS`，见下面 `site/models.ts` 一条。

**开关只认 `true`**：`.env` 里所有 `*_ENABLED` 开关（`COLLECT_ENABLED`、`MODEL_CALLS_ENABLED`、`FEISHU_*_ENABLED`、`INDEXNOW_SUBMIT_ENABLED` 等）只有写成小写的 `true` 才打开。以前写 `1` 或 `TRUE` 也算打开，现在都当作关闭；升级前检查 `.env`，改成 `true`。

**迁移**：新增七个迁移，按上面的步骤等 setup 跑完即可。它们都不删数据，不重写文章或已有向量，也不调用模型；迁移按完整文件名记账，编号相同的不同文件各自执行。

- `0055_publication_selected_published_idx.sql`、`0056_analyses_composite_id_idx.sql`、`0056_publications_pool_category_timeline_idx.sql`、`0057_publications_pool_channel_timeline_idx.sql`：并发建立查询索引，不阻塞正常读写。
- `0056_publication_release_selection_stats.sql`、`0057_analyze_publication_release_selection.sql`：为公开列表创建并收集查询统计。
- `0083_publications_selected_source_idx.sql`：并发建立按信源统计精选的覆盖索引，减少后台统计时的读取。

这次连同这些索引一起减少了公开读取与事件召回的数据库开销，接口内容、搜索权重和事件候选范围不变。

**自己改过这些文件的站，合并时对照新文件**：

- `site/site.ts` 多了几项：
  - `EDITION_TIMES`、`EDITION_WHEN`：日报、周报、月报的出刊时间，原来写死在代码里；排程、日报的时间窗口、缺期告警和提到时间的文案都读它。`public/` 里的文件用占位 `{{dailyTime}}`、`{{weeklyTime}}`、`{{monthlyTime}}`。
  - `ITEM_COPY`：推荐理由叫什么，网页和分享图上显示不显示评分。
  - `REPORTS.descriptions`、`entry`、`metricUnits`、`shareUnit`：报告页面的描述和版面上的说法。
  - `ABOUT`、`CARDS` 里提到出刊时间和推荐理由的文案改成引用上面几项。
  - `DEPLOYMENT.directImageHosts` 改名为 `directFetchHosts`，采集和图片共用这份直连名单。
  - `SITE.feedbackLead`、`SITE.feedbackEmailHint`：反馈页标题下的一句话和邮箱框提示，原来写死在代码里。
  - `SITE.psb`：可选的公安备案号，未办理或不适用时填 `null`。
  - `ABOUT.lead` 里 `{sources}` 两边不再写空格，页面会自动加。
- `site/models.ts`：评分调用参数现在由具名预设的 `scoreCall` 配置；保留 `glm-5.3-flash-selection` 时同步示例中的温度、输出额度和超时。已有自定义模型没写这一项时沿用引擎默认值。
- `site/models.ts` 的 `ModelPreset` 和 `site/site.ts` 的 `Founder` 类型统一从 `@aihot/contracts/site-config` 导入，原有站点配置值保留；自定义过这两个文件时同步类型导入，避免漏掉引擎新增的可选字段。
- 数据库迁移遇到正在导出的 `pg_dump` 会先等待，最长与 worker 排空时间相同；超时后在执行这条迁移前退出，等导出结束后重跑更新命令。其他占锁仍快速报错。
- 迁移会删除已停用的 `translation_attempts.request_tag` 列；翻译正文、尝试记录和付费回执保留。来源发布时间的原始精度另行保存，旧资料无法确定的精度保持未知，不把零点自动当作来源只写了日期。
- `site/models.ts`：推理模型的额度改成明确配置。默认模型设 `LLM_REASONING_TOKENS`，具名模型写 `reasoningTokens`。原来只有名字以 `-think` 结尾的具名模型会多给 4000，这个做法去掉了；自己加过这类模型的，补上 `reasoningTokens: 4000` 才保持原来的额度。推理模型把额度用光时，报错会写明 `finish_reason=length` 和该改哪一项。
- `industry/prompts/story-digest.md`：事件概览换了写法，第一句讲清核心变化和目前的结论，再补必要背景，分成短段，不按日期复述下方的时间线，不评论报道本身，也不再写死行业。已有综述不会被批量重写，随新报道逐步换成新写法；想让某几个事件立即重写，见 [综述评测](story-digest-evaluation.md) 的最后一节（`rewriteStoryDigest`，每个事件一次模型调用）。
- 自己维护的 Compose 文件可以删去 `LOCAL_ROUTER_URL`：分享图预热现在直接复用后端渲染器，不再请求固定的本机端口，没有代码再读这一项，自带的 `docker-compose.yml` 已经去掉。分享图地址、格式和缓存约定不变。

**采集与发布时间**：

- **首次导入之后不再收信源的存档**：以前新信源首次导入后，第二次抓取会把订阅里剩下的旧条目全部当历史内容收进来，逐条付费分析（示范源一次就有上千条）。现在之后的抓取只收发布时间在信源第一次导入前 48 小时以内或之后的条目；没有日期的照收，X 账号不受影响，见 [信源](sources.md#规则旧文不刷屏) 的“旧文不刷屏”。升级前已经收进来的旧条目按原文时间归档，不进“今天”和日报，分析也早已跑完，不用处理。
- **没有可信发布时间的新资料先不公开**：先不进公开列表、精选、报告、热点和推送，从原信源或原文页读到日期后再判断新旧。日期未知时，文章页、结构化数据和 Agent Markdown 标“收录时间”，RSS 不写 `pubDate`；OpenAPI 注明事件时间线和日报快讯的 `publishedAt` 这时是收录时间。
- **JSON 接口里不带时区的时间**（如 `2026-09-30 17:43:58`）按信源的 `publishedAtUtcOffset` 读，默认 `+08:00`。以前按服务器时区读，Docker 里是 UTC，所以已有这类信源的新条目时间会提前 8 小时，变成正确值。
- **文章页日期使用同一来源时区**：详情页补日期与正文提取先用 `detail.publishedAtUtcOffset`，未设则继承信源的 `publishedAtUtcOffset`，再默认 `+08:00`。只作用于之后的采集和补日期，不批量重写已有发布时间。
- **详情补全**：失败或超出本轮次数限制的日期、标题、摘要会在后续采集中补齐，已确认的正文保持原样；信源请求成功却漏掉日期、标题或正文时也会补全，并记进信源健康。Jina 详情规则要与实际返回格式匹配；固定采集起点、Intercom 日期章节及视频描述的配置见 [信源](sources.md)。
- **视频播放页不当正文**：对所有信源生效，YouTube、Vimeo 播放页不再作为文章正文抓取，YouTube 视频页也不再被当成图片。RSS 的视频描述只作摘要，订阅直接提供的真实文字保留。升级不会批量删除或重新分析已有正文；旧视频记录混入播放器导航的，先逐条核实，可在后台“内容诊断”的详情页设为仅摘要，停止展示错误正文。
- **RSS**：确认摘要就是全文的文字订阅可以设 `summaryIsBody`（Atom 的 `summary` 也算）。没有网页的播客单集，原文链接改为音频或视频文件，不再去抓网页。
- **预览和正式采集用同一组过滤**：后台“预览抓取”也套用地址前缀、分类、噪声词、地址改写和 `publishedAfter`，预览里看到的条目就是正式采集会存下的。
- **关掉采集后不再取信源图标**：`COLLECT_ENABLED` 不是 `true` 时，每天 04:40 取信源图标的任务也停下，不再访问信源网站。
- **已核实的历史日期可以纠正**：运维脚本先调用 `admin/content.ts` 的 `previewPublicationDateCorrection`，再按预览给出的版本和校验值调用 `correctPublicationDate`，并记录操作者与理由。只接受新旧日期都早于七天窗口的明确更正；保留材料修订、选稿与归组，不重跑模型。材料或日期已变化，或这次纠正会改变其他公开决定时，会拒绝操作并要求重新核对；没有批量回填，也没有新增公开接口。
- **公开评分可以人工更正或撤销**：后台内容详情支持“按模型”“撤销评分”“人工评分”。人工评分接受 0–100，撤销评分使公开值为 `null`；清除评分覆盖后恢复已保存的模型分数。更正要填写理由并核对版本，保留原始分析和审计记录，同步更新网页、API、RSS、Agent Markdown 与 MCP，不重跑模型。既有文章不会因升级而批量改分或重新入选。

> **关掉采集后正文抽取也停**：`COLLECT_ENABLED` 不是 `true` 时，只有标题的上报文章会停在"等待正文"，任务留在队列里（14 天后被 pg-boss 清掉，`content.sweep` 再补）。后台"重跑抽取"同样不会动，直到打开采集。要在这段时间仍能处理，请让上报方直接带上 `bodyText`。

**公开出口**：

- **按类别筛选按 `PUBLIC_CATEGORIES` 走**：API、RSS 和 MCP 的 `category` 取所有在公开接口里算作这一类的类别。不合并分类的站（默认就是），按 `tip` 查不再带出观点；没有 `tip` 类别的行业也能通过类型检查。
- **往期报告仍需重新验证**：日期、周和月份确定的是哪一期，不代表内容永久不变。报告保留出刊时写下的标题和摘要，来源名和引用时间跟随当前公开资料；已撤回的引用及依赖它的导读、封面不再分发。保留报告副本的客户端在 `Cache-Control` 到期后带 `If-None-Match` 重新请求。
- **自行配置过 Nginx 或 CDN 缓存的站点要检查规则**：按 [配域名和 HTTPS](#配域名和-https) 末尾的要求核对，并在更新时清理这些路径已有的代理和 CDN 缓存，包括接入说明 `/api/v1/agent` 和 `/openapi-v1.json`。
- **站点地图重建失败时不再无限沿用旧文件**：进程、磁盘副本和 HTTP 响应共用原来的五分钟期限，过期且无法重建时返回 `503` 和 `Retry-After`。MCP 继续使用 `no-store`；API 和 Agent 内容到期后重新验证。

**工具与修复**：

- **综述评测**：`scripts/eval-story-digests.ts` 从库里导出真实事件，在同一批事件上把现有提示词和候选提示词并排跑，见 [综述评测](story-digest-evaluation.md)。三个评测脚本共用 `scripts/eval-tools.ts`；`eval-selection.ts` 的 `--n`、`--concurrency` 和模型名写错时直接报错。
- **迁移不阻塞读写**：新迁移每个文件只放一条允许在线执行的语句，不整表回填或重写，建索引用 `CREATE INDEX CONCURRENTLY IF NOT EXISTS`；CI 用 `scripts/check-migrations.ts` 检查。统计维护只针对明确的表和列，规则见 [架构](architecture.md#数据库迁移)。
- MCP 请求有大小上限，错误日志去掉凭据。
- 桌面侧栏放大后显示细滚动条。
- 测试按每一步实际的提示词认请求、从 `industry/selection.ts` 读门槛，换行业改写提示词和门槛后不再误报；架构测试不再受路径分隔符影响。

#### 站点文件搬进 `site/`（2026 年 10 月 4 日）

公开接口没有变化，版本仍是 4.0.0。

- **站点自己的文件从 `industry/` 搬到了 `site/`**：`site.ts`、`models.ts`、`brand/`、`pages/`、`public/`、`changelog.json`。`industry/` 只留行业知识：`taxonomy.ts`、`topics.json`、`sources.json`、`prompts/`、`selection.ts`。自己改过这些文件的，合并时把改动挪到 `site/` 下的同名文件。
- **`site.ts` 多了几项**，都可以不填：`SITE.github`、`SITE.llmsIntro`、`SITE.rootIcons`，`POLICY.terms.license`、`POLICY.terms.headers`，`ABOUT.termsAnchor`（二维码卡片可以写 `alias`），以及 `ACCESS`、`ADMIN`、`DEPLOYMENT`、`FEED_COPY`、`PUBLIC_CATEGORIES`，说明见 [把它改成你的行业](customize.md)。`PUBLIC_CATEGORIES` 取代了 4.0.0 时的 `publicAs`：原来在类别上写 `publicAs: "tip"` 的，改在 `PUBLIC_CATEGORIES.merge` 里写（键是这个类别的 key，值是 `"tip"`）。
- **`DEPLOYMENT.requiredSecrets`** 是生产 API 启动时额外检查的凭据清单，默认空；基本会话、图片签名和管理员登录校验仍然生效。只有你的部署要求某个可选集成必须配置时才填写。
- **只属于你这个站的功能可以做成模块**：放进 `modules/<名字>/`，在 `site/modules/` 的清单里启用，见 [架构](architecture.md) 的“模块”。框架本身不带模块。
- **Agent 接入页默认打开 MCP**，页面列出 MCP、RSS 和 API 三种接入方式。Agent Markdown 接口仍在 `/api/v1/agent`，可从页面下方“Agent 使用说明”进入。
- **图片代理可以设流量上限**：`IMGPROXY_UPSTREAM_MB_PER_MINUTE`、`IMGPROXY_UPSTREAM_GB_PER_DAY`（或 `site.ts` 的 `DEPLOYMENT.imageUpstreamBudget`），默认不设。
- **修复**：同样的数据每次给出同样的字节（排序遇到并列时补上唯一的次序，API 和 RSS 的 ETag 不再无故变化）；网页转给 api 的请求不再带上逐跳头，`Connection: close` 不再让下一个 POST 失败；`llms.txt` 的接入方式按实际数，不再写成四种。

#### 升级到公开接口 4.0.0（2026 年 10 月 3 日）

- **模型榜、Codex 重置监控和主题页的大事记不再是框架的一部分**，只留在 AIHOT 上。页面（`/leaderboard`、`/codex-reset`）、接口（`/api/v1/codex-resets`、`/api/v1/codex-resets/recent`、`/api/v1/agent/codex-resets`）和 MCP 工具 `<前缀>_get_codex_resets` 都去掉了，MCP 和 `/openapi-v1.json` 的版本号升到 4.0.0。迁移 `0053` 删掉它们的表（`lb_*`、`monitor_*`、`fx_rates`）和设置，定时任务及其执行队列在 worker 启动时自动撤掉，后台运行记录继续保留；要留这些数据的，升级前先备份。公司主题页的标志改成公司名的首字母。
- **行业包有几处变化**，自己改过 `industry/` 的站，合并时对照新文件补上：
  - `site.ts` 多了 `topicsTitle`、`feedbackExample`、`keywords`、`since`、`interfaceVersion`、`POLICY`（使用规则和隐私说明两页的名字与简介、X 帖子算不算全文）、`ABOUT.description`、`ABOUT.sourcesFallback`、`AGENT`、`REPORTS`、`ALERTS`、`SOURCE_DEFAULTS`、`COMMUNITY_FEEDS`、`CARDS`；作者块的两张二维码卡片加了 `kind`，`ABOUT.copyright` 改成反馈页链接前后的两段。
  - 新增 `models.ts`：具名的模型和每一步默认用哪个，原来写在代码里。
  - 网页左上角的标志从 `apps/web/app/components/Logo.tsx` 搬到 `industry/brand/Logo.tsx`（后来搬到 `site/` 下，见上方）。
  - 新增 `public/`：`robots.txt`、`manifest.webmanifest` 原来在代码里生成，OpenAPI 说明原来在 `reference/`，现在都是这里的文件。原来填了 `contactEmail` 就会生成的 `/.well-known/security.txt`，现在要自己放一份 `public/.well-known/security.txt`（后来搬到 `site/` 下，见上方）。
  - 删掉了 `features.ts`、`chronicle.ts` 和 `chronicles/`；`topics.json` 里的 `orgNames`、`leaderboardProvider`、`chronicleTerms` 不再使用，可以删掉。
  - `taxonomy.ts` 的类别可以写 `feedLabel`（分类 RSS 标题里的名字，示例站用“AI 模型”这样的说法）；`ENTITIES` 加了几家公司。当时类别上还可以写 `publicAs`，让它在公开接口里并进另一类；这个字段后来删掉了，改成 `site/site.ts` 的 `PUBLIC_CATEGORIES.merge`（见上方），再写 `publicAs` 通不过类型检查。
- **推送接口的限流可以设置**：`/api/ingest/items` 每个客户端每分钟最多推几次由 `INGEST_RATE_LIMIT` 决定，`docker compose` 默认 10，和以前一样；不用 Docker 时默认不限，前面没有代理限流的话在 `.env` 里设上。
- **不再使用的环境变量**：`ARTIFICIAL_ANALYSIS_API_KEY`、`MONITOR_MODEL`，可以从 `.env` 删掉。

#### 升级到公开接口 3.0.0（2026 年 10 月 3 日）

- **安全阀默认关**：`COLLECT_ENABLED`、`MODEL_CALLS_ENABLED` 只有写成 `true` 才打开，没写就是关。用 `scripts/init-env.ts` 生成的 `.env` 已经有这两行；自己写的 `.env` 没有的话要补上，否则升级后不再采集、不再调用模型。
- **周报月报接口换了形状**：`/api/v1/weeklies`、`/api/v1/monthlies` 的列表和每一期都带 `periodStart`、`periodEnd`，正文改成 `sections[]`（每栏 `label`、`summary`、`items`），不再有 `title`、`themes`，列表的 `limit` 最多 60。读这两个接口的程序要跟着改；MCP 和 `/openapi-v1.json` 的版本号随之升到 3.0.0。
- **精选的机器出口每条新闻一条**：API 的 `mode=selected`、同步接口和精选 RSS 里，同一条新闻只留代表报道，其他报道以 `remove` 出现在同步的变更里（`mode=all` 里还在）。升级前已经入选的旧报道不会被重新整理，等这条新闻再有报道发布时才归并。
- **精选要等去重确认**：分数够了的资料，要等归组确认它不是精选里已有新闻的重复、带来了新信息，才进精选；确认之前只在“全部动态”。归组用的模型回答不合格式时会停在那里，后台“运行”页能看到。
- **一手只看分级**：`T1` 就是一手，`first_party` 不再单独设置；以前单独标成一手的 `T1_5`、`T2` 信源不再算一手，要算就改成 `T1`。
- **行业包多了几项**：`taxonomy.ts` 新增 `RELEASE`、`PLAIN_TERMS`，评论类的类别标 `commentary: true`，`ENTITIES` 可以写 `otherNames`，`CATEGORY_BY_ITEM_TYPE` 不再使用。已经换成别的行业的站，合并时对照 [把它改成你的行业](customize.md) 补上。
- **主题只读 `industry/topics.json`**：迁移会删掉数据库里的 `topics` 表。只改过数据库、没改文件的主题，升级前先写进文件。公司主题只看 `entityId`，`related` 不再使用。
- **日报不再调用模型**：日报按规则编排，周报月报从日报汇编，模型只写总述和栏目导读；已经出过的各期不重写。
- **提示词有改动**：`industry/prompts/` 里的 `structure.md`、`group-*.md`、`story-digest.md`、`report-period.md` 换成了新的写法，`report-daily-lead.md` 删掉了，新加了 `report-period-sections.md`。改过这些提示词的，对照着把自己的改动搬过去。
- **删掉的脚本**：`scripts/delete-sources.ts`、`scripts/regroup-events.ts`、`scripts/enqueue-analysis.ts`。不要的信源在后台暂停；单篇的重新评估、重新归组在后台“内容诊断”里打开这一篇操作。
- **管理员会话绑定登录方式**（迁移 `0041`）：从还没有会话绑定的版本升级后，未绑定的旧会话需要重新登录。此前已试用会话绑定迁移的数据库可直接升级，已有列和绑定会被保留，无需手动修改迁移记录。之后的规则见下方“管理员会话与配置变更”。
- **3.x 的 `/agent` 默认打开 Agent Markdown**，MCP 的接入说明在 `/agent?tab=mcp`；当前接入页见上方“站点文件搬进 `site/`”。
- **飞书内容群只推 `T1`、`T1_5` 信源的精选。**

### 备份

在 `.env` 里配置 `DB_BACKUP_STORE_*`（任何 S3 兼容的对象存储），每天 04:10 自动备份到那里。`DB_BACKUP_STORE_SECRET_ID`、`DB_BACKUP_STORE_SECRET_KEY`、`DB_BACKUP_STORE_BUCKET`、`DB_BACKUP_STORE_REGION` 四项都要填；不填 `DB_BACKUP_STORE_DOMAIN` 时按腾讯云 COS 拼地址（`<桶名>.cos.<地域>.myqcloud.com`），用其他 S3 兼容存储时，把这个存储桶的访问域名（含桶名，例如 AWS S3 的 `<桶名>.s3.<地域>.amazonaws.com`）填进 `DB_BACKUP_STORE_DOMAIN`。

一次完整备份包含同一时间戳的数据库 `.dump` 和文件包 `.tar.gz`，文件名取自数据库名：Docker 里数据库叫 `aihot`，所以是 `aihot-<时间>.dump` 和 `aihot-files-<时间>.tar.gz`。文件包保留 `uploads/` 以及仍存本地的 `feedback-screenshots/`，不包含图片缓存或本地备份目录；这些目录里没有文件时只有 `.dump`。已经转发到飞书的图片只保留数据库中的外部引用，文件包不保存飞书上的图片。

每个文件只上传一次，放在一个前缀下：每月 1 日放 `monthly/`，周日放 `weekly/`，其他日子放 `daily/`。可以在对象存储里按前缀设不同的过期时间。

恢复时同时取回这一对文件（只有 `.dump` 的就只恢复数据库）：使用与数据库版本兼容的 `pg_restore` 将 `.dump` 恢复到空数据库，再把文件包解压到数据目录根目录（Docker 中为 `/data`，非 Docker 使用 `AIHOT_DATA_DIR`，默认 `.data`），保留包内的子目录结构，并确保运行进程可读取这些文件。只恢复数据库不能找回仍由 `local:` 引用的反馈截图；旧备份中没有包含的文件也无法凭数据库引用恢复。

下面的手动导出只包含数据库，不包含上述附件目录：

```bash
docker compose exec -T db pg_dump -U aihot aihot | gzip > myhot-$(date +%F).sql.gz
```

数据都在三个 Docker 卷里：`db`（数据库）、`data`（上传的图片、图片缓存、本地备份）、`caddy`（证书）。`docker compose down` 不会删除它们；`docker compose down -v` 会。

### 看日志

```bash
docker compose logs -f --tail 100 api worker web
```

后台的“运行”页能看到每个定时任务最近的结果，“信源”页能看到每个信源的抓取状况。

首页时间线的读取失败或超过 1 秒时，接口会拿 5 分钟内的上一次答案顶上，首页不会因此打不开：日志里 `home timeline read failed` 是读取失败，访问日志的 `reason: home_timeline_stale` 是这次回答用的是上一次的答案。看到就查数据库。进程刚重启、或上一次成功读取已超过 5 分钟时没有答案可用，首页照常返回 503。

### 管理员会话与配置变更

会话绑定登录时的管理员密码。修改管理员密码或会话密钥后，应重启所有 API 进程，使它们加载相同的新配置；只编辑配置文件不代表正在运行的进程已生效，混用旧代码或旧配置的进程不能提供统一撤权。

有效配置改变后，会话不再接受旧密码的授权；轮换或移除 `SESSION_SECRET` 也会使会话失效。

鉴权时确认失效的会话会被删除，恢复旧配置也不会让它复活。系统不记录全局凭据变更历史：某次配置变化若从未被进程加载，或在恢复前从未被会话检查观察到，不能据此追溯撤销会话。

## 花多少钱

- **模型**：每条新资料先预筛一次；过了预筛的再评两次分、做一次结构化、写一次标题摘要，然后归组（有相近的报道时才调用），另外还有事件综述、周报月报的总述和精选的全文翻译。空正文、纯链接的 X 帖子不调用写作或翻译模型。日报按规则编排，不调用模型。我们用示范信源在本地试跑，第一次导入的 152 条资料一共用了大约 930 次模型调用；这是框架示范配置的量，清单更大时按条数同比增长，每条大约六次调用。之后每天用多少，取决于你的信源每天更新多少条。后台“模型与评测”页能看到每一步的调用次数和输入输出 token 数。
- **采集服务**：X 和公众号需配置相应的 key。Jina Reader 留空 `JINA_API_KEY` 时走限速的免费档，填了 key 走付费档。Jina 两档都受后台调用上限约束。
- 所有付费服务都有每分钟、每小时、每天的调用上限（后台“设置 → 付费请求上限”），超过就暂停，不会一夜之间刷爆账单。填 0 表示立即停用这个服务。这是按次数的限流，管的是失控的循环，不看金额。
- 金额分两层，都在后台“成本”页。**月度预算**只提醒：按本月截至今天的日均推算整月费用会超预算时告警，不拦调用。**月度硬上限**才拦：设了金额后，每次付费调用发送前先按费用上界预留，本月已结算加预留超过上限就拒发，所有付费服务共用这一个额度。硬上限默认关着，打开前要把单价录齐，见上面“月度金额硬上限”一节。

**首次部署后必须录价。** 打开后台 → 成本 → 单价，按供应商价目页逐个录入服务和模型的峰值单价；按次计费的服务录“单次上界”。价格表存峰值价，程序按北京时间自动计算适用的错峰半价和节假日折扣。未录价时成本页显示“未定价”，按次数的限流照常生效；硬上限开着时，算不出费用上界的调用会被拒发。

想省钱，按这个顺序来：

1. 先看后台“模型与评测”页，每一步的调用次数和输入输出 token 都在那里，找出大头再动手。
2. 确认关了思考模式：思考过程按输出 token 计费，`.env.example` 里的 `LLM_EXTRA_JSON` 写了怎么关。
3. 量大的步骤换便宜的模型：`.env` 里可以每一步单独选（`PREFILTER_MODEL`、`SCORE_MODEL`、`STRUCTURE_MODEL`……），也能在“模型与评测”页改。换评分模型之前，用 `scripts/eval-selection.ts` 在同一批样本上比一比，别省了钱却选不准。
4. 少放进无关的资料：花费基本跟每天进来的条数成正比。综合新闻站尽量只订和你方向相关的栏目，在“信源”页调低更新频率，暂停量大却很少入选的信源。

## 不用 Docker

需要 Node.js 24.22.1 以上和 PostgreSQL 16 或 17，系统用 Linux 或 macOS；Windows 上请在 WSL2 里运行，或者用上面的 Docker 方式。

```bash
npm ci
node scripts/init-env.ts --llm-key <你的模型 API Key>
createdb myhot
```

在 `.env` 里加上：

```bash
DATABASE_URL=postgres://你的用户名@127.0.0.1:5432/myhot
API_BASE_URL=http://127.0.0.1:3001
```

然后：

```bash
node --env-file=.env scripts/migrate.ts
node --env-file=.env scripts/seed.ts
npm run build -w @aihot/web

NODE_ENV=production node --env-file=.env apps/api/src/main.ts          # 接口，3001 端口
NODE_ENV=production node --env-file=.env apps/worker/src/main.ts       # 后台任务
cd apps/web && NODE_ENV=production node --env-file=../../.env server.ts   # 网页，3000 端口
```

三个进程都要带 `NODE_ENV=production`。api 和 worker 不带它就按开发环境运行：启动时不检查生产密钥和管理员密码，`DEV_AUTH_ROLE` 免登录也会生效。

三个进程要一直运行，生产环境用 systemd 或 pm2 守护（守护配置里同样设 `NODE_ENV=production`）。停止 worker 时给它 515 秒（systemd 的 `TimeoutStopSec=515`、pm2 的 `kill_timeout: 515000` 和 `treekill: false`），覆盖队列的 470 秒排空和数据库清理；systemd 还需设 `KillMode=mixed`，只先通知主进程停止接任务，让正在备份的 `pg_dump`、`tar` 自然完成。被提前杀掉的调用结果不明，要等至少半小时自动放行后才会重试。

开发时用带热更新的方式：`npm run dev:api`、`npm run dev:worker`、`npm run dev:web`。开发时想免登录进后台，在 `.env` 里设 `DEV_AUTH_ROLE=admin`（生产环境会拒绝启动）。
