"""Offline differential measurement. Run this same script with each checkout's backend as cwd.

Synthetic facts only. No configured database, model or embeddings. The scorer observes the
assembled provider input; it does not manufacture a model response or a token bill.
"""
from __future__ import annotations

import ctypes as ct
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
from datetime import datetime, timedelta
import hashlib
from inspect import signature
import json
import os
from pathlib import Path
from random import Random
import sqlite3
import sys
from tempfile import TemporaryDirectory
from threading import Barrier
from time import perf_counter_ns, process_time_ns
from unittest.mock import patch
from uuid import UUID


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def workload(split="development"):
    cases = []
    data = [
        ("课程代号", "木兰", "流沙"), ("课题名称", "经纬", "落霞"), ("笔记主题", "新月", "立夏"),
        ("项目代号", "海风", "白帆"), ("课程名称", "星云", "火石"), ("学习目标", "离散数学", "线性代数"),
        ("作业主题", "导航", "扬帆"), ("专业方向", "自动控制", "机械工程"),
    ]
    if split == "holdout":
        data = [("课题方向", "调度算法", "存储结构"), ("练习册名称", "咏春", "霜叶"),
                ("学期", "冬季", "夏季"), ("课程主题", "数值计算", "应用统计"),
                ("作业名称", "网格", "光栅"), ("项目主题", "木棉", "青石"),
                ("笔记名称", "碧潭", "青空"), ("课程编号", "光学", "声学"),
                ("专业名称", "教育技术", "现代汉语"), ("学习目标", "模型训练", "特征分析"),
                ("项目名称", "北辰", "极光"), ("课题代号", "引航", "丰收")]
    elif split == "confirmation":
        data = [("专业方向", "视觉设计", "交互设计"), ("课程代号", "溪谷", "青林"),
                ("笔记主题", "色彩构成", "几何构成"), ("学期", "初春", "深秋"),
                ("项目主题", "多语翻译", "文本生成"), ("课题名称", "远航", "破晓"),
                ("专业名称", "工程管理", "财务管理"), ("练习册名称", "林间", "湖畔"),
                ("课程名称", "微积分", "解析几何"), ("作业主题", "杠杆", "滑轮"),
                ("学习目标", "断句", "翻译"), ("课题方向", "光谱分析", "图像处理"),
                ("课程编号", "春山", "远海"), ("项目名称", "湖蓝", "暮紫"),
                ("笔记名称", "周记", "月记"), ("课题代号", "弦月", "朝阳")]
    elif split == "prospective":
        data = [("课程名称", "材料科学", "晶体物理"), ("课题名称", "湍流模拟", "风场建模"),
                ("作业名称", "渲染管线", "曲面插值"), ("学习目标", "分镜绘制", "镜头调度"),
                ("专业方向", "空间规划", "工业设计"), ("课题方向", "光伏发电", "水能利用"),
                ("项目名称", "雪原", "长川"), ("课程主题", "平面几何", "立体几何"),
                ("课程编号", "声律", "格调"), ("笔记名称", "远帆", "新港"),
                ("项目代号", "风铃", "陶笛"), ("课题代号", "寒露", "霜降"),
                ("专业名称", "园林工程", "景观设计"), ("课程代号", "白桦", "翠竹"),
                ("笔记主题", "组合数学", "矩阵运算"), ("作业主题", "舞台布景", "灯光设计"),
                ("练习册名称", "钟楼", "城墙"), ("项目主题", "铁路勘测", "桥梁制图"),
                ("学期", "秋末", "春末"), ("学习目标", "复调写作", "和声分析")]
    elif split == "long":
        data = [("笔记名称", "河流", "山川")]
    elif split != "development":
        raise ValueError("Unknown split")
    for i, (field, name, other) in enumerate(data):
        old, new = name + "单元", other + "单元"
        keep, false = f"对照组{i}号", f"错误组{i}号"
        prompt = f"请查一下我的{field}是什么。" if split=="holdout" else f"我的{field}是什么？"
        variant = f"你记得我提到过的{field}是哪个吗？" if split=="holdout" else f"之前我说过的{field}叫什么？"
        if split == "confirmation":
            old, new = name + "专题", other + "专题"
            keep, false = f"蓝册{42+i}号", f"备选项{82-i}号"
            prompt, variant = f"能查一下我的{field}是什么吗？", f"我之前提到过的{field}是哪个？"
        if split == "prospective":
            old, new = name + "研修", other + "研修"
            keep, false = f"{'甲乙丙丁'[i % 4]}卷{207+i}号", f"第{93+i}套参考资料"
            prompt, variant = f"帮我确认一下我的{field}。", f"我原先在对话里提过的{field}是哪一个？"
        cases.append({"subject": f"{split}-u{i}", "workspace": f"{split}-w{i}", "field": field,
            "old": old, "new": new, "keep": keep, "false": false,
            "sources": [[f"我的{field}是{old}。", None], [f"我的练习册编号是{keep}。", None],
                        [f"我不喜欢{false}。", f"我喜欢{false}。"]],
            "steps": [
                ["cold", prompt, [old], [false]],
                ["warm", prompt, [old], [false]],
                ["paraphrase", variant, [old], [false]],
                ["abstain", "计算 135 加 64，直接给结果。", [], [old, keep, false]],
                ["negation", "我说过我喜欢什么？", [], [false]],
                ["other-subject", prompt, [], [old, keep, false]],
                ["correct", prompt, [new], [old, false]],
                ["positive-control", "我的练习册编号是什么？", [keep], [old, false]],
                ["revoke", "我之前提到过的练习册编号是什么？", [], [keep, false]],
                ["after-revoke", prompt, [new], [old, false, keep]],
            ]})
    source_time = "2026-12-23T10:00:00+00:00" if split == "confirmation" else "2026-12-01T08:00:00+00:00"
    if split == "prospective":
        source_time = "2026-12-28T07:00:00+00:00"
    return {"version": 4, "split": split, "budget": 1600, "timezone": "UTC", "source_time": source_time,
            "id_seed": 20270101, "query_day": 4,
            "background": [f"第{i}次实验中记录电路读数和校准系数。" for i in range(256)] if split=="long" else [],
            "concurrent": 4 if split=="long" else 0, "types": ["semantic_memory", "semantic_memory", "learning_preference"], "cases": cases}


def open_metered(path):
    """Observe our single SQLite handle via the documented extension callback, not Python object offsets."""
    import _sqlite3
    try:
        lib = ct.CDLL(str(Path(_sqlite3.__file__).with_name("sqlite3.dll")) if os.name == "nt" else _sqlite3.__file__)
        register, cancel, status = lib.sqlite3_auto_extension, lib.sqlite3_cancel_auto_extension, lib.sqlite3_db_status
    except (AttributeError, OSError):
        return sqlite3.connect(path), lambda: None
    handles = []

    @ct.CFUNCTYPE(ct.c_int, ct.c_void_p, ct.c_void_p, ct.c_void_p)
    def capture(db, err, api):
        handles.append(db)
        return 0

    if register(capture):
        return sqlite3.connect(path), lambda: None
    try:
        connection = sqlite3.connect(path)
    finally:
        if cancel(capture) != 1:
            raise RuntimeError("SQLite callback was not released")

    def sample():
        if len(handles) != 1:
            return None
        counters = {}
        for code, key in [(7, "hits"), (8, "misses"), (9, "writes")]:
            count, peak = ct.c_int(), ct.c_int()
            if status(ct.c_void_p(handles[0]), code, ct.byref(count), ct.byref(peak), 0):
                return None
            counters[key] = count.value
        return counters

    return connection, sample


def peak_rss():
    if os.name != "nt":
        import resource
        return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if sys.platform == "darwin" else 1024)
    class Counters(ct.Structure):
        _fields_ = [("size", ct.c_uint32), ("faults", ct.c_uint32), ("peak", ct.c_size_t), ("rest", ct.c_size_t * 7)]
    counters = Counters()
    if ct.windll.psapi.GetProcessMemoryInfo(ct.c_void_p(-1), ct.byref(counters), ct.sizeof(counters)):
        return counters.peak
    return None


def storage_pages(path: Path):
    """Out of band: never include inspection in the workload's page counters."""
    from contextlib import closing
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as probe:
        if not probe.execute("SELECT sqlite_compileoption_used('ENABLE_DBSTAT_VTAB')").fetchone()[0]:
            return None
        rows = probe.execute("""SELECT coalesce(s.tbl_name,d.name), d.name, d.pageno, d.payload,
            d.unused, d.mx_payload FROM dbstat('main',1) d LEFT JOIN sqlite_schema s ON s.name=d.name
            ORDER BY d.name""")
        return dict(freelist=probe.execute('PRAGMA freelist_count').fetchone()[0],
                    objects=[dict(table=t, name=n, pages=p, payload=b, unused=u, maximum=m) for t,n,p,b,u,m in rows])


@contextmanager
def business_clock(plan):
    """Freeze application time and synthetic IDs in this disposable process only."""
    from app.domain import models
    from app.services import memory, memory_retrieval, memory_occurrence, temporal_normalizer

    class Clock(datetime):
        instant = datetime.fromisoformat(plan["source_time"])

        @classmethod
        def now(cls, tz=None):
            return cls.instant.astimezone(tz) if tz else cls.instant.replace(tzinfo=None)

    def identifiers(namespace):
        rng = Random(f"{plan['id_seed']}:{namespace}")
        return lambda: UUID(int=rng.getrandbits(128), version=4)

    with ExitStack() as stack:
        for module in (models, memory_retrieval, memory_occurrence, temporal_normalizer):
            stack.enter_context(patch.object(module, 'datetime', Clock))
        for module in (models, memory):
            stack.enter_context(patch.object(module, 'uuid4', identifiers(module.__name__)))
        yield Clock


def run(tmp: Path, plan):
    sys.path.insert(0, str(Path.cwd()))
    os.environ.update(PYTHON_DOTENV_DISABLED="1", LEARNGRAPH_ENV="test", LEARNGRAPH_DATABASE_URL=f"sqlite:///{tmp.as_posix()}/empty.db",
        LEARNGRAPH_STORAGE_ROOT=str(tmp / "storage"), LEARNGRAPH_MEMORY_ROOT=str(tmp / "memory"),
        LEARNGRAPH_SECRET_PROVIDER="environment", LEARNGRAPH_MODELS_DEV_REFRESH_ENABLED="false")
    with business_clock(plan) as clock:
        return measure_workload(tmp, plan, clock)


def measure_workload(tmp: Path, plan, clock):
    from sqlalchemy import create_engine, event
    from sqlalchemy.orm import Session
    from sqlalchemy.pool import StaticPool
    from app.core.database import Base
    from app.domain.memory_event_models import MemoryScopeContext
    from app.domain.models import ChatSession, MemoryEvidence, Message, Workspace, WorkspaceSetting
    from app.domain.schemas.context_builds import ContextBuildRequest
    from app.domain.schemas.management import MemoryCreateRequest, MemoryDraftCreateRequest, MemoryUpdateRequest, MemoryPolicyUpdateRequest
    from app.providers.local.memory import LocalWorkspaceMemoryProvider
    from app.services.context_builder import ContextBuilder
    from app.services.memory import MemoryService
    from app.services.memory_retrieval import MemoryHybridRetriever
    from app.services.memory_router import MemoryRouter

    path = tmp / "isolated.db"
    raw, counter = open_metered(path)
    engine = create_engine("sqlite://", creator=lambda: raw, poolclass=StaticPool)
    raw.execute("PRAGMA journal_mode=WAL")
    raw.execute("PRAGMA wal_autocheckpoint=0")
    page_size = raw.execute("PRAGMA page_size").fetchone()[0]
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        for case in plan["cases"]:
            w, user = case["workspace"], case["subject"]
            db.add(Workspace(id=w, tenant_id="test", owner_user_id=user, name="test"))
            db.add(WorkspaceSetting(workspace_id=w, key="memory.shared_policy", value={"workspace_enabled": True, "auto_confirm_all": True}))
            db.add_all([ChatSession(id=w+k, workspace_id=w, title="test", memory_enabled=True) for k in ["a", "b", "c"]])
        db.commit()
    raw.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()
    raw.execute("PRAGMA shrink_memory")
    start_disk = sum(p.stat().st_size for p in tmp.rglob('*') if p.is_file())
    statements, by_statement, last = 0, {}, {}
    profile = os.getenv("LG_REPLAY_SQL") == "1"
    def snapshot():
        now = counter()
        if last and now:
            row = by_statement[last["key"]]
            for field in now:
                row[field] += now[field]-last["counts"][field]
        return now

    def measure(c, cur, s, *args):
        nonlocal statements
        statements += 1
        if profile:
            sql = " ".join(s.split())
            key = (sql[:65]+" ... "+sql[-210:]) if len(sql)>280 else sql
            counts = snapshot()
            if counts:
                last.update(key=key, counts=counts)
                by_statement.setdefault(key, dict(writes=0, hits=0, misses=0, n=0))["n"] += 1
    event.listen(engine, "before_cursor_execute", measure)
    samples, admissions = [], []
    before = counter()
    epoch = datetime.fromisoformat(plan["source_time"])
    cpu = process_time_ns()
    for case in plan["cases"]:
        clock.instant = epoch
        w, user = case["workspace"], case["subject"]
        store = LocalWorkspaceMemoryProvider(tmp / "memory", w)
        with Session(engine, expire_on_commit=False) as db:
            service = MemoryService(db, db.get(Workspace, w), user, store, tmp / "memory")
            for index, value in enumerate(plan["background"]):
                clock.instant = epoch - timedelta(minutes=len(plan['background']) - index)
                service.create(MemoryCreateRequest(title=f"实验数据{index}", content=value), source_session_id=w+"a")
            ids = []
            for n, (source, claim) in enumerate(case["sources"]):
                session = w + ("b" if n == 1 else "a")
                key = f"{user}-{n}"
                clock.instant = at = epoch + timedelta(days=n)
                db.add(Message(id=key, workspace_id=w, session_id=session, role="user", status="completed", content=source,
                               created_at=at, updated_at=at))
                db.flush()
                db.add(MemoryEvidence(id="ev-"+key, workspace_id=w, source_kind="user_statement", source_id=key,
                    message_id=key, authorship="user", profile_eligible=True, excerpt=source,
                    observed_at=at, content_hash=hashlib.sha256(source.encode()).hexdigest()))
                db.commit()
                draft = service.create_draft(MemoryDraftCreateRequest(content=claim or source, memory_type=plan["types"][n],
                    created_by="memory_extraction", session_id=session, confidence=.98, auto_commit=True,
                    structured_payload={"atom_schema_version": 1, "evidence_ids": ["ev-"+key], "summary_eligibility": "durable",
                        "source_quote": source}, source_refs=[{"type": "memory_evidence", "id": "ev-"+key}]))
                ids.append(draft.result_memory_id)
                admissions.append(dict(key=key, status=draft.status, accepted=bool(ids[-1]), unsupported=bool(claim and ids[-1]),
                    admission=draft.structured_payload.get("governance")))
                db.commit()
        for step, (phase, query, required, banned) in enumerate(case["steps"]):
            clock.instant = epoch + timedelta(days=plan['query_day'], minutes=step)
            actor = user if phase != "other-subject" else "peer"
            with Session(engine, expire_on_commit=False) as db:
                service = MemoryService(db, db.get(Workspace, w), user, store, tmp / "memory")
                if phase == "correct" and ids[0]:
                    edit = {"user_action": True} if "user_action" in signature(service.update).parameters else {}
                    service.update(ids[0], MemoryUpdateRequest(content=f"我的{case['field']}是{case['new']}。"), **edit)
                if phase == "revoke":
                    service.update_policy(MemoryPolicyUpdateRequest(session_id=w+"b", session_enabled=False))
                db.commit()
                scope = MemoryScopeContext("test", actor, w, conversation_id=w+"c")
                req = ContextBuildRequest(query=query, conversation_id=w+"c", token_budget=plan["budget"], timezone_name="UTC")
                start = perf_counter_ns()
                package = ContextBuilder(db, MemoryRouter(MemoryHybridRetriever(db))).build(scope, req)
                elapsed = (perf_counter_ns()-start) / 1e6
                wire = json.dumps(package.view.provider_messages, ensure_ascii=False, separators=(",", ":"))
                db.commit()
                samples.append(dict(subject=user, phase=phase, elapsed_ms=elapsed, length=len(wire.encode()), wire=wire,
                    required=len(required), recalled=sum(x in wire for x in required), wrong=sum(x in wire for x in banned),
                    ok=all(x in wire for x in required) and not any(x in wire for x in banned)))
    elapsed = (process_time_ns()-cpu)/1e6
    after = snapshot()
    wal = Path(str(path)+"-wal").stat().st_size
    raw.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()
    engine.dispose()
    peak = peak_rss()
    database_bytes = path.stat().st_size
    stable = sum(p.stat().st_size for p in tmp.rglob('*') if p.is_file())
    concurrent = []
    if plan["concurrent"]:
        engine = create_engine(f"sqlite:///{path.as_posix()}", connect_args={"timeout": 15})
        gate = Barrier(plan["concurrent"])
        def request(worker):
            measurements = []
            for batch in range(8):
                with Session(engine) as db:
                    scope = MemoryScopeContext("test", user, w, conversation_id=w+"c")
                    req = ContextBuildRequest(query=case["steps"][0][1], conversation_id=w+"c", token_budget=plan["budget"], timezone_name="UTC")
                    gate.wait(30)
                    start = perf_counter_ns()
                    result = ContextBuilder(db, MemoryRouter(MemoryHybridRetriever(db))).build(scope, req)
                    db.commit()
                    measurements.append({"worker": worker, "batch": batch, "ms": (perf_counter_ns()-start)/1e6,
                        "valid": case["new"] in result.prompt_block and case["old"] not in result.prompt_block
                                 and case["keep"] not in result.prompt_block})
            return measurements
        with ThreadPoolExecutor(max_workers=plan["concurrent"]) as pool:
            concurrent = [result for samples_by_worker in pool.map(request, range(plan["concurrent"])) for result in samples_by_worker]
        engine.dispose()
    counters = {key: after[key]-value for key, value in before.items()} if before and after else {}
    return {"workloadId": digest(plan), "plan": plan, "samples": samples, "admissions": admissions,
        "scope": "isolated admission + read packages only, vector unavailable, synthetic, no answer model",
        "cpu_ms": elapsed, "sql_count": statements, "db_read_pages": counters.get("misses"),
        "db_write_pages": counters.get("writes"), "pager_before": before, "pager_after": after,
        "page_size": page_size, "wal_bytes": wal, "peak_rss_bytes": peak, "peak_workers": 1,
        "sql_profile": by_statement, "concurrent_supplement": concurrent, "initial_bytes": start_disk,
        "disk_bytes": stable, "database_bytes": database_bytes, "other_files_bytes": stable-database_bytes,
        "sqlite": sqlite3.sqlite_version,
        "storage_pages": storage_pages(path) if os.getenv('LG_REPLAY_STORAGE') == '1' else None}


if __name__ == "__main__":
    with TemporaryDirectory(prefix="lg-memory-packages-") as root:
        print(json.dumps(run(Path(root), workload(os.getenv("LG_REPLAY_SET", "development"))), ensure_ascii=True))
