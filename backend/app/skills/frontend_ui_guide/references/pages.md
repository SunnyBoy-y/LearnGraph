# 主导航与学习页面

下面的路由均相对 `/w/:workspaceId/`，除特别说明。路由源是 `frontend/src/App.tsx`；主导航是 `frontend/src/components/layout/workspace-shell.tsx`。不同页会重排、折叠或隐藏布局，请用区域名和可访问名称定位。

## 外壳与导航

- 桌面左侧栏顶区：展开时，LearnGraph 标识返回工作台首页 `home`，旁边的「折叠侧边栏」可收起；收起时，左上角同一图标变成「展开侧边栏」，「更多」不显示。放大镜「搜索文件、会话和消息」打开全局搜索。手机先用页头「打开导航」或各页等价菜单打开抽屉。
- 主导航依次为对话气泡「新对话」、节点连线「图谱」、文件叠页「资料」、箱子「产物」、叠放对话气泡「渠道」。之后的 `…`「更多」内有「定时任务」（日历）、「练习」（学士帽）、「回顾」（打开的书）和「记忆」（脑形）。实验功能启用时菜单也可出现猫图标「TA 的一生」。
- 左侧栏的项目与会话历史区域：标题或会话行打开对象，相关行的菜单用于重命名、归档、移动、分享等。行操作可能只在悬浮/聚焦显示，且按对象不同；归档可从「设置 → 对话与学习」管理。左侧栏底部头像 →「设置」或「工作区记忆」，头像菜单也有退出登录。

## 浏览与学习

- **图谱** (`graphs`, `graphs/:graphId`)：图谱书架首先显示封面卡片或列表，顶部可搜索、按学习状态筛选、排序及切卡片/列表（方格/横线）。打开一本后是图谱工作台：顶部图谱选择器和进度、日历图标「学习计划」、返回图谱书架与「更多图谱操作」；主区是节点与连线，工具区可搜索节点、筛选和调整展开层级。点节点后才会有节点相关信息和学习动作。`?panel=plan` 是图谱内学习计划；旧 `goals/:goalId/roadmap` 会尝试导向它，缺图谱时还有旧路线页。`capabilities` 是能力图谱视图，`learn/joint` 是联合学习，旧 `learn/nodes/:nodeId` 已由兼容跳转接管。图谱提案审核 `goals/:goalId/graph-review` 和证据审核 `evidence/review` 各有用途，不是日记回顾。源码：`frontend/src/features/graph/graph-pages.tsx`、`features/goals/goal-pages.tsx`、`features/learning/learning-pages.tsx`。
- **资料** (`sources`)：资料库主体桌面布局中，文件列表/来源在左，工作台或快速预览在右。列表附近有「全部文件 / 学习资料 / 会话附件 / 生成文件」、搜索、筛选、列表/网格、上传；窄屏或列表收起时不能假定两栏同屏。单个文件的 `…` 操作包括预览、围绕文件提问、添加到会话、下载、重命名、文件信息、建立索引/重新解析及删除；实际按文件类型和索引状态显示。「仅附件」只表示不进入知识检索，不表示文件不存在；「可问答」表示已建知识索引。快速预览栏中的「完整阅读」去 `documents/:fileId`，后者有文档阅读区、文件类型相关的目录/标记（如 PDF）和「文档学习对话」，窄屏可切换学习面板。源码：`frontend/src/features/resources/resource-pages.tsx`、`file-workspace.tsx`、`document-learning-page.tsx`。
- **练习** (`practice`)：更多 → 练习；页头「复习与练习中心」，顶部切换「今日练习 / 自由练习 / 错题本 / 练习统计」。选择练习后进入 `practice/session/:practiceSessionId`，结果在 `practice/report/:practiceSessionId`，兼容单题入口 `practice/:setId/:questionId`。与聚合活动的「回顾」、往期报告或图谱提案审核区分。源码：`frontend/src/features/practice/`。
- **记忆** (`memory`)：「更多 → 记忆」或头像菜单「工作区记忆」；页面上部有报告及记忆分区，条目级 `…` 是「更多记忆操作」。用于查看学习记忆和待处理项；配置请找「设置 → 记忆与检索」。「回顾」负责生成和确认其报告中的候选记忆。源码：`frontend/src/features/memory/memory-page.tsx`。
- **工作台与旧入口**：`home` 是概览；`learning-sessions`、`learning-plan`、`learning-report` 是独立学习视图；`goals/new/clarify` 进入新对话目标模式，`goals/:goalId/confirm` 是目标确认。`research/search` 旧独立页重定向首页，聊天的「网络搜索」和设置里的搜索能力仍存在。

## 产物、渠道与定时执行

- **产物** (`artifacts`)：箱子图标进入；页头下方找「我的产物」和「已分享」标签。产物卡片用于看预览、版本或分享设置；「已分享」管理已生成链接，行末外链箭头、复制和省略号分别用于打开、复制和更多分享管理。聊天某轮的「本轮产物」是按会话呈现；整个工作区汇总从主导航进。源码：`frontend/src/features/artifacts/artifacts-page.tsx`。
- **渠道** (`channels`, `channels/:conversationId`)：渠道会话列表在左，聊天在右（手机可「返回渠道列表」）；列表页头的加号「添加或配置渠道」，会话页头的「渠道设置」，输入区有「添加附件」、麦克风和「发送」。发送可能为「直接发送」或「AI 处理后发送」，取决于选择的发送模式；这是外部消息渠道，不是 LearnGraph 主聊天。源码：`frontend/src/features/channels/channel-hub-page.tsx`。
- **定时任务** (`schedules`)：「更多 → 定时任务」。列表区可用「搜索定时任务」和「任务状态」筛选。每项右端的开关是启用/暂停计划，省略号是该任务的更多操作；点任务主体看详情检查运行、编辑或查看历史。编辑和运行由状态决定；暂停计划与取消一次执行不同。源码：`frontend/src/features/schedules/schedules-page.tsx`。
- **TA 的一生** (`companion`)：更多菜单中的猫图标实验功能，页面服务于角色生活及作品等；其中同名「回顾」是角色界面内的功能。实验开关未启用时路由返回工作台。源码：`frontend/src/features/living-agent/living-agent-page.tsx`。
- **登录、密码与分享**：登录 `/auth/login`、改密 `/auth/change-password` 在工作区外；分享的会话由 `/share/:token` 打开，和登录后的聊天工作台操作不同。
