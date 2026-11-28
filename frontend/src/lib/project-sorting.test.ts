import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROJECT_SORT_MODE,
  readProjectSortMode,
  sortSidebarProjects,
  withProjectSortMode,
} from "./project-sorting";

describe("project-sorting", () => {
  const sample = [
    {
      id: "p1",
      title: "Beta",
      status: "active",
      isPinned: false,
      position: 0,
      createdAt: "2026-11-01T10:00:00Z",
      lastActivityAt: "2026-11-05T10:00:00Z",
    },
    {
      id: "p2",
      title: "alpha",
      status: "active",
      isPinned: false,
      position: 0,
      createdAt: "2026-11-02T10:00:00Z",
      lastActivityAt: "2026-11-03T10:00:00Z",
    },
    {
      id: "p3",
      title: "Gamma",
      status: "active",
      isPinned: true,
      position: 1,
      createdAt: "2026-11-01T08:00:00Z",
      lastActivityAt: "2026-11-01T08:00:00Z",
    },
    {
      id: "p4",
      title: "Delta",
      status: "active",
      isPinned: true,
      position: 0,
      createdAt: "2026-11-03T08:00:00Z",
      lastActivityAt: "2026-11-03T08:00:00Z",
    },
    {
      id: "p5",
      title: "Archived",
      status: "archived",
      isPinned: true,
      position: 0,
      createdAt: "2026-11-10T08:00:00Z",
      lastActivityAt: "2026-11-10T08:00:00Z",
    },
  ];

  it("excludes archived projects and keeps pinned ordered by position", () => {
    expect(sortSidebarProjects(sample, "recent_activity").map((p) => p.id)).toEqual([
      "p4",
      "p3",
      "p1",
      "p2",
    ]);
  });

  it("supports created_desc, created_asc, and title_asc", () => {
    expect(sortSidebarProjects(sample, "created_desc").map((p) => p.id)).toEqual([
      "p4",
      "p3",
      "p2",
      "p1",
    ]);
    expect(sortSidebarProjects(sample, "created_asc").map((p) => p.id)).toEqual([
      "p4",
      "p3",
      "p1",
      "p2",
    ]);
    expect(sortSidebarProjects(sample, "title_asc").map((p) => p.id)).toEqual([
      "p4",
      "p3",
      "p2",
      "p1",
    ]);
  });

  it("reads and merges ui.preferences sort mode without clobbering other fields", () => {
    expect(readProjectSortMode(undefined, "ws-1")).toBe(DEFAULT_PROJECT_SORT_MODE);
    const merged = withProjectSortMode({ theme: "dark" }, "title_asc");
    expect(merged).toEqual({ theme: "dark", sidebar_project_sort: "title_asc" });
    expect(
      readProjectSortMode([{ key: "ui.preferences", value: merged, updated_at: "" }], "ws-1"),
    ).toBe("title_asc");
  });
});
