import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { props, openOverlay, closeOverlay, notify } from "herdr";
import { basename, contains, dirname, pathKey } from "./roots.js";
import { insertReference, moveEntry } from "./actions.js";
import { metrics, textWidth, viewport, zoom } from "./metrics.js";
import { appearance } from "./appearance.js";
import { ROW_HEIGHT } from "./tree.js";

// 树内容顶部相对面板顶部的逻辑高度：标题栏 42 + 搜索栏 42（py 6×2 + 输入框 30）。
// 行表推算可能越过这里，命中测试要把被搜索栏盖住的假行排除。
const TREE_TOP = 84;

export const inBounds = (point, bounds) => Boolean(point && bounds && point.x >= bounds.x && point.x <= bounds.x + bounds.width && point.y >= bounds.y && point.y <= bounds.y + bounds.height);
// 拖动期间 overlay 拦下全部鼠标事件，文件树也不再滚动，所以用按下行的真实矩形
// 加固定行高推算整张可见行表，作为落点命中测试的依据。
export function draggedRows(panel, candidate, scale = zoom()) {
  const rows = panel.rowModel || [], bounds = candidate.bounds;
  if (!bounds || candidate.index < 0) return [];
  return rows.flatMap((row, index) => row.path && !row.leaving && !row.missing
    ? [{ key: row.key, path: row.path, kind: row.kind, root: row.root, y: bounds.y + (index - candidate.index) * ROW_HEIGHT * scale }] : []);
}
function dropRow(view, p) {
  if (!inBounds(view.cursor, p.panelBounds) || !Array.isArray(p.rows)) return null;
  const scale = zoom(), top = p.panelBounds.y + TREE_TOP * scale, height = ROW_HEIGHT * scale;
  // 单根模式（Windows）的树里没有根行：拖到面板顶部（标题/搜索栏）落回该条目的根。
  if (view.cursor.y < top) {
    return p.target?.root ? { key: `root-${p.target.root}`, path: p.target.root, kind: "root", root: p.target.root, y: p.panelBounds.y } : null;
  }
  return p.rows.find(row => row.kind !== "file" && row.y + height > top && view.cursor.y >= row.y && view.cursor.y < row.y + height) || null;
}
export function movable(target, row) {
  return Boolean(row && target.kind !== "root" && pathKey(row.path) !== pathKey(target.path)
    && !(target.kind === "dir" && contains(target.path, row.path))
    && pathKey(dirname(target.path)) !== pathKey(row.path));
}
export function dragMove(panel, event, cx) {
  const candidate = panel.dragCandidate, view = viewport();
  if (!candidate || !view || !panel.panelBounds) return;
  if (Math.hypot(event.position.x - candidate.start.x, event.position.y - candidate.start.y) < 6 * zoom()) return;
  panel.dragCandidate = null; panel.suppressClick = true;
  openOverlay({ mod: "files-plus", kind: "window", frame: "none", width: Math.ceil(view.width / zoom()), height: Math.ceil(view.height / zoom()), at: { x: 0, y: 0 },
    props: { role: "drag", target: candidate.target, panelBounds: panel.panelBounds, cursor: event.position, rows: draggedRows(panel, candidate) } });
  cx.stop_propagation();
}
export function dropDrag(view, cx) {
  if (view.busy) return;
  const p = props(), row = dropRow(view, p), target = p.target;
  if (movable(target, row)) {
    view.busy = true; cx.notify();
    cx.spawn(async cx => {
      try {
        const path = await moveEntry(target, row.path);
        closeOverlay(p.overlay);
        notify({ title: `已移动到 ${basename(row.path)}`, body: basename(path) === basename(target.path) ? undefined : `同名冲突，已改名为 ${basename(path)}`, level: "success" });
      } catch (error) { view.busy = false; view.error = error.message || String(error); cx.notify(); }
    });
    return;
  }
  if (inBounds(view.cursor, p.panelBounds) || !target.active?.terminal) { closeOverlay(props().overlay); return; }
  view.busy = true; cx.notify();
  cx.spawn(async cx => {
    try { await insertReference(target, cx); closeOverlay(props().overlay); }
    catch (error) { view.busy = false; view.error = error.message || String(error); cx.notify(); }
  });
}
export function renderDrag(view, cx) {
  const p = props(), { colors: t, font } = appearance(), scale = zoom(), screen = viewport() || { width: 1000, height: 800 };
  const outside = !inBounds(view.cursor, p.panelBounds), row = dropRow(view, p);
  const moving = movable(p.target, row), rejected = Boolean(row) && !moving;
  const canDrop = outside && Boolean(p.target.active?.terminal);
  const name = view.error || basename(p.target.path);
  const hint = view.error ? "@" : moving ? `移动到 ${basename(row.path)}` : rejected ? "不能移动到此处" : canDrop ? "点击插入 @" : "@";
  const height = 32;
  const width = Math.min(screen.width / scale - 16, Math.max(100, textWidth(name, 13, metrics()) + textWidth(hint, 12, metrics()) + 46));
  const x = Math.max(8, Math.min(view.cursor.x / scale + 12, screen.width / scale - width - 8));
  const y = Math.max(8, Math.min(view.cursor.y / scale + 12, screen.height / scale - height - 8));
  return div().id("files-drag").size_full().relative().track_focus(view.handle)
    .when(moving || canDrop, el => el.cursor_copy()).when(rejected || (outside && !canDrop) || (!outside && !row), el => el.cursor_no_drop())
    .on_mouse_move((event, cx) => { view.cursor = event.position; cx.notify(); })
    .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
    .on_mouse_up("left", (event, cx) => { view.cursor = event.position; cx.stop_propagation(); dropDrag(view, cx); })
    .on_click((event, cx) => { view.cursor = event.position; cx.stop_propagation(); dropDrag(view, cx); })
    .on_mouse_down("right", (_event, cx) => { if (!view.busy) closeOverlay(p.overlay); cx.stop_propagation(); })
    .on_key_down((event, cx) => { if (event.key === "escape" && !view.busy) { closeOverlay(p.overlay); cx.stop_propagation(); } })
    .when(Boolean(row), el => el.child(div().id("files-drag-target").absolute().left(p.panelBounds.x / scale).top(row.y / scale).w(p.panelBounds.width / scale).h(ROW_HEIGHT)
      .rounded(7).border_1().border_color(rejected ? t.ansi1 : t.accent)))
    .child(h_flex().id("files-drag-pill").absolute().left(x).top(y).w(width).h(height).px(8).gap(8).items_center().rounded(8).bg(t.popover).border_1().border_color(view.error || rejected ? t.ansi1 : moving || canDrop ? t.accent : t.border).text_color(t.foreground).font_family(font).text_size(13)
      .child(svg(`mods/files-plus/${p.target.kind === "file" ? "file" : "folder"}.svg`).size(14).flex_none().text_color(t.muted))
      .child(div().flex_1().min_w(0).truncate().child(name)).child(div().text_size(12).text_color(t.muted).child(hint)));
}
