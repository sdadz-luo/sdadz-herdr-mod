// Lazy tree and read-only preview adapted from Herdr files.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState } from "gpui-base";
import { spaces, panes, terminals, focused, exec, readTextFile, watchFolder, checking, nextCommand, window as appWindow, props, shared, setShared, run, openOverlay, layout, notify, pickFolder } from "herdr";
import { workspaceOf, describeRoots, reloadWorkspace, dirname, basename, joinPath, label, shortPath, rootOf, relativePath, contains, pathKey, prune, READ } from "./roots.js";
import { captureTarget, captureWorkspaceContext, insertReference, installed, CHANGED, menuLayout, menuItems, copyDropped, changed, psQuote } from "./actions.js";
import { appearance, sourceStyle } from "./appearance.js";
import { visibleRows, retainClosingRows, TreeView, RowChunk, CHUNK_SIZE, FOLDER_MOTION } from "./tree.js";
import { metrics, calibrationProbe, viewport, zoom, dialogLayout } from "./metrics.js";
import { panelWidth, fittedWidth, shouldFit, findNode } from "./fit.js";
import { dragMove } from "./drag.js";
import { OPEN_LOCATION, openLocation } from "./preferences.js";
import { findOpenFile, focusOpenFile } from "./open-files.js";
import { FileSearch } from "./search.js";

import { browsingFolder, setBrowsingFolder } from "./browsing.js";

const PER_FOLDER = 500, TOTAL = 5000;
// Listing a folder starts a process on Windows, so read two levels at a time:
// the folder itself, plus its first subfolders as a one-shot prefetch. The
// prefetch is consumed by the next expand and never serves a later refresh, so
// an expanded folder is always read fresh.
const PREFETCH_MS = 10000, TREE_DEPTH = 2, TREE_SPREAD = 8;
// node starts in ~70ms where powershell needs ~350ms, and prints UTF-8, so it
// lists the folder and its first subfolders in one call. Falls back to directory().
const TREE_SCRIPT = [
  "const fs=require('fs'),path=require('path');",
  "const root=process.argv[1],limit=Number(process.argv[2])||500,depth=Number(process.argv[3])||2,spread=Number(process.argv[4])||8;",
  "const out={};",
  "function list(dir){let h;try{h=fs.opendirSync(dir)}catch{return null}const rows=[];try{for(;;){const e=h.readSync();if(!e)break;if(e.name==='.git')continue;if(rows.length>=limit)break;rows.push([e.name,e.isDirectory()])}}catch{}finally{try{h.closeSync()}catch{}}return rows}",
  "function walk(dir,level,key){const rows=list(dir);out[key]=rows;if(!rows||level<=1)return;let n=0;for(const [name,isDir] of rows){if(!isDir)continue;if(n++>=spread)break;walk(path.join(dir,name),level-1,key?key+'/'+name:name)}}",
  "walk(root,depth,'');process.stdout.write(JSON.stringify(out));",
].join("");
// 搜索最多扫 256 个目录；Windows 上每个目录起一次 PowerShell 要约 350ms，
// 一批目录交给一次 node 调用，失败时调用方回退逐目录读取。
const SEARCH_SCRIPT = [
  "const fs=require('fs');",
  "const job=JSON.parse(process.argv[1]),out={},links=job.links===true;",
  "for(const dir of job.paths){",
  "  let h;try{h=fs.opendirSync(dir)}catch(e){out[dir]={error:e.message};continue}",
  "  const rows=[];",
  "  try{for(;;){const e=h.readSync();if(!e)break;if(e.name==='.git')continue;if(job.limit&&rows.length>=job.limit)break;rows.push([e.name,links?e.isDirectory():e.isDirectory()&&!e.isSymbolicLink()])}}",
  "  catch(e){out[dir]={error:e.message};continue}",
  "  finally{try{h.closeSync()}catch{}}",
  "  out[dir]={rows};",
  "}",
  "process.stdout.write(JSON.stringify(out));",
].join("");
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html", md: "markdown" };
const collator = globalThis.Intl?.Collator ? new globalThis.Intl.Collator() : { compare: (a, b) => a.localeCompare(b) };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// 行对象每次 syncTree 都重建；字段相同就沿用旧 revision，chunk 只比较
// 短数字串，不再对整块行做 JSON.stringify。
const ROW_FIELDS = ["id", "key", "kind", "name", "depth", "path", "root", "detail", "open", "selected", "mark", "missing", "fresh", "leaving", "error"];
const sameRow = (a, b) => ROW_FIELDS.every(field => a[field] === b[field]);

export function changedDirectories(paths, roots, expanded) {
  const directories = new Set(); let git = false, search = false;
  // `expanded` 存的是 joinPath 拼出的写法，dirname() 的结果统一成 /：直接 has() 会
  // 漏掉全部变更。按归一后的 key 找回原写法，让刷新队列拿到 folders 里真正的键。
  const stored = new Map();
  for (const folder of expanded) stored.set(pathKey(folder), folder);
  const add = path => { const folder = stored.get(pathKey(path)); if (folder !== undefined) directories.add(folder); };
  for (const source of paths) for (const root of roots) {
    const base = [root.path, root.physical].filter(Boolean).find(path => contains(path, source));
    if (!base) continue;
    const path = root.path + source.slice(base.length), relative = relativePath(root.path, path);
    if (relative === ".git" || relative.startsWith(".git/")) {
      if (/^\.git\/(HEAD|index|packed-refs|refs(?:\/.*)?)$/.test(relative) && !relative.endsWith(".lock")) git = true;
      continue;
    }
    git = true;
    if (!relative.split("/").includes(".git")) search = true;
    add(dirname(path));
    add(path);
  }
  return { paths: directories, git, search };
}

export function location(previous, terminalLocations = new Map()) {
  const liveSpaces = spaces(), space = liveSpaces.find(s => s.active), f = focused();
  for (const [id, value] of terminalLocations) {
    if (!liveSpaces.some(s => s.id === id && (s.machine ?? null) === value.spaceMachine)) terminalLocations.delete(id);
  }
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const preview = ["files-plus", "preview-plus"].includes(pane?.mod);
  const remembered = terminalLocations.get(space?.id);
  const focusedTerminal = space && f?.space === space.id && (pane?.terminal || f?.terminal);
  const focusCwd = space && f?.space === space.id ? pane?.cwd || f?.cwd : null;
  const neutral = space && f?.space === space.id && pane?.mod && !focusedTerminal && !focusCwd;
  const on = focusedTerminal
    ? (f.pane === null ? (f.terminal.includes("/") ? f.terminal.split("/")[0] : null) : space.machine ?? null)
    : neutral && remembered ? remembered.on : space?.machine ?? null;
  // Keep the path and execution host together, including remote terminal blocks.
  // This panel's memory is never persisted and cannot outlive a space's machine.
  if (focusCwd && focusedTerminal) terminalLocations.set(space.id, { spaceMachine: space.machine ?? null, cwd: focusCwd, on });
  const previewCwd = space && f?.space === space.id && preview && previous?.space === space.id && (previous.on ?? null) === on
    ? previous.terminalCwd || (!previous.browsing ? previous.cwd : null) : null;
  const cwd = focusCwd || (neutral ? remembered?.cwd : null) || previewCwd || (on === (space?.machine ?? null) ? space?.folder : undefined);
  const browsing = browsingFolder(space?.id, on);
  const entry = browsing ? null : workspaceOf(space?.id);
  const base = browsing || cwd;
  return { space: space?.id, cwd: base, terminalCwd: cwd, browsing, on, entry, key: entry ? JSON.stringify([space.id, entry.file, entry.folders, on]) : JSON.stringify([space?.id, base, on, Boolean(browsing)]) };
}

export async function directory(path, on, limit = PER_FOLDER) {
  if (!on && appWindow().platform === "windows") {
    const take = limit === null ? "" : ` | Select-Object -First ${limit + 1}`;
    // 路径不能作为 -Command 的尾部参数传入，会被 PowerShell 重新当成脚本解析。
    const r = await exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", `& { $ErrorActionPreference='Stop'; $p = ${psQuote(path)}; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); @(Get-ChildItem -LiteralPath $p -Force | Where-Object Name -ne '.git'${take} | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint)) } }) | ConvertTo-Json -Compress }`]);
    if (r.code !== 0) throw new Error(r.stderr || "无法列出此文件夹");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  }
  const bound = limit === null ? "" : ` [ "$n" -gt ${limit} ] && break;`;
  const script = 'n=0; [ -d "$1" ] && [ -r "$1" ] && [ -x "$1" ] || exit 1; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ] && [ ! -L "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1));' + bound + ' done; test -d "$1"';
  const r = await exec("sh", ["-c", script, "files-plus", path], { on });
  if (r.code !== 0) throw new Error(r.stderr || "无法列出此文件夹");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

// Windows only: list several folders in one node call, as a Map of
// path -> { entries } or { error }. `links` keeps a symlinked folder as a
// folder (the tree's prefetch does); search excludes it, as the PowerShell
// listing does. Returns null when node cannot run, so the caller keeps the
// per-folder directory() fallback.
export async function directoryMany(paths, on, limit = PER_FOLDER, links = false) {
  if (on || appWindow().platform !== "windows" || !paths.length) return null;
  const job = { paths, limit: limit === null ? 0 : limit + 1, links };
  const r = await exec("node", ["-e", SEARCH_SCRIPT, JSON.stringify(job)]).catch(() => null);
  if (!r || r.code !== 0) return null;
  let result;
  try { result = JSON.parse(r.stdout || "{}"); } catch { return null; }
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const out = new Map();
  for (const path of paths) {
    const value = result[path];
    if (!value || !Array.isArray(value.rows)) out.set(path, { error: value?.error || "无法列出此文件夹" });
    else out.set(path, { entries: value.rows.map(([name, dir]) => ({ name, dir: Boolean(dir) })) });
  }
  return out;
}

// Windows only: a folder and its first subfolders in one node call, as
// { relativePath: [[name, isDirectory], ...] }, so the next expand needs no wait.
export async function directoryTree(path, depth = TREE_DEPTH) {
  const r = await exec("node", ["-e", TREE_SCRIPT, path, String(PER_FOLDER + 1), String(depth), String(TREE_SPREAD)]);
  if (r.code !== 0) throw new Error(r.stderr || "无法列出此文件夹");
  const tree = JSON.parse(r.stdout || "{}");
  if (!tree || typeof tree !== "object" || Array.isArray(tree)) throw new Error("无法解析目录列表");
  return tree;
}

export class FilesPanel extends View {
  location() {
    const loc = location(this.browsingLocation, this.terminalLocations ||= new Map());
    this.browsingLocation = loc;
    return loc;
  }
  changeFolder(cx) {
    const loc = this.location();
    if (!loc.space || loc.on !== null || this.folderPicker) return;
    const request = this.folderPicker = {};
    cx.spawn(async cx => {
      try {
        const path = await pickFolder({ prompt: "Browse" });
        if (this.folderPicker !== request || !this.context || !path) return;
        if (setBrowsingFolder(loc.space, loc.on, path)) this.refresh(cx);
      } catch (error) {
        if (this.folderPicker === request) notify({ title: error.message || "无法选择文件夹", level: "error" });
      } finally {
        if (this.folderPicker === request) { this.folderPicker = null; cx.notify(); }
      }
    });
    cx.notify();
  }
  useDefaultFolder(cx) {
    const loc = this.location();
    this.folderPicker = null;
    setBrowsingFolder(loc.space, loc.on, null);
    this.refresh(cx); cx.notify();
  }
  initPanel(cx) {
    // 拖入复制要挂在这个 AsyncContext 上：行视图会随刷新被回收，
    // 挂在行上的任务会中途取消，可能留下复制了一半的文件。
    this.async = cx;
    this.entries = new Map(); this.folders = new Set(); this.pending = new Map(); this.watches = new Map(); this.marks = {};
    // context key -> 离开该工作区时已展开的目录集合；切回来时恢复，避免深层目录被收起。
    this.expandedByContext = new Map();
    this.entryCount = 0; this.limits = new Set(); this.treeVersion = 0; this.rowRev = 0; this.chunks = []; this.gitCache = new Map(); this.prefetched = new Map(); this.lastChangeAt = shared(CHANGED)?.at || 0;
    this.look = appearance();
    this.lookKey = JSON.stringify(this.look);
    this.treeView = cx.new(TreeView, { chunks: [], panel: this, look: this.look });
    this.search = new FileSearch(this, directory, cx, directoryMany);
    this.handle = cx.focus_handle();
    this.commands(cx);
    this.revision = shared(CHANGED)?.rev || 0;
    if (checking()) return;
    this.refresh(cx);
    // Herdr 的 watchFolder 会静默失效（实测热重载过 mod 之后就不再回调），
    // 而 watches 里仍有记录，5 分钟兜底会因"已有 watch"跳过。可见时按自带
    // files mod 的节奏每 10 秒重读已展开目录，保证外部改动最终可见。
    cx.timer.every(10000, cx => { if (this.on || this.visible !== false) this.refresh(cx); });
    cx.timer.every(300000, cx => {
      if (this.on || this.visible === false) return;
      const roots = this.rootInfo || [];
      // A live watch reports every change; refresh only when a root is missing
      // from it, as a last resort.
      if (roots.length && roots.every(root => !root.exists || this.watches.has(root.path))) return;
      this.refresh(cx, { recover: true });
    });
  }
  watch(path, cx) {
    if (this.on || this.watches.has(path)) return;
    const token = { pending: null };
    this.watches.set(path, token);
    cx.spawn(async cx => {
      try {
        while (this.watches.get(path) === token) {
          token.pending = watchFolder(path);
          const paths = await token.pending;
          if (this.watches.get(path) !== token || !paths.length) return;
          this.queueChanges(paths, cx);
        }
      } catch (error) {
        if (this.watches.get(path) === token && this.watchError !== String(error.message || error)) { this.watchError = String(error.message || error); cx.notify(); }
      } finally {
        token.pending?.cancel();
        if (this.watches.get(path) === token) this.watches.delete(path);
      }
    });
  }
  commands(cx) { cx.spawn(async cx => { for (;;) this.command(await nextCommand(), cx); }); }
  command(command, cx) {
    if (command === "focus" || command === "search") this.search.input.focus();
    else if (command === "return") { if (this.search.active) this.search.input.focus(); else this.handle.focus(); }
    else if (command === "preview") this.openSelected(cx);
    else if (command === "add-to-agent") this.addToAgent(cx);
    else if (command === "agent") this.focusAgent();
    else return false;
    return true;
  }
  selectedTarget() {
    const result = this.search.active ? this.search.currentResult(this.search.results[this.search.at]) : this.rowModel?.find(row => row.path === this.selectedFile);
    if (!result) return null;
    const target = this.target(result.path, result.kind || "file", result.root);
    if (this.agentTarget?.space === target.space && this.agentTarget.on === target.on) target.active = this.agentTarget.active;
    return target;
  }
  openSelected(cx) {
    const target = this.selectedTarget();
    if (target?.kind === "file") this.openFile(target.path, target.root, cx, { temporary: true });
  }
  addToAgent(cx) {
    const target = this.selectedTarget();
    if (!target || this.insertingReference) return;
    this.insertingReference = true;
    cx.spawn(async cx => {
      try { await insertReference(target, cx); }
      catch (error) { notify({ title: String(error.message || error), level: "error" }); }
      finally { this.insertingReference = false; }
    });
  }
  focusAgent() {
    const target = this.selectedTarget() || this.agentTarget;
    if (!target?.active) return;
    const machine = target.active.terminal.includes("/") ? target.active.terminal.split("/")[0] : null;
    if (machine !== target.on || !spaces().some(space => space.id === target.space && space.machine === target.on)
      || !terminals().some(terminal => terminal.address === target.active.terminal && terminal.state === "live")) {
      notify({ title: "捕获的 agent 终端已不可用。", level: "error" }); return;
    }
    run("pane.focus", { terminal: target.active.terminal });
  }
  treeKey(event, cx) {
    if (event.keystroke && event.keystroke !== event.key) return;
    if (event.key === "f6") this.openSelected(cx);
    else if (event.key === "f7") this.addToAgent(cx);
    else if (event.key === "f8") this.focusAgent();
    else if (this.handle.is_focused()) {
      const rows = this.rowModel.filter(row => row.path && !row.leaving && !row.missing), at = rows.findIndex(row => row.path === this.selectedFile);
      let row = rows[Math.max(0, at)];
      if (!row) return;
      if (event.key === "down" || event.key === "up") row = rows[Math.max(0, Math.min(rows.length - 1, at + (event.key === "down" ? 1 : -1)))];
      else if (event.key === "right" && row.kind !== "file" && !row.open || event.key === "left" && row.kind !== "file" && row.open) this.toggle(row.path, cx);
      else if (event.key === "enter") { if (row.kind === "file") this.openFile(row.path, row.root, cx, { temporary: true }); else this.toggle(row.path, cx); }
      else if (event.key === "escape") this.search.input.focus();
      else return;
      this.selectedFile = row.path; this.treeVersion++; this.syncTree(cx);
    } else return;
    cx.stop_propagation(); cx.notify();
  }
  stopWatches() {
    for (const token of this.watches.values()) token.pending?.cancel();
    this.watches.clear();
  }
  syncWatches(cx) {
    const wanted = new Set((this.rootInfo || []).filter(root => root.exists && (this.folders.has(root.path) || this.search.active || this.file && contains(root.path, this.file))).map(root => root.path));
    for (const [path, token] of this.watches) if (!wanted.has(path)) { this.watches.delete(path); token.pending?.cancel(); }
    for (const path of wanted) this.watch(path, cx);
  }
  queueChanges(paths, cx) {
    this.changedPaths ||= new Set();
    for (const path of paths) this.changedPaths.add(path);
    if (this.changeTimer) return;
    const generation = this.generation, token = {};
    this.changeTimer = token;
    cx.timer.after(200, cx => {
      if (this.changeTimer !== token) return;
      this.changeTimer = false;
      if (generation !== this.generation) return;
      const changes = changedDirectories(this.changedPaths, this.rootInfo || [], this.folders);
      this.changedPaths.clear();
      if (changes.paths.size || changes.git) this.refresh(cx, changes);
    });
  }
  watchConfig(id, file, cx) {
    if (this.configWatch?.id === id && this.configWatch?.file === file) return;
    this.configWatch?.pending?.cancel();
    const token = file ? { id, file, pending: null } : null;
    this.configWatch = token;
    if (!file) return;
    cx.spawn(async cx => {
      try {
        const dir = dirname(file);
        token.pending = watchFolder(dir);
        const physical = appWindow().platform === "windows" ? Promise.resolve(dir) : exec("pwd", ["-P"], { cwd: dir }).then(result => result.stdout.trim() || dir);
        const initial = reloadWorkspace(id, () => this.configWatch === token).catch(() => null)
          .then(() => { if (this.configWatch === token) cx.notify(); });
        while (this.configWatch === token) {
          const [paths, canonical] = await Promise.all([token.pending, physical, initial]);
          if (this.configWatch !== token || !paths.length) return;
          if (paths.some(path => path === dir || path === canonical || path === file || path === joinPath(canonical, basename(file)))) {
            await reloadWorkspace(id, () => this.configWatch === token).catch(() => null);
            if (this.configWatch !== token) return;
            this.refresh(cx, { describe: true });
          }
          token.pending = watchFolder(dir);
        }
      } catch (error) {
        if (this.configWatch === token) { this.watchError = String(error.message || error); cx.notify(); }
      } finally {
        token.pending?.cancel();
        if (this.configWatch === token) this.configWatch = null;
      }
    });
  }
  current(context, loc = this.location()) { return this.context === context && (this.role === "preview" ? context !== null : loc.key === context); }
  // A prefetched listing is used once, by the expand that follows it.
  takePrefetched(path) {
    const hit = this.prefetched.get(path);
    if (!hit) return null;
    this.prefetched.delete(path);
    return Date.now() - hit.at < PREFETCH_MS ? hit.list : null;
  }
  dropFolder(path) {
    this.entryCount -= this.entries.get(path)?.length || 0;
    const removed = this.entries.delete(path), limited = this.limits.delete(path);
    this.pending.delete(path); this.limited = this.limits.size > 0;
    this.prefetched.delete(path);
    return removed || limited;
  }
  // Read this folder and, when expanding, its first subfolders in one node call.
  // A refresh passes depth 1: only the folder itself is stale, and skipping the
  // prefetch keeps deletes and moves visible in one process instead of nine.
  async readTree(path, depth = TREE_DEPTH) {
    if (this.on || appWindow().platform !== "windows") return null;
    const tree = await directoryTree(path, depth), root = tree[""];
    if (!Array.isArray(root)) return null;
    const at = Date.now();
    for (const [rel, rows] of Object.entries(tree)) {
      if (!rel || !Array.isArray(rows)) continue;
      this.prefetched.set(joinPath(path, rel), { at, list: rows.map(([name, isDir]) => ({ name, dir: isDir })) });
    }
    if (this.prefetched.size > 300) {
      const now = Date.now();
      for (const [key, value] of this.prefetched) if (now - value.at > PREFETCH_MS) this.prefetched.delete(key);
    }
    return root.map(([name, isDir]) => ({ name, dir: isDir }));
  }
  // Read the next level now, so expanding into it needs no wait.
  prefetch(path, cx) {
    if (this.on || appWindow().platform !== "windows") return;
    const dirs = this.entries.get(path)?.filter(entry => entry.dir) ?? [];
    if (!dirs.length || dirs.some(entry => this.prefetched.has(joinPath(path, entry.name)))) return;
    const context = this.context;
    cx.spawn(async () => { if (this.context === context) await this.readTree(path).catch(() => null); });
  }
  async loadFolder(path, context, reusePrefetch = true, preloaded = null) {
    if (!this.current(context) || !this.folders.has(path)) return false;
    const entries = this.entries, pending = this.pending, request = {};
    pending.set(path, request);
    try {
      // 预取只服务下一次展开；watch 点名要刷新的目录必须重新读取，否则刚移入的文件
      // 会被 10 秒内的旧列表盖掉，且不会再有事件来纠正。
      let list;
      if (preloaded) {
        if (preloaded.error) throw new Error(preloaded.error);
        list = preloaded.entries;
      } else {
        list = reusePrefetch ? this.takePrefetched(path) : null;
        if (!list) {
          list = await this.readTree(path, reusePrefetch ? TREE_DEPTH : 1).catch(() => null);
          if (!this.current(context) || !this.folders.has(path)) return false;
        }
        if (!list) list = await directory(path, this.on);
      }
      if (entries !== this.entries || pending.get(path) !== request || !this.current(context) || !this.folders.has(path)) return false;
      return this.applyListing(path, list, context);
    } catch (error) {
      if (entries === this.entries && pending.get(path) === request && this.current(context)) throw error;
      return false;
    } finally { if (pending.get(path) === request) pending.delete(path); }
  }
  // Store a folder's listing (sorted, budgeted). Split out of loadFolder so a
  // prefetch hit can be applied synchronously from toggle, in one render.
  applyListing(path, list, context) {
    if (!this.current(context) || !this.folders.has(path)) return false;
    const used = this.entryCount - (this.entries.get(path)?.length || 0);
    const next = list.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || collator.compare(a.name, b.name));
    if (!same(this.entries.get(path), next)) { this.entries.set(path, next); this.entryCount = used + next.length; this.treeVersion++; }
    if (list.length > next.length) this.limits.add(path); else this.limits.delete(path);
    for (const child of [...this.folders]) if (child !== path && pathKey(dirname(child)) === pathKey(path) && !next.some(entry => entry.dir && joinPath(path, entry.name) === child)) {
      for (const folder of [...this.folders]) if (contains(child, folder)) { this.folders.delete(folder); this.dropFolder(folder); }
    }
    this.limited = this.limits.size > 0;
    return true;
  }
  refresh(cx, options = {}) {
    const loc = this.location(), context = loc.key;
    const changedContext = context !== this.context;
    if (context !== this.context) {
      // 记住离开的上下文展开过哪些目录；切回同一工作区时原样恢复。
      if (this.context !== undefined) {
        this.expandedByContext.delete(this.context);
        this.expandedByContext.set(this.context, new Set(this.folders));
        if (this.expandedByContext.size > 32) this.expandedByContext.delete(this.expandedByContext.keys().next().value);
      }
      this.context = context; this.spaceId = loc.space; this.root = loc.cwd; this.on = loc.on; this.workspace = loc.entry;
      // 恢复的只是展开结构；entries 仍清空，下面的刷新会重读所有已恢复的目录。
      const rootPaths = loc.entry ? loc.entry.folders.map(f => f.path) : loc.cwd ? [loc.cwd] : [];
      const remembered = this.expandedByContext.get(context);
      this.entries = new Map(); this.folders = new Set(remembered || rootPaths);
      this.pending = new Map(); this.marks = {}; this.rootInfo = null; this.stopWatches(); this.prefetched.clear(); this.show(null); this.error = null; this.loading = null; this.watchError = null;
      this.generation = {}; this.entryCount = 0; this.limits.clear(); this.gitCache.clear(); this.changedPaths = new Set(); this.changeTimer = false; this.gitTimer = null;
      this.lastChangeAt = shared(CHANGED)?.at || 0;
      this.refreshAgain = null; this.treeVersion++; this.selectedFile = null; this.agentTarget = null;
      this.closingKeys = new Set(); this.exitTimer = null; this.fresh = new Set(); this.revealPath = null;
      this.manualWidthSpace = null; this.lastRequestedWidth = null; this.resizePending = null; this.fitSignature = null; this.fitCause = "user";
      // 清理已关闭空间的工作区映射；放在上下文变化时，不再每帧跑。
      prune();
    }
    if (changedContext || this.search.active && (!options.paths || options.paths.size || options.search)) this.search.refresh(cx);
    this.watchConfig(loc.space, loc.entry?.file, cx);
    if (this.loading === context) {
      // 正在跑的全量刷新要读完所有已展开目录、再跑 git status；定向变更
      // （删除、移动）不能排在它后面，否则界面要等 1-2 秒。受影响目录先单独
      // 读一次，同时保留合并请求，让下一次完整刷新仍会覆盖这些目录。
      if (options.paths?.size) {
        const generation = this.generation, before = this.treeVersion, paths = [...options.paths];
        cx.spawn(async cx => {
          for (const raw of paths) {
            // 变更方给的路径（dirname 统一成 /）和 folders 里的写法（根路径可能是
            // 反斜杠）不一定相同，按归一后的键找回原写法，否则源目录会被跳过。
            const path = [...this.folders].find(folder => pathKey(folder) === pathKey(raw));
            if (!path || generation !== this.generation || !this.current(context)) continue;
            try { await this.loadFolder(path, context, false); }
            catch { if (generation === this.generation && this.dropFolder(path)) this.treeVersion++; }
          }
          if (generation !== this.generation || !this.current(context)) return;
          if (before !== this.treeVersion) { this.syncTree(cx); cx.notify(); }
        });
      }
      const queued = this.refreshAgain;
      this.refreshAgain = !queued || !queued.paths || !options.paths ? { ...options, paths: undefined } : { ...options, paths: new Set([...queued.paths, ...options.paths]) };
      return;
    }
    this.syncTree(cx, loc);
    if (!loc.cwd && !loc.entry) return;
    const generation = this.generation, before = this.treeVersion, oldError = this.error, oldLimited = this.limited;
    this.loading = context; this.refreshAgain = null;
    cx.spawn(async cx => {
      try {
        const roots = !this.rootInfo || options.describe || (options.recover && this.rootInfo.some(root => !root.exists))
          ? await describeRoots(loc.entry?.folders || [{ path: loc.cwd }], loc.on) : this.rootInfo;
        if (!this.current(context) || generation !== this.generation) return;
        if (!same(roots, this.rootInfo)) this.treeVersion++;
        this.rootInfo = roots;
        this.syncWatches(cx);
        // Paid for by each expand; a prefetched folder is taken by loadFolder.
        // Drop entries for folders removed on disk so their budget can be reused.
        // 变更方给的路径可能和 folders 里的写法不同（dirname 统一成 /，根路径可能是
        // 反斜杠），按归一后的键找回原写法，否则源目录会被跳过、行要等兜底刷新才消失。
        const canonical = new Map();
        for (const folder of this.folders) canonical.set(pathKey(folder), folder);
        const queue = [...(options.paths || this.folders)], listing = queue.length > 0;
        let readError = null;
        const targets = [];
        for (const raw of queue) {
          const path = canonical.get(pathKey(raw));
          if (path === undefined || !this.folders.has(path)) continue;
          const root = rootOf(path, roots);
          if (!root || root.exists === false) { this.dropFolder(path); continue; }
          targets.push(path);
        }
        // 定时兜底刷新没有定向路径：Windows 本地把全部已展开目录分批交给 node，
        // 一次进程读多个目录。node 不可用时仍走逐目录读取。
        let batched = null;
        if (!options.paths && targets.length > 1) {
          batched = new Map();
          for (let i = 0; i < targets.length && generation === this.generation; i += 64) {
            const part = await directoryMany(targets.slice(i, i + 64), this.on, PER_FOLDER, true).catch(() => null);
            if (!part) { batched = null; break; }
            for (const [path, value] of part) batched.set(path, value);
          }
        }
        const failed = (path, root, error) => {
          if (this.dropFolder(path)) this.treeVersion++;
          if (root && path === root.path) readError = error.message || String(error);
          else if (this.folders.delete(path)) this.treeVersion++;
        };
        if (batched) {
          for (const path of targets) {
            if (generation !== this.generation) break;
            // 预取只服务下一次展开（toggle）；刷新一律重新读取，否则删除/移动后
            // 会拿 10 秒内的旧列表，行要等预取过期才消失。
            try { await this.loadFolder(path, context, false, batched.get(path)); }
            catch (error) { if (generation !== this.generation) break; failed(path, rootOf(path, roots), error); }
          }
        } else await Promise.all(Array.from({ length: Math.min(4, targets.length) }, async () => {
          while (targets.length && generation === this.generation) {
            const path = targets.shift(), root = rootOf(path, roots);
            // 预取只服务下一次展开（toggle）；刷新一律重新读取，否则删除/移动后
            // 会拿 10 秒内的旧列表，行要等预取过期才消失。
            try { await this.loadFolder(path, context, false); }
            catch (error) {
              if (generation !== this.generation) return;
              failed(path, root, error);
            }
          }
        }));
        // 行数据先到就先画；git 状态标记和预取放后台。git status 可能慢，
        // 不能让它拖住 loading 和排队中的定向刷新。
        if (generation !== this.generation) return;
        if (listing) this.error = readError;
        if (before !== this.treeVersion) { this.syncTree(cx); cx.notify(); }
        // 真正的变更（定向刷新、watch、git 标记重算）立即重跑 status；只有定时
        // 兜底轮次受 TTL 约束，否则 10 秒轮询等于每轮都跑一次 git status。
        this.refreshGit(cx, generation, context, roots, loc, Boolean(options.paths?.size || options.git || options.describe || options.recover));
      } catch (error) { if (this.current(context) && generation === this.generation) this.error = error.message || String(error); }
      finally {
        if (generation === this.generation && this.loading === context) {
          this.loading = null;
          if (oldError !== this.error || oldLimited !== this.limited) this.treeVersion++;
          if (before !== this.treeVersion) { this.syncTree(cx); cx.notify(); }
          const again = this.refreshAgain; this.refreshAgain = null;
          if (again && this.current(context)) this.refresh(cx, again);
        }
      }
    });
  }
  // git 标记只是装饰。单独在后台算，刷新队列不再等 git status 完成。
  refreshGit(cx, generation, context, roots, loc, force = false) {
    cx.spawn(async cx => {
      try {
        const marks = {};
        const tops = [...new Set(roots.map(f => f.top).filter(Boolean))];
        for (const cwd of tops) {
          let cached = this.gitCache.get(cwd);
          const remaining = cached ? (force ? 2000 : 30000) - (Date.now() - cached.at) : 0;
          if (remaining <= 0) {
            const status = await exec("git", [...READ, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal"], { cwd, on: loc.on }).catch(() => null);
            if (generation !== this.generation || !this.current(context)) return;
            cached = { at: Date.now(), text: status?.code === 0 ? status.stdout : cached?.text || "" };
            this.gitCache.set(cwd, cached);
          } else if (!this.gitTimer) {
            const token = this.gitTimer = {};
            cx.timer.after(remaining, cx => { if (this.gitTimer !== token) return; this.gitTimer = null; if (generation === this.generation) this.refresh(cx, { paths: new Set(), git: true }); });
          }
          for (const item of cached.text.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = item.slice(0, 2), absolute = joinPath(cwd, item.slice(3));
            const mark = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
            for (const root of roots) {
              const base = root.physical || root.path;
              if (contains(base, absolute)) marks[root.path + absolute.slice(base.length)] = mark;
            }
          }
        }
        if (!this.current(context) || generation !== this.generation) return;
        if (!same(this.marks, marks)) { this.marks = marks; this.treeVersion++; this.syncTree(cx); cx.notify(); }
        for (const root of roots) if (root.exists) this.prefetch(root.path, cx);
        if (this.file) this.show(this.file, cx);
      } catch {}
    });
  }
  toggle(path, cx) {
    if (this.folders.has(path)) {
      const rows = this.rowModel || [], index = rows.findIndex(row => row.path === path);
      if (index >= 0) for (let i = index + 1; i < rows.length && rows[i].depth > rows[index].depth; i++) this.closingKeys.add(rows[i].key);
      if (this.closingKeys.size) {
        const token = this.exitTimer = {}, generation = this.generation;
        cx.timer.after(FOLDER_MOTION.duration, cx => {
          if (this.exitTimer !== token || this.generation !== generation) return;
          this.exitTimer = null; this.closingKeys.clear(); this.treeVersion++; this.syncTree(cx); cx.notify();
        });
      }
      for (const folder of [...this.folders]) if (contains(path, folder)) { this.folders.delete(folder); this.dropFolder(folder); }
    } else {
      this.revealPath = path;
      this.folders.add(path);
      // 预取命中时直接应用列表：展开只画一次，不先画“正在加载…”再替换。
      const prefetched = this.takePrefetched(path);
      if (prefetched) {
        this.applyListing(path, prefetched, this.context);
        this.prefetch(path, cx);
      } else if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context, pending = this.pending;
        cx.spawn(async cx => {
          let completed = false;
          try { completed = await this.loadFolder(path, context); }
          catch (error) { if (this.current(context)) { completed = true; this.error = error.message || String(error); } }
          finally { if (completed && pending === this.pending) { this.revealPath = path; this.treeVersion++; this.syncTree(cx); this.revealPath = null; this.prefetch(path, cx); cx.notify(); } }
        });
      }
    }
    this.syncWatches(cx);
    this.treeVersion++; this.syncTree(cx); this.revealPath = null; cx.notify();
  }
  openFile(path, root, cx, options = {}) {
    this.selectedFile = path; this.treeVersion++; this.syncTree(cx);
    const request = this.openRequest = {};
    const stack = props()?.previewStack, context = this.context, space = this.spaceId, on = this.on;
    const destination = options.temporary && stack ? "internal" : openLocation(shared(OPEN_LOCATION)), pane = focused()?.pane;
    const agent = this.agentTarget = this.target(path, "file", root);
    // A click must open what it named. Only a newer click, or the panel going away,
    // cancels it: opening the first file moves focus to the new tab, and a location
    // key that shifts with focus would otherwise drop every click after the first.
    const superseded = () => this.closed || this.openRequest !== request || !this.current(context);
    cx.spawn(async cx => {
      const existing = await findOpenFile(path, on, space).catch(() => null);
      if (superseded()) return;
      if (existing) { focusOpenFile(existing); return; }
      try {
        const again = await findOpenFile(path, on, space);
        if (superseded()) return;
        if (again) { focusOpenFile(again); return; }
        if (destination === "pane" && !pane) {
          notify({ title: "请先在中间区域选择一个分屏", level: "info" });
          return;
        }
        const editor = (destination !== "internal" || stack) && await installed("preview-plus").catch(() => false);
        if (superseded()) return;
        if (destination !== "internal") {
          const mod = editor ? "preview-plus" : "files-plus";
          const previewProps = { file: path, root, on, space, agent, ...(editor ? {} : { role: "preview" }) };
          if (destination === "tab") run("tab.new", { space, name: basename(path), mod, props: previewProps });
          else run("pane.split", { pane, direction: "right", mod, props: previewProps });
        } else if (editor) {
          const pinned = shared("preview-plus.pinned")?.[space];
          if (pinned && (pinned.file !== path || pinned.on !== on)) {
            notify({ title: "预览已固定。请先保存或放弃修改，再取消固定以浏览其他文件。", level: "info" });
          } else setShared("preview-plus.target", { ...(shared("preview-plus.target") || {}), [space]: { file: path, root, on, agent, selection: `${Date.now()}-${Math.random()}` } });
          run("layout.select", { stack, child: "preview-plus" });
          run("preview-plus.focus");
        } else this.show(path, cx);
      } catch {
        if (!superseded()) notify({ title: "无法打开文件，请重试。", level: "error" });
      }
      cx.notify();
    });
  }
  show(path, cx) {
    const same = path && this.file === path;
    const previousError = this.fileError;
    let changed = !same;
    if (!same) { this.code?.release(); this.code = null; this.previewText = null; }
    this.file = path; this.fileError = null; this.openRequest = null;
    const request = this.previewRequest = {};
    if (cx && this.role !== "preview") this.syncWatches(cx);
    if (!same && cx) cx.notify();
    if (!path || !cx) return;
    const context = this.context, on = this.on;
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(path, { on });
        if (this.previewRequest !== request || !this.current(context)) return;
        if (text === null || text.includes("\0")) {
          changed = Boolean(this.code);
          this.code?.release(); this.code = null;
          this.fileError = text === null ? "此文件已不可用" : "二进制文件，无文本预览"; changed ||= this.fileError !== previousError; return;
        }
        const value = text.length > 400000 ? text.slice(0, 400000) + "\n…（文件已截断）" : text;
        if (this.code && this.previewText === value && this.previewStyle === JSON.stringify(sourceStyle())) return;
        this.previewText = value; changed = true; this.updatePreview();
      } catch { if (this.previewRequest === request && this.current(context)) { changed = Boolean(this.code); this.code?.release(); this.code = null; this.fileError = "无法预览此文件（二进制、过大或无法读取）"; changed ||= this.fileError !== previousError; } }
      finally { if (changed && this.previewRequest === request && this.current(context)) cx.notify(); }
    });
  }
  updatePreview() {
    const style = sourceStyle(), ext = this.file.split(".").pop().toLowerCase();
    this.code?.release();
    this.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: true, value: this.previewText, ...style });
    this.previewStyle = JSON.stringify(style);
  }
  initPreview(cx) {
    const p = props();
    this.context = JSON.stringify([p.file, p.on]);
    this.on = p.on ?? null;
    this.show(p.file, cx);
    if (this.on) { cx.timer.every(10000, cx => this.show(p.file, cx)); return; }
    const context = this.context;
    cx.spawn(async cx => {
      try {
        for (;;) {
          const paths = await watchFolder(dirname(p.file));
          if (this.context !== context) return;
          // The event names one path; re-reading the small preview is cheaper
          // than matching Windows' physical paths.
          if (paths.length) this.show(p.file, cx);
        }
      } catch {
        // A folder that cannot be watched keeps the old poll.
        if (this.context === context) cx.timer.every(10000, cx => this.show(p.file, cx));
      }
    });
  }
  renderPreview(cx) {
    const { colors: t, font } = appearance();
    if (this.code && this.previewStyle !== JSON.stringify(sourceStyle())) {
      cx.timer.after(0, cx => { this.updatePreview(); cx.notify(); });
    }
    return v_flex().id("file-viewer").size_full().min_w(0).min_h(0).bg(t.background).text_color(t.foreground).font_family(font).text_size(13)
      .child(div().h(42).px(14).flex().items_center().flex_none().border_b(0.5).border_color(t.border)
        .child(div().truncate().tooltip(this.file).font_semibold().child(basename(this.file))))
      .child(this.code ? Editor.new(this.code).flex_1().min_h(0) : div().p(12).text_color(t.muted).child(this.fileError || "正在加载文件…"));
  }
  target(path, kind, root) { return captureTarget(this.spaceId, path, kind, root, this.on, this.rootInfo?.find(folder => folder.path === root)?.physical || root); }
  menu(path, kind, root, event, cx) {
    cx.stop_propagation();
    const target = this.target(path, kind, root);
    const context = captureWorkspaceContext(target);
    if (context) target.workspaceContext = context;
    const geometry = menuLayout(menuItems(target), "", metrics(), viewport(), event.position, zoom());
    openOverlay({ mod: "files-plus", kind: "popup", ...geometry, props: { role: "menu", target, geometry, pointer: event.position } });
  }
  // 从系统拖入文件：落点决定目标目录。文件行落到父文件夹，空白处落到活动根目录。
  dropFiles(row, paths) {
    if (!Array.isArray(paths) || !paths.length || row?.missing) return;
    const dir = row ? (row.kind === "file" ? dirname(row.path) : row.path) : (this.activeRoot || this.rootInfo?.[0]?.path || this.root);
    if (!dir) return;
    const context = this.context;
    this.async.spawn(async cx => {
      try {
        const { copied, failed } = await copyDropped(paths, dir, this.on);
        if (this.context !== context) return;
        if (copied.length) {
          if (!this.folders.has(dir)) this.toggle(dir, cx);
          changed([dir]);
          notify({ title: `已复制 ${copied.length} 项到 ${basename(dir)}`, level: "success" });
        }
        if (failed.length) notify({ title: `${failed.length} 项未复制`, body: failed.slice(0, 3).map(item => `${basename(item.from)}：${item.error}`).join("\n"), level: "warning" });
      } catch (error) { notify({ title: "复制失败", body: error.message || String(error), level: "error" }); }
    });
  }
  syncTree(cx, loc = this.location()) {
    const roots = this.rootInfo || this.workspace?.folders || [];
    this.activeRoot = rootOf(loc.cwd, roots)?.path;
    const look = appearance(), lookKey = JSON.stringify(look), lookChanged = this.lookKey !== lookKey;
    const signature = JSON.stringify([this.treeVersion, this.activeRoot, look]);
    if (signature === this.treeSignature) return;
    this.treeSignature = signature;
    this.look = look;
    this.lookKey = lookKey;
    let rows = visibleRows(this);
    if (this.revealPath) {
      const previous = new Set((this.rowModel || []).map(row => row.key));
      this.fresh = new Set(rows.filter(row => (row.path && contains(this.revealPath, row.path) || row.key === `empty-${this.revealPath}`) && !previous.has(row.key)).map(row => row.key));
      // 直接标在已建好的行上，省掉第二次 visibleRows。
      for (const row of rows) if (this.fresh.has(row.key)) row.fresh = true;
    }
    rows = retainClosingRows(this.rowModel || [], rows, this.closingKeys);
    const previousRows = new Map((this.rowModel || []).map(row => [row.key, row]));
    for (const row of rows) {
      const old = previousRows.get(row.key);
      if (old && sameRow(old, row)) row.rev = old.rev;
      else row.rev = ++this.rowRev;
    }
    this.rowModel = rows;
    // 分块按首行 key 粘滞：展开/收起只改受影响的那一块，下方 chunk 保持
    // 同一实体和内容，不再因为行号整体位移而重建整棵树。
    const previous = this.chunks, starts = new Map(previous.map(chunk => [chunk.startKey, chunk]));
    const chunks = [], used = new Set();
    let part = [], startKey = rows[0]?.key;
    const flush = () => {
      if (!part.length) return;
      const key = `${lookKey}\0${part.map(row => row.rev).join(",")}`, data = { rows: part, panel: this, look };
      const chunk = starts.get(startKey);
      if (chunk) {
        if (chunk.key !== key) { chunk.entity.set_props(data); chunk.key = key; }
        used.add(chunk); chunks.push(chunk);
      } else chunks.push({ startKey, entity: cx.new(RowChunk, data), key });
      part = [];
    };
    for (const row of rows) {
      if (part.length && (part.length >= CHUNK_SIZE || (row.key !== startKey && starts.has(row.key)))) { flush(); startKey = row.key; }
      part.push(row);
    }
    flush();
    for (const chunk of previous) if (!used.has(chunk)) chunk.entity.release();
    this.chunks = chunks;
    this.fresh.clear();
    if (lookChanged || chunks.length !== previous.length || chunks.some((chunk, i) => chunk !== previous[i])) this.treeView.set_props({ chunks: chunks.map(chunk => chunk.entity), panel: this, look });
    this.scheduleFit(cx, this.fitCause || "background"); this.fitCause = "background";
  }
  panelTitle(loc = this.location()) { const cwd = loc.cwd || this.root; return cwd ? basename(cwd) : "文件"; }
  scheduleFit(cx, cause = "background", loc = this.location()) {
    const fit = props()?.fit;
    if (!fit?.node || this.file) return;
    const signature = JSON.stringify([this.treeVersion, this.panelTitle(loc), metrics(), viewport(), zoom(), fit]);
    if (signature === this.fitSignature && cause !== "user") return;
    this.fitSignature = signature;
    const token = { context: this.context, cause: cause === "user" || this.fitTimer?.cause === "user" ? "user" : "background" };
    this.fitTimer = token;
    cx.timer.after(250, cx => {
      if (this.fitTimer !== token || token.context !== this.context || this.file || !this.visible || this.manualWidthSpace === this.spaceId) return;
      this.fitTimer = null;
      const tree = layout();
      if (!findNode(tree, fit.node)) return;
      const desired = fittedWidth(panelWidth(this.rowModel || [], this.panelTitle(loc), metrics(), loc.browsing ? 4 : 3), fit, tree, viewport(), zoom());
      if (!shouldFit(desired, this.panelSize.width / zoom(), token.cause)) return;
      this.lastRequestedWidth = desired; this.resizePending = token;
      run("layout.resize", { id: fit.node, px: desired });
      cx.spawn(async cx => { await cx.sleep(0); cx.notify(); });
      cx.timer.after(500, () => { if (this.resizePending === token) this.resizePending = null; });
    });
  }
  panelResized(size, cx) {
    const previous = this.panelSize, view = JSON.stringify([viewport(), zoom()]);
    this.panelSize = size; this.visible = size.width > 0 && size.height > 0;
    if (!this.visible) return;
    const width = size.width / zoom();
    if (this.resizePending && Math.abs(width - this.lastRequestedWidth) <= 4) this.resizePending = null;
    else if (previous?.width > 0 && Math.abs(size.width - previous.width) / zoom() > 4 && this.sizeViewport === view && this.lastRequestedWidth !== null && this.lastRequestedWidth !== undefined && !this.resizePending && Math.abs(width - this.lastRequestedWidth) > 4) this.manualWidthSpace = this.spaceId;
    this.sizeViewport = view;
    this.scheduleFit(cx, previous ? "background" : "user");
  }
  scheduleSync(cx) {
    if (this.syncPending) return;
    this.syncPending = true;
    cx.timer.after(0, cx => {
      this.syncPending = false;
      const loc = this.location(), changes = shared(CHANGED), revision = changes?.rev || 0;
      if (loc.key !== this.context) { this.revision = revision; this.refresh(cx); }
      else if (this.revision !== revision) {
        this.revision = revision;
        // 变更方给出受影响目录时只重读这些目录；没有就退回全量。
        const fresh = (changes?.at || 0) > this.lastChangeAt;
        if (fresh) this.lastChangeAt = changes.at;
        const paths = fresh && Array.isArray(changes.paths) && changes.paths.length ? new Set(changes.paths) : null;
        this.refresh(cx, paths ? { paths } : {});
      } else this.syncTree(cx, loc);
      if (this.code && this.previewStyle !== JSON.stringify(sourceStyle())) { this.updatePreview(); cx.notify(); }
    });
  }
  renderPanel(cx) {
    const loc = this.location();
    this.scheduleFit(cx, "background", loc);
    const activeRoot = rootOf(loc.cwd, this.rootInfo || this.workspace?.folders || [])?.path;
    const look = appearance(), { colors: t, font } = look;
    if (loc.key !== this.context || this.revision !== (shared(CHANGED)?.rev || 0) || activeRoot !== this.activeRoot || this.treeSignature !== JSON.stringify([this.treeVersion, activeRoot, look]) || this.code && this.previewStyle !== JSON.stringify(sourceStyle())) this.scheduleSync(cx);
    const entry = workspaceOf(this.spaceId), roots = this.rootInfo || entry?.folders || [];
    const fileRoot = this.file ? rootOf(this.file, roots) : null;
    const add = Boolean(this.root || entry?.folders.length) && this.on === null && appWindow().platform !== "windows";
    const title = this.file ? fileRoot ? `${label(fileRoot)}/${relativePath(fileRoot.path, this.file)}` : relativePath(this.root, this.file) : entry?.name || (this.root ? label({ path: this.root }) : "");
    return v_flex().id("files-plus").size_full().min_w(0).min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).font_family(font).text_size(13)
      .on_key_down((event, cx) => this.treeKey(event, cx))
      .on_size_change((size, cx) => this.panelResized(size, cx))
      .on_mouse_down("left", event => { if (event.bounds) this.panelBounds = event.bounds; })
      .on_mouse_up("left", () => { this.dragCandidate = null; })
      .on_click((_event, cx) => {
        const row = this.clickedRow; this.clickedRow = null;
        if (row) { if (row.kind === "file") this.openFile(row.path, row.root, cx); else this.toggle(row.path, cx); }
      })
      .on_mouse_move((event, cx) => dragMove(this, event, cx))
      .child(calibrationProbe(cx => { this.scheduleFit(cx); cx.notify(); }))
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().bg(t.background).border_b_1().border_color(t.border)
        .when(Boolean(this.file), el => el.child(h_flex().id("files-back").size(24).items_center().justify_center().rounded(6).cursor_default().role("button").accessibility_label("返回文件列表").tooltip("返回文件列表").text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).active(s => s.bg(t.selected).text_color(t.foreground))
          .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
          .on_click((_event, cx) => { cx.stop_propagation(); this.show(null, cx); this.command("return", cx); cx.notify(); }).child(svg("mods/files-plus/arrow-left.svg").size(14))))
        .child(div().id("files-title").flex_1().min_w(0).truncate().font_semibold().tooltip(loc.cwd || this.root || "").child(this.panelTitle()))
        .child(h_flex().id("change-folder").size(24).flex_none().items_center().justify_center().rounded(6).cursor_default().role("button")
          .accessibility_label("更改文件夹").tooltip("更改文件夹…（仅浏览）").text_color(loc.space && loc.on === null && !this.folderPicker ? t.muted : t.dim)
          .disabled(!loc.space || loc.on !== null || Boolean(this.folderPicker))
          .when(Boolean(loc.space) && loc.on === null && !this.folderPicker, el => el.hover(s => s.bg(t.hover).text_color(t.foreground)).active(s => s.bg(t.selected).text_color(t.foreground)))
          .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
          .on_click((_event, cx) => { cx.stop_propagation(); this.changeFolder(cx); }).child(svg("mods/files-plus/folder.svg").size(14)))
        .when(Boolean(loc.browsing), el => el.child(h_flex().id("use-terminal-folder").size(24).flex_none().items_center().justify_center().rounded(6).cursor_default().role("button")
          .accessibility_label(entry ? "使用工作区文件夹" : "使用终端文件夹").tooltip(entry ? "使用工作区文件夹" : "使用终端文件夹").text_color(t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground)).active(s => s.bg(t.selected).text_color(t.foreground))
          .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
          .on_click((_event, cx) => { cx.stop_propagation(); this.useDefaultFolder(cx); }).child(svg("mods/files-plus/arrow-left.svg").size(14))))
        .child(h_flex().id("add-folder").size(24).items_center().justify_center().rounded(6).cursor_default().text_color(add ? t.muted : t.dim).role("button").accessibility_label("添加文件夹").tooltip("添加文件夹…").disabled(!add)
          .when(add, el => el.hover(s => s.bg(t.hover).text_color(t.foreground)).active(s => s.bg(t.selected).text_color(t.foreground)).on_mouse_down("left", (_event, cx) => cx.stop_propagation())).on_click((_event, cx) => {
            if (!add) return;
            const root = entry?.folders[0]?.path || loc.terminalCwd || this.root;
            const target = this.target(root, "root", root);
            openOverlay({ mod: "files-plus", kind: "dialog", modal: true, ...dialogLayout("add-root", target), props: { role: "dialog", action: "add-root", target } });
            cx.stop_propagation();
          }).child(svg("mods/files-plus/plus.svg").size(14)))
        .when(Boolean(this.file), el => el.child(div().max_w(140).truncate().text_size(12).text_color(t.dim).tooltip(this.file).child(title)))
        .child(h_flex().id("files-settings").size(24).flex_none().items_center().justify_center().rounded(6).cursor_default().role("button").accessibility_label("文件面板设置").tooltip("文件面板设置").text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
          .on_click((_event, cx) => {
            cx.stop_propagation();
            openOverlay({ mod: "files-plus", kind: "dialog", modal: true, width: 360, height: 264, props: { role: "settings" } });
          }).child(svg("mods/files-plus/settings.svg").size(14))))
      .when(Boolean(entry?.error), el => el.child(div().px(14).py(8).text_size(12).text_color(t.ansi1).child(entry.error)))
      .when(Boolean(this.watchError), el => el.child(div().px(14).py(8).text_size(12).text_color(t.muted).child(`Live refresh unavailable: ${this.watchError}. Periodic refresh remains active.`)))
      .when(!this.file, el => el.child(this.search.renderInput(t)).child(this.search.active ? this.search.renderResults(t) : this.treeView))
      .when(Boolean(this.file), el => el.child(v_flex().id("files-preview").flex_1().min_h(0)
        .child(this.code ? Editor.new(this.code).flex_1().min_h(0) : div().p(12).text_color(t.muted)
          .when(!this.fileError, el => el.loop("opacity", { from: 0.5, to: 1, period: 1200, easing: "ease-out" })).child(this.fileError || "正在加载文件…"))));
  }
  close() {
    this.folderPicker = null; this.context = null; this.generation = {}; this.pending = new Map(); this.previewRequest = null; this.openRequest = null; this.fitTimer = null; this.exitTimer = null;
    if (this.watches) this.stopWatches();
    this.configWatch?.pending?.cancel(); this.configWatch = null; this.code?.release(); this.treeView?.release(); for (const chunk of this.chunks || []) chunk.entity.release();
    this.search?.close();
  }
}
