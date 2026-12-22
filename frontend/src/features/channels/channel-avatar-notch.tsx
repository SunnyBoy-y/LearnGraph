import { useEffect, useRef, useState } from "react";
import { MoreHorizontal } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ChannelAvatar } from "./channel-avatar";
import { ChannelPlatformAvatar } from "./channel-platform-avatar";
import { COMPANION_NAME } from "./channel-companion";
import {
  AVATAR_STATE_LABELS,
  type ChannelAvatarKind,
  type ChannelAvatarState,
} from "./channel-avatar-state";
import type { ChannelAvatarScene } from "./channel-avatar-scene";
import "./channel-avatar-notch.css";

type Reaction = { state: ChannelAvatarState; nonce: number };
const ACTIVE = new Set<ChannelAvatarState>(["thinking", "working", "waiting"]);

/** One live WebGL character per conversation; small list avatars use its rendered portrait. */
export function ChannelAvatarNotch({
  state = "idle",
  kind = "companion",
  label = kind === "wechat"
    ? "微信"
    : kind === "feishu"
      ? "飞书"
      : COMPANION_NAME,
  idleAfterMs = 35000,
  testId,
}: {
  state?: ChannelAvatarState;
  kind?: ChannelAvatarKind;
  label?: string;
  idleAfterMs?: number;
  testId?: string;
}) {
  const host = useRef<HTMLSpanElement>(null);
  const scene = useRef<ChannelAvatarScene | null>(null);
  const [ready, setReady] = useState<"loading" | "ready" | "fallback">(
    "loading",
  );
  const [reload, setReload] = useState(0);
  const [reaction, setReaction] = useState<Reaction | null>(null);
  const [loafing, setLoafing] = useState(false);
  const [activity, setActivity] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nonce = useRef(0);
  const previous = useRef(state);
  const drag = useRef({ x: 0, y: 0, moved: false, down: false });
  const effective =
    reaction?.state ?? (state === "idle" && loafing ? "loafing" : state);
  const mode = useRef({ state: effective, nonce: 0 });
  mode.current = { state: effective, nonce: reaction?.nonce ?? 0 };

  function react(next: ChannelAvatarState, duration = 2800) {
    if (timer.current) clearTimeout(timer.current);
    setLoafing(false);
    setReaction({ state: next, nonce: ++nonce.current });
    timer.current = setTimeout(() => setReaction(null), duration);
  }
  function rest() {
    if (ACTIVE.has(state)) return;
    if (timer.current) clearTimeout(timer.current);
    setReaction(null);
    setLoafing(true);
  }
  useEffect(() => {
    let started = false,
      cancelled = false;
    const mount = host.current;
    if (!mount) return;
    setReady("loading");
    const start = async () => {
      if (started || cancelled) return;
      started = true;
      try {
        const { createChannelAvatarScene } = await import(
          "./channel-avatar-scene"
        );
        if (cancelled) return;
        const controller = createChannelAvatarScene(mount, kind);
        scene.current = controller;
        controller.setState(mode.current.state, mode.current.nonce);
        setReady("ready");
      } catch {
        if (!cancelled) setReady("fallback");
      }
    };
    const observer =
      typeof IntersectionObserver === "undefined"
        ? null
        : new IntersectionObserver((entries) => {
            if (entries[0]?.isIntersecting) void start();
          });
    observer?.observe(mount);
    if (
      mount.getBoundingClientRect().width > 0 &&
      mount.getBoundingClientRect().height > 0
    )
      void start();
    return () => {
      cancelled = true;
      observer?.disconnect();
      scene.current?.dispose();
      scene.current = null;
    };
  }, [reload, kind]);
  useEffect(() => {
    scene.current?.setState(effective, reaction?.nonce ?? 0);
  }, [effective, reaction?.nonce]);
  useEffect(() => {
    const move = (event: PointerEvent) => {
      if (!host.current || drag.current.down) return;
      const box = host.current.getBoundingClientRect();
      const x =
        (event.clientX - box.left - box.width / 2) /
        Math.max(window.innerWidth * 0.35, 150);
      const y =
        (event.clientY - box.top - box.height / 2) /
        Math.max(window.innerHeight * 0.35, 120);
      scene.current?.lookAt(x, -y);
    };
    const active = () => {
      setActivity((value) => value + 1);
      setLoafing(false);
    };
    window.addEventListener("pointermove", move, { passive: true });
    window.addEventListener("pointerdown", active, { passive: true });
    window.addEventListener("keydown", active);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerdown", active);
      window.removeEventListener("keydown", active);
    };
  }, []);
  useEffect(() => {
    if (state !== "idle") {
      setLoafing(false);
      return;
    }
    const timeout = setTimeout(() => setLoafing(true), idleAfterMs);
    return () => clearTimeout(timeout);
  }, [state, activity, idleAfterMs]);
  useEffect(() => {
    if (ACTIVE.has(previous.current) && state === "idle")
      react("celebrating", 2200);
    else if (state !== previous.current && state !== "idle") {
      if (timer.current) clearTimeout(timer.current);
      setReaction(null);
    }
    previous.current = state;
  }, [state]);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const description = label + " · " + AVATAR_STATE_LABELS[effective];
  return (
    <div
      className="channel-avatar-notch"
      data-testid={testId ?? "channel-avatar-notch"}
      data-avatar-state={effective}
      data-avatar-kind={kind}
      data-avatar-ready={ready}
    >
      <button
        className="channel-avatar-notch__character"
        type="button"
        aria-label={
          description +
          (ready === "fallback" ? "，重新加载 3D 头像" : "，点击打招呼")
        }
        title={
          ready === "fallback"
            ? "重新加载 3D 头像"
            : description + " · 点击打招呼，双击小憩，拖动看看它"
        }
        onClick={(event) => {
          if (event.detail > 0 && drag.current.moved) {
            drag.current.moved = false;
            return;
          }
          if (ready === "fallback") {
            setReload((value) => value + 1);
            return;
          }
          react("greeting");
        }}
        onDoubleClick={rest}
        onPointerDown={(event) => {
          drag.current = {
            x: event.clientX,
            y: event.clientY,
            moved: false,
            down: true,
          };
          event.currentTarget.setPointerCapture?.(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!drag.current.down) return;
          const x = event.clientX - drag.current.x;
          const y = event.clientY - drag.current.y;
          if (Math.abs(x) + Math.abs(y) > 5) drag.current.moved = true;
          scene.current?.lookAt(x / 35, -y / 35);
        }}
        onPointerUp={() => {
          drag.current.down = false;
        }}
        onPointerCancel={() => {
          drag.current.down = false;
        }}
      >
        <span className="channel-avatar-notch__poster" aria-hidden="true">
          {kind === "companion" ? (
            <ChannelAvatar label={label} />
          ) : (
            <ChannelPlatformAvatar platform={kind} />
          )}
        </span>
        <span className="channel-avatar-notch__scene" ref={host} />
        <span className="channel-avatar-notch__status" aria-hidden="true" />
        <span className="channel-avatar-notch__mood" aria-hidden="true">
          {effective === "loafing"
            ? "z"
            : effective === "thinking"
              ? "···"
              : effective === "waiting"
                ? "?"
                : effective === "error"
                  ? "!"
                  : ""}
        </span>
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            className="channel-avatar-notch__menu"
            aria-label={label + " 的动作"}
            title="头像动作"
            type="button"
          >
            <MoreHorizontal size={11} />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="center" sideOffset={5} className="w-40">
          <div className="px-2 py-1.5 text-xs text-muted-foreground">
            {description}
          </div>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => react("greeting")}>
            打个招呼
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => react("nodding", 1600)}>
            点点头
          </DropdownMenuItem>
          <DropdownMenuItem disabled={ACTIVE.has(state)} onSelect={rest}>
            摸会儿鱼
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={ACTIVE.has(state)}
            onSelect={() => {
              if (timer.current) clearTimeout(timer.current);
              setReaction(null);
              setLoafing(false);
              setActivity((value) => value + 1);
            }}
          >
            回到待机
          </DropdownMenuItem>
          {ready === "fallback" && (
            <DropdownMenuItem onSelect={() => setReload((value) => value + 1)}>
              重新加载 3D 头像
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
