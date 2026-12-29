import { describe, expect, it } from "vitest";
import { formatDshRequirement } from "./dsh-compat";

describe("formatDshRequirement（#603）", () => {
  it("联合范围展示完整原文——两段都在展示文本里", () => {
    const out = formatDshRequirement("^0.3.0-rc.1 || ^0.4.0-rc.1");
    expect(out).not.toBeNull();
    expect(out!).toContain("0.3.0-rc.1");
    expect(out!).toContain("0.4.0-rc.1");
    expect(out).toBe("需要 DSH ^0.3.0-rc.1 || ^0.4.0-rc.1");
  });

  it("单段范围仍保持人性化渲染", () => {
    expect(formatDshRequirement("^0.3.0")).toBe("需要 DSH 0.3.0 同主次版本");
    expect(formatDshRequirement(">=0.1.5")).toBe("需要 DSH ≥ 0.1.5");
    expect(formatDshRequirement("*")).toBeNull();
    expect(formatDshRequirement(null)).toBeNull();
  });
});
