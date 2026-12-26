import { describe, expect, it } from "vitest";
import { storedAttachmentId } from "./stored-attachment";

describe("stored file attachment references", () => {
  it("recognizes authenticated content and ticketed stream URLs", () => {
    const base = "https://app.test/api/v1";
    expect(storedAttachmentId(base + "/files/a-file/content", base)).toBe("a-file");
    expect(storedAttachmentId(base + "/files/a-file/stream?ticket=private", base)).toBe("a-file");
    expect(storedAttachmentId("/api/v1/files/a-file/content", "/api/v1", "https://app.test")).toBe("a-file");
  });
  it("keeps external, local, preview and malformed URLs out of the reference path", () => {
    const base = "https://app.test/api/v1";
    for (const value of ["https://other.test/api/v1/files/a-file/content", "blob:https://app.test/a-file",
      base + "/files/a-file/preview.pdf", base + "/files/a%2Ffile/content", "data:text/plain,test"]) {
      expect(storedAttachmentId(value, base)).toBeNull();
    }
  });
});
