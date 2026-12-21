import { lazy } from 'react'
import { PageFrame, PageIntro } from '@/components/shared/page-elements'
import { useI18n } from '@/lib/i18n'
import { SettingsTabs } from './settings-tabs'
import { SettingsSection } from './settings-primitives'
import { VoiceInputSettings } from './voice-input-settings'
import { VoiceTTSSettingsPanel } from './voice-tts-settings-panel'
import { VoiceDebugSettings } from './voice-debug-settings'
import { WorkspaceOverview } from './workspace-overview'
import { TaskModelSettings } from './task-model-settings'
import { LocalDataSettings } from './local-data-settings'
import { SiteBackupPanel } from './site-backup-panel'
import { IMChannelsSettings } from './im-channels-settings'
import { GitHubSettings } from './github-settings'
import { ACPAgentsSettings } from './acp-agents-settings'

const AboutPage = lazy(() => import('./about-page').then(m => ({ default: m.AboutPage })))
const UpdatesPage = lazy(() => import('./updates-page').then(m => ({ default: m.UpdatesPage })))
const ProvidersPage = lazy(() => import('./provider-pages').then(m => ({ default: m.ProvidersPage })))
const UsagePage = lazy(() => import('./usage-pages').then(m => ({ default: m.UsagePage })))
const VoiceRelayPage = lazy(() => import('./voice-relay-page').then(m => ({ default: m.VoiceRelayPage })))
const ExtensionsPage = lazy(() => import('./extension-pages').then(m => ({ default: m.ExtensionsPage })))
const SearchFetchPage = lazy(() => import('./search-fetch-page').then(m => ({ default: m.SearchFetchPage })))
const AccessManagementPage = lazy(() => import('./control-pages').then(m => ({ default: m.AccessManagementPage })))
const SessionSharingPage = lazy(() => import('./session-sharing-page').then(m => ({ default: m.SessionSharingPage })))
const AuditPage = lazy(() => import('./governance-pages').then(m => ({ default: m.AuditPage })))
const MigrationPage = lazy(() => import('./governance-pages').then(m => ({ default: m.MigrationPage })))

export function ModelSettingsPage() {
  const { tx } = useI18n()
  return <PageFrame><PageIntro title={tx("模型与服务", "Models & Providers")} description={tx("管理服务连接、任务模型与用量预算。", "Manage provider connections, task models, and usage budgets.")}/>
    <SettingsTabs items={[
      { id: 'connections', label: tx('服务连接', 'Connections'), content: <ProvidersPage/> },
      { id: 'tasks', label: tx('任务模型分配', 'Task models'), content: <TaskModelSettings/> },
      { id: 'usage', label: tx('用量与预算', 'Usage & budget'), content: <UsagePage/> },
    ]}/></PageFrame>
}

export function VoiceSettingsPage() {
  const { tx } = useI18n()
  return <PageFrame><PageIntro title={tx("语音与音频", "Voice & Audio")} description={tx("管理语音识别、音频处理与中继连接。", "Manage speech recognition, audio processing, and voice relay.")}/>
    <SettingsTabs items={[
      { id: 'input', label: tx('语音输入', 'Voice input'), content: <VoiceInputSettings/> },
      { id: 'tts', label: tx('语音合成', 'Text-to-speech'), content: <VoiceTTSSettingsPanel/> },
      { id: 'relay', label: tx('语音中继', 'Voice relay'), content: <SettingsSection title={tx("语音中继", "Voice relay")} description={tx("全系统配置，仅系统管理员可修改。", "System-wide configuration, editable by administrators only.")}><VoiceRelayPage/></SettingsSection> },
      { id: 'diagnostics', label: tx('高级诊断', 'Diagnostics'), content: <VoiceDebugSettings/> },
    ]}/></PageFrame>
}

export function ToolsSettingsPage() {
  const { tx } = useI18n()
  return <PageFrame><PageIntro title={tx("工具与扩展", "Tools & Extensions")} description={tx("管理扩展、搜索与网页抓取能力。", "Manage extensions, search, web fetch, and messaging channels.")}/>
    <SettingsTabs items={[
      { id: 'extensions', label: tx('已安装工具与扩展', 'Installed extensions'), content: <ExtensionsPage/> },
      { id: 'acp', label: tx('ACP代理', 'ACP Agents'), content: <ACPAgentsSettings/> },
      { id: 'search', label: tx('搜索与网页抓取', 'Search & fetch'), content: <SearchFetchPage/> },
      { id: 'im', label: tx('消息渠道', 'Messaging channels'), content: <IMChannelsSettings/> },
      ...(import.meta.env.MODE === 'desktop' ? [{ id: 'github', label: 'GitHub', content: <GitHubSettings/> }] : []),
    ]}/></PageFrame>
}

export function WorkspaceSettingsPage() {
  const { tx } = useI18n()
  return <PageFrame><PageIntro title={tx("工作区与协作", "Workspace & Collaboration")} description={tx("查看工作区资料，管理成员、分享与权限审计。", "View workspace details and manage members, sharing, and audit logs.")}/>
    <SettingsTabs items={[
      { id: 'overview', label: tx('工作区概览', 'Overview'), content: <WorkspaceOverview/> },
      { id: 'members', label: tx('成员与访问', 'Members & access'), content: <AccessManagementPage section="collaboration"/> },
      { id: 'sharing', label: tx('会话与分享', 'Session sharing'), content: <SessionSharingPage/> },
      { id: 'audit', label: tx('权限审计', 'Access audit'), content: <AuditPage/> },
    ]}/></PageFrame>
}

export function DataSettingsPage() {
  const { tx } = useI18n()
  return <PageFrame><PageIntro title={tx("数据与存储", "Data & Storage")} description={tx("清理本设备数据，管理存储与迁移。", "Clear local device data and manage storage and migrations.")}/>
    <SettingsTabs items={[
      { id: 'local', label: tx('本地数据', 'Local data'), content: <LocalDataSettings/> },
      { id: 'backup', label: tx('全站备份与恢复', 'Backup & restore'), content: <SiteBackupPanel/> },
      { id: 'migration', label: tx('存储与数据迁移', 'Storage migration'), content: <MigrationPage/> },
    ]}/></PageFrame>
}

export function AboutSettingsPage() {
  const { tx } = useI18n()
  return <PageFrame><PageIntro title={tx("关于", "About")} description={tx("查看 LearnGraph 信息与版本更新。", "View LearnGraph info and software updates.")}/><SettingsTabs items={[{id:'about',label:tx('关于 LearnGraph', 'About LearnGraph'),content:<AboutPage/>},{id:'updates',label:tx('版本与更新', 'Updates'),content:<UpdatesPage/>}]}/></PageFrame>
}
