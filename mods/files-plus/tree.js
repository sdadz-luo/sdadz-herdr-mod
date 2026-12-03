import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { settings } from "herdr";
import ICONS from "./icons.js";
import { joinPath, label, shortPath } from "./roots.js";

// Material Icon Theme 的匹配顺序与 VS Code 一致：路径规则优先于文件名，文件名优先于扩展名，
// 扩展名取最长匹配（spec.ts 先于 ts）。浅色主题先查主题自带的浅色表。
const bare = name => name.replace(/^__(.+)__$/, "$1").replace(/^[._-]/, "");
const opened = id => id.endsWith("_light") ? `${id.slice(0, -6)}-open_light` : `${id}-open`;
const lookup = (table, key, dark) => (dark ? undefined : ICONS.light[table][key]) ?? ICONS[table][key];

// 每行每帧都要查图标；同一路径的匹配结果固定，缓存后大目录滚动不再重复
// 做小写、分段和表查找。深色/展开状态各算一个键。
const iconCache = new Map();
function iconFile(path, dir, open, dark) {
  const cacheKey = `${dark ? 1 : 0}${dir ? 1 : 0}${open ? 1 : 0}\0${path}`;
  const hit = iconCache.get(cacheKey);
  if (hit !== undefined) return hit;
  // 根目录与工作区路径来自不同来源，统一成 / 再分段，否则 Windows 下整条路径会被当成一个名字。
  const parts = path.toLowerCase().replace(/\\/g, "/").split("/"), name = parts[parts.length - 1];
  const table = dir ? "folderNames" : "fileNames";
  const find = key => lookup(table, key, dark) ?? (dir ? lookup(table, bare(key), dark) : undefined);
  let id;
  for (let i = 0; !id && i < parts.length - 1; i++) id = find(parts.slice(i).join("/"));
  let result;
  if (dir) {
    id ??= find(name) ?? ICONS.folder;
    result = `mods/files-plus/icons/${open ? opened(id) : id}.svg`;
  } else {
    id ??= lookup(table, name, dark);
    for (let dot = name.indexOf("."); !id && dot !== -1; dot = name.indexOf(".", dot + 1)) id = lookup("fileExtensions", name.slice(dot + 1), dark);
    result = `mods/files-plus/icons/${id ?? ICONS.file}.svg`;
  }
  if (iconCache.size > 4000) iconCache.clear();
  iconCache.set(cacheKey, result);
  return result;
}

export const CHUNK_SIZE = 100;
export const ROW_HEIGHT = 28;
export const FOLDER_MOTION = { duration: 250, easing: "ease-out" };

export function retainClosingRows(previous, rows, closingKeys) {
  if (!closingKeys.size) return rows;
  const keys = new Set(rows.map(row => row.key)), before = new Map();
  let pending = [];
  for (const row of previous) {
    if (keys.has(row.key)) {
      if (pending.length) before.set(row.key, pending);
      pending = [];
    } else if (closingKeys.has(row.key)) pending.push({ ...row, leaving: true });
  }
  return [...rows.flatMap(row => [...(before.get(row.key) || []), row]), ...pending];
}

export function visibleRows(state) {
  const out = [];
  const status = (key, name, depth = 0, error = false) => out.push({ key, id: key, kind: "status", name, depth, error, fresh: state.fresh?.has(key) || false });
  const walk = (prefix, root, depth) => {
    if (depth > 40) return;
    const list = state.entries.get(prefix);
    if (!list?.length) { status(`empty-${prefix}`, list ? "没有文件" : "正在加载文件…", depth); return; }
    for (const entry of list) {
      const path = joinPath(prefix, entry.name), open = state.folders.has(path);
      out.push({ key: path, id: `file-${path}`, path, root, depth, kind: entry.dir ? "dir" : "file", name: entry.name,
        mark: state.marks[path], open, selected: path === state.selectedFile, fresh: state.fresh?.has(path) || false });
      if (entry.dir && open) walk(path, root, depth + 1);
    }
  };
  if (state.workspace) for (const folder of state.rootInfo || state.workspace.folders) {
    const path = folder.path, open = state.folders.has(path), missing = folder.exists === false;
    out.push({ key: `root-${path}`, id: `root-${path}`, path, root: path, depth: 0, kind: "root", name: label(folder),
      detail: missing ? "未找到" : shortPath(path), open, missing, selected: path === state.activeRoot });
    if (open && !missing) walk(path, path, 1);
  }
  else if (state.root) walk(state.root, state.root, 0);
  else status("no-folder", "没有文件夹");
  if (state.error) status("tree-error", state.error, 0, true);
  if (state.limited) status("tree-limit", "列表上限：每个文件夹 500 项，共 5,000 项");
  return out;
}

export class RowChunk extends View {
  init(p) { this.update(p); }
  update(p) {
    const previous = new Set((this.data?.rows || []).map(row => row.key));
    this.entering = new Set(p.rows.filter(row => !row.leaving && (this.entering?.has(row.key) || row.fresh && !previous.has(row.key))).map(row => row.key));
    this.mounted ||= new Set();
    this.data = p;
  }
  reveal(key, cx) {
    this.mounted.add(key);
    if (this.revealTimer) return;
    this.revealTimer = true;
    // A target change can animate only after native layout has seen height 0.
    cx.timer.after(0, cx => {
      this.revealTimer = false;
      for (const key of this.mounted) this.entering.delete(key);
      this.mounted.clear(); cx.notify();
    });
  }
  render() {
    const { rows, panel, look } = this.data;
    const { colors: t, font } = look, height = ROW_HEIGHT, dark = settings().dark !== false;
    return v_flex().w_full().min_w(0).font_family(font).text_size(13).text_color(t.foreground).children(rows.map(row => {
      const entering = this.entering.has(row.key), hidden = entering || row.leaving;
      if (row.kind === "status") return h_flex().id(row.id).h(hidden ? 0 : height).min_h(0).flex_none().overflow_hidden().items_center().pl(8 + row.depth * 18).text_size(12).text_color(row.error ? t.ansi1 : t.muted)
        .when(entering, el => el.on_size_change((_size, cx) => this.reveal(row.key, cx)))
        .opacity(hidden ? 0 : 1).transition("height", FOLDER_MOTION).transition("opacity", FOLDER_MOTION)
        .child(div().truncate().tooltip(row.name).when(row.name === "正在加载文件…", el => el.loop("opacity", { from: 0.5, to: 1, period: 1200, easing: "ease-out" })).child(row.name));
      const folder = row.kind !== "file";
      return h_flex().id(row.id).w_full().min_w(0).h(hidden ? 0 : height).min_h(0).flex_none().overflow_hidden().pl(8 + row.depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_default().disabled(Boolean(row.leaving))
        .when(entering, el => el.on_size_change((_size, cx) => this.reveal(row.key, cx)))
        .opacity(hidden ? 0 : 1).transition("height", FOLDER_MOTION).transition("opacity", FOLDER_MOTION)
        .when(row.selected, el => el.bg(t.selected)).when(!row.leaving, el => el.hover(s => s.bg(t.hover)))
        .on_mouse_down("left", (event) => {
          if (row.leaving) return;
          panel.suppressClick = false;
          // 记下按下行的矩形和序号：拖动时按固定行高推算整张可见行表，命中目标目录。
          panel.dragCandidate = { target: panel.target(row.path, row.kind, row.root), start: event.position,
            bounds: event.bounds, index: (panel.rowModel || []).findIndex(item => item.key === row.key) };
        })
        .on_click((_event, cx) => {
          if (row.leaving || panel.suppressClick) { panel.suppressClick = false; cx.stop_propagation(); return; }
          if (!row.missing) panel.clickedRow = row;
        })
        .on_mouse_down("right", (event, cx) => { if (row.leaving) cx.stop_propagation(); else panel.menu(row.path, row.kind, row.root, event, cx); })
        .on_drop((event, cx) => { if (!row.leaving) panel.dropFiles(row, event.paths); cx.stop_propagation(); })
        .child(folder ? svg(`mods/files-plus/chevron-${row.open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.muted) : div().w(12).flex_none())
        .child(image(iconFile(row.path, folder, row.open, dark)).size(16).flex_none())
        .child(div().min_w(0).truncate().when(!row.detail, el => el.flex_1()).child(row.name))
        .when(Boolean(row.detail), el => el.child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(row.detail)))
        .when(Boolean(row.mark), el => el.child(div().text_size(12).text_color(row.mark === "A" ? t.ansi2 : row.mark === "D" || row.mark === "U" ? t.ansi1 : t.ansi3).child(row.mark)));
    }));
  }
}

export class TreeView extends View {
  init(p) { this.update(p); }
  update(p) { this.data = p; }
  render() {
    const { chunks, panel, look } = this.data;
    return v_flex().id("files-tree").track_focus(panel.handle).w_full().min_w(0).flex_1().min_h(0).overflow_y_scrollbar().p(6)
      .on_mouse_down("right", (event, cx) => { if (!panel.workspace && panel.root) panel.menu(panel.root, "dir", panel.root, event, cx); })
      // 空白处没有具体行，交给当前活动根目录。
      .on_drop((event, cx) => { panel.dropFiles(null, event.paths); cx.stop_propagation(); })
      .children(chunks);
  }
}
