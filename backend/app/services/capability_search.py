"""Bounded multilingual fallback matching for the capability catalog."""

from difflib import SequenceMatcher, get_close_matches
import re
from typing import Any
from unicodedata import normalize


TOOL_SEARCH_ALIASES = {
    'desktop_list_files': ('本机文件','列文件','文件树','目录','Windows','macOS','访达','Finder','list files'),
    'desktop_read_file': ('读取本机文件','读文件','Windows','macOS','read file'),
    'desktop_shell_exec': ('本机命令','终端','PowerShell','CMD','Windows','macOS','zsh','bash','shell'),
    "send_im_message": ("发送消息", "发送到飞书", "发到飞书", "发到微信", "微信消息", "飞书消息", "发送图片", "发送文件", "send message", "wechat", "feishu", "lark"),
    "im_channel_status": ("消息渠道状态", "微信绑定", "飞书绑定", "渠道连接", "wechat", "feishu"),
    "feishu_doc_manage": ("飞书文档", "读取飞书文档", "新建飞书文档", "云文档", "feishu document"),
    "feishu_drive_wiki": ("飞书云盘", "飞书云空间", "飞书知识库", "查找飞书文件", "feishu drive wiki"),
    "feishu_bitable_sheets": ("飞书多维表格", "飞书电子表格", "读写单元格", "feishu spreadsheet bitable"),
    "feishu_calendar_manage": ("飞书日历", "飞书日程", "会议安排", "查询飞书日历", "feishu calendar"),
    "feishu_task_manage": ("飞书任务", "飞书待办", "任务清单", "feishu task"),
    "feishu_ecosystem_api": ("飞书审批", "飞书邮件", "飞书通讯录", "飞书会议", "feishu api"),
    "search_stickers": ("搜索表情包", "查找表情", "搜索贴纸", "找个表情", "sticker search"),
    "send_sticker": ("发送贴纸", "发送表情包", "发个表情", "使用表情", "sticker send"),
    "sandbox_validate_web_app": ("验证网页应用", "验证交互应用", "检查应用构建", "web app validation"),
    "sandbox_validate_interaction_contract": ("交互协议校验", "验证双向交互", "应用状态协议"),
    "sandbox_publish_web_app": ("发布交互应用", "发布网页应用", "发布网站", "部署小应用", "网页预览", "publish web app"),
    "artifact_publish_card": ("发布卡片", "归档产物", "保存交互卡片", "发布作品"),
    "canvas_emit_magic_card": ("生成交互卡片", "网页卡片", "html卡片", "互动内容"),
    "canvas_emit_trusted_component": ("原生交互组件", "生成学习卡片", "选择题卡片"),
    "ui_stream": ("流式图文", "展示图表", "原生文档", "交互排版"),
    "lg_scheduled_tasks": ("暂停自动任务", "定时任务", "自动化任务", "设置提醒", "定时发送", "周期任务"),
    "sandbox_delete_file": ("删除文件", "删除临时文件", "移除文件", "清理文件", "删除草稿"),
    "sandbox_append_file": ("追加内容", "追加文本", "文件末尾", "续写文件"),
    "sandbox_subagent": ("委派子任务", "启动子代理", "并行任务", "创建子任务"),
    "sandbox_subagent_cancel": ("取消子任务", "停止子任务", "终止子代理", "取消委派"),
    "sandbox_subagent_control": ("暂停子任务", "继续子任务", "接管子任务"),
    "sandbox_subagent_retry": ("重试失败任务", "重新执行子任务", "重跑子代理"),
    "sandbox_subagent_status": ("查询子任务状态", "子代理进度", "子任务结果"),
    "sandbox_subagent_wait": ("等待子任务", "等待子代理", "等待并行任务"),
    "sandbox_video_info": ("视频信息", "视频时长", "分辨率", "帧率", "视频元数据"),
    "transcribe_audio": ("ASR", "转写音频", "语音转文字", "音频识别", "录音转写", "音频转录", "speech to text", "transcription"),
    "sandbox_transcribe_audio": ("ASR", "转写音频", "语音转文字", "音频识别", "沙箱录音", "音频转录"),
    "sandbox_notebook": ("持久计算", "交互计算", "python内核", "笔记本计算"),
    "sandbox_todo": ("任务清单", "待办列表", "任务进度"),
    "sandbox_download": ("下载文件", "下载公开资料"),
    "sandbox_git": ("本地版本管理", "提交代码", "查看代码差异"),
    "get_provider_balance": ("查看余额", "账户余额", "剩余金额", "余额查询"),
    "get_usage_summary": ("使用费用", "花了多少钱", "用量统计", "消费记录"),
    "list_usage_events": ("消费明细", "费用明细", "用量记录"),
    "list_budget_policies": ("预算策略", "预算规则", "查看预算"),
    "get_budget_status": ("预算剩余", "预算状态", "超出预算"),
    "list_budget_alerts": ("预算告警", "费用告警"),
    "acknowledge_budget_alert": ("确认预算告警", "处理费用告警"),
    "get_alert_email_config": ("告警邮箱", "邮件通知配置"),
    "get_provider_balance_query_config": ("余额查询配置", "账户余额接口"),
    "list_manual_prices": ("手动定价", "模型价格", "自定义价格"),
    "list_providers": ("服务商列表", "模型供应商", "已配置模型"),
    "list_provider_models": ("模型清单", "服务商模型", "可用模型"),
    "get_model_capabilities": ("模型能力", "支持的模型参数"),
    "get_functional_model_defaults": ("默认模型", "模型路由", "功能模型"),
    "probe_provider": ("测试服务商", "测试连接", "连通性检查"),
    "refresh_provider_models": ("刷新模型", "重新发现模型"),
    "validate_provider_default_models": ("检查默认模型", "验证模型配置"),
    "refresh_models_dev_snapshot": ("更新模型目录", "刷新模型能力库"),
    "list_settings": ("设置列表", "查看所有设置"),
    "get_setting": ("读取设置", "查看配置项"),
    "get_memory_policy": ("记忆策略", "记忆开关"),
    "reindex_memory_embeddings": ("重建记忆索引", "重新生成向量"),
    "rename_conversation": ("重命名聊天", "修改聊天标题"),
    "list_plugins": ("插件列表", "扩展列表"),
    "component_list": ("组件列表", "可信组件"),
    "get_local_probe_policy": ("本地技能扫描", "技能探测配置"),
    "refresh_mcp_server": ("刷新mcp服务", "重新发现工具"),
    "get_secret_store_status": ("密钥存储状态", "凭据服务状态"),
    "list_secret_labels": ("密钥引用", "凭据标签"),
}

_CJK = re.compile(r"[\u4e00-\u9fff]+")
_ASCII_WORD = re.compile(r"[a-z][a-z0-9_]+")


def normalize_capability_text(text: str) -> str:
    return normalize("NFKC", text).casefold()


def _cjk_bigrams(text: str) -> set[str]:
    return {
        run[index:index + 2]
        for run in _CJK.findall(text)
        for index in range(len(run) - 1)
    }


def fuzzy_capability_match(query: str, descriptor: dict[str, Any]) -> tuple[int, list[str]]:
    """Use CJK bigram coverage and conservative ASCII edit similarity.

    One shared Chinese character or one shared bigram in a longer question is
    insufficient. Explicit trigger/negative routing is scored by the caller.
    """
    fields = [
        descriptor.get("name", ""), descriptor.get("title", ""),
        descriptor.get("summary", ""), descriptor.get("when_to_use", ""),
        descriptor.get("function_name") or "",
        *descriptor.get("keywords", []), *descriptor.get("trigger_phrases", []),
    ]
    text = normalize_capability_text(" ".join(str(field) for field in fields))
    score = 0
    matched: list[str] = []
    query_grams = _cjk_bigrams(query)
    shared = query_grams & _cjk_bigrams(text)
    if len(shared) >= 2 and len(shared) / len(query_grams) >= 0.25:
        score += round(12 * len(shared) / len(query_grams))
        matched.append("cjk:" + ",".join(sorted(shared)[:6]))

    words = set(_ASCII_WORD.findall(text))
    words.update(part for word in tuple(words) for part in word.split("_") if len(part) >= 4)
    for token in dict.fromkeys(_ASCII_WORD.findall(query)):
        if len(token) < 4 or token in text:
            continue
        candidates = [
            word for word in words
            if abs(len(word) - len(token)) <= max(1, len(token) // 4)
        ]
        closest = get_close_matches(token, candidates, n=1, cutoff=0.82)
        if closest:
            similarity = SequenceMatcher(None, token, closest[0]).ratio()
            score += round(20 * similarity)
            matched.append(f"fuzzy:{token}~{closest[0]}")
    return min(score, 28), matched
