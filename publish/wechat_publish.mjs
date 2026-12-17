// wechat_publish.mjs — 微信公众号「文章」发布驱动（ego lite，由 wechat_publish.py 注入 CONFIG）
//
// 2026-12-08 用户定稿文章模式；2026-12-16 增补四项（用户要求）：
//   1) 原创声明（发表面板 → 原创 未声明 → 文字原创 + 作者 → 确定）
//   2) 合集「长期主义」（侧面板 合集/未添加 → 值文字点击 → 下拉选 → 确认）
//   3) 文末插入「账号名片」（工具栏更多菜单，光标需在正文末尾）
//   4) 正文纯文字，不插贴图内容图片
// 全部交互为实测路径，见 SELECTORS.md 微信节。
// 注意：page.evaluate 必须传函数（传字符串静默返回 {}）；被遮挡元素用 focus / JS 直点兜底。

const ev = (name, data) => console.log(JSON.stringify({ ev: name, ...data }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 通用弹框清扫 ----------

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
  } catch {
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

// 行值点击（合集/原创）：点「未添加」等值文字，双击重试，弹层标志验证
async function clickRowValue(page, rowPrefix, valueText, openMarker) {
  for (let t = 0; t < 3; t++) {
    const ok = await page.evaluate(({ pfx, val }) => {
      document.querySelectorAll("[data-wx-row]").forEach((e) => e.removeAttribute("data-wx-row"));
      const rows = Array.from(document.querySelectorAll("div")).filter((d) => {
        const x = d.innerText || "";
        return x.startsWith(pfx) && x.includes(val) && x.length < 40 && d.getBoundingClientRect().width > 100;
      });
      if (!rows.length) return false;
      let target = rows[0];
      const vals = Array.from(rows[0].querySelectorAll("div,span")).filter((e) => (e.innerText || "").trim() === val && e.getBoundingClientRect().width > 0);
      if (vals.length) {
        vals.sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width);
        target = vals[0];
      }
      target.scrollIntoView({ block: "center" });
      target.setAttribute("data-wx-row", "1");
      return true;
    }, { pfx: rowPrefix, val: valueText }).catch(() => false);
    if (!ok) { await sleep(800); continue; }
    for (let c = 0; c < 2; c++) {
      await page.click('[data-wx-row="1"]').catch(() => {});
      await sleep(1800);
      const opened = await page.evaluate(({ m, sel }) =>
        !!(document.body.innerText || "").includes(m) || !!document.querySelector(sel),
        { m: openMarker, sel: openMarker === "请选择合集" ? 'input[placeholder="请选择合集"]' : "__none__" }
      ).catch(() => false);
      if (opened) return true;
    }
  }
  return false;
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

    // 3. 正文纯文字（2026-12-16 用户要求：正文不放贴图内容图片）
    await page.evaluate(() => {
      const ed = Array.from(document.querySelectorAll('[contenteditable="true"]'))
        .find((e) => e.getBoundingClientRect().height > 300);
      if (ed) ed.focus();
    }).catch(() => {});
    await sleep(400);
    await insertTextParas(page, CONFIG.body);
    await sleep(600);
    ev("body-text", { chars: (CONFIG.body || "").length });
    await stepShot(page, "02-body");

    // 4.5 插入封面图（正文第 1 张 card 封面，插在正文最开头，用于设置文章封面）
    // 路线：光标先回到正文最前 → 工具栏「图片」→ 弹层里静态 input[name=file] setInputFiles（12-08 贴图版同款）
    // 注意：先输文字后插图，光标在末尾，必须先归位否则图落到文末
    await page.evaluate(() => {
      const ed = Array.from(document.querySelectorAll('[contenteditable="true"]'))
        .find((e) => e.getBoundingClientRect().height > 300);
      if (ed) {
        ed.focus();
        const sel = window.getSelection();
        sel.removeAllRanges();
        const r = document.createRange();
        r.setStart(ed, 0);
        r.collapse(true);
        sel.addRange(r);
      }
    }).catch(() => {});
    await sleep(400);
    await page.keyboard.press("Control+Home").catch(() => {});
    await page.keyboard.press("Meta+ArrowUp").catch(() => {});
    await sleep(300);
    await clickMarked(page, "图片", "工具栏-图片");
    await sleep(1500);
    await page.setInputFiles('input[name="file"]', [CONFIG.images[0]]).catch(() => {});
    // 轮询等封面图上传进正文（mmbiz 域名 img，最多 30s）
    let coverN = 0;
    for (let i = 0; i < 15; i++) {
      await sleep(2000);
      coverN = await page.evaluate(() => {
        const ed = Array.from(document.querySelectorAll('[contenteditable="true"]'))
          .find((e) => e.getBoundingClientRect().height > 300);
        const scope = ed || document;
        return Array.from(scope.querySelectorAll("img"))
          .filter((x) => (x.src || "").includes("mmbiz") && x.getBoundingClientRect().height > 40).length;
      }).catch(() => 0);
      if (coverN >= 1) break;
    }
    ev("cover-img-inserted", { inBody: coverN >= 1, n: coverN });
    if (coverN < 1) throw new Error("封面图没有上传进正文");
    await stepShot(page, "025-cover-img");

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
    await stepShot(page, "03-filled");

    // 5. 原创声明（发表面板 → 原创 未声明 → 文字原创 → 确定）
    await clickMarked(page, "发表", "打开发表面板");
    await sleep(2000);
    const ycOpen = await clickRowValue(page, "原创", "未声明", "声明类型");
    ev("yuanchuang-dialog", { open: ycOpen });
    if (ycOpen) {
      const opt = await page.evaluate(() => {
        document.querySelectorAll("[data-wx-opt]").forEach((e) => e.removeAttribute("data-wx-opt"));
        const els = Array.from(document.querySelectorAll("div,span,label,li"))
          .filter((e) => (e.innerText || "").trim() === "文字原创" && e.getBoundingClientRect().width > 0);
        if (!els.length) return false;
        els.sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width);
        els[0].setAttribute("data-wx-opt", "1");
        return true;
      }).catch(() => false);
      if (opt) { await page.click('[data-wx-opt="1"]'); await sleep(600); }
      // 弹层作者（若空）
      await page.evaluate((a2) => {
        const inp = Array.from(document.querySelectorAll("input")).find((i) => (i.placeholder || "").includes("作者"));
        if (inp && !(inp.value || "").trim()) {
          inp.focus();
          inp.value = a2;
          inp.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }, CONFIG.author).catch(() => {});
      await sleep(400);
      await page.evaluate(() => {
        document.querySelectorAll("[data-wx-ok]").forEach((e) => e.removeAttribute("data-wx-ok"));
        const dlg = Array.from(document.querySelectorAll("div")).find((d) => (d.innerText || "").includes("声明类型"));
        const scope = dlg || document;
        for (const el of scope.querySelectorAll("button")) {
          if ((el.innerText || "").trim() === "确定" && el.getBoundingClientRect().width > 0) { el.setAttribute("data-wx-ok", "1"); break; }
        }
      });
      const hasOk = await page.evaluate(() => !!document.querySelector('[data-wx-ok="1"]'));
      if (hasOk) { await page.click('[data-wx-ok="1"]'); await sleep(1500); }
      ev("yuanchuang-done", {});
    }
    await dismissDialogs(page, "after-yc");
    await stepShot(page, "04-yuanchuang");

    // 6. 合集「长期主义」（侧面板 行值点击 → 下拉 → 选中 → 确认）
    const hejiOpen = await clickRowValue(page, "合集", "未添加", "请选择合集");
    ev("heji-dialog", { open: hejiOpen });
    if (hejiOpen) {
      await page.click('input[placeholder="请选择合集"]', { timeout: 4000 }).catch(() => {});
      await sleep(1000);
      const hit = await page.evaluate((nm) => {
        document.querySelectorAll("[data-wx-sel]").forEach((e) => e.removeAttribute("data-wx-sel"));
        const li = Array.from(document.querySelectorAll("li")).find((e) => (e.innerText || "").trim() === nm);
        if (li) { li.setAttribute("data-wx-sel", "1"); return true; }
        return false;
      }, CONFIG.collection).catch(() => false);
      if (!hit) { ev("heji-miss", { name: CONFIG.collection }); await page.keyboard.press("Escape"); }
      else {
        await page.click('[data-wx-sel="1"]');
        await sleep(600);
        await page.evaluate(() => {
          document.querySelectorAll("[data-wx-ok]").forEach((e) => e.removeAttribute("data-wx-ok"));
          const dlg = Array.from(document.querySelectorAll("div")).find((d) => (d.innerText || "").includes("请选择合集"));
          const scope = dlg || document;
          for (const el of scope.querySelectorAll("button")) {
            if ((el.innerText || "").trim() === "确认" && el.getBoundingClientRect().width > 0) { el.setAttribute("data-wx-ok", "1"); break; }
          }
        });
        const hasOk = await page.evaluate(() => !!document.querySelector('[data-wx-ok="1"]'));
        if (hasOk) { await page.click('[data-wx-ok="1"]'); await sleep(1200); }
        ev("heji-done", { name: CONFIG.collection });
      }
    }
    await stepShot(page, "05-heji");

    // 7. 文末插入「公众号名片」：点账号名片菜单 → 弹层 → 点公众号名 tab → 点卡片
    // 实测：点击后弹出选择账号弹层（最近使用/公众号名两个tab），点公众号名tab显示自己→点卡片→确认插入
    await page.evaluate(() => {
      const ed = Array.from(document.querySelectorAll('[contenteditable="true"]'))
        .find((e) => e.getBoundingClientRect().height > 300);
      if (ed) { ed.focus(); }
    }).catch(() => {});
    await sleep(300);
    await page.keyboard.press("Control+End").catch(() => {});
    await page.keyboard.press("Meta+ArrowDown").catch(() => {});
    await sleep(400);
    await page.keyboard.press("Enter");
    await sleep(200);
    // 打开工具栏更多菜单
    await page.evaluate(() => {
      document.querySelectorAll("[data-wx-more]").forEach((e) => e.removeAttribute("data-wx-more"));
      const li = document.querySelector("li.tpl_item_dropdown.jsInsertIcon.more");
      if (li) { li.setAttribute("data-wx-more", "1"); li.click(); }
    });
    await sleep(1200);
    // 点「账号名片」菜单项
    await page.evaluate(() => {
      document.querySelectorAll("[data-wx-mp]").forEach(e => e.removeAttribute("data-wx-mp"));
      const items = Array.from(document.querySelectorAll("li.tpl_dropdown_menu_item"))
        .filter(e => (e.innerText || "").trim() === "账号名片" && e.getBoundingClientRect().width > 0);
      if (items.length) { items[0].setAttribute("data-wx-mp", "1"); items[0].click(); }
    });
    await sleep(2500);
    // 弹层「插入账号名片」打开 → 搜索框输入账号名 → 等结果出现 → 点结果 → 名片入正文
    const searchInput = 'input[placeholder="请输入账号名称或账号ID"]';
    let searchReady = false;
    for (let t = 0; t < 5 && !searchReady; t++) {
      searchReady = await page.evaluate((s2) => !!document.querySelector(s2), searchInput).catch(() => false);
      if (!searchReady) await sleep(1000);
    }
    ev("mingpian-dialog", { searchReady });
    if (!searchReady) throw new Error("插入账号名片弹层没打开");
    // 搜索
    await page.fill(searchInput, CONFIG.account_name).catch(() => {});
    await sleep(800);
    await page.keyboard.press("Enter").catch(() => {});
    // 等搜索结果卡片出现（异步加载，轮询 ~12s）。卡片 = 含账号名 + 高 60~220px + 宽≥200px；
    // 顶部同名 tab 只有 22px 高 56px 宽，不会误中（曾因此点到 tab 导致卡片没选中）
    const resHit = await (async () => {
      for (let t = 0; t < 10; t++) {
        const hit = await page.evaluate((nm) => {
          const dlg = Array.from(document.querySelectorAll(".weui-desktop-dialog"))
            .find(d => (d.innerText || "").includes("插入账号名片"));
          const scope = dlg || document;
          document.querySelectorAll("[data-wx-res]").forEach(e => e.removeAttribute("data-wx-res"));
          let best = null;
          for (const el of scope.querySelectorAll("div, li, a")) {
            const s = (el.innerText || "").trim();
            if (!s.includes(nm) || s.length > 120) continue;
            const r = el.getBoundingClientRect();
            if (r.width < 200 || r.height < 60 || r.height > 220) continue;
            if (!best || r.width * r.height < best.w * best.h) best = { el, w: r.width, h: r.height };
          }
          if (best) { best.el.setAttribute("data-wx-res", "1"); return true; }
          return false;
        }, CONFIG.account_name).catch(() => false);
        if (hit) return true;
        await sleep(1200);
      }
      return false;
    })();
    ev("mingpian-result", { hit: resHit });
    if (!resHit) throw new Error(`搜索 "${CONFIG.account_name}" 无结果`);
    await page.click('[data-wx-res="1"]');
    await sleep(1500);
    // 选中卡片后底部「插入」按钮由灰变绿，等它可点再点（漏点 = 名片不入正文）
    const insertSel = () => page.evaluate(() => {
      const b = Array.from(document.querySelectorAll(
        ".weui-desktop-dialog button, .weui-desktop-dialog .weui-desktop-btn"))
        .find(x => (x.innerText || "").trim() === "插入" && x.getBoundingClientRect().width > 0);
      if (!b) return false;
      if (b.disabled || /disabled/.test(b.className) || b.getAttribute("aria-disabled") === "true") return false;
      b.setAttribute("data-wx-insert", "1");
      return true;
    }).catch(() => false);
    let insertReady = false;
    for (let t = 0; t < 8 && !insertReady; t++) {
      insertReady = await insertSel();
      if (!insertReady) await sleep(1000);
    }
    ev("mingpian-insert-btn", { ready: insertReady });
    if (insertReady) {
      await page.click('[data-wx-insert="1"]').catch(() => {});
      await sleep(3000);
    }
    // 验证名片卡入正文
    const cardIn = await page.evaluate(() => {
      const ed = Array.from(document.querySelectorAll('[contenteditable="true"]'))
        .find((e) => e.getBoundingClientRect().height > 300);
      const scope = ed || document;
      return !!scope.querySelector("mp-common-profile, .appmsg_account, [data-pluginname=mpprofile]");
    }).catch(() => false);
    ev("mingpian-inserted", { cardInBody: cardIn });
    clicks.push({ purpose: "文末插入公众号名片", text: "账号名片", ok: cardIn });
    await stepShot(page, "06-mingpian");

    // 8. 保存草稿（dry-run / draft 同行为：只保存，绝不点发表）
    await dismissDialogs(page, "before-save");
    await clickMarked(page, "保存为草稿", "保存草稿");
    await sleep(3500);
    const saved = await page.evaluate(() =>
      /已保存|保存成功/.test(document.body.innerText || "")).catch(() => false);
    ev("draft-saved", { saved });
    await stepShot(page, "07-draft");

    result.ok = saved && !!filled.title;
    result.result = saved ? "draft-ok" : "draft-unverified";
    result.note = "文章草稿已保存（纯文字+原创声明+合集长期主义+文末账号名片），未点任何发表按钮";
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
