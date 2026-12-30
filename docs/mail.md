# 邮箱配置与回复跟踪

默认的 `npm start` 使用模拟邮箱。模拟邮箱只写本地数据库，不发出网络邮件，也不会访问 Google 凭据。手动指定启动模式可避免继承终端中已有的设置。

```sh
REACHBOT_MAIL_MODE=simulation npm start
```

## 准备独立的 Gmail 连接

以下步骤只供计划使用真实 Gmail 的用户参考。本版本用离线替身测试了授权和传输协议，尚未验证真实授权、投递及回信。

1. 目前需要 macOS、可用的 `xcrun swiftc` 和系统钥匙串。准备独立的 Google Cloud 项目，启用 Gmail API。按 [Google 桌面应用授权流程](https://developers.google.com/identity/protocols/oauth2/native-app) 配置同意屏幕与桌面类型 OAuth 客户端。测试应用需按控制台要求配置测试用户。
2. 本应用申请 [Gmail 只读和发送权限](https://developers.google.com/workspace/gmail/api/auth/scopes)，即 `gmail.readonly` 与 `gmail.send`。只读权限的授权范围覆盖邮箱，应用的跟踪功能只请求相关会话的元数据。公开分发前需确认 Google 对权限验证的要求。
3. 将下载的桌面客户端 JSON 单独放在仓库外。使用当前用户拥有、权限为 `0600` 的普通文件，避免符号链接和硬链接。不要复用旧版客户端或放入数据库目录，不要将文件内容粘贴到页面。准备好后从项目根目录启动，下面的路径是示例。

```sh
REACHBOT_MAIL_MODE=gmail REACHBOT_GOOGLE_CLIENT_FILE="$HOME/.config/reachbot-ai/client.json" npm start
```

4. 在「设置」点击连接并完成独立授权。工作台使用 PKCE 和一次性本机回调，授权链接约三分钟过期。刷新令牌保存在 macOS 钥匙串的 `ReachBot.ai Gmail` 项目中，以工作区为标识。断开连接只删除本工作区的本地授权。若需撤销 Google 侧的授权，需在 Google 账户中管理。
5. 确认当前账号及模式，先核对已有投递和拒联记录，再决定是否开启。**旧版和新版互相看不到投递历史和拒联名单。** 请避免两个版本同时联系同一批对象。模拟数据、虚构产品和示例地址不能用于真实投递。

## 发送与跟踪

- 逐封批准时校验当前账号、稿件版本、最新复核、收件人和拒联状态。交给邮箱前再次检查批准、版本、时点和额度。按 [Gmail 发送格式](https://developers.google.com/workspace/gmail/api/guides/sending) 提交纯文本邮件。已提交表示服务取得邮箱回执，不能据此判断对方是否收到或阅读。
- 核实未知结果时使用消息标识搜索已发邮件，并匹配发件人、收件人及适用的线程。找不到唯一匹配时保留待核实状态。不会自动重发。
- 可以手动同步，也可在设置中开启约每五分钟一次的检查。仅在本地服务运行且邮箱连接时检查当前账号已关联的 [Gmail 会话](https://developers.google.com/workspace/gmail/api/guides/threads)。[会话查询](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads/get) 使用元数据格式，应用根据邮件头和标签记录回复、自动回复、退信、人工接管或待核实事件，不抓取来信正文，不把来信交给 AI。
- 独立新开的会话、部分异线程退信及正文中的退订要求可能无法识别。请在邮箱中阅读原信，手动标记拒联或接管。任何会话新动态都阻止后续跟进，缺少完整会话信息同样停止。拒联名单跨产品生效。
- 已发邮件和批准记录包含地址及外发正文，保存在本机 SQLite 文件中。请保护本机账户、数据目录和备份。测试环境使用独立临时库及离线替身。
