---
name: media-processing
description: 音视频元信息、转码、抽取音频、抽帧与媒体报告。
---

# 音视频处理

## When to use

- 用户上传或引用了音视频文件（`.mp3/.wav/.m4a/.mp4/.mov/.webm` 等），需要**读元信息、转码、抽音频、抽帧、做媒体报告**。
- 需要把录音/音频归一化后交给 `sandbox_transcribe_audio`（宿主 ASR 桥）转录。

## 决策顺序

调用 `lg_skill_run_script`，设置 `skill_key="media-processing"` 和 `cwd_mode="workspace"`。先确认会话中的实际文件路径。`script_path` 填完整包内路径，例如 `scripts/media_info.py`，`argv_extra` 填 `["--input", "outputs/sample.mp4"]`，将示例替换为真实路径。抽音频时用 `scripts/extract_audio.py` 并补齐 `--output` 和输出路径。

1. 先 `media_info.py` 用 ffprobe 看格式/编码/时长/流，决定能否处理。
2. 转录准备：`extract_audio.py --sample-rate 16000 --channels 1` 归一化，再走宿主 ASR（不在此 Skill 内联网）。
3. 转码：`extract_audio.py --format mp3` 等。
4. 抽帧/截图：`extract_frames.py`（视频按时间/频率截取 PNG）。
5. 汇总报告：`media_report.py` 输出结构化 JSON（供下游展示/入库存档）。

## 微信发送与下载兜底

- 用户明确要求通过微信发送时，普通文件使用原生文件附件，音频会尝试原生 SILK 语音。
- 当前 iLink 实测会接受 voice_item 并返回消息 ID，但微信客户端可能没有语音气泡。系统同时补发音频文件，确保录音或合成语音可取用。根据工具结果的 delivery_method 说明实际发送形式，audio_file_backup 表示音频文件备份，share_link 表示下载链接。
- 音频附件或普通文件发送失败时，渠道自动使用限时文件分享链接兜底。使用系统生成的链接，链接的 Origin 来自「工具与扩展 → 沙箱 → 子应用预览域名」。
- 按已配置的预览 Origin 生成链接。localhost 链接会提示在 LearnGraph 服务所在设备打开，手机或其他设备需要能访问的预览域名。分享链接有效期为 24 小时。
- 接口接受只表示微信服务接收了请求。只有微信客户端实际收到并可播放或下载，才能确认到达。
- 发送返回只有 message_id 也属于有效接收回执。系统使用微信的消息 ID 记录结果，避免成功消息被重复重试。

## 脚本索引

| 脚本 | 用途 |
|---|---|
| `media_info.py` | ffprobe 流/格式元信息 |
| `extract_audio.py` | 抽音频/转码/归一化（ffmpeg） |
| `extract_frames.py` | 视频抽帧为 PNG（ffmpeg） |
| `media_report.py` | 元信息 + 指纹 + 摘要 → JSON 报告 |

## 组合路线

```text
视频 ──media_info──> 流信息
录音 ──extract_audio(16k mono)──> wav ──> sandbox_transcribe_audio（宿主 ASR）
视频 ──extract_frames──> 关键帧 PNG
音视频 ──media_report──> report.json
```

## 安全与限制

- 离线运行；`ffmpeg/ffprobe` 来自镜像。
- 转录由宿主 ASR 桥完成，本 Skill 只做预处理；不在这里放密钥或联网。
- 超大媒体用 `--ss/--t` 限定片段，避免 wall-time 180s 超时。
- 不支持的编码/损坏文件如实报告，不编造信息。

## 详细说明

组合配方见 `references/best-combinations.md`，输入/输出契约见 `references/input-output-contract.md`，常见失败见 `references/troubleshooting.md`。每个脚本的完整用法见 `scripts/*.md`。
