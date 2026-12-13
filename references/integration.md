# 接入指南

## QQ 宿主

安装插件后，在对应的 QQ 群配置允许未 @ 的消息进入 OpenClaw，例如设置 `requireMention: false`。插件从可信入站上下文绑定账号、会话、发送人和消息 ID。自动取证使用该消息中的视频附件和 [平台清单](../scripts/platforms.json) 能识别的公开链接。

OpenClaw 2026.12.3 会为每次加载建立独立的插件实例。安装时接受清单声明的会话读取能力，或沿用显式设置的 `plugins.entries.hoshino-video-watch.hooks.allowConversationAccess`，供提示构建和子代理结束钩子使用。

私聊的连续追问依赖适配器提供可信的 `metadata.qqCurrentUserText`、原始消息时间戳和一致的 QQ 私聊路由。适配器也可通过 `metadata.qqMediaShareLinks` 提供单个已确认的 B 站来源。只在同一账号、发送人和私聊内，对五分钟内紧邻的单链接分享和明确请求进行关联。普通同条消息链接无需这些扩展字段。

主工具接受 `sourceIndex` 或本条消息已有的 `url`，两者同时提供时必须一致。后台证据工具只接受序号。没有后台会话接手时，主工具最多等 24 秒。相同来源和取样参数在 30 分钟去重窗口内允许一次显式重读。宿主提供绝对状态目录时，解码和下载使用其下的 `tmp/hoshino-video-watch`，每次任务单独建目录并在结束时清理。

若宿主配置了可选的 `qq-group-owner-guard`，群视频会等待守护的 `canAutoWatchGroupVideo` 授权再自动取源。守护缺失或尚未完整加载时，对应群聊暂停自动读取。普通安装无需额外安装这个守护。

`before_dispatch` 核对群、账号和原消息。在标准适配器上，插件会在钩子内等待子代理登记，从而保留 OpenClaw 绑定的回传目标。适配器提供 `bindPassiveText` 时，插件在后台登记子代理并等待结果。入口选择适配器和标准登记的总等待上限为 2.5 秒。取源、抽帧、转写和读片在后台进行。

标准 QQ 适配器使用 OpenClaw 的 `completionDelivery: "current-requester"` 将解读送回来源会话。如果宿主采用提供 `bindPassiveText` 的定制 QQ 出站适配器，插件会绑定原消息的群、QQ 账号和消息 ID，再由适配器被动回复原消息。插件给该路径的分析留出约 220 秒，并预留 QQ 投递时间。收到确认时记录消息 ID 的存在，投递结果不明确时本次任务只发起一次发送。

用 `openclaw plugins inspect hoshino-video-watch --runtime` 检查工具注册。主代理按需调用 `hoshino_watch_video`，后台会话使用绑定任务的 `hoshino_video_evidence`。模型需要能读取图像工具结果。若当前 QQ 适配器尚未让附件落盘，转发文件名、封面或只引用历史链接时可能没有画面可读。

## 媒体处理

本地和远端都通过 FFprobe 验证视频流，随后用 FFmpeg 抽取实际画面。短视频会尝试补充切镜附近的帧。长视频使用间隔取样，需要精看动作时可缩小时间范围。平台和内嵌字幕保留时间戳。

获取与复看接受单条视频公开页面。链接下载有 160 MiB 上限，本地视频附件有 512 MiB 上限。失败时返回对应状态，字幕仅在平台公开提供且提取成功时显示。

## 语音转写

语音转写默认关闭。配置 `mimoAsrKeyFile` 后，插件优先使用可读字幕，按时间合并重叠的字幕，忽略标记为不完整的轨道。覆盖达到 80% 且最大间隔不超过 12 秒时，`asr.status` 为 `captions_available`。其他有音轨的视频会提取 16 kHz 单声道音频，以最长 60 秒为一段，最多三段同时请求小米。超过 10 秒的片段优先压缩为 MP3，无法压缩时使用 WAV。请求包含音频和识别参数。[小米语音识别接口](https://mimo.mi.com/docs/zh-CN/api/audio/Speech-Recognition)

配置示例见 [README](../README.md#小米-mimo-语音转写)。MiMo 密钥只在 Gateway 读取。B 站 SSH 节点在删除源媒体前提取音轨，按原有协议回传压缩音频。请同步升级节点，旧版节点可能跳过超过 15 分钟的区间。可通过 `start` 和 `end` 指定后续片段。

MiMo 请求共享 65 秒的时间预算，前台工具仍受 24 秒总等待限制。结果以原片时间排序。片段时间表示送去识别的区间。识别结果不完整时会保留已取得的文字并标记 `partial`。如配置了 `asrModel`，MiMo 未返回任何文字时会尝试本地 faster-whisper。缺少可用转写时仍保留画面、字幕和评论。

## 可选的 SSH 节点

节点使用普通 Linux 用户、OpenSSH、同版本仓库源码、Python 3.10+、yt-dlp、FFmpeg 5.1+ 和 FFprobe。插件侧需要 Paramiko。参照 [README 的安装示例](../README.md#自建-ssh-抽帧节点) 为它配置专用密钥、公钥指纹和强制命令。路径里的解释器需要能导入 yt-dlp，也能从环境找到 FFmpeg 和 FFprobe。

SSH 命令仅接受 `hoshino-watch-frames-v1` 形式的请求。服务接收公开 B 站链接，按指定区间取帧，并在临时目录中处理原视频。插件接收图片和带时间戳的清单，也会尝试读取第一页公开评论。评论读取状态单独记录，成功提取的画面仍可使用。启用转写时，服务还会发送指定区间的压缩单声道音频。本地转写模型文件留在宿主。

B 站可能拒绝节点的媒体取源请求。例如 yt-dlp 遇到 HTTP 412 时，该请求会在获取画面前结束。评论接口可用时，仍需以实际取回的画面判断影片内容。

配置完成后可从 Gateway 所在机器运行以下命令。指定一个公开 BV 链接，将路径改为管理员自己的 SSH 配置和新的输出目录。

```sh
.venv/bin/python scripts/ssh_frames.py "$VIDEO_URL" \
  --ssh-config /path/to/private/ssh-config.json --output /path/to/new-evidence \
  --start 2 --end 4 --frames 6
```

## 可选的抖音浏览器节点

浏览器节点使用 Linux、OpenSSH、Python 3.10+ 和可以打开抖音网页的 Chrome 或 Chromium。节点和 Gateway 使用同一发行版本。用专用系统用户运行浏览器及 worker，在节点源码目录安装浏览器取证依赖。

```sh
python3 -m venv .venv
.venv/bin/python -m pip install playwright Pillow
```

在节点专用用户的图形会话中启动浏览器。以下示例使用 Google Chrome 的可执行名称。`$HOME` 是该专用用户的目录。

```sh
umask 077
profile="${XDG_STATE_HOME:-$HOME/.local/state}/hoshino-video-watch/chrome"
install -d -m 0700 "$profile"
google-chrome --user-data-dir="$profile" \
  --remote-debugging-address=127.0.0.1 --remote-debugging-port=19229 \
  --no-first-run 'https://www.douyin.com/'
```

保持专用浏览器进程运行，并在节点上检查调试端口只监听回环地址。Chrome 使用独立配置目录保存抖音的登录状态。站点要求登录时，管理员用节点的图形会话或受保护的远程桌面完成登录。登录过期后可在同一浏览器重新登录。把调试端口留在节点本机，日常的 SSH 取证密钥只授予 worker 命令。参见 [Chrome 调试端口](https://developer.chrome.com/blog/remote-debugging-port?hl=zh-cn)和 [Playwright CDP](https://playwright.dev/python/docs/api/class-browsertype#browser-type-connect-over-cdp)。

如果节点已有仅监听 `127.0.0.1:6080` 的 noVNC，可用管理员 SSH 账号临时把它转发到自己的电脑，再用本机浏览器打开 `http://127.0.0.1:6080/vnc.html` 扫码。按实际环境替换端口和主机名，完成后关闭隧道。

```sh
ssh -N -L 127.0.0.1:6080:127.0.0.1:6080 operator@douyin-worker.example.invalid
```

将 Gateway 的专用公钥放入节点专用用户的 `authorized_keys`，加上 `restrict` 和固定命令。以下路径是部署示例，需替换为节点上解释器和脚本的实际绝对路径。节点的解释器应能导入 `playwright` 和 `PIL`。

```text
restrict,command="/usr/bin/timeout -k 5s 70s /opt/video-watch/.venv/bin/python -B /opt/video-watch/scripts/ssh_douyin_worker.py" ssh-ed25519 <抖音取证专用公钥>
```

节点执行 `hoshino-watch-douyin-v1` 请求，并用同一个浏览器进程逐个处理每次分享。任务另开页面读取并在结束后关闭。SSH 只回传证据清单和图文 JPEG。浏览器配置、登录凭证和调试连接留在节点。

在 Gateway 的 Python 环境安装 `paramiko>=3.3`。创建权限为 `0600` 的抖音专用 SSH JSON，并把它的绝对路径填到插件配置 `douyinSshConfigPath`。下例中的主机公钥记录应事先核验，SSH 私钥留在 Gateway。

```json
{
  "host": "douyin-worker.example.invalid",
  "username": "video-watch",
  "port": 22,
  "known_hosts": "/path/to/private/known_hosts",
  "identity_file": "/path/to/private/douyin_worker_ed25519"
}
```

将下列字段合并到 Gateway 已有的 `plugins.entries.hoshino-video-watch.config`，并保留已有的解释器及 B 站设置。

```json
{
  "douyinSshConfigPath": "/path/to/private/douyin-ssh.json"
}
```

可在 Gateway 上指定一个公开抖音链接和一个尚未创建的输出目录，单独检查 SSH 链路。示例里的配置路径需替换为实际文件，输出目录的上级目录应已存在。

```sh
.venv/bin/python scripts/ssh_douyin.py "$DOUYIN_URL" \
  --ssh-config /path/to/private/douyin-ssh.json --output /path/to/new-evidence
```

检查 `evidence.json` 中的 `comments_status`、`comments` 和 `items`。可读评论是第一页样本，只包含正文和可读到的点赞数。图文图片使用原始序号，个别图片获取失败时可能缺页。评论区为空、需要登录、访问受限和读取失败各有独立状态。普通视频画面和音轨继续走通用取源，按时间范围复看时仅重复视频取证。

## 本地输出检查

```sh
python scripts/inspect_video.py /path/to/video.mp4 --output /path/to/new-evidence --frames 8
```

`evidence.json` 列出图片文件、帧的实际播放时间和字幕时间范围。插件使用同样的清单将画面交给模型。
