# 对话图片搜索与 ImageBlock

## 配置

- 首选复用工作区已启用的 SearXNG 网页搜索连接，也可添加单独的「SearXNG 免费文搜图」连接。实例须开启 JSON 搜索输出及 `images` 分类；无需安装第二个实例。
- Wikimedia Commons 可作为补充来源，在模型供应商设置添加并启用「Wikimedia Commons 开放图库」。结果保留来源页、许可和可用的作者署名。
- OpenAI Responses 原生搜图是可选项。在相应模型能力配置中开启 `native_image_search: true`，并允许本轮联网。ImageBlock 需要图片时才调用该路径；常规文本联网搜索请求不增加图片参数。已有已启用的图片搜索连接排在该路径之前。如果中转不支持原生搜图，保留已有搜图连接或使用无图片降级。

## 消息协议

`ui_stream` 可挂载 `component: "image_block"`；非 Agent 回复可在 `:::ui` 文档里声明 `type: "image_block"` 节点。`image_layout` 支持 `gallery`、`bento`、`image_text`、`comparison`、`figure` 和 `thumbnail`。可设置一个 `query` 搜索主题，也可给 `image_items` 的每个稳定 `id` 指定独立 `query`。不要提交图片 URL 或文件 ID；它们由服务端解析并写入消息。

图片下载复用现有的公网地址校验、固定连接地址、下载上限和栅格解码流程。前端预览只读取有权限的缓存文件，不直接热链。`ui.resource` 沿用 `part.replaced` 事件和原部件 ID 更新资源状态，`resource_revision` 与模型结构修订号分别递增。历史消息读取相同布局和来源。微信与飞书使用已有的文件发送流程发送缓存图片，并在文本中附来源。

## 本地验收

在 `frontend` 启动 Vite：`npm run dev -- --port 5297`。从仓库根目录运行 `npx --package=playwright -c "node scripts/qa-image-block.cjs"`；可用 `IMAGE_QA_BROWSER=msedge` 选择本机 Edge。测试使用固定图像与接口响应，不需要供应商密钥，也不代表真实图库或渠道已联调。
