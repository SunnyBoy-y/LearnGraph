import { useSyncExternalStore } from "react";
import type {
  WorkspaceActiveResourceSnapshot,
  WorkspaceContextSnapshot,
  WorkspaceOpenResourceSnapshot,
  WorkspacePinnedReferenceSnapshot,
  WorkspaceSelectionSnapshot,
} from "@/types/node-resources";

export interface WorkspaceNavigateResourceRequest {
  fileId: string;
  filename?: string;
  mimeType?: string;
  sessionId?: string;
  page?: number;
  locator?: string;
  highlightText?: string;
}

export interface WorkspaceQuickAskRequest {
  action: "explain" | "ask" | "quote";
  resourceId: string;
  title: string;
  selectedText: string;
  location: Record<string, unknown>;
}

export interface WorkspaceFocusGraphNodeRequest {
  graphId: string;
  nodeId: string;
}

export interface WorkspaceBridgeState {
  activeTabKind: string;
  openResources: WorkspaceOpenResourceSnapshot[];
  activeResource: WorkspaceActiveResourceSnapshot | null;
  selection: WorkspaceSelectionSnapshot | null;
  pinnedReferences: (WorkspacePinnedReferenceSnapshot & { key: string })[];
  followReading: boolean;
  pendingNavigation: WorkspaceNavigateResourceRequest | null;
}

type Listener = () => void;
type NavigateListener = (req: WorkspaceNavigateResourceRequest) => void;
type QuickAskListener = (req: WorkspaceQuickAskRequest) => void;
type FocusNodeListener = (req: WorkspaceFocusGraphNodeRequest) => void;

class WorkspaceContextBridgeStore {
  private state: WorkspaceBridgeState = {
    activeTabKind: "",
    openResources: [],
    activeResource: null,
    selection: null,
    pinnedReferences: [],
    followReading: true,
    pendingNavigation: null,
  };

  private listeners = new Set<Listener>();
  private navigateListeners = new Set<NavigateListener>();
  private quickAskListeners = new Set<QuickAskListener>();
  private focusNodeListeners = new Set<FocusNodeListener>();

  private emit() {
    for (const listener of this.listeners) {
      listener();
    }
  }

  getState = (): WorkspaceBridgeState => this.state;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  setOpenResources(
    activeTabKind: string,
    openResources: WorkspaceOpenResourceSnapshot[],
    activeResource: WorkspaceActiveResourceSnapshot | null,
  ) {
    const prev = this.state;
    const preservedLocation =
      activeResource &&
      prev.activeResource &&
      prev.activeResource.id === activeResource.id &&
      Object.keys(activeResource.location).length === 0
        ? prev.activeResource.location
        : activeResource?.location ?? {};
    const nextActive = activeResource
      ? { ...activeResource, location: preservedLocation }
      : null;
    const selection =
      nextActive && prev.selection?.resource_id === nextActive.id
        ? prev.selection
        : null;
    this.state = {
      ...prev,
      activeTabKind,
      openResources: openResources.slice(0, 10),
      activeResource: nextActive,
      selection,
    };
    this.emit();
  }

  updateLocation(
    resourceId: string,
    title: string,
    location: Record<string, unknown>,
    kind = "file",
  ) {
    const prev = this.state;
    const mergedLocation =
      prev.activeResource?.id === resourceId
        ? { ...prev.activeResource.location, ...location }
        : { ...location };
    this.state = {
      ...prev,
      activeTabKind: kind,
      activeResource: {
        kind,
        id: resourceId,
        title,
        location: mergedLocation,
      },
    };
    this.emit();
  }

  setSelection(selection: WorkspaceSelectionSnapshot | null) {
    this.state = { ...this.state, selection };
    this.emit();
  }

  setFollowReading(follow: boolean) {
    if (this.state.followReading === follow) return;
    this.state = { ...this.state, followReading: follow };
    this.emit();
  }

  pinReference(ref: WorkspacePinnedReferenceSnapshot) {
    const page = typeof ref.location?.page === "number" ? ref.location.page : "";
    const snippetKey = (ref.selected_text ?? "").slice(0, 40);
    const key = `${ref.kind}:${ref.resource_id}:${page}:${snippetKey}`;
    const existing = this.state.pinnedReferences.filter((item) => item.key !== key);
    this.state = {
      ...this.state,
      pinnedReferences: [{ ...ref, key }, ...existing].slice(0, 8),
    };
    this.emit();
  }

  unpinReference(key: string) {
    this.state = {
      ...this.state,
      pinnedReferences: this.state.pinnedReferences.filter((item) => item.key !== key),
    };
    this.emit();
  }

  clearPinnedReferences() {
    if (this.state.pinnedReferences.length === 0) return;
    this.state = { ...this.state, pinnedReferences: [] };
    this.emit();
  }

  buildFrozenSnapshot(): WorkspaceContextSnapshot | null {
    const {
      activeTabKind,
      openResources,
      activeResource,
      selection,
      pinnedReferences,
      followReading,
    } = this.state;
    const effectiveActive = followReading ? activeResource : null;
    const effectiveSelection = followReading ? selection : null;
    if (!effectiveActive && !effectiveSelection && pinnedReferences.length === 0) {
      return null;
    }
    return {
      active_tab_kind: activeTabKind,
      open_resources: openResources,
      active_resource: effectiveActive
        ? {
            kind: effectiveActive.kind,
            id: effectiveActive.id,
            title: effectiveActive.title,
            location: { ...effectiveActive.location },
          }
        : null,
      selection: effectiveSelection
        ? {
            resource_id: effectiveSelection.resource_id,
            title: effectiveSelection.title,
            text: effectiveSelection.text,
            location: { ...effectiveSelection.location },
            pinned: effectiveSelection.pinned,
          }
        : null,
      pinned_references: pinnedReferences.map(({ key: _key, ...rest }) => ({
        ...rest,
        location: { ...rest.location },
      })),
    };
  }

  requestNavigateResource(req: WorkspaceNavigateResourceRequest) {
    this.state = { ...this.state, pendingNavigation: req };
    this.emit();
    for (const listener of this.navigateListeners) {
      listener(req);
    }
  }

  consumePendingNavigation(fileId: string): WorkspaceNavigateResourceRequest | null {
    const pending = this.state.pendingNavigation;
    if (!pending || pending.fileId !== fileId) return null;
    this.state = { ...this.state, pendingNavigation: null };
    this.emit();
    return pending;
  }

  subscribeNavigateResource(listener: NavigateListener): (() => void) {
    this.navigateListeners.add(listener);
    return () => {
      this.navigateListeners.delete(listener);
    };
  }

  requestQuickAsk(req: WorkspaceQuickAskRequest) {
    this.pinReference({
      kind: "file",
      resource_id: req.resourceId,
      title: req.title,
      location: req.location,
      selected_text: req.selectedText,
    });
    for (const listener of this.quickAskListeners) {
      listener(req);
    }
  }

  subscribeQuickAsk(listener: QuickAskListener): (() => void) {
    this.quickAskListeners.add(listener);
    return () => {
      this.quickAskListeners.delete(listener);
    };
  }

  requestFocusGraphNode(req: WorkspaceFocusGraphNodeRequest) {
    for (const listener of this.focusNodeListeners) {
      listener(req);
    }
  }

  subscribeFocusGraphNode(listener: FocusNodeListener): (() => void) {
    this.focusNodeListeners.add(listener);
    return () => {
      this.focusNodeListeners.delete(listener);
    };
  }

  reset() {
    this.state = {
      activeTabKind: "",
      openResources: [],
      activeResource: null,
      selection: null,
      pinnedReferences: [],
      followReading: true,
      pendingNavigation: null,
    };
    this.emit();
  }
}

export const workspaceContextBridge = new WorkspaceContextBridgeStore();

export function useWorkspaceContextBridge(): WorkspaceBridgeState {
  return useSyncExternalStore(
    workspaceContextBridge.subscribe,
    workspaceContextBridge.getState,
    workspaceContextBridge.getState,
  );
}
