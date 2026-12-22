import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { workspaceQueryKey } from "@/lib/query-keys";
import { Loading, QueryError } from "./channel-workbench-ui";
import {
  Sparkles,
  Star,
  FileText,
  ChevronRight,
  MessageCircle,
  X,
} from "lucide-react";
import {
  listChannelHubMessages,
  type ChannelConversationSummary,
} from "@/api/channels";
import { listSettings, updateSetting } from "@/api/settings";
import { ChannelAvatar } from "./channel-avatar";
import { ChannelAttachmentPart } from "./channel-attachment-part";
import { toast } from "@/lib/notifications";

export function Feed({
  workspaceId,
  conversations,
  onDiscuss,
}: {
  workspaceId: string;
  conversations: ChannelConversationSummary[];
  onDiscuss: (text: string) => void;
}) {
  const queryClient = useQueryClient();
  const settingsKey = workspaceQueryKey(workspaceId, "settings");
  const settings = useQuery({ queryKey: settingsKey, queryFn: listSettings });
  const rawSaved = settings.data?.find(
    (s) => s.key === "channels.feed.saved",
  )?.value;
  const saved = Array.isArray(rawSaved)
    ? rawSaved.filter((s): s is string => typeof s === "string")
    : [];
  const rawHidden = settings.data?.find(
    (s) => s.key === "channels.feed.hidden",
  )?.value;
  const hidden = Array.isArray(rawHidden)
    ? rawHidden.filter((s): s is string => typeof s === "string")
    : [];
  const [onlySaved, setOnlySaved] = useState(false);
  const query = useQuery({
    queryKey: workspaceQueryKey(
      workspaceId,
      "channel-workbench",
      "feed",
      conversations.map((c) => c.id).join(","),
    ),
    queryFn: async () => {
      const results = await Promise.allSettled(
        conversations.map((c) => listChannelHubMessages(c.id, { limit: 20 })),
      );
      const items = results.flatMap((result, i) =>
        result.status === "fulfilled"
          ? result.value.messages
              .filter(
                (m) =>
                  m.direction === "outbound" && m.sender_role === "assistant",
              )
              .map((message) => ({ message, title: conversations[i].title }))
          : [],
      );
      if (results.length && results.every((r) => r.status === "rejected"))
        throw new Error("无法读取渠道动态");
      return {
        items: items.sort((a, b) =>
          (b.message.created_at || "").localeCompare(
            a.message.created_at || "",
          ),
        ),
        failed: results.filter((r) => r.status === "rejected").length,
      };
    },
  });
  const save = useMutation({
    mutationFn: async (id: string) =>
      updateSetting(
        "channels.feed.saved",
        saved.includes(id) ? saved.filter((s) => s !== id) : [...saved, id],
      ),
    onSuccess: () =>
      void queryClient.invalidateQueries({ queryKey: settingsKey }),
  });
  const hide = useMutation({
    mutationFn: (id: string) =>
      updateSetting("channels.feed.hidden", [...hidden, id]),
    onSuccess: (_result, id) => {
      void queryClient.invalidateQueries({ queryKey: settingsKey });
      toast.success("已隐藏这条动态", {
        action: {
          label: "撤销",
          onClick: async () => {
            const latest = (await listSettings()).find(
              (s) => s.key === "channels.feed.hidden",
            )?.value;
            await updateSetting(
              "channels.feed.hidden",
              Array.isArray(latest) ? latest.filter((item) => item !== id) : [],
            );
            void queryClient.invalidateQueries({ queryKey: settingsKey });
          },
        },
      });
    },
  });
  const visibleItems =
    query.data?.items.filter(
      (item) =>
        !hidden.includes(item.message.id) &&
        (!onlySaved || saved.includes(item.message.id)),
    ) ?? [];
  return (
    <div className="channel-workbench-content" data-testid="channel-feed">
      <div className="channel-page-heading">
        <div>
          <span className="channel-eyebrow">A MOMENT TO CATCH UP</span>
          <h2>值得你，停留一下。</h2>
          <p>来自你的渠道与助手，每一条都有迹可循。</p>
        </div>
        <Button
          size="sm"
          variant={onlySaved ? "secondary" : "outline"}
          aria-pressed={onlySaved}
          onClick={() => setOnlySaved(!onlySaved)}
        >
          <Star className="size-4" />
          已收藏
        </Button>
      </div>
      {query.data?.failed ? (
        <p role="status">
          {query.data.failed} 个渠道暂时无法读取。
          <button onClick={() => void query.refetch()} type="button">
            重试
          </button>
        </p>
      ) : null}
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <QueryError retry={() => void query.refetch()} />
      ) : (
        <div className="channel-feed-grid">
          {visibleItems.map(({ message, title }) => (
            <article key={message.id} className="channel-feed-card">
              <header>
                <ChannelAvatar />
                <div>
                  <strong>{title}</strong>
                  <small>
                    {message.created_at
                      ? new Date(message.created_at).toLocaleString("zh-CN", {
                          month: "short",
                          day: "numeric",
                          hour: "2-digit",
                          minute: "2-digit",
                        })
                      : ""}
                  </small>
                </div>
              </header>
              <p>{message.text || "助手生成了一份内容，打开来源继续查看。"}</p>
              {message.parts
                .filter((part) => part.mime_type?.startsWith("image/"))
                .slice(0, 1)
                .map((part) => (
                  <ChannelAttachmentPart
                    key={part.id}
                    part={part}
                    conversation={
                      conversations.find(
                        (conv) => conv.id === message.conversation_id,
                      ) ?? null
                    }
                    canRetry={false}
                    retrying={false}
                    messageRetryCount={message.retry_count}
                    hideAcceptedBadge
                    onRetry={() => undefined}
                  />
                ))}
              {message.source_session_id && message.source_session_exists && (
                <a
                  href={
                    "/w/" + workspaceId + "/chat/" + message.source_session_id
                  }
                  className="channel-feed-source"
                >
                  <FileText className="size-4" />
                  <span>{message.source_title || "查看来源会话"}</span>
                  <ChevronRight className="size-3" />
                </a>
              )}
              <footer>
                <button
                  type="button"
                  onClick={() =>
                    onDiscuss(
                      "请继续讨论这条来自「" +
                        title +
                        "」的内容：\n" +
                        message.text,
                    )
                  }
                >
                  <MessageCircle className="size-3.5" />
                  讨论
                </button>
                <button
                  type="button"
                  disabled={
                    save.isPending || settings.isPending || settings.isError
                  }
                  onClick={() => save.mutate(message.id)}
                  className={saved.includes(message.id) ? "is-saved" : ""}
                >
                  <Star className="size-3.5" />
                  {saved.includes(message.id) ? "已收藏" : "收藏"}
                </button>
                <button
                  type="button"
                  disabled={
                    hide.isPending || settings.isPending || settings.isError
                  }
                  onClick={() => hide.mutate(message.id)}
                >
                  <X className="size-3.5" />
                  不感兴趣
                </button>
              </footer>
            </article>
          ))}
        </div>
      )}
      {query.data && !visibleItems.length && (
        <div className="channel-empty">
          <Sparkles className="size-7" />
          <p>
            {onlySaved
              ? "收藏过的动态会出现在这里。"
              : "暂时没有新动态。助手在渠道里完成的内容会汇集到这里。"}
          </p>
        </div>
      )}
      {save.isError && <p role="alert">收藏失败，请重试。</p>}
      {hide.isError && <p role="alert">隐藏失败，请重试。</p>}
    </div>
  );
}
