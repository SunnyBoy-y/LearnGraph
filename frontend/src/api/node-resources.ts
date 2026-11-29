import { apiClient } from "@/api/client";
import type { ActionResponse } from "@/types/common";
import type {
  MaterialReadingState,
  MaterialReadingStateUpdatePayload,
  MaterialReadingSummary,
  NodeResourceItem,
  NodeResourceLinkCreatePayload,
  NodeResourceLinkUpdatePayload,
  NodeResourcesResponse,
  ResourceKind,
  ResourceLinkedNode,
} from "@/types/node-resources";

export function listNodeResources(graphId: string, nodeId: string) {
  return apiClient.get<NodeResourcesResponse>(
    `/graphs/${encodeURIComponent(graphId)}/nodes/${encodeURIComponent(nodeId)}/resources`,
  );
}

export function linkNodeResource(
  graphId: string,
  nodeId: string,
  payload: NodeResourceLinkCreatePayload,
) {
  return apiClient.post<NodeResourceItem>(
    `/graphs/${encodeURIComponent(graphId)}/nodes/${encodeURIComponent(nodeId)}/resources`,
    payload,
  );
}

export function updateNodeResource(
  graphId: string,
  nodeId: string,
  linkId: string,
  payload: NodeResourceLinkUpdatePayload,
) {
  return apiClient.patch<NodeResourceItem>(
    `/graphs/${encodeURIComponent(graphId)}/nodes/${encodeURIComponent(nodeId)}/resources/${encodeURIComponent(linkId)}`,
    payload,
  );
}

export function unlinkNodeResource(
  graphId: string,
  nodeId: string,
  linkId: string,
  resourceKind: ResourceKind = "file",
) {
  return apiClient.delete<ActionResponse>(
    `/graphs/${encodeURIComponent(graphId)}/nodes/${encodeURIComponent(nodeId)}/resources/${encodeURIComponent(linkId)}?resource_kind=${encodeURIComponent(resourceKind)}`,
  );
}

export function getMaterialReadingSummary(
  resourceKind: ResourceKind,
  resourceId: string,
  params?: { page?: number; locator?: string },
) {
  const query = new URLSearchParams();
  if (params?.page) query.set("page", String(params.page));
  if (params?.locator) query.set("locator", params.locator);
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return apiClient.get<MaterialReadingSummary>(
    `/resources/${encodeURIComponent(resourceKind)}/${encodeURIComponent(resourceId)}/reading-state${suffix}`,
  );
}

export function updateMaterialReadingState(
  resourceKind: ResourceKind,
  resourceId: string,
  payload: MaterialReadingStateUpdatePayload,
) {
  return apiClient.put<MaterialReadingState>(
    `/resources/${encodeURIComponent(resourceKind)}/${encodeURIComponent(resourceId)}/reading-state`,
    payload,
  );
}

export function listResourceLinkedNodes(
  resourceKind: ResourceKind,
  resourceId: string,
  params?: { page?: number; locator?: string },
) {
  const query = new URLSearchParams();
  if (params?.page) query.set("page", String(params.page));
  if (params?.locator) query.set("locator", params.locator);
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return apiClient.get<ResourceLinkedNode[]>(
    `/resources/${encodeURIComponent(resourceKind)}/${encodeURIComponent(resourceId)}/nodes${suffix}`,
  );
}
