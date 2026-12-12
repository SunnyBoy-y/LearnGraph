import { renderWithProviders } from "@/test/render";
import { screen, waitFor, fireEvent } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { apiClient } from "@/api/client";
import { RuntimeAdministration } from "./runtime-administration";

vi.mock("@/features/auth/auth-context-value", () => ({
  useAuth: () => ({ workspaceId: "desktop-test" }),
}));

describe("runtime administration", () => {
  it("uses native readiness without mounting Docker settings on desktop", async () => {
    const dockerMounted = vi.fn();
    function DockerSettings() { dockerMounted(); return <p>Docker setup</p>; }
    const get = vi.spyOn(apiClient, "get").mockImplementation(async path => {
      if (path === "/deployment/profile") return { deployment_profile: "personal_desktop",native_runtime:'windows' };
      if (path === "/sandbox/agent/readiness") return { available: true, backend_id: "desktop" };
      throw new Error(`Unexpected API: ${path}`);
    });
    renderWithProviders(<RuntimeAdministration><DockerSettings /></RuntimeAdministration>);
    await screen.findByRole("region", { name: "本机运行环境" });
    await screen.findByText("可用");
    expect(dockerMounted).not.toHaveBeenCalled();
    expect(screen.queryByText("Docker setup")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect(get.mock.calls.filter(([path]) => path === "/sandbox/agent/readiness")).toHaveLength(2));
  });

  it("keeps Docker administration for server deployments", async () => {
    vi.spyOn(apiClient, "get").mockResolvedValue({ deployment_profile: "self_hosted_team" });
    renderWithProviders(<RuntimeAdministration><p>Docker setup</p></RuntimeAdministration>);
    await screen.findByText("Docker setup");
    expect(screen.queryByRole("region", { name: "本机运行环境" })).not.toBeInTheDocument();
  });

  it("does not assume a deployment when capability lookup fails", async () => {
    vi.spyOn(apiClient, "get").mockRejectedValue(new Error("offline"));
    renderWithProviders(<RuntimeAdministration><p>Docker setup</p></RuntimeAdministration>);
    await screen.findByRole("alert");
    expect(screen.queryByText("Docker setup")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
  });
});
