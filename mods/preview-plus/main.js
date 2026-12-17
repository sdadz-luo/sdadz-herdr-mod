import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, Input, InputState } from "gpui-base";
import { props, shared, setShared, spaces, panes, terminals, focused, run, readTextFile, watchFolder, checking, settings, nextCommand, exec, window } from "herdr";
import { target, dirname, basename, extension, kind, richText, resolveLink, imageSize, normalize } from "./paths.js";
import { appearance, sourceStyle } from "./appearance.js";
import { loadMedia, mediaSignature, openFile } from "./media.js";
import { syncRoots, localCopyPath } from "./local-copy.js";
import { stageMarkdown } from "./markdown.js";
import { markdownView } from "./markdown-view.js";
import { structuredPreview } from "./structured.js";
import { structuredView } from "./structured-view.js";
import { literalMatches, sourceRange, typedLocation } from "./source-location.js";
import { Tree } from "./tree.js";
import { readDocumentText, writeDocumentText, UTF8 } from "./encoding.js";

const TEXT_LIMIT = 400000;
const TRUNCATION_NOTICE = "\n\n…（文件已截断）";
// Names below come from the syntaxes embedded in Herdr (syntect's default set).
// Extensions it does not ship are left as-is and render as plain text.
const LANGUAGE = {
  md: "markdown", markdown: "markdown",
  ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js",
  toml: "yaml", jsonc: "json", svelte: "html", vue: "html",
  yml: "yaml", htm: "html", h: "c",
  hpp: "cpp", hh: "cpp", hxx: "cpp", cc: "cpp", cp: "cpp", cxx: "cpp", "c++": "cpp",
  svg: "xml", scss: "css", sass: "css", less: "css",
  dts: "c", dtsi: "c", ld: "c", lds: "c",
  ini: "properties", conf: "properties", cfg: "properties",
};
const MAKEFILE = new Set(["makefile", "gnumakefile"]);
function languageFor(file) {
  if (MAKEFILE.has(basename(file).toLowerCase())) return "Makefile";
  return LANGUAGE[extension(file)] || extension(file);
}

function context() {
  const p = props() || {}, f = focused(), space = spaces().find(s => s.id === f?.space) || spaces().find(s => s.active);
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const localSyncRoots = syncRoots(p.localSyncRoots);
  if (p.file !== undefined) return { mode: "pane", spaceId: p.space || null, target: target(p), localSyncRoots };
  if (p.previewStack) {
    const incoming = shared("preview-plus.target")?.[space?.id];
    return { mode: "paired", stack: p.previewStack, spaceId: space?.id || null,
      target: target(shared("preview-plus.pinned")?.[space?.id] || incoming), selection: incoming?.selection, localSyncRoots };
  }
  const on = f?.pane === null && f?.terminal ? (f.terminal.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine || null;
  return { mode: "files", spaceId: space?.id || null, cwd: pane?.cwd || f?.cwd || space?.folder || null, on, localSyncRoots };
}
const contextKey = () => JSON.stringify(context());
// 检查模式没有窗口；窗口最小化/失焦时跳过定时读盘，回到前台时再补。
const windowFocused = () => {
  const w = window();
  return !w || (w.active !== false && w.visible !== false);
};

const ICONS = {
  "preview-back": "back", "preview-open": "open",
  "preview-contents": "contents",
  "preview-go-to": "go-to", "preview-find": "find",
  "preview-wrap": "wrap", "preview-save": "save", "preview-discard": "undo", "preview-cancel-discard": "close", "preview-refresh": "refresh",
};

function button(id, label, colors, action, enabled = true, selected = false, icon = ICONS[id]) {
  const title = { "←": "返回", "−": "缩小", "+": "放大", "100%": "原始大小", "↑": "上一个匹配", "↓": "下一个匹配" }[label] || label;
  return div().id(id).h(icon ? 26 : 28).when(Boolean(icon), el => el.w(26)).when(!icon, el => el.px(8))
    .flex_none().flex().items_center().justify_center().rounded(6).text_size(12)
    .role("button").accessibility_label(title).disabled(!enabled).cursor_default()
    .text_color(enabled ? selected ? colors.foreground : colors.muted : colors.dim)
    .tooltip(title)
    .when(selected && enabled, el => el.bg(colors.selected).font_medium())
    .when(enabled, el => el
      .hover(s => s.bg(selected ? colors.selected : colors.hover).text_color(colors.foreground))
      .active(s => s.bg(colors.selected).text_color(colors.foreground))
      .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
      .on_click((_event, cx) => { cx.stop_propagation(); action(cx); }))
    .child(icon ? svg(`mods/preview-plus/icons/${icon}.svg`).size(14) : label);
}

export default class PreviewPlus extends View {
  init(_props, cx) {
    this.documents = new Map();
    this.mediaCache = new Map();
    this.markdownParsed = { text: null };
    this.mediaStale = false;
    this.reloadedAt = 0;
    this.windowActive = window()?.active !== false;
    this.previewFocused = false;
    this.wrap = localStorage.getItem("preview-plus.wrap") === "true";
    try {
      for (const draft of JSON.parse(localStorage.getItem("preview-plus.drafts") || "[]")) {
        if (typeof draft.file === "string" && typeof draft.base === "string" && typeof draft.text === "string")
          this.documents.set(draft.file, { ...draft, saving: false, encoding: draft.encoding || UTF8 });
      }
    } catch { this.draftError = "无法读取已保存的草稿。"; }
    this.history = []; this.watchers = new Map(); this.watchErrors = new Map(); this.watchedFiles = new Set();
    this.handle = cx.focus_handle();
    this.anchor = ""; this.contents = false; this.expanded = new Set([""]); this.expandedVersion = 0;
    this.viewport = { width: 400, height: 500 }; this.zoom = null; this.page = 1; this.total = 0;
    this.pan = { x: 0, y: 0 };
    this.zoomInput = InputState.new({ value: "" });
    this.zoomInput.on("focus", () => { this.zoomEditing = true; });
    this.zoomInput.on("change", (_event, cx) => { if (this.zoomEditing) { this.zoomDirty = true; cx.notify(); } });
    this.zoomInput.on("submit", (_event, cx) => this.applyZoomInput(cx));
    this.zoomInput.on("blur", (_event, cx) => { this.zoomEditing = false; this.applyZoomInput(cx); });
    this.goInput = InputState.new({ placeholder: "行号或 行:列" });
    this.goInput.on("submit", (_event, cx) => this.goTo(cx));
    this.findInput = InputState.new({ placeholder: "查找文本" });
    this.findInput.on("change", (_event, cx) => {
      if (this.navigation === "find" && this.sourceReady()) { this.updateFind(true); cx.notify(); }
    });
    this.findInput.on("submit", (event, cx) => this.stepFind(event.shift ? -1 : 1, cx));
    this.sync(cx);
    cx.spawn(async cx => {
      for (;;) {
        const command = await nextCommand();
        if (command === "focus") this.focusContent();
        else if (command === "pin") this.togglePin(cx);
        else if (command === "agent") this.focusAgent(cx);
        else if (command === "back") this.back(cx);
        else if (command === "source") this.setSource(true, cx);
        else if (command === "preview") this.setSource(false, cx);
        else if (command.startsWith("locate:")) this.locate(command.slice("locate:".length), cx);
        else if (command === "save") this.save(cx);
        else if (command === "wrap") this.toggleWrap(cx);
        else if (command === "refresh") this.reload(cx);
        else if (command === "fit") this.setZoom(null, cx);
        else if (command === "zoom-in") this.setZoom((this.zoom ?? this.fitScale()) * 1.25, cx);
        else if (command === "zoom-out") this.setZoom((this.zoom ?? this.fitScale()) / 1.25, cx);
        else if (command === "next") this.turnPage(1, cx);
        else if (command === "previous") this.turnPage(-1, cx);
      }
    });
    // Only remote directory listings need a bounded refresh timer; live app data does not.
    cx.timer.every(10000, cx => { if (this.selected?.on) this.poll(cx); else if (this.tree?.location.on && !this.selected) this.tree.refresh(cx); });
    cx.timer.every(60000, cx => { if (!this.selected) this.tree?.refresh(cx); });
    // 本地文本兜底只做原生读取，30 秒一轮且窗口可见、激活时执行；
    // 本地图片/PDF 每次兜底都要起 Python，仍保持 5 分钟。
    cx.timer.every(30000, cx => {
      if (!this.selected || this.selected.on || !windowFocused()) return;
      const type = kind(this.selected.file);
      if (type !== "image" && type !== "pdf") this.reload(cx);
    });
    cx.timer.every(300000, cx => { if (this.selected && !this.selected.on) this.poll(cx); });
    // watch 静默失效时，窗口回到前台或切到 preview-plus 标签后立即补读。
    cx.timer.every(500, cx => this.catchUpOnFocus(cx));
  }

  sync(cx) {
    const next = context(), key = JSON.stringify(next);
    if (this.owner?.key === key) return;
    if (next.mode === "paired" && this.owner?.mode === "paired" && next.spaceId === this.owner.spaceId
      && JSON.stringify(next.localSyncRoots) === JSON.stringify(this.owner.localSyncRoots)
      && next.target?.file === this.selected?.file && next.target?.on === this.selected?.on) {
      const reselected = this.owner.selection !== next.selection;
      if (reselected) this.locationError = null;
      this.owner = { ...next, key };
      if (this.request) {
        this.request.owner = this.owner;
        if (this.request.position?.selection !== next.selection) this.request.position = null;
      }
      // 同一文件在侧边栏再次点开：重新读盘，避免一直显示 watch 失效前的内容。
      if (reselected && this.selected) this.reload(cx);
      return;
    }
    this.owner = { ...next, key }; this.request = null; this.releaseEditor(); this.document = null;
    this.history = []; this.selected = null; this.media = null; this.text = null; this.error = null; this.actionError = null;
    this.navigation = null; this.locationError = null;
    this.watchTargets([], cx); this.tree?.close(); this.tree = null;
    if (checking()) return;
    if (next.mode === "files") {
      const owner = this.owner;
      this.tree = new Tree(next, () => !this.closed && this.owner === owner && contextKey() === owner.key);
      this.tree.refresh(cx); this.tree.watch(cx);
    } else if (next.target) {
      this.show(next.target, cx, false, false);
      if (next.mode === "pane" && props()?.location !== undefined && !localStorage.getItem("preview-plus.open-location"))
        this.queuePosition(props().location, { opening: true });
    }
  }

  current(request) {
    return !this.closed && this.request === request && this.owner === request.owner && contextKey() === request.owner.key;
  }

  syncRequest(request, cx) {
    if (this.closed || this.request !== request) return false;
    // A newer selection of the same file can reuse the read, but supersedes
    // any position queued for the previous selection.
    this.sync(cx);
    return this.request === request;
  }

  releaseEditor() { this.code?.release(); this.code = null; this.codeStyle = null; }

  focusContent() {
    if (this.code && (this.source || !richText(kind(this.selected.file)))) this.code.focus();
    else this.handle.focus();
  }

  updateEditor() {
    const style = sourceStyle();
    this.releaseEditor();
    const code = this.code = EditorState.new({ language: languageFor(this.selected.file), readonly: !this.document, soft_wrap: this.wrap, value: this.text, ...style });
    code.on("change", (_event, cx) => this.editorChanged(code, cx));
    this.codeStyle = JSON.stringify(style);
    if (this.navigation === "find") this.updateFind(false);
  }

  editorChanged(code, cx) {
    if (this.code !== code || !this.document) return;
    this.text = this.document.text = code.value(); this.confirmDiscard = false;
    if (this.navigation === "find") this.updateFind(false);
    if (this.dirty()) this.pin();
    this.scheduleDrafts(cx); cx.notify();
  }

  // 每次击键都序列化全部草稿，对大文件很贵；合并成一次写入，关闭时仍同步落盘。
  scheduleDrafts(cx) {
    if (this.draftTimer) return;
    const token = this.draftTimer = {};
    cx.timer.after(400, () => {
      if (this.draftTimer !== token) return;
      this.draftTimer = null;
      if (!this.closed) this.persistDrafts();
    });
  }

  dirty(doc = this.document) { return Boolean(doc && doc.text !== doc.base); }

  pinned() {
    const pinned = shared("preview-plus.pinned")?.[this.owner.spaceId];
    return Boolean(this.owner.mode === "paired" && pinned && pinned.file === this.selected?.file && pinned.on === this.selected?.on);
  }

  pin() {
    if (this.owner.mode === "paired" && this.selected && !this.pinned())
      setShared("preview-plus.pinned", { ...(shared("preview-plus.pinned") || {}), [this.owner.spaceId]: this.selected });
  }

  togglePin(cx) {
    if (!this.selected || this.owner.mode !== "paired") return;
    if (!this.pinned()) this.pin();
    else if (this.dirty() || this.document?.saving) this.actionError = "请先保存或确认放弃草稿，再取消固定。";
    else {
      const incoming = shared("preview-plus.target") || {};
      setShared("preview-plus.target", { ...incoming, [this.owner.spaceId]: { ...incoming[this.owner.spaceId], ...this.selected } });
      const pins = { ...shared("preview-plus.pinned") }; delete pins[this.owner.spaceId];
      setShared("preview-plus.pinned", pins); this.actionError = null;
    }
    cx.notify();
  }

  focusAgent(cx) {
    const agent = props()?.agent || shared("preview-plus.target")?.[this.owner.spaceId]?.agent;
    const terminal = agent?.active?.terminal;
    const machine = terminal?.includes("/") ? terminal.split("/")[0] : null;
    if (!terminal || machine !== agent.on || !spaces().some(space => space.id === agent.space && space.machine === agent.on)
      || !terminals().some(terminal => terminal.address === agent.active.terminal && terminal.state === "live")) {
      this.actionError = "捕获的 agent 终端已不可用。"; cx.notify(); return;
    }
    run("pane.focus", { terminal: agent.active.terminal });
  }

  persistDrafts() {
    this.draftTimer = null;
    try {
      const drafts = [...this.documents.values()].filter(doc => this.dirty(doc) || doc.saving)
        .map(doc => ({ file: doc.file, base: doc.base, text: doc.text, encoding: doc.encoding || UTF8 }));
      if (drafts.length) localStorage.setItem("preview-plus.drafts", JSON.stringify(drafts));
      else localStorage.removeItem("preview-plus.drafts");
      this.draftError = null;
    } catch { this.draftError = "草稿恢复不可用，关闭前请先保存。"; }
  }

  setSource(source, cx) {
    this.source = source;
    if (!source) {
      this.navigation = null;
      this.takePosition();
    }
    if (!source && this.selected && kind(this.selected.file) === "markdown") this.refreshMarkdown(cx);
    else if (!source && this.selected && richText(kind(this.selected.file))) this.refreshData();
    cx.notify();
  }

  sourceReady() {
    return this.code && !this.loading && !this.error && (this.source || !richText(kind(this.selected.file)));
  }

  sourceText() {
    const text = this.code.value();
    return this.truncated ? text.slice(0, -TRUNCATION_NOTICE.length) : text;
  }

  locate(encoded, cx) {
    let value;
    try { value = JSON.parse(decodeURIComponent(encoded)); } catch { return; }
    const focus = focused();
    if (!value || typeof value.space !== "string" || value.space !== focus?.space || typeof value.tab !== "string"
      || value.tab !== focus.tab || !(value.on === null || (typeof value.on === "string" && value.on))
      || value.location === undefined) return;
    this.sync(cx);
    const owner = this.owner, file = target(value);
    if (!file || value.space !== owner.spaceId || file.file !== this.selected?.file || file.on !== this.selected?.on) return;
    if (owner.mode === "pane") {
      if (typeof value.viewer !== "string" || !value.viewer || value.viewer !== props()?.viewer) return;
    } else if (owner.mode === "paired") {
      const incoming = target(shared("preview-plus.target")?.[owner.spaceId]);
      if (value.stack !== owner.stack || typeof value.selection !== "string" || !value.selection
        || value.selection !== owner.selection || incoming?.file !== file.file || incoming?.on !== file.on) return;
    } else return;
    this.queuePosition(value.location, { space: value.space, tab: value.tab, selection: value.selection });
    cx.notify();
  }

  queuePosition(value, scope) {
    this.takePosition();
    this.request.position = { value, ...scope };
    this.locationError = null;
    this.source = true;
  }

  applyPosition(request, position, cx) {
    if (!this.syncRequest(request, cx) || request.position !== position) return;
    const focus = focused();
    if (!position.opening && (focus?.space !== position.space || focus?.tab !== position.tab)) {
      this.takePosition(); return;
    }
    this.locationError = this.sourceReady() ? this.selectLocation(position.value) : "此文件无法使用源码导航。";
    this.takePosition();
    cx.notify();
  }

  takePosition() {
    if (!this.request?.position) return;
    if (this.request.position.opening) localStorage.setItem("preview-plus.open-location", "true");
    this.request.position = null;
  }

  selectLocation(value) {
    const { range, error } = sourceRange(this.sourceText(), value, this.truncated);
    if (range) {
      this.code.set_selected_range(range);
      if (this.navigation === "find") this.updateFind(false);
    }
    return error;
  }

  toggleNavigation(mode, cx) {
    if (!this.sourceReady()) return;
    if (this.navigation === mode) { this.closeNavigation(cx); return; }
    this.navigation = mode;
    this.locationError = null;
    const input = mode === "find" ? this.findInput : this.goInput;
    input.set_value("");
    if (mode === "find") this.updateFind(false);
    cx.notify();
    cx.spawn(async () => { if (!this.closed && this.navigation === mode && this.sourceReady()) input.focus(); });
  }

  closeNavigation(cx) {
    this.navigation = null;
    this.locationError = null;
    this.focusContent(); cx.notify();
  }

  goTo(cx) {
    if (this.navigation !== "go" || !this.sourceReady()) return;
    this.locationError = this.selectLocation(typedLocation(this.goInput.value()));
    if (this.locationError) cx.notify();
    else this.closeNavigation(cx);
  }

  updateFind(selectFirst) {
    const { ranges, limited } = literalMatches(this.sourceText(), this.findInput.value());
    const selection = this.code.selected_range();
    const active = selectFirst ? (ranges.length ? 0 : -1)
      : ranges.findIndex(range => range.start === selection.start && range.end === selection.end);
    this.findResult = { ranges, limited, active };
    if (selectFirst && active !== -1) this.code.set_selected_range(ranges[active]);
  }

  stepFind(delta, cx) {
    if (this.navigation !== "find" || !this.sourceReady()) return;
    const result = this.findResult, count = result.ranges.length;
    if (!count) return;
    const selection = this.code.selected_range();
    const active = result.ranges.findIndex(range => range.start === selection.start && range.end === selection.end);
    result.active = active === -1 ? (delta > 0 ? 0 : count - 1) : (active + delta + count) % count;
    this.code.set_selected_range(result.ranges[result.active]); cx.notify();
  }

  refreshData() { this.dataPreview = structuredPreview(kind(this.selected.file), this.text || "", this.truncated); }

  toggleJson(path, cx) {
    if (this.expanded.has(path)) this.expanded.delete(path); else this.expanded.add(path);
    this.expandedVersion++;
    cx.notify();
  }

  acceptMarkdown(staged, look, cx) {
    this.markdownBlocks = staged.blocks; this.headings = staged.headings; this.imageWarning = staged.unavailable;
    this.markdownLook = JSON.stringify(look);
    if (this.anchor && !this.headings.some(h => h.slug === this.anchor)) {
      this.actionError = `未找到标题：#${this.anchor}`; this.anchor = "";
    }
    this.watchTargets(this.selected.on ? [] : [this.selected.file, ...staged.files], cx);
  }

  refreshMarkdown(cx) {
    const request = this.request, text = this.text, selected = this.selected;
    const look = appearance();
    const token = this.markdownRequest = {};
    this.markdownBusy = true;
    cx.spawn(async cx => {
      try {
        const staged = await stageMarkdown(text || "", selected, look, this.mediaCache, this.markdownParsed);
        if (!this.current(request) || this.markdownRequest !== token || this.text !== text) return;
        if (JSON.stringify(appearance()) !== JSON.stringify(look)) { this.refreshMarkdown(cx); return; }
        this.acceptMarkdown(staged, look, cx);
        cx.notify();
      } catch (error) { if (this.current(request) && this.markdownRequest === token) { this.actionError = String(error.message || error); cx.notify(); } }
      finally { if (this.markdownRequest === token) { this.markdownBusy = false; cx.notify(); } }
    });
  }

  toggleWrap(cx) {
    if (!this.code || (richText(kind(this.selected.file)) && !this.source)) return;
    this.wrap = !this.wrap;
    localStorage.setItem("preview-plus.wrap", String(this.wrap));
    this.updateEditor(); cx.notify();
  }

  save(cx) {
    const doc = this.document;
    if (!doc || !this.dirty(doc) || doc.saving) return;
    const text = doc.text, expected = doc.base;
    doc.saving = true; doc.saveError = null; this.confirmDiscard = false; this.persistDrafts(); cx.notify();
    cx.spawn(async cx => {
      try {
        await writeDocumentText(doc.file, text, expected, doc.encoding || UTF8);
        doc.base = text; doc.external = false;
      } catch (error) {
        if (error.code === "conflict") doc.external = true;
        doc.saveError = `保存失败：${String(error.message || error)}。草稿已保留。`;
      }
      finally {
        doc.saving = false; this.persistDrafts();
        if (!this.closed) cx.notify();
      }
    });
  }

  discard(cx) {
    if (!this.document || this.document.saving) return;
    if (!this.confirmDiscard) { this.confirmDiscard = true; cx.notify(); return; }
    this.documents.delete(this.document.file); this.document = null;
    this.persistDrafts(); this.load(cx);
  }

  keyDown(event, cx) {
    const saveKey = window()?.platform === "macos" ? "cmd-s" : "ctrl-s";
    if (event.keystroke === saveKey && this.document) { cx.stop_propagation(); this.save(cx); }
    else if (event.keystroke && event.keystroke !== event.key) return;
    else if (event.key === "escape" && this.navigation) { cx.stop_propagation(); this.closeNavigation(cx); }
    else if (event.key === "f6") { cx.stop_propagation(); this.back(cx); }
    else if (event.key === "f7") { cx.stop_propagation(); this.togglePin(cx); }
    else if (event.key === "f8") { cx.stop_propagation(); this.focusAgent(cx); }
  }

  remember() {
    this.history.push({ target: this.selected, source: this.source, zoom: this.zoom, page: this.page, anchor: this.anchor,
      contents: this.contents, expanded: [...this.expanded] });
  }

  show(value, cx, remember = false, notify = true, anchor = "") {
    const next = target(value);
    if (!next) return;
    this.tree?.close();
    if (remember && this.selected) this.remember();
    this.selected = next; this.source = kind(next.file) === "markdown"; this.zoom = null; this.page = 1; this.total = 0;
    this.navigation = null;
    this.anchor = anchor; this.contents = false; this.expanded = new Set([""]); this.expandedVersion++;
    this.load(cx, notify);
  }

  load(cx, notify = true) {
    if (!this.selected) return;
    const selected = this.selected, type = kind(selected.file), request = { owner: this.owner, selected, page: this.page };
    if (this.request?.selected === selected && this.request.position)
      request.position = { ...this.request.position, scheduled: false };
    this.request = request; this.releaseEditor(); this.document = null; this.confirmDiscard = false; this.text = null; this.markdownBlocks = null; this.media = null;
    this.markdownRequest = null; this.markdownBusy = false; this.markdownLook = null; this.headings = []; this.dataPreview = null;
    this.mediaStale = false; this.reloadedAt = Date.now();
    this.zoomDirty = false; this.zoomEditing = false;
    this.pan = { x: 0, y: 0 }; this.drag = null;
    this.error = null; this.actionError = null; this.locationError = null; this.imageWarning = false; this.loading = true; this.reloadPending = false;
    const localCopy = localCopyPath(selected, request.owner.localSyncRoots);
    this.watchTargets(selected.on ? [] : [selected.file], cx);
    cx.spawn(async cx => {
      const active = () => this.syncRequest(request, cx);
      try {
        if (type === "image" || type === "pdf") {
          if (!active()) return;
          const media = await loadMedia(selected, request.page, type, request.owner.localSyncRoots);
          if (!active()) return;
          this.media = media; this.page = media.page; this.total = media.pages;
          if (localCopy) this.watchTargets([localCopy], cx);
        } else {
          const draft = !selected.on && this.documents.get(selected.file);
          let value, encoding = UTF8;
          try {
            if (selected.on) value = await readTextFile(selected.file, { on: selected.on });
            else { const read = await readDocumentText(selected.file); value = read?.text ?? null; encoding = read?.encoding || UTF8; }
          }
          catch (error) { if (!draft || !this.dirty(draft)) throw error; value = null; }
          if (!active()) return;
          if (draft && (this.dirty(draft) || draft.saving)) {
            this.document = draft; draft.external = value !== draft.base;
            this.text = draft.text; this.truncated = false;
            this.pin();
          } else {
            if (value === null) throw new Error("此文件已不可用。");
            if (value.includes("\0")) throw new Error("二进制文件没有文本预览。");
            this.truncated = value.length > TEXT_LIMIT;
            if (this.truncated) {
              const end = /[\uDC00-\uDFFF]/.test(value[TEXT_LIMIT]) ? TEXT_LIMIT - 1 : TEXT_LIMIT;
              this.text = value.slice(0, end) + TRUNCATION_NOTICE;
            } else this.text = value;
            if (!selected.on && !this.truncated) {
              this.document = { file: selected.file, base: value, text: value, encoding };
              this.documents.set(selected.file, this.document);
            }
          }
          // Markdown 默认进源码模式：渲染用的图片和图表等真正切到预览时再
          // stage，打开 .md 不再先跑一遍全部图表/图片。
          if (type === "markdown" && !this.source) {
            const text = this.text, look = appearance();
            const staged = await stageMarkdown(text, selected, look, this.mediaCache, this.markdownParsed);
            if (!active()) return;
            if (text === this.text) this.acceptMarkdown(staged, look, cx);
          } else if (richText(type) && !this.source) this.refreshData();
          if (!active()) return;
          this.updateEditor();
        }
      } catch (error) { if (active()) this.error = String(error.message || error); }
      finally {
        if (active()) {
          this.loading = false;
          if (this.handle.is_focused()) this.focusContent();
          if (this.reloadPending) { this.reloadPending = false; this.reload(cx); }
          cx.notify();
        }
      }
    });
    if (notify) cx.notify();
  }

  poll(cx) {
    const type = kind(this.selected.file);
    if (type !== "image" && type !== "pdf") { this.reload(cx); return; }
    const localCopy = localCopyPath(this.selected, this.owner.localSyncRoots);
    if ((this.selected.on && !localCopy) || this.loading || this.mediaPoll === this.request) return;
    const request = this.mediaPoll = this.request, selected = this.selected;
    cx.spawn(async cx => {
      try {
        if (!this.current(request)) return;
        const signature = await mediaSignature(selected, request.owner.localSyncRoots);
        if (!this.current(request)) return;
        if (signature !== this.media?.signature) this.load(cx);
        else if (this.error) { this.error = null; cx.notify(); }
      } catch (error) {
        if (this.current(request)) {
          if (localCopy) { this.media = null; this.watchTargets([], cx); }
          this.error = String(error.message || error); cx.notify();
        }
      } finally { if (this.mediaPoll === request) this.mediaPoll = null; }
    });
  }

  // 窗口从后台回到前台、或切到一个 preview-plus 标签时补读一次；
  // 时间戳避免与 files-plus 聚焦时发来的 refresh、watch 触发的 reload 重复。
  catchUpOnFocus(cx) {
    const active = window()?.active !== false;
    const pane = focused()?.pane || null;
    const preview = active && Boolean(pane) && panes().some(item => item.pane === pane && item.mod === "preview-plus");
    const refocused = (active && this.windowActive === false) || (preview && !this.previewFocused);
    this.windowActive = active; this.previewFocused = preview;
    if (!refocused || !this.selected || this.selected.on) return;
    if (Date.now() - this.reloadedAt < 1500) return;
    const type = kind(this.selected.file);
    if (type === "image" || type === "pdf") this.poll(cx); else this.reload(cx);
  }

  reload(cx) {
    this.reloadedAt = Date.now();
    if (this.selected) {
      if (this.document) {
        const doc = this.document, request = this.request;
        cx.spawn(async cx => {
          try {
            const disk = (await readDocumentText(doc.file))?.text ?? null;
            if (!this.current(request) || this.document !== doc) return;
            if (!this.dirty(doc) && !doc.saving && disk !== doc.base) { this.load(cx); return; }
            const external = disk !== doc.base, wasExternal = Boolean(doc.external);
            doc.external = external;
            // 文本与草稿状态都没变就无需重渲染；内嵌图片失效时才要重跑 Markdown stage。
            if (external === wasExternal && !this.mediaStale) return;
          } catch {
            if (this.current(request)) {
              if (!this.dirty(doc) && !doc.saving) { this.load(cx); return; }
              doc.external = true;
            }
          }
          if (!this.current(request)) return;
          const mediaStale = this.mediaStale; this.mediaStale = false;
          if (!this.source && kind(doc.file) === "markdown" && (mediaStale || this.markdownLook !== JSON.stringify(appearance()))) this.refreshMarkdown(cx);
          cx.notify();
        });
        return;
      }
      if (this.loading) this.reloadPending = true; else this.load(cx);
    } else this.tree?.refresh(cx);
  }

  // One save can emit several watch events; a GBK reload also spawns Python,
  // so collapse a burst into one read.
  queueReload(cx) {
    if (this.reloadTimer) return;
    const token = this.reloadTimer = {};
    cx.timer.after(500, cx => {
      if (this.reloadTimer !== token) return;
      this.reloadTimer = null;
      if (!this.closed) this.reload(cx);
    });
  }

  watchTargets(files, cx) {
    this.watchedFiles = new Set(files.map(normalize));
    const directories = new Set(files.map(dirname));
    for (const dir of this.watchErrors.keys()) if (!directories.has(dir)) this.watchErrors.delete(dir);
    for (const [dir, token] of this.watchers) if (!directories.has(dir)) { this.watchers.delete(dir); token.pending?.cancel(); }
    for (const dir of directories) {
      if (this.watchers.has(dir)) continue;
      const token = { pending: null }; this.watchers.set(dir, token);
      cx.spawn(async cx => {
        const windows = window()?.platform === "windows";
        const pathKey = path => windows ? normalize(path).toLowerCase() : normalize(path);
        // 关闭或热重载后 cx 失效会抛错：此时安静结束 watcher，不把异常抛给宿主。
        const pause = async ms => { try { await cx.sleep(ms); return true; } catch { return false; } };
        let physicalPath = null, retry = 0;
        try {
          while (!this.closed && this.watchers.get(dir) === token) {
            let changed, physical;
            try {
              // Register before waiting (saves during physical-path resolution stay
              // queued). An empty batch means watchFolder released the watch (reclaimed
              // or cancelled elsewhere): re-register after a short pause and keep going.
              // Only a replaced token or closing the view ends the loop.
              token.pending = watchFolder(dir);
              if (!physicalPath) physicalPath = windows ? Promise.resolve(dir)
                : exec("pwd", ["-P"], { cwd: dir }).then(result => result.stdout.trim() || dir).catch(() => dir);
              [changed, physical] = await Promise.all([token.pending, physicalPath]);
            } catch (error) {
              if (this.closed || this.watchers.get(dir) !== token) return;
              const message = String(error.message || error);
              if (this.watchErrors.get(dir) !== message) { this.watchErrors.set(dir, message); cx.notify(); }
              // 拒绝（例如超过 64 个待处理 watch）后退避重试，不永久停掉刷新。
              if (!await pause(Math.min(30000, 1000 * 2 ** retry++))) return;
              if (this.closed || this.watchers.get(dir) !== token) return;
              if (this.watchErrors.delete(dir)) cx.notify();
              continue;
            }
            retry = 0;
            if (this.closed || this.watchers.get(dir) !== token) return;
            if (!changed.length) { if (!await pause(1000)) return; continue; }
            if (this.watchErrors.delete(dir)) cx.notify();
            // A directory event can represent an atomic save or a folder rename.
            const touched = new Set();
            for (const path of changed) {
              const value = pathKey(path);
              for (const file of this.watchedFiles) {
                const canonical = pathKey(dirname(file) === dir ? `${physical}/${basename(file)}` : file), original = pathKey(file);
                if (original === value || canonical === value || canonical.startsWith(value + "/")) touched.add(file);
              }
            }
            if (touched.size) {
              // 内嵌图片变了：丢掉会话缓存，下一次 stage 重新读取。
              const suffixes = [...touched].map(file => `\0${file}`);
              let media = false;
              for (const key of [...this.mediaCache.keys()]) if (suffixes.some(suffix => key.endsWith(suffix))) { this.mediaCache.delete(key); media = true; }
              if (media) this.mediaStale = true;
              this.queueReload(cx);
            }
          }
        } finally {
          token.pending?.cancel();
          if (this.watchers.get(dir) === token) this.watchers.delete(dir);
        }
      });
    }
  }

  get watchError() { return [...this.watchErrors.values()].join("\n") || null; }

  follow(href, cx) {
    if (!this.selected) return;
    try {
      const link = resolveLink(this.selected.file, href);
      if (link.url) cx.open_url(link.url);
      else if (link.file && link.file !== this.selected.file) {
        if (this.pinned()) throw new Error("跟随其他文件前请先取消固定。");
        this.show({ ...this.selected, file: link.file }, cx, true, true, link.anchor || "");
      }
      else if (link.anchor !== undefined && kind(this.selected.file) === "markdown") {
        if (link.anchor && !this.headings?.some(h => h.slug === link.anchor)) throw new Error(`未找到标题：#${link.anchor}`);
        if (this.anchor === link.anchor && !this.source) return;
        this.remember(); this.anchor = link.anchor; this.source = false; this.actionError = null; cx.notify();
      }
    } catch (error) { this.actionError = String(error.message || error); cx.notify(); }
  }

  back(cx) {
    this.navigation = null;
    this.locationError = null;
    this.takePosition();
    if (this.pinned() && this.history.length && this.history[this.history.length - 1].target.file !== this.selected.file) {
      run("layout.select", { stack: this.owner.stack, child: "files-plus-tree" }); run("files-plus.return"); return;
    }
    if (this.history.length) {
      const previous = this.history.pop();
      const same = this.selected?.file === previous.target.file && this.selected?.on === previous.target.on;
      this.selected = previous.target; this.source = previous.source; this.zoom = previous.zoom; this.page = previous.page; this.total = 0;
      this.anchor = previous.anchor || ""; this.contents = previous.contents || false; this.expanded = new Set(previous.expanded || [""]); this.expandedVersion++;
      if (same && this.code) { this.actionError = null; this.setSource(this.source, cx); } else this.load(cx);
    } else if (this.owner.mode === "paired") {
      run("layout.select", { stack: this.owner.stack, child: "files-plus-tree" });
      run("files-plus.return");
    }
    else if (this.owner.mode === "files") {
      this.selected = null; this.request = null; this.releaseEditor(); this.document = null; this.media = null; this.error = null; this.actionError = null;
      this.watchTargets([], cx); this.tree?.watch(cx); this.tree?.refresh(cx); cx.notify();
    }
  }

  fitScale() {
    if (!this.media) return 1;
    return this.mediaSize(null).width * (settings().zoom || 1) / this.media.width;
  }

  mediaSize(zoom = this.zoom) {
    const appZoom = settings().zoom || 1;
    return imageSize(this.media.width / appZoom, this.media.height / appZoom, this.viewport, zoom);
  }

  zoomLabel() { return this.media ? `${Number(((this.zoom ?? this.fitScale()) * 100).toFixed(2))}%` : ""; }

  applyZoomInput(cx) {
    if (this.media && this.zoomDirty) {
      const text = this.zoomInput.value().trim().replace(/%$/, "").trim();
      if (/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text) && Number.isFinite(Number(text))) this.setZoom(Number(text) / 100, cx);
    }
    this.zoomDirty = false;
    this.zoomInput.set_value(this.zoomLabel());
    cx.notify();
  }

  setZoom(value, cx) {
    if (value !== null && !Number.isFinite(value)) return;
    this.zoom = value === null ? null : Math.min(8, Math.max(0.05, value));
    if (value === null) this.pan = { x: 0, y: 0 };
    this.clampPan();
    this.zoomDirty = false; this.zoomInput.set_value(this.zoomLabel()); cx.notify();
  }

  scrollZoom(event, cx) {
    if (!this.media || this.loading) return;
    if (event.modifiers?.shift) {
      const appZoom = settings().zoom || 1;
      this.pan.x += event.delta.x / appZoom; this.pan.y += event.delta.y / appZoom;
      this.clampPan(); cx.stop_propagation(); cx.notify(); return;
    }
    const delta = event.delta_lines ? event.delta_lines.y * 40 : event.delta.y;
    if (!Number.isFinite(delta) || delta === 0) return;
    cx.stop_propagation();
    this.setZoom((this.zoom ?? this.fitScale()) * Math.exp(Math.max(-1, Math.min(1, delta * 0.005))), cx);
  }

  clampPan() {
    if (!this.media) return;
    const size = this.mediaSize();
    for (const [axis, dimension] of [["x", "width"], ["y", "height"]]) {
      const limit = Math.max(0, (size[dimension] - this.viewport[dimension] + 32) / 2);
      this.pan[axis] = Math.max(-limit, Math.min(limit, this.pan[axis]));
    }
  }

  dragImage(event, cx) {
    if (!this.drag) return;
    const appZoom = settings().zoom || 1;
    this.pan.x += (event.position.x - this.drag.x) / appZoom;
    this.pan.y += (event.position.y - this.drag.y) / appZoom;
    this.drag = event.position; this.clampPan(); cx.stop_propagation(); cx.notify();
  }

  turnPage(delta, cx) {
    if (kind(this.selected?.file || "") !== "pdf" || !this.total) return;
    const page = Math.min(this.total, Math.max(1, this.page + delta));
    if (page !== this.page) { this.page = page; this.load(cx); }
  }

  open(cx) {
    if (!this.selected) return;
    const selected = this.selected;
    cx.spawn(async cx => {
      try { await openFile(selected); }
      catch (error) { if (this.selected === selected) { this.actionError = String(error.message || error); cx.notify(); } }
    });
  }

  render(cx) {
    this.sync(cx);
    const request = this.request, position = request?.position;
    if (!this.loading && position && !position.scheduled) {
      position.scheduled = true;
      cx.timer.after(0, cx => this.applyPosition(request, position, cx));
    }
    if (!this.zoomEditing && !this.zoomRefreshPending && this.zoomInput.value() !== this.zoomLabel()) {
      this.zoomRefreshPending = true;
      cx.timer.after(0, cx => {
        this.zoomRefreshPending = false;
        if (!this.closed && !this.zoomEditing) { this.zoomInput.set_value(this.zoomLabel()); cx.notify(); }
      });
    }
    if (this.code && this.codeStyle !== JSON.stringify(sourceStyle())) {
      const previous = this.code;
      cx.spawn(async cx => {
        if (this.closed || this.code !== previous) return;
        this.updateEditor(); cx.notify();
      });
    }
    const { colors, font } = appearance(), file = this.selected?.file, type = file ? kind(file) : null, media = type === "image" || type === "pdf";
    if (type === "markdown" && !this.source && !this.loading && !this.error && !this.markdownBusy && this.markdownLook !== JSON.stringify(appearance())) {
      // Appearance changes also invalidate diagrams, including custom colors in
      // the same light/dark appearance. Keep render itself free of host mutations.
      cx.spawn(async cx => { if (!this.closed && this.selected?.file === file && !this.markdownBusy) this.refreshMarkdown(cx); });
    }
    const panelFrame = this.owner.mode !== "pane";
    return v_flex().id("preview-plus").track_focus(this.handle).size_full().min_w(0).min_h(0).overflow_hidden().bg(colors.background)
      .when(panelFrame, el => el.rounded(10).border_1().border_color(colors.border)).text_color(colors.foreground).font_family(font).text_size(13)
      .on_key_down((event, cx) => this.keyDown(event, cx))
      .child(h_flex().id("preview-toolbar").h(42).flex_none().px(8).gap(2).items_center().border_b(0.5).border_color(colors.border)
        .when(Boolean(file) && panelFrame, el => el.child(button("preview-back", "←", colors, cx => this.back(cx))))
        .child(div().flex_1().min_w(0).px(4).font_semibold().truncate().when(Boolean(file), el => el.tooltip(file)).child(file ? basename(file) : "文件"))
        .when(Boolean(file) && this.owner.mode === "paired", el => el.child(button("preview-pin", this.pinned() ? "取消固定 (F7)" : "固定 (F7)", colors, cx => this.togglePin(cx), true, this.pinned(), "lock")))
        .when(this.dirty() || Boolean(this.document?.saving), el => el.child(div().id("preview-dirty").size(6).mr(4).flex_none().rounded_full().bg(colors.muted)
          .tooltip(this.document?.saving ? "正在保存…" : "未保存的更改").accessibility_label(this.document?.saving ? "正在保存" : "未保存的更改")))
        .when(Boolean(this.code) && !this.document, el => el.child(div().size(16).flex_none().flex().items_center().justify_center().text_color(colors.dim)
          .tooltip(this.selected.on ? "远程文件为只读" : "截断的文件为只读").accessibility_label("只读")
          .child(svg("mods/preview-plus/icons/lock.svg").size(12))))
        .when(type === "markdown" && !this.source && Boolean(this.headings?.length), el => el
          .child(button("preview-contents", "目录", colors, cx => { this.contents = !this.contents; cx.notify(); }, true, this.contents)))
        .when(richText(type), el => el
          .child(button("preview-mode", this.source ? "预览" : "源码", colors, cx => this.setSource(!this.source, cx), Boolean(this.code), false, this.source ? "preview" : "code")))
        .when(Boolean(file) && !media, el => el
          .child(button("preview-wrap", "自动换行", colors, cx => this.toggleWrap(cx), Boolean(this.code) && (!richText(type) || this.source), this.wrap)))
        .when(Boolean(this.document), el => el
          .when(this.dirty(), el => el.child(button("preview-discard", this.confirmDiscard ? "确认放弃" : "放弃修改", colors, cx => this.discard(cx), !this.document.saving, this.confirmDiscard, this.confirmDiscard ? "check" : "undo")))
          .when(Boolean(this.confirmDiscard), el => el.child(button("preview-cancel-discard", "取消放弃", colors, cx => { this.confirmDiscard = false; cx.notify(); })))
          .child(button("preview-save", this.document.saving ? "正在保存…" : `保存（${window()?.platform === "macos" ? "⌘S" : "Ctrl+S"}）`, colors, cx => this.save(cx), this.dirty() && !this.document.saving)))
        .when(Boolean(file), el => el.child(button("preview-open", "打开", colors, cx => this.open(cx), !this.selected.on)))
        .when(!file, el => el.child(button("preview-refresh", "刷新", colors, cx => this.reload(cx), Boolean(this.tree) && !this.tree.loading))))
      .when(Boolean(file || this.owner.cwd), el => el.child(div().h(28).flex_none().px(16).flex().items_center().text_size(12).text_color(colors.muted).truncate().child(file ? dirname(file) : this.owner.cwd)))
      .when(Boolean(this.sourceReady()), el => el.child(this.sourceNavigation(colors)))
      .when(Boolean(this.locationError), el => el.child(div().id("preview-location-error").px(16).py(6).text_size(12).text_color(colors.ansi1).child(this.locationError)))
      .when(Boolean(localCopyPath(this.selected, this.owner.localSyncRoots)), el => el.child(div().id("preview-local-copy")
        .flex_none().px(16).py(8).text_size(12).text_color(colors.muted)
        .child(`本地副本 · 远程机器：${this.selected.on}。内容可能不同，同步状态未经验证。`)))
      .when(Boolean(this.document?.external), el => el.child(div().px(16).py(8).text_size(12).text_color(colors.muted).child("磁盘上的文件已更改。草稿已保留；保存时会检查冲突。")))
      .when(Boolean(this.document?.saveError || this.draftError), el => el.child(div().px(16).py(8).text_size(12).text_color(colors.ansi1).child(this.document?.saveError || this.draftError)))
      .when(media, el => el.child(h_flex().flex_none().min_h(36).px(8).gap(2).flex_wrap().items_center().border_b_1().border_color(colors.border)
        .child(button("preview-fit", "适应", colors, cx => this.setZoom(null, cx), Boolean(this.media), this.zoom === null))
        .child(button("preview-zoom-out", "−", colors, cx => this.setZoom((this.zoom ?? this.fitScale()) / 1.25, cx), Boolean(this.media) && (this.zoom ?? this.fitScale()) > 0.05))
        .child(h_flex().w(76).h(28).flex_none().items_center().justify_center()
          .border(0.5).border_color(colors.border).rounded(6).text_color(colors.foreground)
          .child(Input.new(this.zoomInput).id("preview-zoom-percent")
            .w(Math.min(70, Math.max(24, this.zoomInput.value().length * 7.2 + 2))).h(24).px(0)
            .font_family("Geist Mono").text_size(12).disabled(!this.media).accessibility_label("缩放百分比（5–800%）")))
        .child(button("preview-zoom-in", "+", colors, cx => this.setZoom((this.zoom ?? this.fitScale()) * 1.25, cx), Boolean(this.media) && (this.zoom ?? this.fitScale()) < 8))
        .child(div().flex_1())
        .when(type === "pdf", el => el
          .child(button("preview-previous", "上一页", colors, cx => this.turnPage(-1, cx), !this.loading && this.total > 0 && this.page > 1))
          .child(div().px(6).text_size(12).text_color(colors.muted).child(`${this.page} / ${this.total || "…"}`))
          .child(button("preview-next", "下一页", colors, cx => this.turnPage(1, cx), !this.loading && this.page < this.total)))))
      .when(Boolean(this.actionError), el => el.child(div().px(16).py(8).text_size(12).text_color(colors.ansi1).child(this.actionError)))
      .when(Boolean(this.watchError), el => el.child(div().px(16).py(8).text_size(12).text_color(colors.muted).child(`实时刷新不可用：${this.watchError}。仍会定期刷新。`)))
      .when(Boolean(this.imageWarning && !this.source), el => el.child(div().px(16).py(8).text_size(12).text_color(colors.muted).child(this.selected?.on ? "仅本地文件可内嵌图片。" : "部分内嵌图片无法加载。")))
      .when(!file && Boolean(this.tree), el => el.child(this.tree.render(colors, (value, cx) => this.show(value, cx))))
      .when(!file && !this.tree, el => el.child(div().p(16).text_size(12).text_color(colors.muted).child(this.owner.mode === "pane" ? "请向 Preview Plus 传入绝对文件路径。" : "请在 Files Plus 中选择文件。")))
      .when(Boolean(file), el => el.child(this.body(type, colors)));
  }

  sourceNavigation(colors) {
    const mode = this.navigation, find = mode === "find", result = this.findResult;
    const count = find ? result.ranges.length : 0, total = count + (find && result.limited ? "+" : "");
    const status = count ? (result.active < 0 ? `${total} 个匹配` : `${result.active + 1} / ${total}`) : "0 个匹配";
    return v_flex().flex_none().px(8).border_b_1().border_color(colors.border)
      .child(h_flex().gap(2).items_center()
        .child(button("preview-go-to", "转到行", colors, cx => this.toggleNavigation("go", cx), true, mode === "go"))
        .child(button("preview-find", "在源码中查找", colors, cx => this.toggleNavigation("find", cx), true, find))
        .when(this.truncated, el => el.child(div().px(6).text_size(12).text_color(colors.muted).child("部分源码"))))
      .when(Boolean(mode), el => el.child(h_flex().gap(4).pb(6).items_center().flex_wrap()
        .child(Input.new(find ? this.findInput : this.goInput).id("preview-navigation-input").flex_1().min_w(130).h(28).px(6)
          .border(0.5).border_color(colors.input).rounded(6).accessibility_label(find ? "查找文本" : "行号或 行:列"))
        .when(find, el => el
          .child(button("preview-find-previous", "↑", colors, cx => this.stepFind(-1, cx), count > 0))
          .child(button("preview-find-next", "↓", colors, cx => this.stepFind(1, cx), count > 0))
          .child(div().id("preview-find-count").flex_none().px(4).text_size(12).text_color(colors.muted)
            .accessibility_label(status).child(status)))
        .when(!find, el => el.child(button("preview-go-submit", "转到", colors, cx => this.goTo(cx))))
        .child(button("preview-navigation-close", "关闭", colors, cx => this.closeNavigation(cx), true, false, "close"))));
  }

  body(type, colors) {
    if (this.error || this.loading) return div().flex_1().p(16).text_size(12).text_color(colors.muted).child(this.error || "正在加载预览…");
    if (this.media) {
      const size = this.mediaSize();
      const x = (this.viewport.width - size.width) / 2 + this.pan.x;
      const y = (this.viewport.height - size.height) / 2 + this.pan.y;
      return div().id("preview-media").relative().flex_1().min_h(0).min_w(0).overflow_hidden()
        .when(Boolean(this.drag), el => el.cursor_grabbing())
        .when(!this.drag, el => el.cursor_grab())
        .on_mouse_down("left", (event, cx) => { this.drag = event.position; cx.stop_propagation(); cx.notify(); })
        .on_mouse_move((event, cx) => this.dragImage(event, cx))
        .on_mouse_up("left", (_event, cx) => { this.drag = null; cx.notify(); })
        .on_hover((hovered, cx) => { if (!hovered && this.drag) { this.drag = null; cx.notify(); } })
        .on_scroll_wheel((event, cx) => this.scrollZoom(event, cx))
        .on_size_change((size, cx) => this.measure(size, cx))
        .child(image(this.media.path).absolute().left(x).top(y).w(size.width).h(size.height));
    }
    if (type === "markdown" && !this.source) return markdownView(this, colors);
    if (richText(type) && !this.source) return structuredView(this, type, colors);
    return this.code ? Editor.new(this.code).flex_1().min_h(0) : div().flex_1();
  }

  measure(size, cx) {
    // Measurements are window points; builder dimensions also receive Herdr's zoom.
    const zoom = settings().zoom || 1, viewport = { width: size.width / zoom, height: size.height / zoom };
    if (Math.abs(this.viewport.width - viewport.width) > 0.5 || Math.abs(this.viewport.height - viewport.height) > 0.5) { this.viewport = viewport; this.clampPan(); cx.notify(); }
  }

  async close() {
    this.closed = true; this.request = null; this.draftTimer = null; this.watchTargets([], null); this.tree?.close(); this.reloadTimer = null; this.releaseEditor(); this.zoomInput.release();
    this.goInput.release(); this.findInput.release();
    this.persistDrafts(); await localStorage.flush();
  }
}
