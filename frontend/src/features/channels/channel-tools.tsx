import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  ArrowLeft,
  ArrowUpRight,
  BookOpen,
  ChevronRight,
  PanelRight,
  Settings2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import type { ChannelConversationSummary } from "@/api/channels";
import { ChannelAssistantResources } from "./channel-assistant-resources";
import { ChannelAvatar } from "./channel-avatar";
import { ChannelPlatformAvatar } from "./channel-platform-avatar";
import {
  COMPANION_NAME,
  WORKBENCH_LINKS,
  type ChannelWorkbenchView,
} from "./channel-companion";
import { cn } from "@/lib/utils";

type Props = {
  workspaceId: string;
  sessionId?: string;
  conversation?: ChannelConversationSummary;
  status?: string;
  label: string;
  busy: boolean;
  onBack: () => void;
  onChange: (view: ChannelWorkbenchView) => void;
  onSettings: () => void;
  children?: ReactNode;
};

export function ChannelTools({
  workspaceId,
  conversation,
  sessionId,
  status,
  label,
  busy,
  onBack,
  onChange,
  onSettings,
  children,
}: Props) {
  const [open, setOpen] = useState(false);
  const source = conversation?.default_session_id ?? sessionId;
  function visit(view: ChannelWorkbenchView) {
    setOpen(false);
    onChange(view);
  }
  return (
    <>
      <h2 className="sr-only" data-testid="channel-conversation-title">
        {label}
      </h2>
      <Button
        variant="ghost"
        size="icon-sm"
        className="channel-corner channel-corner--back md:hidden"
        aria-label="返回渠道列表"
        onClick={onBack}
      >
        <ArrowLeft className="size-4" />
      </Button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            className="channel-corner channel-corner--tools"
            aria-label="助手信息"
            title="助手信息与工具"
            aria-expanded={open}
          >
            <PanelRight className="size-4" />
          </Button>
        </SheetTrigger>
        <SheetContent
          showCloseButton={false}
          className="channel-hub channel-assistant-info"
          data-testid="channel-assistant-info"
        >
          <header>
            <SheetTitle>助手信息</SheetTitle>
            <SheetClose asChild>
              <Button variant="ghost" size="icon-sm" aria-label="关闭助手信息">
                <X className="size-4" />
              </Button>
            </SheetClose>
          </header>
          <div className="channel-info-profile">
            {conversation ? (
              <ChannelPlatformAvatar platform={conversation.platform} />
            ) : (
              <ChannelAvatar busy={busy} />
            )}
            <div>
              <strong>{conversation?.title ?? COMPANION_NAME}</strong>
              <SheetDescription>
                {status || "LearnGraph · 你的学伴"}
              </SheetDescription>
            </div>
            <span className={cn("channel-status", busy && "is-busy")}>
              {busy
                ? "处理中"
                : conversation && !conversation.connected
                  ? "离线"
                  : "就绪"}
            </span>
          </div>
          {children}
          <div className="channel-info-links">
            {source && (
              <Link
                to={"/w/" + workspaceId + "/chat/" + encodeURIComponent(source)}
              >
                <ArrowUpRight className="size-4" />
                <span>查看来源会话</span>
                <ChevronRight className="size-3" />
              </Link>
            )}
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onSettings();
              }}
            >
              <Settings2 className="size-4" />
              <span>渠道设置</span>
              <ChevronRight className="size-3" />
            </button>
            <Link to={"/w/" + workspaceId + "/sources"}>
              <BookOpen className="size-4" />
              <span>知识与资料</span>
              <ChevronRight className="size-3" />
            </Link>
          </div>
          <ChannelAssistantResources
            key={conversation?.id ?? sessionId}
            workspaceId={workspaceId}
            sessionId={source || undefined}
            conversation={conversation}
            onApps={() => visit("connectors")}
            onLedger={() => visit("ledger")}
          />
          <nav className="channel-info-links" aria-label="工作台导航">
            {WORKBENCH_LINKS.map(({ id, label, icon: Icon }) => (
              <button type="button" key={id} onClick={() => visit(id)}>
                <Icon className="size-4" />
                <span>{label}</span>
                <ChevronRight className="size-3" />
              </button>
            ))}
          </nav>
        </SheetContent>
      </Sheet>
    </>
  );
}
