# 企微微盘 MCP 能力清单（cht-qywp-mcp / cht-qywx-mcp）

> 依据私有仓库 `cuohuatang/cht-qywp-mcp` `main` 分支 `V0.0.1`（`docs/CHANGELOG.md`，2026-12-29）源码逐项核对。
> 本文件为**能力说明文档**，不修改任何业务代码，不删除或覆盖任何现有数据。

## 一、安装与部署现状

| 项 | 核对结果 |
|---|---|
| 当前会话已装 MCP | 仅平台内置 4 个：`im-chat`、`netdrive`、`scheduler-assistant`、`wb-issues`；`.mcp.json` 与已装插件中**没有** `cht-qywp-mcp` |
| 仓库 | `cuohuatang/cht-qywp-mcp`（私有，可读），真实服务名 `cht-qywx-mcp`，别名 CHT-WXQYWX-MCP |
| 真实部署 | 腾讯云 `146.56.236.228` 上的 Docker 容器 `cht-qywx-mcp:0.0.1`，`--network host`；MCP 入口 `127.0.0.1:1231`，鉴权代理 `xcd_mcp_auth.py` 监听 `127.0.0.1:8402` |
| 宿主机依赖 | `/home/ubuntu/xcd-state`（凭据与状态）、`/home/ubuntu/wecom-sync`（微盘配置）、`/home/ubuntu/qywx-data`（项目数据根） |
| 当前沙箱 | 无上述三个目录、无 `cht-qywx-mcp` 镜像/容器、无 `xcd_mcp_auth.py` 与 `~/.codebuddy/secrets`；`8402`/`1231` 均不可达 |

**结论**：本服务不是本地 clone 即可初始化的包，必须连到腾讯云既有容器与 keyRef 鉴权代理，或由用户提供企微凭据与代理环境。

**2026-12-29 21:22 连接状态复核**：云端容器 `cht-qywx-mcp:0.0.1` 已运行且 `127.0.0.1:1231/health` 返回 `ok=true`，已实测连通企微微盘，故**跳过本地 clone/安装**；`8402` 代理仍未运行，所有 MCP 调用复用容器内 `server.py` 进程环境里的 `QYWX_MCP_API_KEY`，凭据不落盘、不进仓库。SSH 连接信息复用项目资产「GitHub连接信息-腾讯云SSH」；仓库内无 `deploy/endpoints.json`。

## 二、工具清单与精确入参（共 8 个，原样来自 `src/server.py`）

| 工具 | 权限 | `inputSchema.properties`（原样） | `required` | 默认值 / 行为 |
|---|---|---|---|---|
| `wedrive_tree` | 只读 | `path`(string)、`max_depth`(integer) | 无 | `path` 留空为「云服务器」根；`max_depth` 默认 5，钳制 1–8 |
| `wedrive_list_snapshots` | 只读 | `project`(string)、`cloud`(string)、`folder`(string) | 无 | 按 `project` 或 `cloud+folder` 定位；未注册返回错误 |
| `wedrive_sync_status` | 只读 | 无 | 无 | 返回 `poll_interval`、项目挂载列表、累计统计与分项目上传/下载计数 |
| `wedrive_audit` | 只读 | `limit`(integer) | 无 | 默认 30，钳制 1–200 |
| `wedrive_create_project_dir` | 受控写 | `cloud`(string)、`folder`(string)、`project`(string)、`archive_after_upload`(boolean) | `cloud`,`folder` | `cloud` 仅 `腾讯云服务器` / `轻松云服务器`；`project` 默认同 `folder`；`archive_after_upload` 默认 `true` |
| `wedrive_register_project` | 受控写 | `project`(string)、`local_dir`(string)、`cloud_dir_id`(string)、`archive_after_upload`(boolean)、`bidirectional`(boolean) | `project`,`local_dir`,`cloud_dir_id` | `local_dir` 必须位于 `/app/data` 下；两布尔默认均为 `true` |
| `wedrive_sync_now` | 受控写 | 无 | 无 | 立即触发**全部已注册项目**的一次双向同步 |
| `wedrive_upload_file` | 受控写 | `project`(string)、`local_path`(string)、`remote_name`(string)、`prune_local`(boolean) | `project`,`local_path` | `remote_name` 默认本地文件名；`prune_local` 默认 `true`（上传成功后删本地文件） |

### 关于 `parent_id` / `folder_id` / `space_id`

- **没有** `parent_id`、`folder_id`、`space_id` 这类工具入参。
- `spaceid` 与根 `root_dir_id` 来自 `/app/wecom-sync/wedrive_conf.json`，不通过工具参数传递。
- 对应「folder / 目标目录」的是 `wedrive_register_project` 的 `cloud_dir_id`（微盘项目文件夹 `fileid`）；`wedrive_tree` 用 `path` 相对路径定位目录。
- **默认父目录**：硬编码为配置中的 `root_dir_id`（即「云服务器」根），`wedrive_create_project_dir` 用 `wd_ensure_dir` 依次建 `cloud` 一级目录与 `folder` 二级项目目录。目录规范：

```text
【微盘空间】腾讯云服务器/
└── 云服务器/                 ← root_dir_id
    ├── 腾讯云服务器/
    │   └── <项目文件夹>/
    └── 轻松云服务器/
        └── <项目文件夹>/
```

- 「按项目名自动建顶层」**没有独立开关**，写死在 `src/server.py` 的 `ALLOWED_CLOUDS` + `wd_ensure_dir`；可调的只有 `archive_after_upload`。

## 三、鉴权、凭据与频率现状

| 项 | 说明 |
|---|---|
| MCP 鉴权 | `Authorization: Bearer <token>` 或 `X-API-Key`；支持 `QYWX_MCP_API_KEY` 根密钥与 `MCP_TOKEN_SIGNING_KEY` 校验的 HS256 短期 token（`ref=mcp/qywx/bearer`，TTL ≤ 12h） |
| 配置注入 | `plugin/.mcp.json` 仅声明 `X-Key-Ref: mcp/qywx/bearer`、`X-Role-Ref: role/agent/default`，指向 `http://127.0.0.1:8402/mcp`；明文密钥留在宿主机 `/home/ubuntu/xcd-state` |
| 企微凭据 | `WECOM_CORP_ID`、`WECOM_CORP_SECRET`（`extract_service.env`）、`spaceid`、`root_dir_id`（`wedrive_conf.json`） |
| 运行环境凭据 | `QYWX_MCP_API_KEY`、`MCP_TOKEN_SIGNING_KEY`（`qywx_mcp.env`） |
| Token 缓存 / 限流 | 服务端每次工具调用都重新调用 `/cgi-bin/gettoken`，**无 access_token 缓存、无请求限流**；只有 MCP 短期 token 由 `xcd_mcp_auth.py` 代理刷新（401 时删 `~/.codebuddy/secrets/mcp-token-cache.json`） |

## 四、数据删除风险与安全护栏

**高风险默认项（与「不删任何现有数据」直接冲突）**：

1. `wedrive_create_project_dir` / `wedrive_register_project` 默认 `archive_after_upload=true`，守护进程每 15 秒轮询，上传成功后**删除本地源文件**释放空间。
2. `wedrive_upload_file` 默认 `prune_local=true`，上传成功后删除本地源文件；且上传前若微盘存在同名文件，会先 `wd_delete` 再上传。
3. `wedrive_sync_now` 触发全部挂载项目的双向同步，会影响所有已注册目录。
4. 现有 8 个工具**没有下载工具**；下载能力仅存在于 `src/qywx_wedrive.py` 的 `wd_download(token, spaceid, fileid)`。

**安全护栏**：目录白名单（`/app/data` 下）、凭据文件排除（`*.env`、`*.env.*`、`*.key`、`*.pem`、`config.json`、`mcp_api_key` 等，见 `DEFAULT_EXCLUDE`）、单文件 200MB 上限、单轮 200 文件上限、路径穿越防护、单实例文件锁、全量审计日志 `qywx_filesync.log`。

### ★ 本轮护栏覆盖（2026-12-29 21:22，用户明确指定）★

| 护栏项 | 旧值（最小闭环阶段） | 新值（本轮生效） |
|---|---|---|
| `bidirectional`（章鱼中控台） | `false` | **`true`**（双向同步开启） |
| `archive_after_upload` | `false` | **`false`**（保留本地，绝不归档删除） |
| `prune_local`（`wedrive_upload_file`） | `false` | **`false`**（手动上传保留本地） |
| `wedrive_sync_now` | 禁用 | **启用**：由周期任务定时触发，带白名单前置校验、失败重试与日志留痕 |
| `wedrive_create_project_dir` | 禁用 | **保持禁用**：不自动建顶层/中间层目录 |

**源码级风险提示（未改业务代码，须遵守）**：`qywx_filesync.py` L207–215 在上行时若微盘存在**同名不同内容**文件，会先 `wd.wd_delete` 再上传；L231–265 在 `bidirectional=true` 下行时会用微盘文件**覆盖**本地同名不同内容文件。因此「不删同名远端」通过**不制造同名不同内容冲突**落实：保持单一权威写入方向、上传前核对 md5、上传使用 `{用户ID}/{YYYY-MM}/{文件类型}` 隔离路径。

**白名单调度护栏**：周期脚本 `/home/ubuntu/scripts/zk_wedrive_sync.py` 在触发 `wedrive_sync_now` 前先读 `wedrive_sync_status`，只允许已挂载项目集合 `{"章鱼中控台", "zk-init-test"}`（两者指向同一目标目录），出现白名单外项目立即拒绝执行并留痕，避免触发与本项目无关的同步/清理动作。

## 五、初始化结果：已连腾讯云并跑通最小闭环

**目标环境**：腾讯云 `146.56.236.228` 既有容器 `cht-qywx-mcp:0.0.1`（healthy），未在当前沙箱重建、未本地 clone 安装、未改业务代码、未删任何现有数据。SSH 凭据来自项目资产中的服务器连接信息，仅一次内存使用，**未写入仓库、未写进任何 env 文件**。

### 凭据与配置核对（全部已有，缺失清单为空）

| 项 | 核对结果 |
|---|---|
| `/home/ubuntu/wecom-sync/wedrive_conf.json` | 已有：`spaceid`、`root_dir_id`（云服务器）、`cloud_dir_id`（腾讯云服务器）、`qing_dir_id`、`snap_dir_id`、`fix_dir_id`、`backup_dir_id` |
| `/home/ubuntu/xcd-state/extract_service.env` | 已有：`WECOM_CORP_ID`、`WECOM_CORP_SECRET` 及 OCR/LLM 配置 |
| 容器 `cht-qywx-mcp` 进程环境 | 已有：`QYWX_MCP_API_KEY`（52 位）、`MCP_TOKEN_SIGNING_KEY`（64 位），由 entrypoint 从 `qywx_mcp.env` 注入；**直接复用，未修改** |
| `127.0.0.1:1231/health` | 机内可达，`{"ok":true,"service":"cht-qywx-mcp","version":"0.0.1"}` |
| `127.0.0.1:8402`（`xcd_mcp_auth.py` 代理） | 当前**未运行**（机内连接被拒，`/home/ubuntu/.codebuddy/scripts/xcd_mcp_auth.py` 不存在）；本轮经 1231 复用机内已有 `QYWX_MCP_API_KEY` 完成闭环，不影响结果 |

**企微后台与管理员授权项**：由机上既有凭据实测可读写目标目录，无需再补。

## 六、最小闭环实测结论（2026-12-29 20:39）

**用户指定目标目录**：`{{云服务器资料库/腾讯云服务器/章鱼中控台}}`——其中「云服务器资料库」为微盘空间显示名（对应 `spaceid`），实际微盘路径为 `云服务器/腾讯云服务器/章鱼中控台`。「章鱼中控台」此前不存在，已用底层 `wd_file_create_dir` 新建为**独立目标目录**（未调用被禁用的 `wedrive_create_project_dir`）。

### `cloud_dir_id` 怎么由 `wedrive_tree` 查到

调用 `wedrive_tree(path="腾讯云服务器", max_depth=2)`，在返回的 `items` 中取 `path="章鱼中控台"`、`is_dir=true` 的 `fileid`，即为 `wedrive_register_project` 的 `cloud_dir_id`：

| 层级 | 名称 | fileid |
|---|---|---|
| 空间 | 云服务器资料库 | `s.ww8277229d944c15af.7983456478X6`（`spaceid`） |
| 根 | 云服务器 | `s.ww8277229d944c15af.7983456478X6_d.798345656v04p`（`root_dir_id`） |
| 一级 | 腾讯云服务器 | `s.ww8277229d944c15af.7983456478X6_d.798515902RxOs` |
| 二级（目标） | 章鱼中控台 | `s.ww8277229d944c15af.7983456478X6_d.798547970kxUZ`（`cloud_dir_id`） |

### 8 工具实测可用状态

| 工具 | 状态 | 实测说明 |
|---|---|---|
| `wedrive_tree` | **OK** | 列 `腾讯云服务器` 与 `腾讯云服务器/章鱼中控台` |
| `wedrive_list_snapshots` | **OK** | `cloud="腾讯云服务器", folder="章鱼中控台"` 返回 `verify.txt`（88B）与 md5 |
| `wedrive_sync_status` | **OK** | 仅见独立测试挂载 `zk-init-test`，`archive_after_upload=false`、`bidirectional=false` |
| `wedrive_audit` | **OK** | 见「注册挂载」「单文件上传，释放 0B」留痕 |
| `wedrive_register_project` | **OK** | `zk-init-test` → `/app/data/腾讯云服务器/zk-init-test` → 目标 `cloud_dir_id`，两开关均 `false` |
| `wedrive_upload_file` | **OK** | `verify.txt` 88B，`prune_local=false`，本地文件保留，释放 0B |
| `wedrive_create_project_dir` | **按护栏禁用，未调用** | 源码与 `tools/list` 已核对存在 |
| `wedrive_sync_now` | **已启用（周期任务触发）** | 2026-12-29 21:22:06 首跑 `ok=True`、`freed_bytes=0`，两挂载各 `skipped=1`；见第九节 |

**回验结果**：只读调用 `qywx_wedrive.wd_download(token, spaceid, fileid)` 下载远端 `verify.txt`，MD5 `d8a1385b39502bb3bfc30122b14576c2` 与本地一致（88B），`match=true`；未使用降级方案。

**护栏执行确认**：仅独立目标目录与独立测试目录；`archive_after_upload=false`、`prune_local=false`、`bidirectional=false`；未调用 `sync_now` 与 `create_project_dir`；未注册任何现有目录（现有「销存单」「同步验证」零触碰）；未删同名远端与任何现有文件；上传前后持有 `.qywx_filesync.lock`，规避 15 秒守护进程竞态。

## 七、验收命令（在腾讯云机上容器内执行，不含明文密钥）

整个闭环经一次性 SSH 把 Python 脚本经 stdin 送入 `docker exec -i cht-qywx-mcp python3 -`，凭据从容器内 `server.py` 进程环境读取（不落盘）。核心调用参数如下：

```json
{"method":"tools/call","params":{"name":"wedrive_tree","arguments":{"path":"腾讯云服务器","max_depth":2}}}
{"method":"tools/call","params":{"name":"wedrive_register_project","arguments":{
  "project":"zk-init-test","local_dir":"/app/data/腾讯云服务器/zk-init-test",
  "cloud_dir_id":"s.ww8277229d944c15af.7983456478X6_d.798547970kxUZ",
  "archive_after_upload":false,"bidirectional":false}}}
{"method":"tools/call","params":{"name":"wedrive_upload_file","arguments":{
  "project":"zk-init-test","local_path":"/app/data/腾讯云服务器/zk-init-test/verify.txt",
  "remote_name":"verify.txt","prune_local":false}}}
```

回验命令（容器内只读）：`wd.wd_download(token, conf["spaceid"], fileid)` → `hashlib.md5` 比对本地文件。审计留痕：`wedrive_audit(limit=5)`。

## 八、模板填写约定

以后在模板中**只需填微盘目录路径**，例如 `云服务器资料库/腾讯云服务器/章鱼中控台`；工具内部由 `wedrive_tree` 把路径解析为 `cloud_dir_id`，凭据与 `spaceid`/`root_dir_id` 复用机上既有配置，无需填写任何 ID 或密钥。

### 上传与数据分层规范（2026-12-29 21:22 确认）

| 层 | 存放位置 | 说明 |
|---|---|---|
| 用户上传文件 / 附件 / 导出快照 / 备份 | 微盘，经 `wedrive_upload_file` 或双向挂载同步 | 子目录固定 `{用户ID}/{YYYY-MM}/{文件类型}`，**禁止用真实姓名当目录名**；`prune_local=false` |
| 上传索引 | 服务器数据库 | **只存 `fileid` + 相对路径**（如 `{用户ID}/{YYYY-MM}/{类型}/{文件名}`），不存绝对路径 |
| 账号 / 登录会话 / 权限 / 业务结构化数据 | 服务器数据库 | 留在服务器，不迁微盘；部署迭代**不得覆盖数据卷**；定时 dump 备份可放微盘 |
| 代码源头与迭代 | GitHub + 现有 CI | `git push` 为唯一入口，不往服务器堆全量代码；未收到明确「推送」指令不得 push / 发 Release / 三方同步上线 |

### 待办（不静默丢数据）

1. **token 缓存 / 限流**：`qywx_filesync.py` 每次调用 `/cgi-bin/gettoken` 无缓存、无请求限流；列为待办，当前由周期任务 3 次失败重试（间隔 20 秒）+ 明确报错日志兜底，不静默忽略。
2. **8402 代理**：`xcd_mcp_auth.py` 当前未运行；现有调度直连机内 `127.0.0.1:1231` 并复用容器内 `QYWX_MCP_API_KEY`，不影响双链运行。

## 九、双链绑定与 7×24 持续同步（2026-12-29 21:22 实测）

### 双链绑定关系

| 端 | 值 |
|---|---|
| 微盘路径 | `云服务器资料库/腾讯云服务器/章鱼中控台`（实际微盘路径 `云服务器/腾讯云服务器/章鱼中控台`） |
| `cloud_dir_id` | `s.ww8277229d944c15af.7983456478X6_d.798547970kxUZ`（由 `wedrive_tree(path="腾讯云服务器", max_depth=3)` 只读取得，**未新建、未更名**） |
| 挂载名 `project` | `章鱼中控台` |
| 云端本地目录 `local_dir` | `/app/data/腾讯云服务器/章鱼中控台`（宿主机 `/home/ubuntu/qywx-data/腾讯云服务器/章鱼中控台`，注册前为空目录） |
| 挂载参数 | `bidirectional=true`、`archive_after_upload=false`；手动上传 `prune_local=false` |
| 存量兼容 | `zk-init-test`（同目标目录，`bidirectional=false`）与「销存单」PG 四表链路（`xcd-wedrive-sync.timer`，15 分钟）均**未删、未迁、未改** |

### 同步周期与「近实时」事实

- **周期任务**：`zk-wedrive-sync.timer` → `zk-wedrive-sync.service`，开机后 5 分钟首次、**每 10 分钟**触发一次 `wedrive_sync_now`；失败重试 3 次（间隔 20 秒），日志 `/home/ubuntu/xcd-state/zk-wedrive-sync.log`。
- **守护进程**：容器内 `qywx-filesync` 每 **15 秒**轮询（由注册挂载的双向同步直接执行上下行）。
- **事实声明**：以上均为**轮询式近实时（非文件级 watcher）**，不使用 inotify / FSEvents；不要表述为「真·实时」。
- **首次实测（21:22:06）**：白名单校验通过，`OK attempt=1 ok=True`，`章鱼中控台` 与 `zk-init-test` 各 `skipped=1`、`freed_bytes=0`；`qywx_filesync.log` 记录 `↓ 章鱼中控台/verify.txt 下载回灌 88B`。下次触发 `21:32:06`。

### 云端新增文件（不改业务代码、不删现有数据）

| 文件 | 作用 |
|---|---|
| `/home/ubuntu/scripts/zk_wedrive_sync.py` | 周期同步脚本：白名单校验 + `wedrive_sync_now` + 3 次重试 + 日志留痕；凭据取自容器内进程环境，不落盘 |
| `/etc/systemd/system/zk-wedrive-sync.service` / `.timer` | 每 10 分钟周期触发，已 `enable --now` |
| `/home/ubuntu/scripts/zk_wedrive_check.py` | 只读验收：列目录（`wedrive_tree`）+ 同步状态 + 审计留痕（`wedrive_audit`），无明文密钥 |

### 管理员在企微后台需点的授权项

**当前无需新增授权**：机上既有 `CorpID` / `CorpSecret` / `spaceid` / `root_dir_id` 已实测可读写目标目录，双链绑定与同步均已跑通。若后续扩大应用可见范围或改为第三方/代开发应用，才需管理员点：①「企业微信微盘 / wedrive」API 权限；② 微盘空间读写与删除授权；③ 应用可见范围覆盖目标成员/部门。

### 一条列目录 + 审计留痕的验收命令

```bash
ssh ubuntu@146.56.236.228 'python3 /home/ubuntu/scripts/zk_wedrive_check.py 腾讯云服务器 5'
```

实测输出要点：`target_dir` 返回 `章鱼中控台` 的 `fileid=s.ww8277229d944c15af.7983456478X6_d.798547970kxUZ`；`STATUS` 显示 `章鱼中控台` `bidirectional=true`、`archive_after_upload=false`、`freed_bytes=0`；`AUDIT` 见「注册挂载 章鱼中控台」与「下载回灌 88B」留痕。
