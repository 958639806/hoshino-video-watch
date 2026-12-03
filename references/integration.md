# 接入指南

## QQ 宿主

安装插件后，在对应的 QQ 群配置允许未 @ 的消息进入 OpenClaw，例如设置 `requireMention: false`。插件从可信入站上下文绑定账号、会话、发送人和消息 ID。自动取证使用该消息中的视频附件和 [平台清单](../scripts/platforms.json) 能识别的公开链接。

独立后台会话的任务登记交给 `before_dispatch`，插件给登记设置约 2.5 秒的等待边界。取源、抽帧、转写和读片在后台会话继续。OpenClaw 使用原来的会话路由发布解读。忙时或后台登记失败时，原消息仍能进入正常处理流程。前台工具查询会即时返回取证状态，后台工具能等到当前任务的图片并按用户指定的时间范围复看。

用 `openclaw plugins inspect hoshino-video-watch --runtime` 检查工具注册。主代理按需调用 `hoshino_watch_video`，后台会话使用绑定任务的 `hoshino_video_evidence`。模型需要能读取图像工具结果。若当前 QQ 适配器尚未让附件落盘，转发文件名、封面或只引用历史链接时可能没有画面可读。

## 媒体处理

本地和远端都通过 FFprobe 验证视频流，随后用 FFmpeg 抽取实际画面。短视频会尝试补充切镜附近的帧。长视频使用间隔取样，需要精看动作时可缩小时间范围。平台和内嵌字幕保留时间戳。音频转写在插件宿主执行，依赖管理员配置的 faster-whisper 模型。

获取与复看接受单条视频公开页面。链接下载有 160 MiB 上限，本地视频附件有 512 MiB 上限。失败时返回对应状态，字幕仅在平台公开提供且提取成功时显示。

## 可选的 SSH 节点

节点使用普通 Linux 用户、OpenSSH、同版本仓库源码、Python 3.10+、yt-dlp、FFmpeg 5.1+ 和 FFprobe。插件侧需要 Paramiko。参照 [README 的安装示例](../README.md#自建-ssh-抽帧节点) 为它配置专用密钥、公钥指纹和强制命令。路径里的解释器需要能导入 yt-dlp，也能从环境找到 FFmpeg 和 FFprobe。

SSH 命令仅接受 `hoshino-watch-frames-v1` 形式的请求。服务接收公开 B 站链接，按指定区间取帧，并在临时目录中处理原视频。插件接收图片和带时间戳的清单。启用本地转写时，服务还会发送指定区间的压缩单声道音频。本地转写模型文件留在宿主。

配置完成后可从 Gateway 所在机器运行以下命令。指定一个公开 BV 链接，将路径改为管理员自己的 SSH 配置和新的输出目录。

```sh
.venv/bin/python scripts/ssh_frames.py "$VIDEO_URL" \
  --ssh-config /path/to/private/ssh-config.json --output /path/to/new-evidence \
  --start 2 --end 4 --frames 6
```

## 本地输出检查

```sh
python scripts/inspect_video.py /path/to/video.mp4 --output /path/to/new-evidence --frames 8
```

`evidence.json` 列出图片文件、帧的实际播放时间和字幕时间范围。插件使用同样的清单将画面交给模型。
