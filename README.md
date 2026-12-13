# 星野看视频

一个支持 QQ 群聊和私聊的 OpenClaw 插件。群友发来视频附件或支持的视频链接时，插件自动抽取带时间戳的实际画面，结合可获得的字幕和转写生成简短解读。单独发视频或链接即可触发，无需 @、关键词或提问。

## 工作方式

- QQ 入站事件提供当前消息的附件和链接。模型可以用序号或这条消息里已有的完整链接选择来源。相同的工具调用重复经过钩子时，只消费一次绑定。
- 私聊中，若适配器能确认用户原文，分享单条链接后五分钟内紧接着发“帮我看看”，也可读取刚才的视频。中间有其他消息、来源不唯一或身份不符时，请把链接和问题发在同一条消息里。
- 没有后台会话接手时，工具最多等 24 秒取得画面，超时后会取消这次读取。快速复看可复用预取结果，已过期或已取走的结果允许再读取一次。
- 群聊完成任务登记后，取源、抽帧、转写和视觉分析在独立后台会话运行。标准 QQ 适配器由 OpenClaw 送回来源会话。提供 `bindPassiveText` 的可选 QQ 适配器可直接回复原消息。任务等待时间取决于视频可用性、后台负载与模型响应。
- 模型收到实际 JPEG 和帧的播放时间。感兴趣的片段可以指定起止秒数和帧数复看。长视频使用间隔取样，快速变化可能需要缩小时段。
- 支持平台和内嵌字幕。字幕不足时可以让小米 MiMo ASR 转写音轨，也可以使用本地 faster-whisper。无法获取媒体时，插件会报告读取状态。
- 自建 B 站 SSH 节点可读取第一页公开评论，抖音浏览器节点也可读取第一页公开评论及图文图片。星野按画面和字幕核对相关评论，并标明评论提供的背景或观点。

## 支持的来源

| 来源 | 获取方式 |
| --- | --- |
| QQ 视频附件 | 宿主读取 QQ 适配器提供的本地附件，通过 FFprobe 和 FFmpeg 检测、解码。 |
| 哔哩哔哩、b23 短链 | 默认使用通用下载。可将公开链接交给自建 SSH 节点取源、抽帧和读取公开评论，支持链接里的分 P。 |
| 抖音公开视频、图文笔记、`v.douyin.com` 短链 | 视频优先从抖音精选公开播放器取源。启用自建浏览器节点后，可额外读取图文图片和第一页公开评论。 |
| YouTube、Vimeo、TikTok、Wikimedia Commons | 使用公开链接获取媒体和平台提供的可用字幕。 |

平台支持范围以 [`scripts/platforms.json`](scripts/platforms.json) 为准。登录、DRM、仅 HLS 或其他播放限制可能导致链接无法读取。

## 安装

准备 OpenClaw 2026.12.3 或更新版本、已启用的 QQ 频道、能读取图片工具结果的视觉模型、Node.js 24、Python 3.10+、FFmpeg 5.1+ 与 FFprobe。FFmpeg 和 FFprobe 可从 `PATH` 查找，也可通过 `FFMPEG` 和 `FFPROBE` 指定。

在仓库根目录运行下列命令。示例使用类 Unix shell。

```sh
python3 -m venv .venv
.venv/bin/python -m pip install yt-dlp
openclaw plugins install --link .
```

将下列入口合并到 OpenClaw 配置，并把解释器路径换成 Gateway 所在机器的实际路径。若已有 `plugins.allow`，将 `hoshino-video-watch` 加入现有列表。

```json
{
  "plugins": {
    "entries": {
      "hoshino-video-watch": {
        "enabled": true,
        "hooks": { "allowConversationAccess": true },
        "config": {
          "pythonPath": "/path/to/hoshino-video-watch/.venv/bin/python",
          "biliMode": "direct"
        }
      }
    }
  }
}
```

QQ 频道须把未 @ 的群消息交给 Gateway。按需在相应群组配置 `requireMention: false`。安装后可通过 CLI 检查工具及钩子注册情况。有关配置生效方式，见 [OpenClaw 插件文档](https://docs.openclaw.ai/plugins/manage-plugins)。

```sh
openclaw plugins inspect hoshino-video-watch --runtime
```

### 小米 MiMo 语音转写

把小米开放平台的 API 密钥单独存入 Gateway 服务账号可读的文件，文件内容仅含密钥值。在 Linux 或 macOS 上，文件由服务账号持有，权限设为 `0600`。在 Windows 上将读取权限限制给服务账号。将以下配置合并到 `plugins.entries.hoshino-video-watch.config`，填写本机绝对路径。

```json
{
  "mimoAsrKeyFile": "/path/to/private/mimo-asr.key"
}
```

启用后，插件会检查选定区间的字幕。字幕缺失、有效覆盖不足 80% 或连续空缺超过 12 秒时，Gateway 将视频音轨分段发送到小米的 `mimo-v2.5-asr` 接口。单次最多转写所选区间的前 15 分钟。模型结合时间范围、画面、转写和可用评论回答。详见 [语音转写配置](references/integration.md#语音转写)。

### 本地语音转写

在插件使用的 Python 环境安装 `faster-whisper`，再将插件配置 `asrModel` 设为已有模型目录的绝对路径。单次识别至多 15 分钟。两项都配置时，MiMo 未能返回可用文字会触发本地转写。

### 自建 SSH 抽帧节点

如果 B 站视频适合在另一台机器取源，可将 `biliMode` 改为 `ssh-frames`，在插件使用的 Python 环境安装 `paramiko>=3.3`，再把 `sshConfigPath` 指向私有配置文件。节点运行公开仓库中的同版本 worker，按请求返回带时间戳的图片、可用的字幕、第一页公开评论样本，以及启用转写时所选时段的单声道音频。完整视频在节点的临时目录内处理。SSH 配置建议使用专用密钥、核验主机公钥，并将公钥限制为 worker 命令。

在支持 OpenSSH 的 Linux 节点部署同一版本源码，准备 Python 3.10+、`yt-dlp`、FFmpeg 和 FFprobe。Gateway 只提交抽帧请求，worker 由节点管理员安装。

在节点服务账号的 `authorized_keys` 中，给这把专用公钥加上以下限制。将命令中的解释器和脚本路径改成节点上的实际绝对路径，再填入专用公钥。

```text
restrict,command="/opt/video-watch/.venv/bin/python -B /opt/video-watch/scripts/ssh_channel.py" ssh-ed25519 <专用公钥>
```

在 Gateway 上创建只对服务账号可读的私有 JSON。将该文件的绝对路径填到插件的 `sshConfigPath`。

```json
{
  "host": "video-worker.example.invalid",
  "username": "video-watch",
  "port": 22,
  "known_hosts": "/path/to/private/known_hosts",
  "identity_file": "/path/to/private/video_worker_ed25519"
}
```

`known_hosts` 应来自已核验的节点主机公钥。`identity_file` 指向 Gateway 上的专用私钥文件。

节点部署及配置详见 [接入说明](references/integration.md)。

### 自建抖音浏览器节点

准备一台可访问抖音的 Linux 节点，用专用系统用户运行带独立配置目录的 Chrome 或 Chromium。需要登录时，由管理员在节点浏览器里完成扫码，浏览器配置目录可保留登录状态，直到抖音会话失效。

在 Gateway 的 Python 环境安装 `paramiko>=3.3`，给抖音节点配置独立的 SSH 取证密钥，并将插件的 `douyinSshConfigPath` 指向对应的私有 SSH JSON。可与 B 站抽帧同时启用。首次查看抖音分享时，普通视频取源和浏览器取证在后台并行开始。浏览器远端不可用时，仍可返回普通途径已取得的画面。

浏览器启动、受限 SSH 命令、配置和验收步骤见 [抖音浏览器节点接入指南](references/integration.md#可选的抖音浏览器节点)。

## 测试

```sh
node --test tests/*.test.mjs
python3 -B -m unittest discover -s tests
```

媒体测试需要本机可访问 FFmpeg 和 FFprobe。语音测试需要已有模型，可通过 `HOSHINO_WATCH_PYTHON` 和 `HOSHINO_WATCH_ASR_MODEL` 提供解释器和模型目录。测试使用本地夹具和模拟的 QQ 入站事件。

## 许可

MIT。设计参考了 [dsh-bili-eyes](https://github.com/QiuYeDx/dsh-bili-eyes) 与 [video-watch-plus](https://github.com/xinhailaopo/video-watch-plus)。
