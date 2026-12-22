import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  InlineCardMessage,
  ZH_CARD_MESSAGES,
} from "simple-intelligent-ui/react";
import {
  parseReply,
  cardAnswerText,
  type CardActionRequest,
  type CardState,
} from "simple-intelligent-ui";
import {
  channelWorkspace,
  type StoredCardRecords,
} from "@/api/channel-workspace";
import { workspaceQueryKey } from "@/lib/query-keys";
import { MessagePartRenderer } from "@/components/chat/message-part-renderer";
import "simple-intelligent-ui/styles.css";

interface IntelligentUIProps {
  text: string;
  streaming?: boolean;
  disabled?: boolean;
  onAction?: (
    request: CardActionRequest,
    cardIndex: number,
    answerText: string,
  ) => Promise<void>;
  initialValues?: Array<Record<string, unknown>>;
  initialRecords?: Array<CardState | undefined>;
  onSaveRecords?: (records: Array<CardState | undefined>) => Promise<void>;
}
export function ChannelIntelligentUI({
  text,
  streaming,
  disabled,
  onAction,
  initialValues,
  initialRecords,
  onSaveRecords,
}: IntelligentUIProps) {
  const [records, setRecords] = useState<Array<CardState | undefined>>(
    initialRecords ?? [],
  );
  const current = useRef(records);
  async function save(next: Array<CardState | undefined>) {
    const previous = current.current;
    // Keep in-flight draft fields available to the next debounced edit.
    current.current = next;
    try {
      if (onSaveRecords) await onSaveRecords(next);
    } catch (error) {
      if (
        current.current === next &&
        next.some(
          (record, index) =>
            record?.status === "done" && previous[index]?.status !== "done",
        )
      )
        current.current = previous;
      throw error;
    }
    if (current.current === next) setRecords(next);
  }
  return (
    <div
      className="channel-intelligent-ui"
      data-testid="channel-intelligent-ui"
    >
      <InlineCardMessage
        text={text}
        streaming={streaming}
        records={records}
        initialValues={initialValues}
        mermaid={false}
        formulas
        messages={ZH_CARD_MESSAGES}
        disabledReason={disabled || !onAction ? "当前卡片仅供查看" : undefined}
        renderText={(content, index) => (
          <MessagePartRenderer
            key={index}
            part={{
              id: `siu-text-${index}`,
              type: "text",
              status: streaming ? "streaming" : "completed",
              content,
            }}
            settled={!streaming}
            interactive={false}
          />
        )}
        renderMarkdown={({ text: content }) => (
          <MessagePartRenderer
            part={{
              id: "siu-markdown",
              type: "text",
              status: "completed",
              content,
            }}
            settled
            interactive={false}
          />
        )}
        onValuesChange={async (delta, { cardIndex, card }) => {
          if (current.current[cardIndex]?.status === "done")
            return {
              ok: false,
              message: "卡片已提交，请刷新后继续",
              final: true,
            };
          const next = [...current.current];
          next[cardIndex] = {
            card,
            status: "open",
            values: { ...next[cardIndex]?.values, ...delta },
          };
          try {
            await save(next);
            return { ok: true };
          } catch (error) {
            return {
              ok: false,
              message:
                error instanceof Error ? error.message : "草稿未保存，请重试",
            };
          }
        }}
        onAction={async (request, { cardIndex, card }) => {
          if (!onAction || disabled)
            return { ok: false, message: "请等待当前操作完成" };
          try {
            await onAction(
              request,
              cardIndex,
              cardAnswerText(
                card,
                {
                  status: "done",
                  values: request.form_value,
                  result: {
                    action: request.action,
                    actionId: request.action_id,
                    buttonText: request.button_text,
                    values: request.form_value,
                  },
                },
                { locale: "zh" },
              ),
            );
            const next = [...current.current];
            next[cardIndex] = {
              card,
              status: "done",
              values: request.form_value,
              result: {
                action: request.action,
                actionId: request.action_id,
                buttonText: request.button_text,
                values: request.form_value,
              },
            };
            await save(next);
            return { ok: true };
          } catch (error) {
            return {
              ok: false,
              message:
                error instanceof Error ? error.message : "操作未完成，请重试",
            };
          }
        }}
      />
    </div>
  );
}

/** The original card schema stays in the message; only edits and receipts are stored. */
export function PersistentChannelIntelligentUI(
  props: IntelligentUIProps & {
    workspaceId: string;
    messageId: string;
    slot: string;
  },
) {
  const { workspaceId, messageId, slot, streaming } = props;
  const queryClient = useQueryClient();
  const key = workspaceQueryKey(
    workspaceId,
    "channel-workbench",
    "cards",
    messageId,
    slot,
  );
  const query = useQuery({
    queryKey: key,
    queryFn: () => channelWorkspace.cards(messageId, slot),
    enabled: !streaming,
    retry: false,
    staleTime: Infinity,
  });
  const version = useRef<number | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  if (streaming) return <ChannelIntelligentUI {...props} disabled />;
  if (query.isPending)
    return (
      <div role="status" className="py-2 text-xs text-muted-foreground">
        正在加载交互卡片…
      </div>
    );
  if (query.isError)
    return (
      <div>
        <ChannelIntelligentUI {...props} disabled />
        <p role="alert" className="text-xs text-destructive">
          卡片状态暂不可用。
          <button type="button" onClick={() => void query.refetch()}>
            重新加载
          </button>
        </p>
      </div>
    );
  const cards = parseReply(props.text).segments.flatMap((segment) =>
    segment.type === "card" ? [segment.card] : [],
  );
  const initialRecords = cards.map((card, index): CardState | undefined =>
    query.data.records[index]
      ? { card, ...query.data.records[index] }
      : undefined,
  );
  return (
    <ChannelIntelligentUI
      {...props}
      key={messageId + ":" + slot}
      initialRecords={initialRecords}
      onSaveRecords={(records) => {
        const stored: StoredCardRecords = Object.fromEntries(
          records.flatMap((record, index) =>
            record
              ? [
                  [
                    String(index),
                    {
                      status: record.status,
                      values: record.values,
                      result: record.result,
                    },
                  ],
                ]
              : [],
          ),
        );
        const pending = queue.current
          .catch(() => undefined)
          .then(async () => {
            const result = await channelWorkspace.saveCards(
              messageId,
              slot,
              version.current ?? query.data.version,
              stored,
            );
            version.current = result.version;
            queryClient.setQueryData(key, result);
          });
        queue.current = pending;
        return pending;
      }}
    />
  );
}
