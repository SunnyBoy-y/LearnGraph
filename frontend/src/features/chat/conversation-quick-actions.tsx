import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { type ReactNode } from "react";
import { FilePlus2, GitBranch, Globe, ImageIcon, Camera, Network, Sparkles, Target } from "lucide-react";
import { isNativeApp } from "@/lib/native-bridge";
import { useHorizontalDragScroll } from "./chat-viewport";

type ConversationJumpItem = {
  id: string;
  label: string;
  branch: boolean;
  active: boolean;
};
type ConversationBranchLink = { id: string; label: string; active: boolean };

export function ConversationJumpNav({
  items,
  branches = [],
  onJump,
  onBranchJump,
}: {
  items: ConversationJumpItem[];
  branches?: ConversationBranchLink[];
  onJump: (id: string) => void;
  onBranchJump: (id: string) => void;
}) {
  useUiLocale();
  if (!items.length && !branches.length) return null;
  return (
    <nav
      aria-label={translateUi("对话快速跳转", "Jump to a conversation")}
      className="conversation-jump-nav"
    >
      <div className="conversation-jump-nav__handle" aria-hidden="true">
        {items.map((item) => (
          <span className={item.active ? "is-active" : undefined} key={item.id} />
        ))}
      </div>
      <div className="conversation-jump-nav__panel">
        <p>{translateUi("本次问答", "This exchange")}</p>
        <div className="conversation-jump-nav__list">
          {items.map((item, index) => (
            <button
              aria-current={item.active ? "location" : undefined}
              key={item.id}
              onClick={() => onJump(item.id)}
              type="button"
            >
              <span>{index + 1}</span>
              <strong>{item.label}</strong>
              {item.branch ? <GitBranch aria-label={translateUi("分支问答", "Branch exchange")} role="img" /> : null}
            </button>
          ))}
        </div>
        {branches.length ? (
          <div className="conversation-jump-nav__branches">
            {branches.map((branch) => (
              <button
                aria-current={branch.active ? "page" : undefined}
                key={branch.id}
                onClick={() => onBranchJump(branch.id)}
                type="button"
              >
                <strong>{branch.label}</strong>
                <GitBranch aria-label={translateUi("分支会话", "Branch conversation")} role="img" />
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </nav>
  );
}

/** 工作台工具栏的一个能力入口；窄屏按 primary 决定是否收进「更多」。 */
type WorkbenchCapability = {
  key: string;
  label: string;
  ariaLabel?: string;
  icon: ReactNode;
  title: string;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  primary?: boolean;
};

export function ConversationQuickActions({
  voiceHint,
  attachDisabled,
  goalActive,
  goalDisabled,
  graphActive,
  graphDisabled,
  imageActive,
  imageDisabled,
  onAttach,
  onGoal,
  onGraph,
  onImage,
  onPractice,
  onSearch,
  practiceDisabled,
  searchActive,
  searchDisabled,
  onPhoto,
}: {
  voiceHint?: string;
  attachDisabled: boolean;
  goalActive: boolean;
  goalDisabled: boolean;
  graphActive: boolean;
  graphDisabled: boolean;
  imageActive: boolean;
  imageDisabled: boolean;
  onAttach: () => void;
  onGoal: () => void;
  onGraph: () => void;
  onImage: () => void;
  onPractice: () => void;
  onSearch: () => void;
  practiceDisabled: boolean;
  searchActive: boolean;
  searchDisabled: boolean;
  /** Native handoff still targets the photo button while the + menu is closed. */
  onPhoto?: () => void;
}) {
  useUiLocale();
  const dragScroll = useHorizontalDragScroll<HTMLElement>();
  // Keep the reading surface quiet on every screen. Active modes stay visible
  // so their state is never hidden in the overflow menu.
  const capabilities: WorkbenchCapability[] = [
    {
      key: "attach",
      label: translateUi("资料", "Sources"),
      icon: <FilePlus2 aria-hidden="true" />,
      title: translateUi("添加文件或图片，发送时按文件权限和解析状态处理", "Add files or images, subject to file permissions and parsing status"),
      onClick: onAttach,
      disabled: attachDisabled,
    },
    ...(isNativeApp() && onPhoto
      ? [
          {
            key: "photo",
            label: translateUi("拍照", "Take photo"),
            ariaLabel: translateUi("现场拍照并作为附件", "Take a photo and attach it"),
            icon: <Camera aria-hidden="true" />,
            title: translateUi("打开系统相机拍照，照片将作为附件加入本轮对话", "Open the camera and attach a photo to this turn"),
            onClick: onPhoto,
            disabled: attachDisabled,
            primary: true,
          },
        ]
      : []),
    {
      key: "goal",
      label: translateUi("目标", "Goal"),
      icon: <Target aria-hidden="true" />,
      title: goalActive ? translateUi("退出目标设定", "Exit goal setup") : translateUi("在当前对话中设定学习目标", "Set a learning goal in this conversation"),
      onClick: onGoal,
      disabled: goalDisabled,
      pressed: goalActive,
      primary: true,
    },
    {
      key: "search",
      label: searchActive ? translateUi("联网已开", "Web on") : translateUi("联网", "Web search"),
      icon: <Globe aria-hidden="true" />,
      title: searchActive
        ? translateUi("关闭本轮联网搜索", "Disable web search for this turn")
        : searchDisabled
          ? translateUi("请先在「设置 → 工具与扩展 → 搜索与网页抓取」启用搜索服务，或切换支持联网的模型", "Enable a search service in Settings > Tools & extensions > Search & web fetching, or select a model with web search")
          : translateUi("下一条消息使用已授权的联网搜索", "Use authorized web search for the next message"),
      onClick: onSearch,
      disabled: searchDisabled,
      pressed: searchActive,
      primary: true,
    },
    {
      key: "graph",
      label: graphActive ? translateUi("图谱变更", "Graph changes") : translateUi("图谱", "Graph"),
      icon: <Network aria-hidden="true" />,
      title: graphActive
        ? translateUi("取消图谱变更：下一条消息将不再生成增量提案", "Cancel graph changes for the next message")
        : translateUi("图谱变更：围绕当前节点细化/增补子节点（去重后生成需审核的变更提案）", "Refine or add child nodes and prepare a deduplicated proposal for review"),
      onClick: onGraph,
      disabled: graphDisabled,
      pressed: graphActive,
    },
    {
      key: "image",
      label: imageActive ? translateUi("绘图中", "Generating image") : translateUi("绘图", "Image"),
      icon: <ImageIcon aria-hidden="true" />,
      title: imageActive ? translateUi("退出绘图模式", "Exit image mode") : translateUi("使用已配置的图片生成模型", "Use the configured image generation model"),
      onClick: onImage,
      disabled: imageDisabled,
      pressed: imageActive,
    },
    {
      key: "practice",
      label: translateUi("生成练习", "Generate exercise"),
      icon: <Sparkles aria-hidden="true" />,
      title: translateUi("基于当前目标、节点和资料，在对话框中预填练习请求", "Prepare an exercise request based on the current goal, node and sources"),
      onClick: onPractice,
      disabled: practiceDisabled,
    },
  ];
  const toolbarCapabilities = capabilities.filter(
    (capability) => capability.primary || capability.pressed,
  );
  return (
    <section
      aria-label={translateUi("对话工作台功能", "Conversation tools")}
      className="chat-workbench-toolbar"
      {...dragScroll}
    >
      <div className="chat-workbench-toolbar__actions">
        {toolbarCapabilities.map((capability) => (
          <button
            aria-label={capability.ariaLabel ?? capability.label}
            aria-pressed={capability.pressed}
            className="chat-workbench-toolbar__action"
            hidden={capability.key === 'photo'}
            disabled={capability.disabled}
            key={capability.key}
            onClick={capability.onClick}
            title={capability.key === "search" ? capability.title : voiceHint ?? capability.title}
            style={voiceHint && capability.key !== "search" ? { pointerEvents: "auto" } : undefined}
            type="button"
          >
            {capability.icon}
            {capability.label}
          </button>
        ))}
      </div>
    </section>
  );
}
