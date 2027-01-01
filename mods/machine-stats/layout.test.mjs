// 本地适配：上游套件使用隐藏采集块，本仓库使用独立面板。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const layout = JSON.parse(readFileSync(new URL("../../examples/main-plus.json", import.meta.url), "utf8"));
const blocks = [];
function visit(node) {
  if (node.content?.mod === "machine-stats") blocks.push(node);
  for (const child of node.children ?? []) visit(child);
}
visit(layout);

test("示例布局仅挂载一次资源监控，位于左栏", () => {
  assert.equal(blocks.length, 1);
  const sidebar = layout.children.find(node => node.id === "sidebar");
  assert.ok(sidebar.children.includes(blocks[0]));
});

test("独立面板保留显示高度且启用绘制", () => {
  const [block] = blocks;
  assert.ok(block.size.px > 0);
  assert.ok(!block.hidden && !block.content.props?.headless);
});
