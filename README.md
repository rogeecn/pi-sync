# @rogeecn/pi-sync

用一个私有 Git 仓库，在多台机器之间同步 Pi 插件、技能和配置。同步由 `/sync` 命令手动触发。启动 Pi 时不会自动拉取、推送或监听文件变化。

> **只绑定你信任的私有仓库。** `auth.json`、`mcp-auth.json`、令牌和插件配置可能包含密钥。选中的敏感信息会原样写入 Git，不做脱敏或额外加密。仓库读者可以查看这些内容及其历史版本。恢复前也请确认仓库中的扩展代码可信。

## 安装

先安装 Git，并确保当前账户能读写用于存放配置的私有仓库。以下安装方式任选一种。Git 和 npm 方式需要对应的软件包已发布。

```bash
# 本地源码目录
pi install /path/to/pi-sync

# 扩展的 Git 仓库，按实际地址替换
pi install git:github.com/rogeecn/pi-sync

# npm 包
pi install npm:@rogeecn/pi-sync
```

如果 Pi 已经打开，执行 `/reload` 加载扩展。安装扩展时使用的源码地址和下文存放个人配置的私有仓库是两个不同的地址。

## 快速上手

### 第一台机器

1. 创建一个空的 **Private** Git 仓库。把下方示例中的 `user/pi-config` 换成自己的仓库。
2. 在 Pi 中执行初始化命令，确认仓库为私有且可信。

```text
/sync init git@github.com:user/pi-config.git --branch main
```

3. 在扫描列表中逐项确认。`[+]` 表示同步，`[-]` 表示忽略，`[ ]` 表示暂不决定。按 `↑` / `↓` 或 `k` / `j` 移动，空格轮换状态，也可以直接按 `i`、`x`、`u`。按 Enter 提交，Esc 取消。
4. 确认 **Initial Push**，将所选内容和同步清单推送到私有仓库。

扫描会将核心配置、凭据和插件数据列为推荐项，默认忽略会话、缓存、日志等运行时文件。`extensions/`、`skills/`、`prompts/`、`themes/` 下的项目可以单独勾选。**凭据默认勾选**，不希望上传时请按 `x`。软链接会复制目标的实际内容，目标即使位于 Pi 目录之外也会被读取。

### 新机器一键还原

在新机器上安装扩展，确保 Git 可以访问同一个私有仓库，再执行同一条命令。

```text
/sync init git@github.com:user/pi-config.git --branch main
```

检测到已有的 `sync-manifest.json` 后，Pi 会直接进入还原流程。远端新增的文件会自动恢复。已有本机配置与远端不同，或远端删除了文件时，可以选择备份后覆盖、删除或跳过。跳过会保留本机内容。恢复的软链接是普通文件或目录，内容未变化的本机软链接会保留。

首次还原后只要 `settings.json` 中有软件包，扩展就会运行 `pi update --extensions`。后续拉取仅在软件包来源集合变化时执行更新。写入或删除文件、成功更新软件包后，Pi 会自动重新加载。如果全部跳过且没有成功更新软件包，Pi 会保持当前会话。

## 日常使用

| 命令 | 用途 |
| --- | --- |
| `/sync` | 打开操作菜单 |
| `/sync init [repoUrl] [--branch <branch>] [--force]` | 初始化或重新绑定私有仓库，省略地址时交互输入 |
| `/sync scan` | 发现未管理的文件，更新本地同步清单，随后用 `/sync push` 发布 |
| `/sync status` | 获取远端提交信息，查看本地镜像的领先或落后数量、文件差异和待管理项目 |
| `/sync pull` | 快进本地镜像，应用远端变化，逐项处理冲突和远端删除 |
| `/sync push [message...]` | 勾选要推送的本机变化，可附提交说明 |
| `/sync help` | 查看命令帮助 |

```text
/sync status
/sync pull
/sync scan
/sync push 更新主题和技能
```

`/sync status` 不会推进本地镜像。文件差异基于当前镜像计算。远端有新提交时，推送会被阻止，请先运行 `/sync pull`。

拉取时，仅本机修改过的文件会保留。推送时按空格切换当前项，按 `a` 批量切换非冲突项，按 Enter 确认。取消勾选机器专属配置即可保留两端差异。冲突项默认不勾选，主动勾选会覆盖远端版本。

如果本地已提交但推送因断网失败，恢复连接后再运行 `/sync push` 即可重试。`--force` 会在新仓库克隆成功后替换本地镜像并重置同步状态，未推送的镜像改动会丢失。重新绑定前请先检查 `/sync status`。

## 文件布局

私有配置仓库只需要同步清单和选中的内容。下方是一个示例。

```text
sync-manifest.json
agent/
├── settings.json
├── pi-fusion.json
└── skills/
    └── demo/
        └── SKILL.md
```

本机默认使用 `~/.pi/agent/`，也可以通过 `PI_CODING_AGENT_DIR` 指定。同步工作目录不会被扫描。

```text
~/.pi/agent/.pi-sync/
├── config.json        # 私有仓库地址、分支、创建时间
├── state.json         # 上次同步时间及各项目的基准哈希
├── repo/              # 本地 Git 镜像
│   ├── sync-manifest.json
│   └── agent/
└── backups/           # 覆盖或删除前按批次备份，默认保留最近 20 批
    └── YYYYMMDD-HHMMSS-mmm/
```

拉取报告会显示本次备份目录。需要回退时，可从该目录按原相对路径复制文件。备份也可能包含敏感配置，请妥善保护本机目录。

### `settings.json` 的特殊处理

清单中的 `include` 和 `ignore` 分别记录同步和忽略的相对路径。`settingsIgnoreKeys` 默认包含 `lastChangelogVersion`、`extensionChangelogVersions` 和 `radiusIntroShown`。计算差异和推送时会排除这三个顶层字段，拉取时会保留本机已有的值。

为避免重新加载后扩展自行卸载，如果本机 `packages` 中已有 `@rogeecn/pi-sync` 或可识别的本地安装项，而远端未列出它，合并时会补回本机的完整安装项。其他软件包以远端设置为准。
