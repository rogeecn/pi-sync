# @rogeecn/pi-sync

用一个私有 Git 仓库，在多台机器之间同步 Pi 插件列表、自定义扩展、技能和配置。同步由 `/sync` 命令手动触发。启动 Pi 时不会自动拉取、推送或监听文件变化。

> **只绑定你信任的私有仓库。** `auth.json`、`mcp-auth.json`、令牌和插件配置可能包含密钥。选中的敏感信息会原样写入 Git，不做脱敏或额外加密。仓库读者可以查看这些内容及其历史版本。恢复前也请确认仓库中的扩展代码可信。

## 核心设计

- **插件列表与配置彻底拆分**：可安装的 Pi 插件清单独立存放在仓库根目录的 `packages.json`，`agent/settings.json` 不再混入 `packages` 字段；`scan`、`push`、`pull` 均分开提供**插件勾选列表**与**配置文件勾选列表**。
- **逐个插件勾选 + 增量合并**：每台机器都可以自由勾选要同步或安装的插件。拉取时采用**增量合并**——只安装/更新你勾选的远端插件，保留本机独有的其他插件（包括本地开发路径与 `@rogeecn/pi-sync` 自身）。
- **严格过滤会话与日志/备份**：自动忽略 `*.jsonl`、`*.ndjson`、`*.log`、`*.log.*`、`*.bak`、`*.bak.*`、`*.backup`、`*.old`、`*.orig`、`*.tmp`、`*.swp`、`*~`、`*.sqlite*`、`*.db*`、`*.mdb`、缓存目录以及仅含会话/运行时数据的目录；混合目录（如 `context-prune/`）只同步配置，拉取时保留本机会话和缓存文件。

## 安装

先安装 Git，并确保当前账户能读写用于存放配置的私有仓库。以下安装方式任选一种：

```bash
# npm 包（推荐）
pi install npm:@rogeecn/pi-sync

# Git 仓库
pi install git:github.com/rogeecn/pi-sync

# 本地源码目录
pi install /path/to/pi-sync
```

如果 Pi 已经打开，执行 `/reload` 加载扩展。安装扩展使用的源码地址和下文存放个人配置的私有仓库是两个不同的地址。

## 快速上手

### 第一台机器

1. 创建一个空的 **Private** Git 仓库。把下方示例中的 `user/pi-config` 换成自己的仓库。
2. 在 Pi 中执行初始化命令，确认仓库为私有且可信：

```text
/sync init git@github.com:user/pi-config.git --branch main
```

3. 依次在两个独立列表中逐项确认：
   - **插件列表（`packages.json`）**：默认勾选 `npm:` / `git:` 等可跨机安装的插件，默认忽略本机绝对/相对路径插件。
   - **配置文件列表（`sync-manifest.json`）**：默认勾选核心配置、凭据、插件配置及 `extensions/`、`skills/`、`prompts/`、`themes/` 子项；默认忽略会话、日志、备份与缓存。
   - 操作键：`↑` / `↓` 或 `k` / `j` 移动，空格轮换 `[+]`（同步）/ `[-]`（忽略）/ `[ ]`（暂不决定），或直接按 `i` / `x` / `u`，Enter 提交，Esc 取消。
4. 确认 **Initial Push**，将 `packages.json`、`sync-manifest.json` 与所选配置文件推送到私有仓库。

> **凭据默认勾选**，不希望上传时请按 `x`。软链接会复制目标的实际内容（自动跳过 `.git`、`node_modules` 与运行时文件）。

### 新机器一键还原

在新机器上安装扩展并确保 Git 可访问同一私有仓库，执行：

```text
/sync init git@github.com:user/pi-config.git --branch main
```

检测到远端已有 `sync-manifest.json` 或 `packages.json` 后，自动进入还原流程：
1. **恢复配置文件**：远端新增文件自动恢复；已有本机文件冲突或远端删除时，可逐项选择备份后覆盖/删除或跳过。
2. **勾选要安装的插件**：列出远端 `packages.json` 中本机尚未安装（或版本有更新）的插件，逐个勾选确认后增量写入本机 `settings.json`（保留本机原有其他插件），并自动执行 `pi update --extensions` 完成安装。
3. 文件有变更或插件安装成功后，自动执行 `/reload` 使配置与插件立即生效。

## 日常使用

| 命令 | 用途 |
| --- | --- |
| `/sync` | 打开操作菜单 |
| `/sync init [repoUrl] [--branch <branch>] [--force]` | 初始化或重新绑定私有仓库，省略地址时交互输入 |
| `/sync scan` | 分别扫描未管理的插件与配置文件，更新清单后用 `/sync push` 发布 |
| `/sync status` | 获取远端提交信息，分别展示插件（`packages.json`）与配置文件差异 |
| `/sync pull` | 快进本地镜像，恢复远端配置并勾选安装新增/更新的插件 |
| `/sync push [message...]` | 分别勾选要推送的配置文件变更与插件列表变更，可附提交说明 |
| `/sync help` | 查看命令帮助 |

```text
/sync status
/sync pull
/sync scan
/sync push 更新主题和插件
```

- `/sync status` 不会推进本地镜像；远端有新提交时推送会被拦截，请先 `/sync pull`。
- 推送时，**默认勾选已同步且仅本地修改的配置**（含凭据文件）。内容相同的配置会跳过。新增、删除、冲突配置和插件列表变更默认不勾选。按空格逐项勾选，或按 `a` 一键切换所有安全项（自动排除冲突配置、本机路径插件和「仅远端存在」的插件）。
- 如果本地已提交但因网络原因推送失败，恢复网络后直接再执行 `/sync push` 即可重试。

## 文件布局

私有配置仓库结构清晰明了：

```text
packages.json          # 独立插件安装清单（与配置解耦）
sync-manifest.json     # 配置文件同步/忽略清单、忽略插件清单与 settings 噪声键
agent/
├── settings.json      # 已剥离 packages 与本机噪声字段
├── pi-fusion.json
└── skills/
    └── demo/
        └── SKILL.md
```

本机工作目录位于 `~/.pi/agent/.pi-sync/`（可通过 `PI_CODING_AGENT_DIR` 指定）：

```text
~/.pi/agent/.pi-sync/
├── config.json        # 私有仓库地址、分支、创建时间
├── state.json         # 上次同步时间及各配置项的基准哈希
├── repo/              # 本地 Git 镜像
│   ├── packages.json
│   ├── sync-manifest.json
│   └── agent/
└── backups/           # 覆盖或删除前按批次备份，默认保留最近 20 批
    └── YYYYMMDD-HHMMSS-mmm/
```

拉取报告会显示本次备份目录；需要回退时，可从该目录按原相对路径复制文件。

### `settings.json` 的特殊处理

- 同步 `agent/settings.json` 时，始终剥离 `packages` 字段以及 `settingsIgnoreKeys`（默认包含 `lastChangelogVersion`、`extensionChangelogVersions`、`radiusIntroShown`）。
- 拉取 `settings.json` 时，保留本机已有的噪声字段与全部本机 `packages`；插件列表的增改由 `packages.json` 独立按勾选增量合并，互不干扰。
