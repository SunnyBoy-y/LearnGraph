import { apiClient } from "./client";
import type { CardState } from "simple-intelligent-ui";

export type StoredCardRecords = Record<
  string,
  Pick<CardState, "status" | "values" | "result">
>;
export interface StoredCards {
  version: number;
  records: StoredCardRecords;
}

export interface LedgerEntry {
  id: string;
  amount: string;
  kind: "expense" | "income";
  category: string;
  note: string;
  date: string;
  created_at: string;
}
export const channelWorkspace = {
  cards: (messageId: string, slot: string) =>
    apiClient.get<StoredCards>(
      "/im/hub/workbench/cards/" +
        encodeURIComponent(messageId) +
        "/" +
        encodeURIComponent(slot),
    ),
  saveCards: (
    messageId: string,
    slot: string,
    expected_version: number,
    records: StoredCardRecords,
  ) =>
    apiClient.put<StoredCards>(
      "/im/hub/workbench/cards/" +
        encodeURIComponent(messageId) +
        "/" +
        encodeURIComponent(slot),
      { expected_version, records },
    ),
  assistant: () =>
    apiClient.post<{ session_id: string }>("/im/hub/workbench/assistant", {}),
  ledger: () =>
    apiClient.get<{ entries: LedgerEntry[] }>("/im/hub/workbench/ledger"),
  saveEntry: (payload: {
    request_id: string;
    amount: string;
    kind: string;
    category: string;
    note: string;
    date: string;
  }) => apiClient.put<LedgerEntry>("/im/hub/workbench/ledger", payload),
  deleteEntry: (id: string) =>
    apiClient.delete(`/im/hub/workbench/ledger/${encodeURIComponent(id)}`),
};
