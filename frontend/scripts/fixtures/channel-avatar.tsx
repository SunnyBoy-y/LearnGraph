import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "@/index.css";
import "@/features/channels/channel-workbench.css";
import { ChannelAvatarNotch } from "@/features/channels/channel-avatar-notch";
import { COMPANION_NAME } from "@/features/channels/channel-companion";
import {
  AVATAR_STATE_LABELS,
  type ChannelAvatarKind,
  type ChannelAvatarState,
} from "@/features/channels/channel-avatar-state";

const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle("dark", params.has("dark"));
function AvatarPreview() {
  const [state, setState] = useState<ChannelAvatarState>("idle");
  const [kind, setKind] = useState<ChannelAvatarKind>(
    params.get("kind") === "wechat"
      ? "wechat"
      : params.get("kind") === "feishu"
        ? "feishu"
        : "companion",
  );
  const [detail, setDetail] = useState(false);
  return (
    <main className="channel-hub relative flex min-h-dvh flex-col bg-background text-foreground">
      <ChannelAvatarNotch
        key={kind + (detail ? "detail" : "small")}
        kind={kind}
        state={state}
        idleAfterMs={params.has("fast-idle") ? 1200 : 35000}
      />
      <section className="mx-auto w-full max-w-4xl px-6 py-20">
        <p className="text-xs tracking-widest text-muted-foreground">
          LEARNGRAPH · 学伴 · 动作预览
        </p>
        <h1 className="mt-3 text-2xl font-semibold">
          {kind === "companion"
            ? `和${COMPANION_NAME}打个招呼`
            : kind === "wechat"
              ? "微信 · 双气泡"
              : "飞书 · 蓝绿飞鸟"}
        </h1>
        <p className="mt-4 text-sm text-muted-foreground">
          默认是与渠道页相同的水滴尺寸。点击它打招呼、双击摸鱼，拖动或移动鼠标看看它。状态按钮仅用于校验；正式页面由实际任务状态驱动。
        </p>
        <div className="mt-8 flex flex-wrap gap-2">
          {(["companion", "wechat", "feishu"] as const).map((value, index) => (
            <button
              key={value}
              type="button"
              aria-pressed={kind === value}
              className="rounded-lg border px-4 py-2 text-sm aria-pressed:bg-muted"
              onClick={() => setKind(value)}
            >
              {[COMPANION_NAME, "微信", "飞书"][index]}
            </button>
          ))}
        </div>
        <div className="mt-6 flex flex-wrap gap-2">
          {Object.entries(AVATAR_STATE_LABELS)
            .filter(
              ([key]) => !["greeting", "nodding", "celebrating"].includes(key),
            )
            .map(([key, label]) => (
              <button
                className="rounded-lg border px-4 py-2 text-sm aria-pressed:bg-muted"
                type="button"
                aria-pressed={state === key}
                key={key}
                onClick={() => setState(key as ChannelAvatarState)}
              >
                {label}
              </button>
            ))}
        </div>
        <button
          type="button"
          className="mt-6 text-xs underline underline-offset-4"
          onClick={() => setDetail(!detail)}
        >
          {detail ? "收回水滴尺寸" : "放大检查建模细节"}
        </button>
        <p className="mt-10 text-xs leading-6 text-muted-foreground">
          {kind === "companion"
            ? "留意小水豚的爪子、耳朵和头顶的橘子。"
            : "拖动图标，看看弧面上的高光如何跟着角度变化。"}
        </p>
      </section>
      {detail && (
        <style>
          {
            ".channel-avatar-notch{width:256px!important;height:196px!important;top:24px!important;border-radius:24px}.channel-avatar-notch__menu{right:8px;bottom:8px}main>section{padding-top:250px}"
          }
        </style>
      )}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AvatarPreview />
  </StrictMode>,
);
