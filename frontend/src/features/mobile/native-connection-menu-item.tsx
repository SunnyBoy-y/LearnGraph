import { Server } from "lucide-react";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { useI18n } from "@/lib/i18n";

export function NativeConnectionMenuItem({ onNavigate }: { onNavigate?: () => void }) {
  const { tx } = useI18n();
  const connection = (window as unknown as {
    LearnGraphConnection?: { postMessage: (message: string) => void };
  }).LearnGraphConnection;
  if (!connection?.postMessage) return null;
  return (
    <DropdownMenuItem data-native-connection-settings="" onSelect={() => {
      onNavigate?.();
      connection.postMessage("open");
    }}>
      <Server />
      <span>{tx("服务器连接", "Server connection")}</span>
      <span className="ml-auto max-w-24 truncate text-xs text-muted-foreground" title={window.location.origin}>
        {window.location.host}
      </span>
    </DropdownMenuItem>
  );
}
