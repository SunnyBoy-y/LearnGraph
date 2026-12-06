import { legacySettingsRoutes } from '@/components/shared/settings-nav-data'
import { Suspense } from 'react'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { createBrowserRouter, RouterProvider, Navigate, Route, Routes, useLocation, useParams } from 'react-router-dom'
import { ProductMark } from '@/components/shared/product-mark'
import { AppToaster } from '@/components/shared/app-toaster'

import { WorkspaceShell } from '@/components/layout/workspace-shell'
import { RouteErrorBoundary } from '@/components/shared/route-error-boundary'
import { Button } from '@/components/ui/button'
import { TooltipProvider } from '@/components/ui/tooltip'
import { listGraphs } from '@/api'
import { workspaceQueryKey } from '@/lib/query-keys'
import { AuthProvider, RequireAuth } from '@/features/auth/auth-context'
import { RouteLoading, WorkspaceRouteGuard } from '@/features/auth/workspace-route-guard'
import { useAuth } from '@/features/auth/auth-context-value'
import { registerAuthQueryClient } from '@/lib/auth-query-cache'
import { lazyWithRetry } from '@/lib/lazy-with-retry'
import { offlineOutbox } from '@/lib/offline-outbox'
import { hydratePersistedQueryCache, startPersistedQueryCache } from '@/lib/query-persistence'
import { VoiceSessionProvider } from '@/features/voice/voice-session-controller'
import { useExperimentalFeatures } from '@/features/settings/use-experimental-features'
import { useI18n } from '@/lib/i18n'

const LoginPage = lazyWithRetry(() => import('@/features/auth/login-page').then((module) => ({ default: module.LoginPage })))
const ChangePasswordPage = lazyWithRetry(() => import('@/features/auth/change-password-page').then((module) => ({ default: module.ChangePasswordPage })))
const DashboardPage = lazyWithRetry(() => import('@/features/dashboard/dashboard-page').then((module) => ({ default: module.DashboardPage })))
const LearningSessionsPage = lazyWithRetry(() => import('@/features/dashboard/dashboard-page').then((module) => ({ default: module.LearningSessionsPage })))
const LearningPlanPage = lazyWithRetry(() => import('@/features/dashboard/learning-workspace-pages').then((module) => ({ default: module.LearningPlanPage })))
const LearningReportPage = lazyWithRetry(() => import('@/features/dashboard/learning-workspace-pages').then((module) => ({ default: module.LearningReportPage })))
const GoalConfirmPage = lazyWithRetry(() => import('@/features/goals/goal-pages').then((module) => ({ default: module.GoalConfirmPage })))
const GraphReviewPage = lazyWithRetry(() => import('@/features/goals/goal-pages').then((module) => ({ default: module.GraphReviewPage })))
const CapabilityGraphPage = lazyWithRetry(() => import('@/features/graph/graph-pages').then((module) => ({ default: module.CapabilityGraphPage })))
const GraphWorkspacePage = lazyWithRetry(() => import('@/features/graph/graph-pages').then((module) => ({ default: module.GraphWorkspacePage })))
const JointStudyPage = lazyWithRetry(() => import('@/features/graph/graph-pages').then((module) => ({ default: module.JointStudyPage })))
const ChatCanvasPage = lazyWithRetry(() => import('@/features/chat/chat-pages').then((module) => ({ default: module.ChatCanvasPage })))
const VersionsPage = lazyWithRetry(() => import('@/features/chat/chat-pages').then((module) => ({ default: module.VersionsPage })))
const EvidenceReviewPage = lazyWithRetry(() => import('@/features/learning/learning-pages').then((module) => ({ default: module.EvidenceReviewPage })))
const ExerciseAnswerPage = lazyWithRetry(() => import('@/features/learning/learning-pages').then((module) => ({ default: module.ExerciseAnswerPage })))
const NodeLearningPage = lazyWithRetry(() => import('@/features/learning/retired-learning-redirect').then((module) => ({ default: module.NodeLearningPage })))
const PracticeCenterPage = lazyWithRetry(() => import('@/features/practice/practice-center-page').then((module) => ({ default: module.PracticeCenterPage })))
const PracticeSessionPage = lazyWithRetry(() => import('@/features/practice/practice-session-page').then((module) => ({ default: module.PracticeSessionPage })))
const PracticeReportPage = lazyWithRetry(() => import('@/features/practice/practice-report-page').then((module) => ({ default: module.PracticeReportPage })))
const RoadmapPage = lazyWithRetry(() => import('@/features/learning/learning-pages').then((module) => ({ default: module.RoadmapPage })))
const SourcesPage = lazyWithRetry(() => import('@/features/resources/resource-pages').then((module) => ({ default: module.SourcesPage })))
const DocumentLearningPage = lazyWithRetry(() => import('@/features/resources/document-learning-page').then((module) => ({ default: module.DocumentLearningPage })))
const MemoryPage = lazyWithRetry(() => import('@/features/memory/memory-page').then((module) => ({ default: module.MemoryPage })))
const ReflectionsPage = lazyWithRetry(() => import('@/features/reflections/reflections-page').then((module) => ({ default: module.ReflectionsPage })))
const PersonalizationPage = lazyWithRetry(() => import('@/features/settings/personalization-page').then((module) => ({ default: module.PersonalizationPage })))
const ModelSettingsPage = lazyWithRetry(() => import('@/features/settings/settings-center-pages').then(m => ({ default: m.ModelSettingsPage })))
const VoiceSettingsPage = lazyWithRetry(() => import('@/features/settings/settings-center-pages').then(m => ({ default: m.VoiceSettingsPage })))
const ToolsSettingsPage = lazyWithRetry(() => import('@/features/settings/settings-center-pages').then(m => ({ default: m.ToolsSettingsPage })))
const WorkspaceSettingsPage = lazyWithRetry(() => import('@/features/settings/settings-center-pages').then(m => ({ default: m.WorkspaceSettingsPage })))
const DataSettingsPage = lazyWithRetry(() => import('@/features/settings/settings-center-pages').then(m => ({ default: m.DataSettingsPage })))
const MemorySettingsPage = lazyWithRetry(() => import('@/features/settings/memory-settings-page').then(m => ({ default: m.MemorySettingsPage })))
const ConversationSettingsPage = lazyWithRetry(() => import('@/features/settings/conversation-settings-page').then(m => ({ default: m.ConversationSettingsPage })))
const AccountSettingsPage = lazyWithRetry(() => import('@/features/settings/account-settings-page').then(m => ({ default: m.AccountSettingsPage })))
const AboutPage = lazyWithRetry(() => import('@/features/settings/settings-center-pages').then((module) => ({ default: module.AboutSettingsPage })))
const SchedulesPage = lazyWithRetry(() => import('@/features/schedules/schedules-page').then(m => ({ default: m.SchedulesPage })))
const ChannelHubPage = lazyWithRetry(() => import('@/features/channels/channel-hub-page').then(m => ({ default: m.ChannelHubPage })))
const ArtifactsPage = lazyWithRetry(() => import('@/features/artifacts/artifacts-page').then((module) => ({ default: module.ArtifactsPage })))
const LivingAgentPage = lazyWithRetry(() => import('@/features/living-agent/living-agent-page').then((module) => ({ default: module.LivingAgentPage })))
const ExperimentalSettingsPage = lazyWithRetry(() => import('@/features/settings/experimental-settings-page').then(m => ({ default: m.ExperimentalSettingsPage })))

function LivingAgentRoute() {
  const { workspaceId } = useAuth()
  const { settings, livingAgentEnabled } = useExperimentalFeatures()
  if (settings.isPending) return <RouteLoading />
  return livingAgentEnabled ? <LivingAgentPage /> : <Navigate replace to={`/w/${workspaceId}/home`} />
}
const SessionShareViewPage = lazyWithRetry(() => import('@/features/chat/session-share-view').then((module) => ({ default: module.SessionShareViewPage })))

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      networkMode: 'offlineFirst',
      // Keep regular workspace pages (dashboard/graphs/sources/settings) cached
      // for 5 minutes across route switches so returning to a page does not
      // flash a loading state. Per-session message history sets its own shorter
      // gcTime (15s) and active eviction to keep multi-session RAM bounded.
      staleTime: 30_000,
      gcTime: 5 * 60_000,
      refetchOnWindowFocus: false,
      refetchOnReconnect: true,
    },
    mutations: { retry: 0 },
  },
})
hydratePersistedQueryCache(queryClient)
startPersistedQueryCache(queryClient)
registerAuthQueryClient(queryClient)
offlineOutbox.bindQueryClient(queryClient)

function RootRedirect() {
  const auth = useAuth()
  if (auth.mustChangePassword) {
    return <Navigate replace to="/auth/change-password" />
  }
  // New visitors should land in a blank conversation; the LearnGraph mark in
  // the sidebar remains the explicit link back to the workspace dashboard.
  return <Navigate replace to={auth.authenticated ? `/w/${auth.workspaceId}/chat/new` : '/auth/login'} />
}

function GoalModeRedirect() {
  const { workspaceId = '' } = useParams()
  const location = useLocation()
  const search = new URLSearchParams(location.search)
  search.set('mode', 'goal')
  return <Navigate replace to={`/w/${workspaceId}/chat/new?${search.toString()}`} />
}

/** 联网搜索与网页获取页（SearchPage）对全部用户下线：入口与页面同时撤下，
 *  老书签或手输的 /w/:id/research/search 统一回工作台首页。
 *  只动前端 UI，聊天内的联网搜索与网页抓取能力不受影响。 */
function SearchFetchRemovedRedirect() {
  const { workspaceId = '' } = useParams()
  return <Navigate replace to={`/w/${workspaceId}/home`} />
}

function NotFound() {
  const { tx } = useI18n()
  const auth = useAuth()
  const location = useLocation()
  return (
    <main className="grid min-h-svh place-items-center p-6"><div className="max-w-lg text-center"><ProductMark className="mx-auto size-12" /><h1 className="mt-5 text-2xl font-semibold">{tx('页面不存在', 'Page not found')}</h1><p className="mt-2 text-sm leading-6 text-muted-foreground">{tx('没有找到', 'Could not find')} <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{location.pathname}</code>{tx('。它可能属于尚未启用的扩展。', '. It may belong to an extension that is not enabled yet.')}</p><Button asChild className="mt-5"><a href={auth.authenticated ? `/w/${auth.workspaceId}/chat/new` : '/auth/login'}>{tx('返回 LearnGraph', 'Back to LearnGraph')}</a></Button></div></main>
  )
}

/**
 * 旧「路线」一级页已收敛为图谱里的「学习计划」面板。
 *
 * 老链接（书签 / 历史会话）先尝试把 goalId 解析成本工作区里的对应图谱，再跳到
 * `/w/:id/graphs/:graphId?panel=plan`。如果数据不足以确定图谱（例如目标还没有图
 * 谱），继续渲染原路线页——只做入口收敛，绝不制造 404。
 */
function LegacyRoadmapRoute() {
  const { workspaceId = '', goalId = '' } = useParams()
  const graphs = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'graphs'),
    queryFn: listGraphs,
    enabled: Boolean(workspaceId),
    staleTime: 30_000,
  })
  if (graphs.isPending) return <RouteLoading />
  const graph = graphs.data?.find((item) => item.goal_id === goalId)
  if (graph) {
    return <Navigate replace to={`/w/${workspaceId}/graphs/${graph.id}?panel=plan`} />
  }
  return <RoadmapPage />
}

function LegacySettingsRedirect({ target }: { target: string }) {
  const { workspaceId = '' } = useParams()
  const location = useLocation()
  const [path, query = ''] = target.split('?')
  const search = new URLSearchParams(location.search)
  if (path === 'tools' && search.has('tab')) { search.set('extensionTab', search.get('tab')!); search.delete('tab') }
  if (path === 'conversation' && search.get('tab') === 'projects') { search.set('archiveTab', 'projects'); search.delete('tab') }
  for (const [key, value] of new URLSearchParams(query)) search.set(key, value)
  return <Navigate replace to={`/w/${workspaceId}/settings/${path}?${search}${location.hash}`} />
}

function AppRoutes() {
  return (
    <RouteErrorBoundary><Suspense fallback={<RouteLoading />}><Routes>
      <Route element={<RootRedirect />} path="/" />
      <Route element={<LoginPage />} path="/auth/login" />
      <Route element={<ChangePasswordPage />} path="/auth/change-password" />
      <Route element={<Navigate replace to="/auth/login" />} path="/login" />
      <Route
        element={<RequireAuth><WorkspaceRouteGuard><WorkspaceShell /></WorkspaceRouteGuard></RequireAuth>}
        path="/w/:workspaceId"
      >
        <Route element={<Navigate replace to="chat/new" />} index />
        <Route element={<DashboardPage />} path="home" />
        <Route element={<LearningSessionsPage />} path="learning-sessions" />
        <Route element={<LearningPlanPage />} path="learning-plan" />
        <Route element={<LearningReportPage />} path="learning-report" />
        <Route element={<GoalModeRedirect />} path="goals/new/clarify" />
        <Route element={<GoalConfirmPage />} path="goals/:goalId/confirm" />
        <Route element={<GraphReviewPage />} path="goals/:goalId/graph-review" />
        <Route element={<LegacyRoadmapRoute />} path="goals/:goalId/roadmap" />
        <Route element={<GraphWorkspacePage />} path="graphs" />
        <Route element={<GraphWorkspacePage />} path="graphs/:graphId" />
        <Route element={<CapabilityGraphPage />} path="capabilities" />
        <Route element={<JointStudyPage />} path="learn/joint" />
        <Route element={<NodeLearningPage />} path="learn/nodes/:nodeId" />
        <Route element={<ChatCanvasPage />} path="chat/:sessionId" />
        <Route element={<VersionsPage />} path="chat/:sessionId/versions" />
        <Route element={<SourcesPage />} path="sources" />
        <Route element={<DocumentLearningPage />} path="documents/:fileId" />
        <Route
          // 联网搜索与网页获取（Search & fetch）页面已下线：入口与页面同时撤下。
          element={<SearchFetchRemovedRedirect />}
          path="research/search"
        />
        <Route element={<EvidenceReviewPage />} path="evidence/review" />
        <Route element={<PracticeCenterPage />} path="practice" />
        <Route element={<PracticeSessionPage />} path="practice/session/:practiceSessionId" />
        <Route element={<PracticeReportPage />} path="practice/report/:practiceSessionId" />
        <Route element={<ExerciseAnswerPage />} path="practice/:setId/:questionId" />
        <Route element={<MemoryPage />} path="memory" />
        <Route element={<ReflectionsPage />} path="reflections" />
        <Route element={<ReflectionsPage />} path="reflections/:reportId" />
        <Route element={<Navigate replace to="../settings/memory" />} path="memory/settings" />
        <Route element={<Navigate replace to="general" />} path="settings" />
        <Route element={<PersonalizationPage />} path="settings/general" />
        <Route element={<ConversationSettingsPage />} path="settings/conversation" />
        <Route element={<MemorySettingsPage />} path="settings/memory" />
        <Route element={<VoiceSettingsPage />} path="settings/voice" />
        <Route element={<ModelSettingsPage />} path="settings/models" />
        <Route element={<ToolsSettingsPage />} path="settings/tools" />
        <Route element={<ExperimentalSettingsPage />} path="settings/experimental" />
        <Route element={<WorkspaceSettingsPage />} path="settings/workspace" />
        <Route element={<AccountSettingsPage />} path="settings/account" />
        <Route element={<DataSettingsPage />} path="settings/data" />
        {Object.entries(legacySettingsRoutes).map(([oldPath, target]) => <Route key={oldPath} path={`settings/${oldPath}`} element={<LegacySettingsRedirect target={target}/>} />)}
        <Route element={<AboutPage />} path="settings/about" />
        <Route element={<ArtifactsPage />} path="artifacts" />
        <Route element={<SchedulesPage />} path="schedules" />
        <Route element={<ChannelHubPage />} path="channels" />
        <Route element={<ChannelHubPage />} path="channels/:conversationId" />
        <Route element={<LivingAgentRoute />} path="companion" />
        <Route element={<Navigate replace to="../artifacts" />} path="settings/artifacts" />
      </Route>
      <Route element={<NotFound />} path="*" />
      <Route element={<SessionShareViewPage />} path="/share/:token" />
    </Routes></Suspense></RouteErrorBoundary>
  )
}

const router = createBrowserRouter([{ path: '*', element: <AppRoutes /> }])

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delayDuration={220}>
        <AuthProvider>
          <VoiceSessionProvider>
            <RouterProvider router={router} />
          </VoiceSessionProvider>
          <AppToaster />
        </AuthProvider>
      </TooltipProvider>
    </QueryClientProvider>
  )
}
