import type { DshPlugin } from "@dsh-market/schema";
import Fuse from "fuse.js";
import { describe, expect, it } from "vitest";
import { searchWithZhIntent } from "./zh-search";

function find(query: string, fields: Partial<DshPlugin>) {
  const plugin = {
    id: "example/preview",
    fullName: "example/preview",
    name: "preview",
    tags: [],
    score: { total: 80 },
    ...fields,
  } as DshPlugin;
  // 排除模糊兜底和词典扩展，只检查主查询。
  const { list, expandedCount } = searchWithZhIntent([plugin], query, new Fuse<DshPlugin>([]));
  return list.slice(0, list.length - expandedCount);
}

describe("中英文混排检索", () => {
  it.each<[string, Partial<DshPlugin>]>([
    ["3D场景", { descriptionZh: "预览 3D 场景" }],
    ["Git 仓库", { name: "Git仓库" }],
    ["导出PDF", { tags: ["导出 PDF"] }],
    ["图表 2", { description: "图表2" }],
    ["AI助手", { descriptionZh: "AI　助手" }],
    ["看板 API 文档", { descriptionZh: "看板API文档" }],
  ])("忽略字母或数字与汉字之间的空格：%s", (query, fields) => {
    expect(find(query, fields)).toHaveLength(1);
  });

  it("保留英文单词和中文词组内部空格，不跨字段拼接", () => {
    expect(find("filepath", { name: "file path" })).toHaveLength(0);
    expect(find("API 文档", { name: "A PI文档" })).toHaveLength(0);
    expect(find("预览图 2", { name: "预览 图2" })).toHaveLength(0);
    expect(find("甲乙", { descriptionZh: "甲 乙" })).toHaveLength(0);
    expect(find("3D场景", { name: "3D", tags: ["场景"] })).toHaveLength(0);
    expect(find("3D场景", { name: "3D-场景" })).toHaveLength(0);
  });
});
