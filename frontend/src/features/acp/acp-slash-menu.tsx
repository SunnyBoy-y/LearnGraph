import type { ACPSlashCommand } from '@/api/acp'

export function ACPSlashMenu({
  query,
  commands,
  onSelect,
}: {
  query: string
  commands: ACPSlashCommand[]
  onSelect: (commandName: string) => void
}) {
  if (!query.startsWith('/') || /\s/.test(query) || commands.length === 0) {
    return null
  }
  const needle = query.slice(1).toLowerCase()
  const filtered = commands
    .filter((cmd) => cmd.name.toLowerCase().includes(needle))
    .slice(0, 8)
  if (filtered.length === 0) {
    return null
  }

  return (
    <div
      role="listbox"
      className="mb-1.5 max-h-48 overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-sm"
    >
      {filtered.map((cmd) => (
        <button
          key={cmd.name}
          type="button"
          role="option"
          aria-selected="false"
          className="flex w-full items-center justify-between gap-3 rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-accent"
          onClick={() => onSelect(cmd.name)}
        >
          <span className="font-mono font-medium">/{cmd.name}</span>
          {cmd.description ? (
            <span className="truncate text-muted-foreground">{cmd.description}</span>
          ) : null}
        </button>
      ))}
    </div>
  )
}
