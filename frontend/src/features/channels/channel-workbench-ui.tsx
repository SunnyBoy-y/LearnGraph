import { LoaderCircle } from "lucide-react";
import { Button } from "@/components/ui/button";

export function Loading() {
  return (
    <div className="channel-empty" role="status">
      <LoaderCircle className="size-4 animate-spin" />
      正在加载…
    </div>
  );
}
export function QueryError({ retry }: { retry: () => void }) {
  return (
    <div className="channel-empty" role="alert">
      加载失败，请检查连接。
      <Button variant="outline" size="sm" onClick={retry}>
        重试
      </Button>
    </div>
  );
}
