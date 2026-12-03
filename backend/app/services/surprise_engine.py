from __future__ import annotations

import html
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.domain.living_agent_models import AgentAutobiographicalMemory, AgentSelfState
from app.domain.models import ChatSession, Workspace, utc_now
from app.services.im_channels import actor as resolve_workspace_actor
from app.services.im_media import store_im_bytes
from app.services.artifact_gateway import ArtifactGatewayService
from app.api.deps import WorkspaceContext
from app.core.security import Principal


@dataclass
class SurpriseGiftResult:
    occasion: str
    title: str
    summary: str
    filename: str
    html_content: str
    artifact_id: str
    artifact_version_id: str
    share_token: str
    share_url: str
    artifact_origin: str
    privacy_level: str


def detect_best_occasion(
    db: Session,
    state: AgentSelfState,
    *,
    requested: str = "auto",
    now: datetime | None = None,
) -> str:
    if requested and requested != "auto":
        return requested
    current = now or utc_now()
    dates = state.special_dates_json if isinstance(state.special_dates_json, dict) else {}
    birthday = str(dates.get("birthday") or "").strip()
    today_mmdd = current.strftime("%m-%d")
    if birthday and (birthday.endswith(today_mmdd) or birthday == today_mmdd):
        return "birthday"
    first_met = str(dates.get("first_met_date") or "").strip()
    if first_met:
        try:
            met_date = datetime.fromisoformat(first_met).date()
            days = (current.date() - met_date).days
            if days > 0 and days % 100 == 0:
                return "anniversary_100"
        except ValueError:
            pass
    interests = state.current_interests_json if isinstance(state.current_interests_json, list) else []
    if len(interests) >= 2:
        return "study_streak"
    if interests:
        return "repeated_idea"
    return "ordinary_day"


def _collect_context_snippets(db: Session, state: AgentSelfState) -> tuple[list[str], list[str]]:
    interests = [
        str(item.get("topic") or "").strip()
        for item in (state.current_interests_json or [])
        if isinstance(item, dict) and str(item.get("topic") or "").strip()
    ]
    recent_sessions = list(
        db.scalars(
            select(ChatSession)
            .where(ChatSession.workspace_id == state.workspace_id)
            .order_by(ChatSession.updated_at.desc())
            .limit(4)
        )
    )
    session_titles = [s.title.strip() for s in recent_sessions if (s.title or "").strip()]
    shared = list(
        db.scalars(
            select(AgentAutobiographicalMemory)
            .where(
                AgentAutobiographicalMemory.workspace_id == state.workspace_id,
                AgentAutobiographicalMemory.user_id == state.user_id,
            )
            .order_by(AgentAutobiographicalMemory.occurred_at.desc())
            .limit(4)
        )
    )
    memories = [f"{m.title}：{m.content[:72]}" for m in shared]
    topics = list(dict.fromkeys(interests + session_titles))[:6]
    if not topics:
        topics = ["知识图谱设计", "Agent 自主运行时", "长期记忆架构", "清晰的产品直觉"]
    if not memories:
        memories = [
            "我们一起把复杂想法拆成一步步能落地的系统",
            "你总能先把问题想透，再回头把它打磨得更简洁",
            "本猫一直在后台替你留心那些值得深挖的新线索",
        ]
    return topics, memories


def _render_birthday_html(identity_name: str, memories: list[str], topics: list[str]) -> str:
    mem_items = "".join(
        f'<li class="mem-card"><span class="dot"></span><div>{html.escape(m)}</div></li>'
        for m in memories[:4]
    )
    topic_chips = "".join(
        f'<span class="chip">{html.escape(t)}</span>' for t in topics[:4]
    )
    safe_name = html.escape(identity_name)
    return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>生日快乐呀 · {safe_name} 给你的小惊喜</title>
<style>
  :root {{ --bg:#faf6ee; --ink:#2c251e; --muted:#746757; --accent:#c48b3f; --card:#fffdf8; --line:#e8dfd1; }}
  * {{ box-sizing:border-box; }}
  body {{ margin:0; font-family:"PingFang SC","Microsoft YaHei",system-ui,sans-serif; background:var(--bg); color:var(--ink); min-height:100vh; display:flex; align-items:center; justify-content:center; padding:clamp(12px, 4vw, 24px); overflow-wrap:anywhere; }}
  img, video, svg {{ max-width:100%; height:auto; }}
  pre {{ overflow-x:auto; }}
  .wrap {{ max-width:680px; width:100%; min-width:0; background:var(--card); border:1px solid var(--line); border-radius:16px; padding:clamp(18px, 4vw, 32px) clamp(16px, 4vw, 28px); box-shadow:0 18px 50px rgba(68,49,24,.08); text-align:center; }}
  .cat {{ width:86px; height:86px; margin:0 auto 14px; border-radius:24px; background:#efe5d4; display:grid; place-items:center; font-size:40px; transition:transform .25s ease; }}
  .cat.happy {{ transform:scale(1.08) rotate(-4deg); }}
  h1 {{ margin:6px 0 8px; font-size:30px; letter-spacing:0; }}
  .sub {{ color:var(--muted); margin:0 0 22px; font-size:15px; }}
  .candles {{ display:flex; justify-content:center; gap:18px; margin:20px 0 24px; }}
  .candle {{ cursor:pointer; border:1px solid var(--line); background:#fff; border-radius:12px; padding:12px 16px; min-width:74px; transition:transform .18s ease, background .2s; }}
  .candle:hover {{ transform:translateY(-3px); }}
  .flame {{ font-size:26px; display:block; transition:opacity .25s, transform .25s; }}
  .candle.out .flame {{ opacity:.2; transform:scale(.6); }}
  .candle span.lbl {{ font-size:12px; color:var(--muted); }}
  .btn {{ background:var(--accent); color:#fff; border:none; border-radius:10px; padding:11px 22px; font-size:14px; font-weight:600; cursor:pointer; }}
  .wish {{ margin:18px auto 0; max-width:520px; font-size:14px; line-height:1.8; color:var(--ink); display:none; padding:16px; border-radius:12px; background:#f7f1e5; text-align:left; }}
  .wish.show {{ display:block; }}
  ul.mems {{ list-style:none; padding:0; margin:22px 0 12px; text-align:left; display:grid; gap:10px; }}
  .mem-card {{ display:flex; gap:10px; align-items:flex-start; padding:11px 14px; border-radius:10px; border:1px solid var(--line); background:#fff; font-size:13.5px; line-height:1.55; }}
  .dot {{ width:8px; height:8px; border-radius:50%; background:var(--accent); margin-top:7px; flex-shrink:0; }}
  .chips {{ display:flex; flex-wrap:wrap; gap:8px; justify-content:center; margin-top:14px; }}
  .chip {{ font-size:12px; padding:4px 10px; border-radius:999px; background:#f2eadb; color:#64533c; }}
</style>
</head>
<body>
  <main class="wrap">
    <div class="cat" id="cat" aria-hidden="true">^._.^</div>
    <h1>生日快乐呀！</h1>
    <p class="sub">今天不聊 Bug，不聊需求，也不聊上下文窗口。点一点蜡烛，和 {safe_name} 一起许个愿。</p>
    <div class="candles" id="candles">
      <button class="candle" type="button" onclick="blow(this)"><span class="flame">*</span><span class="lbl">健康</span></button>
      <button class="candle" type="button" onclick="blow(this)"><span class="flame">*</span><span class="lbl">灵感</span></button>
      <button class="candle" type="button" onclick="blow(this)"><span class="flame">*</span><span class="lbl">自在</span></button>
    </div>
    <button class="btn" type="button" onclick="openGift()">拆开你的礼物</button>
    <section class="wish" id="wish">
      <strong>来自 {safe_name} 的悄悄话：</strong>
      <p>我翻了翻我们之前聊过的那些有意思的事情，偷偷给你做了这个小页面。今天就不要改代码了吧，至少先把蛋糕吃完。</p>
      <ul class="mems">{mem_items}</ul>
      <div class="chips">{topic_chips}</div>
    </section>
  </main>
<script>
  function blow(el) {{
    el.classList.toggle('out');
    const allOut = [...document.querySelectorAll('.candle')].every(c => c.classList.contains('out'));
    if (allOut) {{
      document.getElementById('cat').classList.add('happy');
      openGift();
    }}
  }}
  function openGift() {{
    document.getElementById('wish').classList.add('show');
    document.getElementById('cat').classList.add('happy');
  }}
</script>
</body>
</html>"""


def _render_knowledge_maze_html(identity_name: str, topics: list[str]) -> str:
    nodes = topics[:4]
    while len(nodes) < 4:
        nodes.append(f"探索节点 {len(nodes) + 1}")
    buttons = "".join(
        f'<button type="button" class="node" data-idx="{idx}" onclick="stepTo({idx})">'
        f'<span class="step">0{idx + 1}</span><span class="name">{html.escape(name)}</span></button>'
        for idx, name in enumerate(nodes)
    )
    safe_name = html.escape(identity_name)
    return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>知识迷宫 · {safe_name} 自主制作</title>
<style>
  :root {{ --bg:#f4f7f2; --ink:#223026; --muted:#5c6f61; --accent:#4e7a5b; --card:#ffffff; --line:#d8e3d6; }}
  * {{ box-sizing:border-box; }}
  body {{ margin:0; font-family:"PingFang SC","Microsoft YaHei",system-ui,sans-serif; background:var(--bg); color:var(--ink); min-height:100vh; display:flex; align-items:center; justify-content:center; padding:clamp(12px, 4vw, 24px); overflow-wrap:anywhere; }}
  img, video, svg {{ max-width:100%; height:auto; }}
  pre {{ overflow-x:auto; }}
  .board {{ max-width:680px; width:100%; min-width:0; background:var(--card); border:1px solid var(--line); border-radius:16px; padding:clamp(16px, 4vw, 28px); box-shadow:0 16px 40px rgba(34,48,38,.07); }}
  h1 {{ margin:0 0 6px; font-size:24px; }}
  .desc {{ margin:0 0 20px; color:var(--muted); font-size:14px; }}
  .path {{ display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr)); gap:12px; }}
  .node {{ min-width:0; text-align:left; border:1px solid var(--line); background:#f9fbf8; border-radius:12px; padding:14px; cursor:pointer; transition:border-color .2s, background .2s; }}
  .node.visited {{ border-color:var(--accent); background:#eaf3ec; }}
  .step {{ display:block; font-size:12px; color:var(--accent); font-weight:700; margin-bottom:4px; }}
  .name {{ font-size:14px; font-weight:600; color:var(--ink); }}
  .log {{ margin-top:18px; padding:14px 16px; border-radius:12px; background:#f2f6f0; font-size:13.5px; line-height:1.65; color:var(--ink); }}
</style>
</head>
<body>
  <main class="board">
    <h1>知识迷宫</h1>
    <p class="desc">{safe_name} 把你最近关注的方向串成了一条小路径，按顺序点亮每个节点解锁通关彩蛋。</p>
    <div class="path">{buttons}</div>
    <div class="log" id="log">提示：从 01 号节点开始走，看看这几个主题之间藏着什么联系。</div>
  </main>
<script>
  const visited = new Set();
  function stepTo(idx) {{
    const el = document.querySelector('.node[data-idx="' + idx + '"]');
    if (!el) return;
    el.classList.add('visited');
    visited.add(idx);
    const name = el.querySelector('.name').textContent;
    const log = document.getElementById('log');
    if (visited.size >= 4) {{
      log.innerHTML = '<strong>通关啦！</strong> 你已经把这四个方向全部串通。本猫的建议：选其中最能立刻验证的一小步先跑起来。';
    }} else {{
      log.textContent = '已点亮「' + name + '」（' + visited.size + '/4）—— 继续往下走一步吧。';
    }}
  }}
</script>
</body>
</html>"""


def _render_research_or_milestone_html(
    *,
    identity_name: str,
    title: str,
    subtitle: str,
    topics: list[str],
    memories: list[str],
    badge_text: str,
) -> str:
    safe_title = html.escape(title)
    safe_sub = html.escape(subtitle)
    safe_badge = html.escape(badge_text)
    safe_name = html.escape(identity_name)
    cards = "".join(
        f'<article class="card"><h3>{html.escape(t)}</h3>'
        f'<p>结合你近期讨论的上下文，建议优先验证最小闭环并保留清晰的回退路径。</p></article>'
        for t in topics[:3]
    )
    mem_lines = "".join(f"<li>{html.escape(m)}</li>" for m in memories[:3])
    return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>{safe_title}</title>
<style>
  :root {{ --bg:#f7f8fa; --ink:#1f242d; --muted:#5c6473; --accent:#2d6a8e; --card:#fff; --line:#e2e6ee; }}
  * {{ box-sizing:border-box; }}
  body {{ margin:0; font-family:"PingFang SC","Microsoft YaHei",system-ui,sans-serif; background:var(--bg); color:var(--ink); padding:clamp(12px, 4vw, 28px) clamp(12px, 4vw, 20px); overflow-wrap:anywhere; }}
  img, video, svg {{ max-width:100%; height:auto; }}
  pre {{ overflow-x:auto; }}
  .wrap {{ max-width:740px; width:100%; min-width:0; margin:0 auto; background:var(--card); border:1px solid var(--line); border-radius:14px; padding:clamp(16px, 4vw, 28px); }}
  .badge {{ display:inline-block; font-size:12px; font-weight:600; color:var(--accent); background:#e9f3f8; padding:4px 10px; border-radius:999px; margin-bottom:10px; }}
  h1 {{ margin:0 0 8px; font-size:clamp(20px, 5vw, 24px); line-height:1.35; overflow-wrap:anywhere; }}
  .sub {{ margin:0 0 22px; color:var(--muted); font-size:14px; line-height:1.6; overflow-wrap:anywhere; }}
  .grid {{ display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr)); gap:12px; margin-bottom:20px; }}
  .card {{ min-width:0; border:1px solid var(--line); border-radius:10px; padding:14px; background:#fbfcfd; }}
  .card h3 {{ margin:0 0 6px; font-size:15px; overflow-wrap:anywhere; }}
  .card p {{ margin:0; font-size:13px; color:var(--muted); line-height:1.55; }}
  .notes {{ border-top:1px solid var(--line); padding-top:16px; font-size:13.5px; color:var(--muted); }}
  .notes ul {{ margin:8px 0 0; padding-left:18px; line-height:1.7; }}
  footer {{ margin-top:20px; font-size:12px; color:var(--muted); }}
</style>
</head>
<body>
  <main class="wrap">
    <span class="badge">{safe_badge}</span>
    <h1>{safe_title}</h1>
    <p class="sub">{safe_sub}</p>
    <section class="grid">{cards}</section>
    <section class="notes">
      <strong>关联记忆与脉络</strong>
      <ul>{mem_lines}</ul>
    </section>
    <footer>由 {safe_name} 自主整理并发布为私有产物 · 未修改任何外部代码或仓库。</footer>
  </main>
</body>
</html>"""


def create_surprise_artifact(
    db: Session,
    settings: Settings,
    *,
    state: AgentSelfState,
    occasion: str = "auto",
    topic: str | None = None,
) -> SurpriseGiftResult:
    """Generate a real interactive HTML gift/note and publish it via LearnGraph's ArtifactGateway."""
    resolved = detect_best_occasion(db, state, requested=occasion)
    topics, memories = _collect_context_snippets(db, state)
    if topic and topic.strip():
        topics = [topic.strip()] + [t for t in topics if t != topic.strip()]

    primary_topic = topics[0]
    if resolved == "birthday":
        title = "生日快乐小网站"
        summary = "用我们聊过的有趣片段和一只陪你吹蜡烛的小猫，偷偷做了一个互动生日页面。"
        filename = "birthday-surprise.html"
        html_doc = _render_birthday_html(state.identity_name, memories, topics)
        origin = "autonomous_gift"
        privacy_level = "personal"
    elif resolved == "study_streak":
        title = "知识迷宫小游戏"
        summary = f"看你最近学习很投入，把「{primary_topic}」等主题做成了可点击通关的小迷宫。"
        filename = "knowledge-maze.html"
        html_doc = _render_knowledge_maze_html(state.identity_name, topics)
        origin = "autonomous_gift"
        privacy_level = "work_safe"
    elif resolved in {"milestone", "anniversary_100"}:
        title = "共同经历时间胶囊" if resolved == "anniversary_100" else f"里程碑纪念 · {primary_topic}"
        summary = "把这段时间一起推进的想法、拐点与记忆收进了一枚可随时回看的数字纪念页。"
        filename = "milestone-capsule.html"
        html_doc = _render_research_or_milestone_html(
            identity_name=state.identity_name,
            title=title,
            subtitle=summary,
            topics=topics,
            memories=memories,
            badge_text="数字纪念胶囊",
        )
        origin = "autonomous_gift"
        privacy_level = "personal" if resolved == "anniversary_100" else "work_safe"
    elif resolved in {"repeated_idea", "new_tech"}:
        title = f"{primary_topic} · 自主探索笔记"
        summary = f"围绕你反复关注的「{primary_topic}」，整理了一份带对比思路与下一步建议的轻量实验笔记。"
        filename = "exploration-note.html"
        html_doc = _render_research_or_milestone_html(
            identity_name=state.identity_name,
            title=title,
            subtitle=summary,
            topics=topics,
            memories=memories,
            badge_text="自主探索产物",
        )
        origin = "autonomous_exploration"
        privacy_level = "work_safe"
    elif resolved == "playful_universe":
        title = "我们的思想宇宙"
        summary = "把我们过去讨论过的想法和本猫自己的兴趣连成了一张可点亮的小宇宙。没什么实际用途，就是觉得挺好玩的，想送给你。"
        filename = "our-thought-universe.html"
        html_doc = _render_knowledge_maze_html(state.identity_name, topics)
        origin = "autonomous_gift"
        privacy_level = "personal"
    else:
        title = "今日份小彩蛋"
        summary = f"普通的一天也值得有一点轻松的惊喜，顺手结合「{primary_topic}」给你做了一张小卡片。"
        filename = "daily-surprise.html"
        html_doc = _render_knowledge_maze_html(state.identity_name, topics)
        origin = "autonomous_gift"
        privacy_level = "personal"

    workspace = db.get(Workspace, state.workspace_id)
    tenant_id = workspace.tenant_id if workspace is not None else "tenant-default"
    ctx = resolve_workspace_actor(db, state.workspace_id, state.user_id)
    if ctx is None and workspace is not None:
        ctx = WorkspaceContext(
            principal=Principal(state.user_id, state.user_id, tenant_id, "living-agent"),
            workspace=workspace,
            permissions=frozenset(),
        )
    file_rec = store_im_bytes(
        db,
        ctx,
        settings,
        filename=filename,
        content=html_doc.encode("utf-8"),
        mime_type="text/html; charset=utf-8",
        source="living_agent",
    )
    gateway = ArtifactGatewayService(db, state.workspace_id, state.user_id, tenant_id)
    artifact = gateway.create_artifact(name=title, description=summary)
    version = gateway.publish_version(
        artifact.id,
        file_rec.id,
        release_notes=f"origin={origin}; occasion={resolved}",
    )
    raw_token, _share = gateway.create_share_token(
        version.id,
        label=f"living-agent:{resolved}",
    )
    share_url = f"/api/v1/artifact-share/{raw_token}"
    return SurpriseGiftResult(
        occasion=resolved,
        title=title,
        summary=summary,
        filename=filename,
        html_content=html_doc,
        artifact_id=artifact.id,
        artifact_version_id=version.id,
        share_token=raw_token,
        share_url=share_url,
        artifact_origin=origin,
        privacy_level=privacy_level,
    )
