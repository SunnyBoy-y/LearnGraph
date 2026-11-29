# 对话内原生设置

`settings_search` 查询可展示的设置，`settings_read` 读取当前值，`settings_present` 发表 `native_settings` 控件。`settings_present` 不带 `keys` 时显示分类导航。消息只保存白名单设置键和合法的建议值；实际值、可用选项、权限和版本由认证后的读取接口提供。Agent 模式中的原生设置工具不提交设置。

首批设置包括界面主题、默认对话模式、上下文用量、追问提示、听写润色、回答详细度、工作区默认对话模型、全工作区 CNY 每日费用上限。模型和预算必须点「应用」。预算沿用现有计费策略及 UTC 日界线；不会生成第二套预算。主题和回答风格只写对应字段。密钥和高风险权限不注册为对话控件，仍使用原有专用入口。

`GET /settings/native` 读取当前配置，`PUT /settings/native/{key}` 由用户操作触发。提交校验工作区权限、取值及版本；冲突返回 409，前端重新加载，不自动覆盖。设置和预算写入均沿用原业务审计。公开分享中的控件不可操作，用户点击不会新增对话消息、重新调用模型或使用 Magic Card。

`show_native_widget` 也可以在回复中打开五类配置：记忆策略、功能默认模型、供应商与模型、手工价卡及告警邮件、插件及 Skill。会话记忆策略绑定回复所在会话，可信组件登记和授权链接到扩展中心。凭据只在专用表单提交，本机扫描范围和删除连接需要额外确认；卡片不会保存凭据或自动应用。与这些卡片对应的旧管理工具不再允许模型直接写入。

在 `frontend` 中可先启动 `npx vite --host 127.0.0.1 --port 5198`，再运行 `node scripts/test-native-settings-browser.mjs` 和 `node scripts/test-management-settings-cards-browser.mjs`。浏览器测试使用模拟 HTTP 响应，真实的流式消息、权限、设置持久化和冲突处理由 `backend/tests/api/test_native_settings_http.py` 和 `backend/tests/api/test_settings_management_cards_http.py` 验证。
