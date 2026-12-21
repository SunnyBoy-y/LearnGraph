import { ArrowDownAZ, ArrowUpDown } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { tx, useI18n } from "@/lib/i18n";
import {
  readSessionFileSort,
  writeSessionFileSort,
  type SessionFileSort,
  type SessionFileSortBy,
  type SessionFileSortDirection,
} from "@/lib/session-files";

const SORT_EVENT = "learngraph:session-files-sort-changed";

export function useSessionFileSort(): [SessionFileSort, (next: SessionFileSort) => void] {
  const [sort, setSortState] = useState<SessionFileSort>(() => readSessionFileSort());

  useEffect(() => {
    function onSync(event: Event) {
      const detail = (event as CustomEvent<SessionFileSort | undefined>).detail;
      setSortState(detail ?? readSessionFileSort());
    }
    window.addEventListener(SORT_EVENT, onSync);
    return () => window.removeEventListener(SORT_EVENT, onSync);
  }, []);

  const setSort = useCallback((next: SessionFileSort) => {
    writeSessionFileSort(next);
    setSortState(next);
    window.dispatchEvent(new CustomEvent(SORT_EVENT, { detail: next }));
  }, []);

  return [sort, setSort];
}

function sortByLabel(by: SessionFileSortBy): string {
  switch (by) {
    case "time":
      return tx("修改时间", "Time");
    case "size":
      return tx("文件大小", "Size");
    case "type":
      return tx("文件类型", "Type");
    case "name":
    default:
      return tx("名称", "Name");
  }
}

function sortDirectionLabel(direction: SessionFileSortDirection): string {
  return direction === "desc" ? tx("降序", "Descending") : tx("升序", "Ascending");
}

export function SessionFileSortMenu({
  sort,
  onChange,
}: {
  sort: SessionFileSort;
  onChange: (next: SessionFileSort) => void;
}) {
  useI18n();
  const label = tx(
    "排序：{v0}（{v1}）",
    "Sort: {v0} ({v1})",
    { v0: sortByLabel(sort.by), v1: sortDirectionLabel(sort.direction) },
  );

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          aria-label={tx("排序会话文件", "Sort conversation files")}
          size="icon-xs"
          title={label}
          variant="ghost"
        >
          {sort.by === "name" && sort.direction === "asc" ? (
            <ArrowDownAZ className="size-3.5" />
          ) : (
            <ArrowUpDown className="size-3.5" />
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-40">
        <DropdownMenuLabel>{tx("排序方式", "Sort by")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={sort.by}
          onValueChange={(value) =>
            onChange({ ...sort, by: value as SessionFileSortBy })
          }
        >
          <DropdownMenuRadioItem value="name">{tx("名称", "Name")}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="time">{tx("修改时间", "Time")}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="size">{tx("文件大小", "Size")}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="type">{tx("文件类型", "Type")}</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{tx("排序方向", "Order")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={sort.direction}
          onValueChange={(value) =>
            onChange({ ...sort, direction: value as SessionFileSortDirection })
          }
        >
          <DropdownMenuRadioItem value="asc">{tx("升序", "Ascending")}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="desc">{tx("降序", "Descending")}</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
