import { cn } from "@/lib/utils";

/** A local portrait rendered from the same solids as the live platform badge. */
export function ChannelPlatformAvatar({
  platform,
  className,
}: {
  platform: string;
  className?: string;
}) {
  const kind = platform === "wechat" ? "wechat" : "feishu";
  return (
    <span
      className={cn("channel-platform-avatar", className)}
      role="img"
      aria-label={kind === "wechat" ? "微信" : "飞书"}
      data-platform={kind}
    >
      <img
        src={import.meta.env.BASE_URL + "avatars/platforms/" + kind + ".png"}
        alt=""
        aria-hidden="true"
        draggable={false}
        decoding="async"
      />
    </span>
  );
}
