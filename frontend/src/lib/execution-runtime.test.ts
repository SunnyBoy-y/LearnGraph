import { describe, expect, it } from "vitest";
import { runtimeUnavailableNotice } from "./execution-runtime";

describe("execution runtime notices", () => {
  it("does not send desktop users to Docker setup", () => {
    const notice = runtimeUnavailableNotice({ backend_id: "desktop", message: "Docker unavailable", remediation_steps: ["Install Docker"] });
    expect(notice.title).toBe("本机命令暂不可用");
    expect(notice.description).toContain("PowerShell");
    expect(JSON.stringify(notice)).not.toMatch(/Docker|初始化沙箱/);
  });
  it("locates cloud execution on the server, not the browser device", () => {
    const notice = runtimeUnavailableNotice({ backend_id: "sandboxd", message: "runtime offline", remediation_steps: [] });
    expect(notice.description).toContain("部署服务器");
    expect(notice.title).toBe("服务器沙箱暂不可用");
  });
});
