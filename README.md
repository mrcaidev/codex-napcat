# Codex-NapCat

使用现有 NapCat OneBot 11 WebSocket 与已登录的 Codex CLI，在 QQ 中提供带群聊和私聊独立上下文的聊天机器人。

## 当前功能

- **QQ 对话**。私聊直接回复，群聊支持 @、引用机器人或昵称触发。适配器自动重连，将收发消息保存在 SQLite 并去重。
- **连续会话**。每个私聊和群聊使用独立的 Codex Thread，重启后恢复。适配器按接收顺序同步有限的近期上下文，并优先保留触发消息和同会话引用。
- **调度和限流**。同一会话串行，不同会话可并行。群聊按群号和发言者限流，超限或队列已满时仍记录消息。
- **人格、搜索和图片**。普通会话使用可配置的人格，支持实时搜索、图片输入及引用、Codex 生图后回传 QQ。
- **长期记忆**。按 QQ 用户或群保存记忆及画像，支持查询、更新、过期和主动遗忘。
- **远程管理**。管理员可通过私聊使用 `/admin` 修改源码、用 `/new` 重置会话、用 `/deploy` 检查和构建后重启。管理任务与普通聊天使用独立的 Thread 和权限。

## 安装与配置

需要 Linux、Node.js 26、npm、Git、flock（util-linux）和 ripgrep，以及支持权限配置和 JSON 输出的 Codex CLI（已用 0.172.0 验证命令参数）。以能够使用现有 Codex 登录的本机用户运行适配器。

```sh
npm install
cp config.example.json config.json
npm run verify
```

- 启动前把 `admins` 改成你信任的管理员 QQ 号。管理员可以通过私聊让 Codex 修改适配器源码并部署。
- `config.json` 可覆盖示例中的任意字段，也可通过 `NAPCAT_ADAPTER_CONFIG` 指定配置文件。模型、推理强度和执行超时可按 `chat` 和 `admin` 分别设置。
- 用环境变量 `NAPCAT_TOKEN` 提供现有 NapCat WebSocket 服务器的访问令牌。适配器以 Bearer 请求头发送令牌。原服务配置可保留。
- `codex` 默认为 `~/.local/bin/codex`。调用复用当前用户的 Codex 认证及原生 Thread 存储。适配器通过命令行覆盖运行权限等设置，并继承 Codex 内置默认值。
- `state` 默认为 `~/.local/state/codex-napcat`，须位于源码目录外。SQLite 数据库和临时最终回复文件保存在该目录。Codex Thread 保存在现有 Codex 数据目录。
- `chat.cwd` 默认指向状态目录下的 `chat-workspace`，可指定独立的同级子目录。普通聊天使用 `persona.md`，默认启用实时联网搜索和浏览器权限。浏览器操作需要运行环境提供可用的浏览器。普通聊天挂载专用的记忆 MCP 服务，命令执行和插件默认关闭。普通聊天的 `filesystem` 支持 `none` 和 `read`。
- `admin.cwd` 默认为源码根目录，默认允许管理 Codex 读写该目录。其 `filesystem` 支持 `none`、`read` 和 `write`。管理会话使用 Codex 原生指令。两种会话均关闭跨会话 Memories。
- 管理会话从适配器正在使用的 Node 安装目录加载 `node` 和 `npm`，无需在沙箱中执行 `~/.bashrc` 或激活 fnm。
- 适配器会按 NapCat 实际上报的事件保存消息，并在成功发送后用回执 ID 保存自己的回复。NapCat 若关闭自身消息上报，适配器仍会保存自己发出的消息。引用群友旧消息并 @ 机器人时，适配器会把原消息单独放入本轮上下文，即使它已超出最近 30 条或已在上一轮同步。同一条原消息只出现一次。本地缺少原消息时会按 ID 向 NapCat 补取，并核对所属会话。

## 启动与停止

开发时可运行 `npm run dev` 并用 Ctrl+C 停止。生产环境使用随仓库提供的 systemd 用户服务。

```sh
install -d -m 700 ~/.config/codex-napcat ~/.config/systemd/user
install -m 644 ops/codex-napcat.service ~/.config/systemd/user/codex-napcat.service
chmod 700 ~/.config/codex-napcat
```

在权限为 `0600` 的 `~/.config/codex-napcat/environment` 中设置 `NAPCAT_TOKEN=实际令牌`。如果 Node 由 fnm 等版本管理器安装，在此文件中的 `PATH` 写入实际 Node 安装目录的绝对路径，并保留 `/usr/local/bin:/usr/bin:/bin`。如源码位于其他目录，调整 service 中的 `WorkingDirectory`。需要在退出 SSH 后继续运行时，主机需为该用户启用 systemd linger。

```sh
systemctl --user daemon-reload
systemctl --user enable --now codex-napcat
journalctl --user -u codex-napcat -f
systemctl --user stop codex-napcat
```

## 在 QQ 中生成图片

群里可以说“龙娘，画一只趴在键盘上的白龙”，私聊可以直接说“画一只白龙”。普通会话调用 Codex 原生生图工具，适配器从当前 Thread 的 `generated_images/<thread-id>/` 收集本轮新增的图片，通过 NapCat 图片消息段发回原会话。配文可选，多张图片共用 32 MiB 的发送额度。图片字节随请求传输，NapCat 可部署在另一台机器上。

排查发图时，服务日志中的“本轮生成图片读取”表示适配器发现了生图文件，“NapCat 已确认发送”及消息 ID 表示已收到发送回执。如果日志显示“聊天任务执行超时”，可调大配置中的 `chat.timeoutMs`，默认值为 120000 毫秒。

## 长期记忆和画像

普通聊天可以说“以后叫我阿远”“群里说的搬家是什么意思”“你记得我什么”“把我的称呼改成小远”或“忘掉这个称呼”。群聊沿用下方的触发规则。模型通过 `memory_search`、`memory_add`、`memory_update`、`memory_forget` 读写。用户记忆按发言者 QQ 共享于私聊和各个群；群记忆只供当前群使用。

- 保存目录是 `state/memory/users/<QQ>/` 和 `state/memory/groups/<群号>/`。每个目录的 `memories.jsonl` 逐行保存事实、稳定 ID、关键词、来源会话、消息 ID、原发言者和可选到期时间。搜索可按正文或别名做字面匹配，空查询分页列出有效记忆。
- `profile.md` 可手动编辑。每份画像注入前取最多五行、200 字。群聊每轮同时读取群画像和发言者画像，私聊只读取发言者画像。工具写入的画像行带有关联记忆的 HTML 注释，编辑时可保留，注入提示词时会去掉。
- 到期的记忆和关联画像停止参与检索及注入。主动遗忘会删除正文、关键词和关联画像行，并保留 ID 和已撤销来源，防止从相同来源重新写入。原始消息仍保存在 SQLite 中。明确要求“这次聊天也忘掉”时，工具还会重置当前会话的 Thread；群聊中的重置作用于该群共享的对话。
- `/new` 单独重置 Thread。迁移状态目录时一并保留 `memory/`。文件按范围加锁并原子替换；中断的两文件更新会在下次访问时完成。

## QQ 使用及部署

私聊可直接发图，也可以把问题和多张图一起发送。群聊中，@ 机器人、引用机器人的消息，或在正文任意位置提到“龙龙”“小龙”“龙娘”“gpt”“银霁”，均可触发回复。gpt 匹配时忽略大小写。当前消息和聊天上下文中的图片作为本轮 Codex 原生附件传入。引用同一会话中已记录的图片也可追问。每轮图片共用 32 MiB 的缓冲额度，优先保留当前消息和引用中的图片。管理员通过私聊执行以下命令。

| 命令 | 行为 |
| --- | --- |
| `/admin <任务>` | 使用独立管理 Thread，可附图，可按配置修改源码 |
| `/new` | 重置当前私聊 |
| `/new private <QQ号>` | 重置指定私聊 |
| `/new group <群号>` | 重置指定群聊 |
| `/new admin` | 重置当前管理员的管理 Thread |
| `/deploy` | 等待运行中的任务，依次检查类型、执行测试并构建，再通知并退出，交由 systemd 重启 |

部署期间继续接收和记录消息。验证失败时恢复队列并告知失败阶段。验证成功后，留在内存队列中的回复任务会随进程退出清除。用 Git 提交已验证的源码版本，以便故障时恢复。

## 开发与故障恢复

- `npm test` 运行测试，`npm run check` 检查类型，`npm run build` 生成 `dist/`。
- WebSocket 连接失败时，查看服务日志和现有 NapCat 端口、令牌配置。连接断开后适配器会自动重连。
- 若构建后的服务启动失败，通过 SSH 停止服务，将源码恢复至已知可用的 Git 版本，运行 `npm install` 和 `npm run verify`，然后用 `systemctl --user start codex-napcat` 启动。
- 迁移与备份时，先停止服务，保留 SQLite 状态目录和 Codex 的原生 Thread 数据。排查时保留数据库原件。
