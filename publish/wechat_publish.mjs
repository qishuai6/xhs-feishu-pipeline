// wechat_publish.mjs — 微信公众号「文章」发布驱动（ego lite，由 wechat_publish.py 注入 CONFIG）
//
// 2026-12-08 用户定稿：公众号走文章模式（不再用贴图）。流程全部为 2026-11-06/08 实测路径：
//   首页「新的创作 → 文章」开新 tab → 工具栏「图片」→ 本地上传静态 input 一次插入全部卡片图
//   → 正文末尾追加密集文字（图文混排）→ 标题(ProseMirror focus)/作者/摘要(≤120)
//   → 封面（发表面板 → 从正文选择 → 第 1 张 → 下一步 → 确认）→ 保存为草稿。绝不点「发表」。
//
// 注意：page.evaluate 必须传函数（传字符串静默返回 {}）；被遮挡的元素用 focus 而不是 click。

const ev = (name, data) => console.log(JSON.stringify({ ev: name, ...data }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 通用弹框清扫（运营/公告弹框自动关；发表/保存类绝不碰） ----------

const findDialogClose = () => {
  const KEEP = /^(发表|预览|保存为草稿|确定|取消)$/;
  const clues = [/modal/i, /dialog/i, /popup/i, /drawer/i, /guide/i, /overlay/i, /mask/i];
  const isDialogish = (el) => {
    for (let n = el; n !== document.body; n = n.parentElement || document.body) {
      const cls = String(n.className || "");
      if (typeof cls === "string" && clues.some((r) => r.test(cls))) return true;
    }
    return false;
  };
  const SAFE = ["×", "✕", "x", "X", "关闭", "我知道了", "知道了", "暂不", "稍后", "跳过", "不再提示", "不再显示"];
  const cands = [];
  document.querySelectorAll("button, a, div, span, i").forEach((el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || r.width > 260 || r.height > 120) return;
    const t = (el.innerText || el.getAttribute("aria-label") || "").trim();
    if (!t || t.length > 8 || !SAFE.includes(t)) return;
    if (!isDialogish(el) || r.y < 60) return;
    cands.push({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text: t });
  });
  let keep = false;
  document.querySelectorAll("button, a").forEach((el) => {
    const t = (el.innerText || "").trim();
    if (KEEP.test(t) && el.getBoundingClientRect().width > 0 && isDialogish(el)) keep = true;
  });
  return { keep, close: cands[0] || null, count: cands.length };
};

async function dismissDialogs(page, tag = "") {
  let closed = 0;
  for (let round = 0; round < 3; round++) {
    const st = await page.evaluate(findDialogClose).catch(() => null);
    if (!st || st.keep || !st.close) break;
    try {
      await page.mouse.click(st.close.x, st.close.y);
      closed += 1;
      ev("dialog-dismissed", { tag, text: st.close.text, round });
      await sleep(800);
    } catch { break; }
  }
  if (closed > 0) await stepShot(page, "dialog-cleared-" + (tag || "x"));
  return closed;
}

// ---------- 小工具 ----------

const markExact = (text) => {
  document.querySelectorAll("[data-wx-pick]").forEach((e) => e.removeAttribute("data-wx-pick"));
  let best = null;
  for (const el of document.querySelectorAll("button,a,div,span,li,label")) {
    if ((el.innerText || "").trim() !== text) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    if (!best || r.width * r.height < best.a) best = { el, a: r.width * r.height };
  }
  if (best) { best.el.setAttribute("data-wx-pick", "1"); return true; }
  return false;
};

const markText = (text) => markExact(text);

async function stepShot(page, name) {
  const path = `${CONFIG.logs_dir}/wx-step-${name}-${CONFIG.stamp}.png`;
  try { await page.screenshot({ path }); ev("shot", { name, path }); return path; }
  catch (e) { ev("shot-failed", { name, error: String(e).slice(0, 120) }); return null; }
}

async function clickMarked(page, text, purpose) {
  const ok = await page.evaluate(markExact, text).catch(() => false);
  if (!ok) throw new Error(`找不到「${text}」`);
  try {
    await page.click('[data-wx-pick="1"]', { timeout: 2500 });
  } catch (e) {
    // 被引导气泡/遮罩拦截时，对标记元素直接派生 JS 点击
    await page.evaluate(() => {
      const el = document.querySelector('[data-wx-pick="1"]');
      if (el) el.click();
    }).catch(() => {});
    ev("click-js-fallback", { purpose: purpose || text });
  }
  clicks.push({ purpose: purpose || text, text });
  ev("click", { purpose: purpose || text });
}

async function waitText(page, text, timeout = 15000) {
  for (let t = 0; t < timeout / 500; t++) {
    const has = await page.evaluate((s) => (document.body.innerText || "").includes(s), text).catch(() => false);
    if (has) return true;
    await sleep(500);
  }
  return false;
}

async function insertTextParas(page, text) {
  // ProseMirror/UEditor 通用：整段 insertText 会吞 \n，必须段落间 Enter、段内 Shift+Enter
  const paras = text.replace(/\r\n/g, "\n").split(/\n\s*\n/).filter((x) => x.trim());
  for (let pi = 0; pi < paras.length; pi++) {
    const lines = paras[pi].split("\n");
    for (let li = 0; li < lines.length; li++) {
      if (lines[li]) await page.keyboard.insertText(lines[li]);
      if (li < lines.length - 1) { await page.keyboard.press("Shift+Enter"); await sleep(80); }
    }
    if (pi < paras.length - 1) { await page.keyboard.press("Enter"); await sleep(120); }
  }
}

// ---------- 主流程 ----------

const clicks = [];

async function main() {
  const task = await taskSpace(CONFIG.space_name);
  let page = task.page("p1");
  ev("space", { spaceId: task.spaceId, mode: CONFIG.mode });
  const result = { mode: CONFIG.mode, ok: false, clicks };

  try {
    // 0. 定位权限屏蔽
    try {
      await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
        source: `if (navigator.geolocation) {
          const d = (cb) => cb && cb({ code: 1, PERMISSION_DENIED: 1, message: "denied" });
          navigator.geolocation.getCurrentPosition = function (s, e) { d(e); };
          navigator.geolocation.watchPosition = function (s, e) { d(e); return 0; };
        }`,
      });
    } catch {}

    // 1. 公众号首页 + 登录检查
    await page.goto("https://mp.weixin.qq.com", { timeout: 40000 });
    try { await page.waitForLoadState("load", { timeout: 15000 }); } catch {}
    await sleep(2000);
    const wall = await page.evaluate(() =>
      /微信扫一扫，选择公众平台账号登录/.test(document.body.innerText || "")).catch(() => false);
    if (wall) {
      result.error_step = "login";
      result.error = "ego lite 里没有公众号登录态。请先跑：python3 publish/wechat_login.py --qr";
      await stepShot(page, "login-required");
      console.log("EGO_RESULT " + JSON.stringify(result));
      return;
    }

    // 2. 新建「文章」
    await dismissDialogs(page, "home");
    await clickMarked(page, "文章", "新建文章");
    await sleep(3500);
    const tabs = await task.tabs();
    const t = tabs.find((x) => x.active && x.label !== "p1");
    if (!t) throw new Error("文章编辑器没有打开");
    page = task.page(t.label);
    ev("editor-open", { tab: t.label });
    await dismissDialogs(page, "editor-open");
    await waitText(page, "请在这里输入标题", 15000);
    await stepShot(page, "01-editor");

    // 3. 插入卡片图：工具栏「图片」→ 下拉静态 input 一次全部上传（落进正文）
    await clickMarked(page, "图片", "工具栏-图片");
    await sleep(1200);
    await page.setInputFiles('input[name="file"]', CONFIG.images);
    ev("upload-set", { count: CONFIG.images.length });
    let n = 0;
    for (let i = 0; i < 60; i++) {
      await sleep(2000);
      n = await page.evaluate(() => {
        const ed = Array.from(document.querySelectorAll('[contenteditable="true"]'))
          .find((e) => e.getBoundingClientRect().height > 300);
        const scope = ed || document;
        return Array.from(scope.querySelectorAll("img"))
          .filter((i) => (i.src || "").includes("mmbiz") && i.getBoundingClientRect().height > 40).length;
      }).catch(() => 0);
      if (n >= CONFIG.images.length) break;
    }
    ev("upload-done", { imgs: n });
    if (n < CONFIG.images.length) throw new Error(`插图不完整：目标 ${CONFIG.images.length}，实际 ${n}`);
    await stepShot(page, "02-images");

    // 4. 正文文字：光标移到正文末尾，回车后追加密集文字（图文混排：卡片图在上，全文在下）
    await page.evaluate(() => {
      const ed = Array.from(document.querySelectorAll('[contenteditable="true"]'))
        .find((e) => e.getBoundingClientRect().height > 300);
      if (ed) ed.focus();
    }).catch(() => {});
    await sleep(400);
    await page.keyboard.press("Control+End").catch(() => {});
    await page.keyboard.press("Meta+ArrowDown").catch(() => {});
    await sleep(400);
    await page.keyboard.press("Enter");
    await insertTextParas(page, CONFIG.body);
    await sleep(600);
    ev("body-text", { chars: (CONFIG.body || "").length });
    await stepShot(page, "03-body-text");

    // 5. 标题 / 作者 / 摘要
    await page.focus('div.ProseMirror[data-placeholder*="标题"]');
    await page.keyboard.insertText(CONFIG.title);
    await sleep(400);
    for (const [sel, val] of [['input[name="author"]', CONFIG.author],
                              ['textarea[name="digest"]', CONFIG.digest]]) {
      if (!val) continue;
      await page.evaluate((s2) => {
        const el = document.querySelector(s2);
        if (el) el.scrollIntoView({ block: "center" });
      }, sel).catch(() => {});
      await sleep(300);
      try { await page.fill(sel, val); }
      catch { await page.focus(sel); await page.keyboard.insertText(val); }
      await sleep(300);
    }
    const filled = await page.evaluate(() => ({
      title: (document.querySelector('div.ProseMirror[data-placeholder*="标题"]') || { innerText: "" }).innerText.trim(),
      author: (document.querySelector('input[name="author"]') || {}).value || "",
      digestLen: ((document.querySelector('textarea[name="digest"]') || {}).value || "").length,
    }));
    ev("filled", filled);
    if (!filled.title) throw new Error("标题写入失败");
    await stepShot(page, "04-filled");

    // 6. 封面：发表面板 → 从正文选择 → 第 1 张（card 封面页）→ 下一步 → 确认（不点最终发表）
    await clickMarked(page, "发表", "打开发表面板");
    await sleep(2000);
    await clickMarked(page, "拖拽或选择封面", "封面入口");
    await sleep(1500);
    await clickMarked(page, "从正文选择", "封面-从正文选择");
    await sleep(2000);
    const picked = await page.evaluate(() => {
      const dlg = Array.from(document.querySelectorAll("div"))
        .find((d) => (d.innerText || "").includes("请从正文插入的图片") && d.getBoundingClientRect().height > 100);
      if (!dlg) return "no-dialog";
      // 只挑可见且有尺寸的图片卡 li（隐藏模板 li 是 0x0）
      const lis = Array.from(dlg.querySelectorAll("li")).filter((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 50 && r.height > 50;
      });
      if (!lis.length) return "no-visible-li";
      lis[0].setAttribute("data-wx-img", "1");
      return "ok";
    });
    if (!picked) throw new Error("封面图片列表没找到");
    await page.click('[data-wx-img="1"]');
    await sleep(800);
    await clickMarked(page, "下一步", "封面-下一步");
    await sleep(1500);
    await clickMarked(page, "确认", "封面-确认");
    await sleep(1500);
    ev("cover-set", { from: "正文第1张（card 封面样式）" });
    await stepShot(page, "05-cover");

    // 7. 保存草稿（dry-run / draft 同行为：只保存，绝不点发表）
    await dismissDialogs(page, "before-save");
    await clickMarked(page, "保存为草稿", "保存草稿");
    await sleep(3500);
    const saved = await page.evaluate(() =>
      /已保存|保存成功/.test(document.body.innerText || "")).catch(() => false);
    ev("draft-saved", { saved });
    await stepShot(page, "06-draft");

    result.ok = saved && !!filled.title;
    result.result = saved ? "draft-ok" : "draft-unverified";
    result.note = "文章草稿已保存（卡片图+文字+自动封面），未点任何发表按钮";
    console.log("EGO_RESULT " + JSON.stringify(result));
    await task.finish({ keep: [] });
  } catch (e) {
    result.error_step = e.step || "unexpected";
    result.error = String(e.message || e);
    await stepShot(page, "fail-" + result.error_step).catch(() => {});
    console.log("EGO_RESULT " + JSON.stringify(result));
  }
}

await main();
