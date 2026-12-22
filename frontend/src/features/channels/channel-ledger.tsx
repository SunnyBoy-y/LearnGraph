import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { workspaceQueryKey } from "@/lib/query-keys";
import { Loading, QueryError } from "./channel-workbench-ui";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Download, Trash2 } from "lucide-react";
import { Input } from "@/components/ui/input";
import { channelWorkspace, type LedgerEntry } from "@/api/channel-workspace";
import type { CardActionRequest } from "simple-intelligent-ui";
import { ChannelIntelligentUI } from "./channel-intelligent-ui";
import { COMPANION_NAME } from "./channel-companion";
import { toast } from "@/lib/notifications";

const today = () => {
  const now = new Date();
  return (
    now.getFullYear() +
    "-" +
    String(now.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(now.getDate()).padStart(2, "0")
  );
};
export function ledgerPayload(request: CardActionRequest, requestId: string) {
  const values = request.form_value ?? {};
  if (!["expense", "income", "支出", "收入"].includes(String(values.kind)))
    throw new Error("请选择收入或支出");
  return {
    request_id: requestId,
    amount: String(values.amount ?? ""),
    kind:
      values.kind === "income" || values.kind === "收入" ? "income" : "expense",
    category: String(values.category ?? ""),
    note: String(values.note ?? ""),
    date: String(values.date ?? today()),
  };
}
function downloadLedger(entries: LedgerEntry[]) {
  const cell = (v: string) =>
    '"' +
    (["=", "+", "@", "-"].includes(v[0]) || [9, 13].includes(v.charCodeAt(0))
      ? "'" + v
      : v
    ).replaceAll('"', '""') +
    '"';
  const csv =
    String.fromCharCode(0xfeff) +
    [
      ["日期", "类型", "分类", "金额（人民币）", "备注"],
      ...entries.map((e) => [
        e.date,
        e.kind === "income" ? "收入" : "支出",
        e.category,
        e.amount,
        e.note,
      ]),
    ]
      .map((row) => row.map(cell).join(","))
      .join(String.fromCharCode(13, 10));
  const url = URL.createObjectURL(
    new Blob([csv], { type: "text/csv;charset=utf-8" }),
  );
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "LearnGraph-账本-" + today() + ".csv";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function Ledger({ workspaceId }: { workspaceId: string }) {
  const queryClient = useQueryClient();
  const key = workspaceQueryKey(workspaceId, "channel-workbench", "ledger");
  const query = useQuery({ queryKey: key, queryFn: channelWorkspace.ledger });
  const [formKey, setFormKey] = useState(() => crypto.randomUUID());
  const [search, setSearch] = useState("");
  const [deleting, setDeleting] = useState<LedgerEntry | null>(null);
  const remove = useMutation({
    mutationFn: (id: string) => channelWorkspace.deleteEntry(id),
    onSuccess: () => {
      setDeleting(null);
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });
  const entries = query.data?.entries ?? [];
  const month = today().slice(0, 7);
  const cents = (kind: string) =>
    entries
      .filter((e) => e.kind === kind && e.date.startsWith(month))
      .reduce((sum, e) => sum + Math.round(Number(e.amount) * 100), 0);
  const money = (value: number) =>
    (value / 100).toLocaleString("zh-CN", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  const form =
    '<card title="记一笔" subtitle="确认后保存到你的工作区账本 · 人民币 CNY"><columns><input name="amount" type="number" label="金额" placeholder="0.00" required /><choice name="kind" label="收支类型" options="支出|收入" value="支出" required /></columns><columns><choice name="category" label="分类" options="餐饮|交通|学习|生活|工资|其他" required /><date name="date" label="日期" value="' +
    today() +
    '" required /></columns><input name="note" label="备注" placeholder="例如：买了一本新书" /><button primary submit action="ledger.save">确认记账</button></card>';
  return (
    <div className="channel-workbench-content" data-testid="channel-ledger">
      <div className="channel-page-heading">
        <div>
          <span className="channel-eyebrow">LIFE, A LITTLE MORE ORGANIZED</span>
          <h2>每一笔，都心里有数。</h2>
          <p>在卡片里记账，也可以直接告诉{COMPANION_NAME}。</p>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={!entries.length}
          onClick={() => downloadLedger(entries)}
        >
          <Download className="size-4" />
          导出 CSV
        </Button>
      </div>
      <div className="channel-ledger-stats">
        <div>
          <small>本月支出</small>
          <strong>¥ {money(cents("expense"))}</strong>
        </div>
        <div>
          <small>本月收入</small>
          <strong>¥ {money(cents("income"))}</strong>
        </div>
        <div>
          <small>本月结余</small>
          <strong>¥ {money(cents("income") - cents("expense"))}</strong>
        </div>
      </div>
      <ChannelIntelligentUI
        key={formKey}
        text={form}
        initialValues={[{ kind: "支出", date: today() }]}
        onAction={async (request) => {
          await channelWorkspace.saveEntry(ledgerPayload(request, formKey));
          await queryClient.invalidateQueries({ queryKey: key });
          toast.success("已保存到账本");
          setFormKey(crypto.randomUUID());
        }}
      />
      <div className="channel-records-heading">
        <h3>
          收支记录 <span>{entries.length}</span>
        </h3>
        <Input
          aria-label="搜索收支记录"
          placeholder="搜索分类、备注"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <QueryError retry={() => void query.refetch()} />
      ) : (
        <div className="channel-ledger-table">
          <table>
            <thead>
              <tr>
                <th>日期</th>
                <th>分类 / 备注</th>
                <th>金额 · CNY</th>
                <th>
                  <span className="sr-only">操作</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {entries
                .filter((e) => (e.category + " " + e.note).includes(search))
                .map((entry) => (
                  <tr key={entry.id}>
                    <td>{entry.date}</td>
                    <td>
                      <strong>{entry.category}</strong>
                      <small>{entry.note}</small>
                    </td>
                    <td className={entry.kind === "income" ? "is-income" : ""}>
                      {entry.kind === "income" ? "+" : "−"} {entry.amount}
                    </td>
                    <td>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={
                          "删除记录 " + entry.category + " " + entry.amount
                        }
                        onClick={() => setDeleting(entry)}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
          {!entries.length && (
            <p className="channel-empty">
              还没有记录。从第一笔开始，让生活更有条理。
            </p>
          )}
        </div>
      )}
      <Dialog
        open={!!deleting}
        onOpenChange={(open) => !open && setDeleting(null)}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>删除这笔记录？</DialogTitle>
            <DialogDescription>
              {deleting?.category} · ¥{deleting?.amount}，删除后无法恢复。
            </DialogDescription>
          </DialogHeader>
          {remove.isError && <p role="alert">删除失败，请重试。</p>}
          <Button
            variant="destructive"
            disabled={remove.isPending}
            onClick={() => deleting && remove.mutate(deleting.id)}
          >
            确认删除
          </Button>
        </DialogContent>
      </Dialog>
    </div>
  );
}
