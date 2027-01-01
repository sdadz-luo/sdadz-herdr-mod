import { View, div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { theme, appHome } from "herdr";
import { exists, readFile, writeFile, unlink } from "fs/promises";

const root = appHome() + "/data/smart-title/";
const pause = root + "paused";

export default class SmartTitle extends View {
  init(_props, cx) { this.load(cx); }

  load(cx, toggle = false) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async cx => {
      try {
        if (toggle) {
          if (this.paused) await unlink(pause);
          else await writeFile(pause, "1");
        }
        this.paused = await exists(pause);
        this.message = await exists(root + "status.txt")
          ? await readFile(root + "status.txt", "utf8") : "等待首次会话结束";
      } catch {
        this.message = "读取或设置状态失败";
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  render() {
    const t = theme();
    return v_flex().id("smart-title").p(16).gap(12).text_size(13).text_color(t.foreground)
      .child("智能标题 · DeepSeek Flash")
      .child(this.message ?? "正在读取状态…")
      .child("每轮结束时，用最近对话生成中文标签。")
      .child(div().id("pause").p(8).rounded(6).bg(t.solid).text_color(t.solid_foreground)
        .cursor_pointer().on_click((_e, cx) => this.load(cx, true))
        .child(this.paused ? "恢复自动命名" : "暂停自动命名"));
  }
}
