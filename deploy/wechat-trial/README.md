# 公众号公开渠道对照

北京时间 2026 年 12 月 17 日启动。比较高工智能汽车、汽车公社、方得网、易车、晚点Auto 的公开页面与已有查新回执，持续 14 天。替代了未授权的扫码试验。无需微信、管理员账号、API 密钥或模型。原采集计划独立运行。

本机打开 http://127.0.0.1:18948/report 查看进度和逐篇 CSV。电脑重启或断线后用 open-trial.command 恢复本机 SSH 连接，网页只在回环地址监听。首屏存量计入公开标题，付费基准只计试验期内新发且原渠道已经发现的稿件。

## 结果口径

- compare.mjs 中固定 10 个公开入口。每小时读取一次列表，按实际看到的时间记录。高工智能汽车订阅的微信短链接只读公开文章标识和标题，不保存正文。按发布者、消息号、文章序号三项相同确认原文。按时指不晚于原付费列表首次发现。
- 标题经归一化后相同或三字片段相似的稿件仅作人工线索。专题、新闻转载、其他平台的作者主页不能证明微信整批内容齐全。相同标题也不能证明正文一致。按号统计，未见会随新数据变动。
- 以试验期新发且在截止前见到的付费推送为分母。对照不改变付费频率、不向生产系统写入，不接入模型与发布流程。结束后停止公开请求，收到期满后的基准快照再生成最终报表，保留本机只读页面。由试验定时器停用自身，不自动替换付费渠道。

## 维护

- Node 24 在项目根目录运行 node --test deploy/wechat-trial/compare.test.mjs。服务器使用已验证的站点镜像的 Node 和网络库，仅挂载只读 code 目录（accounts.json、compare.mjs、observe.mjs、index.html）、只读 reference 目录与独立 state 目录，不加载站点环境变量。
- /opt/autohot-wx-trial 下使用 docker compose ps 和 systemctl list-timers autohot-wx-check.timer 查看运行状态。独立的 systemd 定时器每 15 分钟运行只读 SQL，更新这五个账号的回执快照。不将数据库访问权限交给网页容器。
- state/started 为开始秒数，重启不重置。state/summary.json 和 state/result.csv 为统计与明细。state/complete 标记试验完成。reference 和 state 均不应提交。
