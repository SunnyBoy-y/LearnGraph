import { useState, type ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'

export function SettingsSection({ title, description, icon, children, danger = false, divided = false, id, ariaLabel }: {
  title?: string; description?: string; icon?: ReactNode; children: ReactNode; danger?: boolean; divided?: boolean; id?: string; ariaLabel?: string
}) {
  return <section id={id} aria-label={ariaLabel} className={cn('settings-section', danger && 'settings-section--danger')}>
    {title || description ? <div className="mb-3">{title ? <h2 className="flex items-center gap-2 text-base font-semibold">{icon}{title}</h2> : null}
      {description ? <p className="mt-1 text-xs leading-5 text-muted-foreground">{description}</p> : null}</div> : null}
    <div className={cn('settings-rows', divided && 'settings-rows--divided')}>{children}</div>
  </section>
}

export function SettingRow({ title, description, children, className, controlClassName, htmlFor }: {
  title: string; description?: string; children: ReactNode; className?: string; controlClassName?: string; htmlFor?: string
}) {
  const TitleTag = htmlFor ? 'label' : 'p'
  return <div className={cn('settings-row', className)}><div className="min-w-0 flex-1">
    <TitleTag htmlFor={htmlFor} className={cn('block text-[14px] font-medium leading-5', htmlFor && 'cursor-pointer')}>{title}</TitleTag>
    {description ? <p className="mt-1 text-xs leading-5 text-muted-foreground">{description}</p> : null}</div>
    <div className={cn('settings-row__control', controlClassName)}>{children}</div></div>
}

export const SettingsRow = SettingRow

// Native details keeps form state mounted while collapsed and supports keyboard navigation.
export function AdvancedSettings({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  const [visited, setVisited] = useState(false)
  return <details onToggle={event => { if (event.currentTarget.open) setVisited(true) }} className="settings-advanced group"><summary className="flex cursor-pointer list-none items-center gap-3 rounded-lg py-3 [&::-webkit-details-marker]:hidden text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring">
    <span className="min-w-0 flex-1">{title}{description ? <span className="mt-1 block text-xs font-normal text-muted-foreground">{description}</span> : null}</span>
    <ChevronDown className="size-4 shrink-0 motion-safe:transition-transform group-open:rotate-180"/></summary>
    <div className="space-y-4 pt-3">{visited ? children : null}</div></details>
}

