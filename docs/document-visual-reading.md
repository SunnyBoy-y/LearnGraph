# PDF 与图片的多模态视觉阅读

本实现遵循项目自带的 `pdf-processing` 技能：先检查 PDF 元信息与页数，
抽取原生文本；扫描页、图片内容和矢量轮廓文字渲染成 PNG，再交给工作区
配置的多模态模型逐页阅读。只有没有可用多模态/识图模型时，才使用本地
Tesseract OCR 作为最后兜底。模型已经可用但调用遇到网络、额度、截断或
格式错误时，保留原错误，不静默改走 OCR。

## 阅读流程

1. 检查页数、页面范围和加密状态。需要密码的 PDF 返回明确错误。
2. 使用 pypdf 提取原生文字。纯文本页和空白页不调用模型。
3. 需要视觉阅读的页面按技能的默认 150 DPI 渲染完整 PNG，限制每页约
   400 万像素，保留原始页面上下文；逐页调用，避免整份 PDF 塞进一次请求。
4. 优先使用工作区配置的视觉多模态模型；未配置时，可使用支持原生图片输入
   的默认对话模型。不要求额外部署专用 OCR 模型。
5. 模型只补充原生文本未覆盖的可见内容。保留原生文本原文，过滤重复内容，
   沿用物理页号 `page:N`，进入分块、FTS 检索和引用流程。
6. 没有可用模型时，改用最高 300 DPI、默认约 800 万像素的页面渲染进行
   OCR。混合页只在用于 OCR 的临时图中遮住已提取文字，避免重复识别；
   多模态模型收到的仍是完整原页。原文件始终保持不变。

PNG、JPEG、WebP、TIFF 等图片同样调用多模态模型；处理 EXIF 朝向、透明背景
和多帧 TIFF，每帧保留 `image:N` 定位。原始 PDF 和图片字节保持不变。

## 模型、预算与任务状态

- 复用现有 Provider、工作区功能模型选择和额度校验。每次模型调用记录
  `document_vision` 用量，不绕过计费和预算。
- PNG 仅作为临时模型输入；页面及用户资料会发送给所选模型服务。不会将
  base64 图片写入持久消息、版本清单或审计记录。
- 等待模型期间释放数据库写事务；独立只读检查取消和任务租约。取消、
  响应截断、无完成事件、格式错误或模型报告无法完整读取时，不激活部分索引。
- 多模态模型和本地 OCR 均不可用时，纯扫描文件返回 `processor_required`
  和配置/安装提示；混合页已有原生文字仍可保存，但质量报告标记不完整。
- OCR 使用独立子进程，默认每个后端进程最多 1 个并发，子进程限制为
  1 个 OpenMP 线程。排队和执行合计单页超时默认为 45 秒，超时或取消会
  终止子进程。运行时不会下载语言数据或联网识别，也不产生远程模型费用。
- OCR 从 TSV 读取文本与置信度，不删除低置信度文字；低于阈值时保留
  文字、写入核对警告，并将质量报告标记为不完整，避免缓存为可靠完整结果。
  置信度只是启发式提示，不是准确率保证，图表语义理解仍需多模态模型。
- 低置信度结果最多增强重试一次：大字适当缩小、采用主语言，短单块文字
  可改用块分割模式。只有参数确实改变才重试；共享单页的原超时预算，保留
  得分较高的结果并记录尝试。增强失败时保留原始低置信度结果和警告；取消
  则立即中止，不激活结果。该选择规则是本实现的有界启发式，不保证正确率。
- 版本清单保存 `vision_pages`、`ocr_pages`、`ocr_images` 和实际阅读器来源。
  多模态来源记录 Provider / 模型 / 提示词版本；OCR 来源记录引擎、语言、
  页级置信度及 `mode=ocr_fallback`，防止混淆识别方式。
  切换模型或升级解析实现后，下一次重新解析不会复用旧识别缓存。

## 重解析与部署

保留 `v1.34.0` 迁移，将文本分块序号的唯一范围改为每个文档版本，避免
重新解析与历史版本冲突。历史文字、引用、扩展列、索引和触发器保留；
SQLite 使用现有启动备份、事务锁和外键校验流程。

Docker 镜像和后端 CI 安装 Tesseract 与英文、简体中文、繁体中文数据包。
语言数据只在构建/安装时下载，运行时直接读取本地文件。原生开发/桌面环境
需要另行安装 Tesseract；可配置可执行文件和数据目录。没有引擎时仍可正常
使用多模态模型和原生文本抽取。

更新应用代码或重建镜像后，对旧文件选择“重新解析”。配置多模态模型、
切换模型、启停 OCR 或更新本地语言数据后，阅读器缓存指纹会随之变化。
切回 OCR 时不会将历史失效版本误当成当前活动索引。

### OCR 兜底配置

下列设置均使用 `LEARNGRAPH_` 前缀的环境变量，例如
`LEARNGRAPH_DOCUMENT_OCR_FALLBACK_ENABLED=false` 可关闭本地兜底。

| 配置字段 | 默认值 | 说明 |
|---|---|---|
| `document_ocr_fallback_enabled` | `true` | 只在没有可用视觉模型时允许兜底 |
| `document_ocr_executable` | `tesseract` | PATH 中的程序名或完整路径 |
| `document_ocr_tessdata_dir` | 空 | 不设置时使用 Tesseract 默认目录或 TESSDATA_PREFIX |
| `document_ocr_languages` | `chi_sim+eng` | 必须全部安装，避免缺少中文包时静默用英文识别 |
| `document_ocr_dpi` | `300` | PDF OCR 临时渲染分辨率 |
| `document_ocr_max_pixels` | `8000000` | 单页/图片像素上限 |
| `document_ocr_timeout_seconds` | `45` | 排队与识别合计的单页超时 |
| `document_ocr_max_concurrent` | `1` | 每个后端进程的 OCR 并发数 |
| `document_ocr_min_confidence` | `60` | 低于此平均置信度时标注核对警告 |

多后端进程或多实例部署时，应按进程/实例数量分别预算并发和内存。

## 官方策略参考

- PyMuPDF OCR 配方：只对需要识别的页面工作，扫描图和模拟文字的矢量路径
  都是检测依据：<https://pymupdf.readthedocs.io/en/latest/recipes-ocr.html>。
- OCRmyPDF 混合页策略：先保留原生文字，仅对其余区域识别，避免只因页上
  有页码/标题就跳过扫描正文：<https://ocrmypdf.readthedocs.io/en/latest/advanced.html>。
- Tesseract FAQ 的线程限制与 ImproveQuality 的分辨率建议：
  <https://tesseract-ocr.github.io/tessdoc/FAQ.html>、
  <https://tesseract-ocr.github.io/tessdoc/ImproveQuality.html>。
- Tesseract 命令行说明中的语言顺序与页面分割模式：
  <https://tesseract-ocr.github.io/tessdoc/Command-Line-Usage.html>。

## 技能依据与验证边界

参考 `backend/app/skills/pdf_processing/SKILL.md`、
`scripts/pdf_to_png.py` 和 `references/troubleshooting.md` 的扫描页视觉路线。

自动化测试使用真实生成的 PDF / 图片进行渲染，以确定性的多模态 Provider
替身验证优先级、图片输入、流式输出校验、用量记录、索引、模型切换和取消。
安装本地引擎时，还真实运行 Tesseract，验证扫描件、轮廓文字、中文、混合
页面以及无模型时的上传—解析—检索链路；未安装引擎的开发环境仅跳过这些
真实 OCR 用例。CI 安装运行时执行它们。实际准确率仍取决于页面质量和
所选模型，重要引用应核对原页。
