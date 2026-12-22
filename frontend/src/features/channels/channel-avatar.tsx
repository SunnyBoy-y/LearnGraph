import { cn } from "@/lib/utils";
import { COMPANION_NAME } from "./channel-companion";

/** A portrait rendered from the same local 3D model as the live companion notch. */
export function ChannelAvatar({
  className,
  busy = false,
  label = COMPANION_NAME,
}: {
  className?: string;
  busy?: boolean;
  label?: string;
}) {
  return (
    <span
      className={cn("channel-companion-avatar", busy && "is-busy", className)}
      role="img"
      aria-label={label}
    >
      <img
        src={import.meta.env.BASE_URL + "avatars/companion/capybara.png"}
        alt=""
        aria-hidden="true"
        draggable={false}
        decoding="async"
      />
    </span>
  );
}
