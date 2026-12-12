import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { ArrowLeft } from "lucide-react";
import { Link, useParams } from "react-router-dom";

import { ActivityHeatmap } from "@/components/shared/activity-heatmap";
import { PageFrame } from "@/components/shared/page-elements";
import "./dashboard.css";

export { LearningPlanPage } from "./learning-plan-page";

function HomeLink({ base }: { base: string }) {
  useUiLocale();
  return <Link className="study-text-link self-start" to={`${base}/home`}><ArrowLeft aria-hidden="true" size={15} />{translateUi("我的学习空间", "My learning workspace")}</Link>;
}

export function LearningReportPage() {
  useUiLocale();
  const { workspaceId = "" } = useParams();
  return <PageFrame className="study-home">
    <HomeLink base={`/w/${workspaceId}`} />
    <header><h1 data-page-title className="text-2xl font-semibold">{translateUi("学习报告", "Learning report")}</h1>
      <p className="mt-1 text-sm text-muted-foreground">{translateUi("活跃度按新建会话、计划和完成的行动统计。", "Activity counts new conversations and actions planned or completed.")}</p></header>
    <div className="study-card study-activity"><ActivityHeatmap variant="report" /></div>
  </PageFrame>;
}
