import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "@/test/render";
import { answerPracticeQuestion, getPracticeSession } from "@/api/practice";
import type { PracticeSessionItem, PracticeSessionView } from "@/types/practice";
import type { Exercise } from "@/types/learning";
import { PracticeSessionPage } from "./practice-session-page";
import { PracticeQuestion } from "./practice-question";
import { emptyFilters, matches, paperScore, stateOf } from "./practice-state";

vi.mock("@/features/auth/auth-context-value", () => ({
  useAuth: () => ({ workspaceId: "ws", userId: "learner" }),
}));
vi.mock("@/components/chat/message-part-renderer", () => ({
  TextWithCitations: ({ content }: { content: string }) => <span>{content}</span>,
}));
vi.mock("./practice-studio", () => ({ PracticeStudio: () => null }));
vi.mock("@/api/practice", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/practice")>()),
  getPracticeSession: vi.fn(),
  answerPracticeQuestion: vi.fn(),
}));

function item(index: number, extra: Partial<PracticeSessionItem> = {}): PracticeSessionItem {
  return {
    position: index,
    exercise_id: `e${index}`,
    node_id: "node",
    node_label: "数学",
    question_type: "single_choice",
    prompt: `题目 ${index}`,
    options: ["甲", "乙"],
    difficulty: "medium",
    explanation_available: true,
    source_refs: [],
    state: "unanswered",
    attempts: 0,
    hint_count: 0,
    hints: [],
    last_feedback: "",
    covered_points: [],
    missing_points: [],
    duration_ms: 0,
    ...extra,
  };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.resetAllMocks();
});

describe("paper and question fidelity", () => {
  it("preserves an editable choice on reload and only submits pending questions once", async () => {
    const view = {
      session: { id: "p", title: "作答测试", status: "planned" },
      items: [item(0), item(1)],
    } as PracticeSessionView;
    vi.mocked(getPracticeSession).mockImplementation(async () => structuredClone(view));
    vi.mocked(answerPracticeQuestion).mockImplementation(async (_, body) => {
      const q = view.items.find((i) => i.exercise_id === body.exercise_id)!;
      Object.assign(q, { attempts: 1, state: "correct", last_answer: body.answer, score_ratio: 1 });
      return {} as Awaited<ReturnType<typeof answerPracticeQuestion>>;
    });
    const first = renderWithProviders(<PracticeSessionPage />);
    const rows = await screen.findAllByRole("article");
    fireEvent.click(within(rows[0]).getByText("甲"));
    fireEvent.click(within(rows[0]).getByText("乙"));
    fireEvent.click(within(rows[0]).getByLabelText("第 1 题存疑"));
    fireEvent.click(within(rows[1]).getByText("甲"));
    expect(answerPracticeQuestion).not.toHaveBeenCalled();
    first.unmount();
    renderWithProviders(<PracticeSessionPage />);
    await screen.findByLabelText("第 1 题，待批改，存疑");
    const articles = screen.getAllByRole("article");
    expect(within(articles[0]).getByText("乙").closest("button")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(within(articles[0]).getByText("确认本题"));
    await screen.findByLabelText("第 1 题，正确，存疑");
    const bulk = screen.getByText("批改已答 · 1 题");
    await waitFor(() => expect(bulk).toBeEnabled());
    fireEvent.click(bulk);
    await screen.findByLabelText("第 2 题，正确");
    expect(
      vi
        .mocked(answerPracticeQuestion)
        .mock.calls.map(([, p]) => [p.exercise_id, p.answer, p.expected_attempts]),
    ).toEqual([
      ["e0", "乙", 0],
      ["e1", "甲", 0],
    ]);
  });

  it("computes weighted partial credit separately from first attempt accuracy", () => {
    const essay = item(0, { state: "partial", score_ratio: 0.65, attempts: 1, presentation: { points: 10 } });
    expect(paperScore([essay, item(1), item(2, { state: "correct", score_ratio: 1 })])).toEqual({
      earned: 11.5,
      total: 20,
      ratio: 0.575,
    });
    expect(stateOf(essay, { answer: "stale", attempts: 0 })).toBe("partial");
  });

  it("applies all filters to imported wrong questions without inventing attempts", () => {
    const q = {
      ...item(0),
      presentation: { points: 5, origin: "scan", originally_wrong: true },
      created_at: "2027-01-01",
    } as unknown as Exercise;
    const filters = {
      ...emptyFilters,
      source: "scan",
      wrong: "1",
      status: "unanswered",
      search: "数学",
      subject: "graph",
      days: "7",
    };
    expect(matches(q, filters, "数学", "graph", Date.parse("2027-01-06"))).toBe(true);
    expect(matches(q, filters, "数学", "graph", Date.parse("2027-01-12"))).toBe(false);
    expect(matches(q, { ...filters, wrong: "2" }, "数学", "graph", Date.parse("2027-01-06"))).toBe(false);
  });

  it("renders original code, exact quote highlights and removable plot overlays", () => {
    const question = item(0, {
      prompt: "比较 $x^2$\n```sql\nSELECT score FROM student;\n```",
      presentation: {
        points: 5,
        diagram: {
          bounds: [0, 0, 2, 4],
          axes: true,
          description: "曲线",
          strokes: [
            {
              kind: "polynomial",
              points: [
                [0, 0],
                [2, 4],
              ],
              coefficients: [0, 0, 1],
              lower: [],
              color: "blue",
              label: "",
              dashed: false,
            },
          ],
        },
      },
    });
    const { container, rerender } = renderWithProviders(
      <PracticeQuestion
        question={question}
        notes={{
          highlights: [
            { quote: "score", note: "成绩字段", color: "teal" },
            { quote: "x^2", note: "平方项", color: "amber" },
          ],
          overlay: [
            {
              kind: "arrow",
              points: [
                [0, 0],
                [1, 1],
              ],
              coefficients: [],
              lower: [],
              color: "red",
              label: "交点",
              dashed: true,
            },
          ],
        }}
      />,
    );
    expect(container.querySelector("code mark")).toHaveTextContent("score");
    expect(screen.getByTitle("平方项")).toHaveTextContent("$x^2$");
    expect(container.querySelectorAll("polyline")).toHaveLength(2);
    rerender(<PracticeQuestion question={question} />);
    expect(container.querySelectorAll("polyline")).toHaveLength(1);
    expect(container.querySelector("code")).toHaveTextContent("SELECT score FROM student;");
  });
});
