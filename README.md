# ReachBot.ai

这个版本以原版 [ReachBot 工作台](https://github.com/JessicJ/ReachBot-app) 为基础。收件箱、推广任务和产品与素材沿用原版，设置中增加了 AI 驱动选择。工作台直接调用本机的 Codex 或 Antigravity，无需安装或运行 MAH。

## 启动

使用 Node.js 24.22.1 或更高版本。先在本机安装并登录希望使用的命令行工具，确认当前终端能运行 `codex --version` 或 `agy --version`。项目只使用 Node.js 内置模块。

```sh
git clone https://github.com/ricky810372685/reachbot.ai.git
cd reachbot.ai
npm start
```

在同一台电脑打开 [工作台](http://127.0.0.1:4318/) 或 [设置](http://127.0.0.1:4318/#settings)。工作台保留原版的 DoMore 默认产品。可以从顶部切换或新增产品。

| 启动命令 | 引擎选择 |
| --- | --- |
| `npm start` | 沿用设置中保存的驱动，首次启动优先使用 Codex，仅检测到 Antigravity 时使用后者 |
| `npm run start:codex` | 本次以 Codex 启动 |
| `npm run start:antigravity` | 本次以 Antigravity 启动 |

在[设置](http://127.0.0.1:4318/#settings)的「全自动推广」下方找到「AI 驱动」，选择 Codex 或 Antigravity 即可保存，无需重启。所有产品从下一个 AI 任务起使用新驱动，已提交的任务继续使用原驱动。切换时仅检查对应命令能否启动，不会调用模型。

也可设置 `REACHBOT_ENGINE=codex` 或 `REACHBOT_ENGINE=antigravity` 指定本次启动的驱动。启动参数优先于已保存的选择，不会改写偏好。

## 自动化和邮件

在「设置」中展开「全自动推广」，可以分别配置每日渠道发现、自动准备与独立审稿、自动发送邮件、自动查收回复与跟进、每日官网同步。新工作台总开关默认关闭，五个环节默认选中。原版的档案确认、邮箱连接、审核分数、投递额度和暂停规则继续生效。

- **定时执行**需要本机服务运行。工作台在本地持久化日程和触发记录，启动后每个有效日程最多补领最近一次到期任务。关掉浏览器标签不影响后台服务。
- **AI 任务**包括生成产品档案、规划市场、评估渠道、准备草稿、独立审稿和翻译。选定的命令行工具会收到对应任务的资料。工作台校验结构化结果，保留任务与引擎的绑定。运行中断且结果未知时保留原任务，避免重复提交。
- **真实邮件**沿用原版 Gmail 接入。首次使用没有已连接的账号。连接邮箱并授权投递后可以真实发信。只查看设置时请保持发信关闭。macOS 使用单独的钥匙串服务保存授权。

## 数据和版本隔离

默认只监听 `127.0.0.1:4318`，可以用 `REACHBOT_PORT` 指定其他端口。独立数据位于 `~/.reachbot-ai/workbench/`。如需更改位置，将 `REACHBOT_DATA_DIR` 设为仓库外的绝对路径，工作台会在其中使用独立的 `workbench/` 子目录。

本版不导入 MAH 或早期独立预览的数据、登录授权与日程。原版的部分内部接口名和表名仍带有 `mah`，以便保留原有业务逻辑和测试。生产入口使用本地调度及所选引擎，旧命令协议只供测试注入。

## 验证

```sh
npm test
npm run build
```

回归覆盖驱动切换、其余前端文件一致性、设置读写、跨引擎重启、日程去重、模拟 Gmail 投递与回复跟踪等。构建输出位于 `dist/`。验收资料来自[公开测试基线](test/fixtures/public-baseline/README.md)，与 MAH 启动器绑定的专属检查不包含在独立版中。

以下可选命令会使用真实模型额度。验收只使用虚构资料和临时数据库，不创建 Gmail 客户端或启动后台日程。

```sh
node scripts/check-engines.mjs codex
node scripts/check-engines.mjs antigravity
npm run smoke
```

原版工作台采用 [MIT 许可](LICENSE)。前端基线为原版应用提交 `a774b4f54253779053015d3e82aaf131bfa2bf04` 的 `public/` 目录。
