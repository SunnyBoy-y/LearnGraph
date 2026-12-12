import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { Link, useInRouterContext, useLocation, useParams } from "react-router-dom";
import { PanelRightOpen } from "lucide-react";
import { Button } from "@/components/ui/button";

export const WORKSPACE_FILE_PARAM = "previewFile";
export const WORKSPACE_ARTIFACT_PARAM = "previewArtifact";

export function WorkspaceFileLink(props: { fileId: string; onOpen?: () => void; iconOnly?: boolean }) {
  return useInRouterContext() && props.fileId ? <RoutedWorkspaceFileLink {...props} /> : null;
}

function RoutedWorkspaceFileLink({ fileId, onOpen, iconOnly }: { fileId: string; onOpen?: () => void; iconOnly?: boolean }) {
  useUiLocale();
  const { workspaceId } = useParams();
  const { pathname, search, hash } = useLocation();
  if (!workspaceId) return null;
  const isChat = pathname.startsWith(`/w/${encodeURIComponent(workspaceId)}/chat/`);
  const params = new URLSearchParams(isChat ? search : "");
  params.delete(WORKSPACE_ARTIFACT_PARAM);
  params.set(WORKSPACE_FILE_PARAM, fileId);
  const label = translateUi("在工作台预览", "Preview in workspace");
  return <Button asChild size={iconOnly ? "icon-sm" : "xs"} variant="ghost"><Link aria-label={label} title={label} to={{ pathname: isChat ? pathname : `/w/${encodeURIComponent(workspaceId)}/chat/new`, search: `?${params}`, hash: isChat ? hash : "" }} onClick={onOpen}><PanelRightOpen className="size-4" />{!iconOnly && label}</Link></Button>;
}
