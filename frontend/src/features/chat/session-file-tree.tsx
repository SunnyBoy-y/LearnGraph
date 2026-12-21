import { getLocale as uiLocale } from '@/lib/i18n'
import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { Folder, FolderOpen } from "lucide-react";
import { useMemo, type ReactNode } from "react";
import type { SessionFile } from "@/types/files";
import {
  compareSessionFileNames,
  compareSessionFiles,
  DEFAULT_SESSION_FILE_SORT,
  sessionFileKey,
  sessionFilePath,
  type SessionFileSort,
} from "@/lib/session-files";

interface FileDirectory {
  name: string;
  path: string;
  directories: Map<string, FileDirectory>;
  files: SessionFile[];
}

export function SessionFileTree({ files, renderFile, folders, renderFolderActions, sort = DEFAULT_SESSION_FILE_SORT }: {
  files: SessionFile[];
  folders?: string[];
  renderFolderActions?: (path: string) => ReactNode;
  renderFile: (file: SessionFile, name: string) => ReactNode;
  sort?: SessionFileSort;
}) {
  useUiLocale();
  const root = useMemo(() => {
    const root: FileDirectory = { name: "", path: "", directories: new Map(), files: [] };
    function directoryFor(segments: string[]) {
      let directory = root;
      for (const name of segments) {
        if (!directory.directories.has(name)) {
          directory.directories.set(name, { name, path: `${directory.path}/${name}`, directories: new Map(), files: [] });
        }
        directory = directory.directories.get(name)!;
      }
      return directory;
    }
    for (const folder of folders ?? []) directoryFor(folder.split('/'));
    for (const file of files) {
      directoryFor(sessionFilePath(file).split('/').slice(0, -1)).files.push(file);
    }
    return root;
  }, [files, folders]);

  function entries(directory: FileDirectory): ReactNode {
    const locale = uiLocale();
    return <ul className="session-file-tree__entries">
      {[...directory.directories.values()].sort((a, b) => compareSessionFileNames(a.name, b.name, locale, sort.by === "name" ? sort.direction : "asc")).map(child => (
        <li key={`directory:${child.path}`}>
          {renderFolderActions?.(child.path.slice(1))}
          <details className="session-file-tree__directory">
            <summary title={child.path.slice(1)}>
              <Folder className="session-file-tree__folder-closed size-4" />
              <FolderOpen className="session-file-tree__folder-open size-4" />
              <span>{child.name}</span>
            </summary>
            {entries(child)}
          </details>
        </li>
      ))}
      {[...directory.files].sort((a, b) => compareSessionFiles(a, b, sort, locale)).map(file => (
        <li key={`file:${sessionFileKey(file)}`}>{renderFile(file, sessionFilePath(file).split("/").at(-1) || file.filename)}</li>
      ))}
    </ul>;
  }

  return <nav aria-label={translateUi("文件目录", "File tree")} className="session-file-tree">{entries(root)}</nav>;
}
