// wechat_publish.mjs — 微信公众号「文章」发布驱动（ego lite，由 wechat_publish.py 注入 CONFIG）
//
// 2026-12-08 用户定稿文章模式；2026-12-16 增补（用户要求）：
//   1) 原创声明（原创 未声明 → 文字原创 + 作者 → 确认）
//   2) 合集「长期主义」
//   3) 正文纯文字，不插贴图内容图片
// 2026-12-22 增补（用户要求）：
//   4) 文末插入小程序卡片「小报童投递 · 打工人的标普纳指 QDII 投资参谋」（每篇文章都带）
//   5) 原文链接（小报童知识库）+ 文末结尾文字「👇点击原文购买小报童知识库。」
//   6) 去掉文末「公众号名片」（2026-12-22 用户要求）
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

async function clickMarked(page, text, purpose, opts = {}, noThrow = false) {
  const ok = await page.evaluate(markExact, text).catch(() => false);
  if (!ok) {
    if (noThrow) return false;
    throw new Error(`找不到「${text}」`);
  }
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

// 创作来源声明（2026-12-17 用户要求：投资观点，仅供参考）
async function setCreationSource(page, label, noteText) {
  const opened = await clickRowValue(page, "创作来源", "无需声明", "声明类型")
    || await clickRowValue(page, "创作来源", "未添加", "声明类型");
  ev("source-dialog", { open: opened });
  if (!opened) return { ok: false, why: "弹层未开或已设置" };
  await sleep(800);
  // 首跑 dump 弹层结构（选项/输入框/按钮）
  const dump = await page.evaluate(() => {
    const dlg = Array.from(document.querySelectorAll("div")).find((d) => {
      const r = d.getBoundingClientRect();
      return r.width > 250 && r.width < 1000 && r.height > 100 && r.height < 2000
        && (d.innerText || "").includes("声明类型") && (d.innerText || "").includes("取消");
    });
    const scope = dlg || document;
    return {
      dlgCls: dlg ? String(dlg.className).slice(0, 50) : "none",
      options: Array.from(scope.querySelectorAll("div,span,label,li"))
        .map((e) => { const r = e.getBoundingClientRect(); return { t: (e.innerText || "").trim().slice(0, 20), w: Math.round(r.width), h: Math.round(r.height) }; })
        .filter((x) => x.t && x.t.length <= 12 && x.w > 20 && x.w < 300 && x.h > 10).slice(0, 20),
      inputs: Array.from(scope.querySelectorAll("input, textarea")).map((i) => ({ ph: i.placeholder || "", name: i.name || "", vis: i.getBoundingClientRect().width > 0 })),
      buttons: Array.from(scope.querySelectorAll("button, a, .weui-desktop-btn"))
        .map((b) => { const r = b.getBoundingClientRect(); return { t: (b.innerText || "").trim().slice(0, 10), w: Math.round(r.width) }; })
        .filter((b) => b.t && b.w > 0).slice(0, 10),
    };
  }).catch((e) => ({ err: String(e).slice(0, 80) }));
  ev("source-dump", dump);
  // 点来源类型选项
  const hit = await page.evaluate((lb) => {
    document.querySelectorAll("[data-wx-opt]").forEach((e) => e.removeAttribute("data-wx-opt"));
    const els = Array.from(document.querySelectorAll("div,span,label,li")).filter((e) => (e.innerText || "").trim() === lb && e.getBoundingClientRect().width > 0);
    if (!els.length) return false;
    els.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
    els[0].setAttribute("data-wx-opt", "1");
    return true;
  }, label).catch(() => false);
  ev("source-option", { hit });
  if (!hit) return { ok: false, why: `弹层里没有「${label}」选项` };
  try { await page.click('[data-wx-opt="1"]', { timeout: 2500 }); }
  catch { await page.evaluate(() => { const el = document.querySelector('[data-wx-opt="1"]'); if (el) el.click(); }); }
  await sleep(800);
  // 若出现声明文字输入框则填备注（如「仅供参考」）
  if (noteText) {
    await page.evaluate((nt) => {
      const dlg = Array.from(document.querySelectorAll("div")).find((d) => {
        const s = d.innerText || "";
        const r = d.getBoundingClientRect();
        return r.width > 250 && (s.includes("创作来源") || s.includes("声明"));
      });
      const scope = dlg || document;
      for (const i of scope.querySelectorAll("input, textarea")) {
        if (i.getBoundingClientRect().width > 0 && !(i.value || "").trim()) {
          i.focus();
          i.value = nt;
          i.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }
    }, noteText).catch(() => {});
    await sleep(500);
  }
  // 确认（确定 / 确认，弹层范围内）
  const okBtn = await page.evaluate(() => {
    document.querySelectorAll("[data-wx-ok]").forEach((e) => e.removeAttribute("data-wx-ok"));
    const dlg = Array.from(document.querySelectorAll("div")).find((d) => {
      const s = d.innerText || "";
      const r = d.getBoundingClientRect();
      return r.width > 250 && (s.includes("声明类型") || s.includes("创作来源")) && s.includes("取消");
    });
    const scope = dlg || document;
    for (const el of scope.querySelectorAll("button, a, .weui-desktop-btn")) {
      const t = (el.innerText || "").trim();
      if ((t === "确定" || t === "确认") && el.getBoundingClientRect().width > 0 && !/disabled/.test(String(el.className)) && !el.disabled) {
        el.setAttribute("data-wx-ok", "1");
        return t;
      }
    }
    return null;
  }).catch(() => null);
  ev("source-ok-btn", { btn: okBtn });
  if (!okBtn) return { ok: false, why: "找不到确认按钮" };
  try { await page.click('[data-wx-ok="1"]', { timeout: 2500 }); }
  catch { await page.evaluate(() => { const el = document.querySelector('[data-wx-ok="1"]'); if (el) el.click(); }); }
  await sleep(1500);
  // 验证行值已变成所选来源
  const done = await page.evaluate((lb) => {
    const rows = Array.from(document.querySelectorAll("div")).filter((d) => (d.innerText || "").startsWith("创作来源") && (d.innerText || "").length < 40 && d.getBoundingClientRect().width > 100);
    return rows.some((r) => (r.innerText || "").includes(lb.slice(0, 4)));
  }, label).catch(() => false);
  ev("creation-source", { label, ok: done });
  return { ok: done, why: done ? "" : "行值未更新" };
}

// ---------- 主流程 ----------

const clicks = [];


async function dlgClickScopeExpand(page) {
  // 日期列表被点收起时，重新点「今天」展开
  await page.evaluate(() => {
    const cur = Array.from(document.querySelectorAll("li div, li span")).find((e) =>
      (e.innerText || "").trim() === "今天" && e.getBoundingClientRect().width > 0);
    if (cur) cur.click();
  }).catch(() => {});
}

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

    // 3. 正文（2026-12-24 排版升级：md → 排版 HTML 富粘贴；无排版源时退回纯文字）
    await page.evaluate(() => {
      const ed = Array.from(document.querySelectorAll('[contenteditable="true"]'))
        .find((e) => e.getBoundingClientRect().height > 300);
      if (ed) ed.focus();
    }).catch(() => {});
    await sleep(400);
    if (CONFIG.body_html) {
      // 排版正文：DOM 注入排版 HTML（原生粘贴依赖窗口前台焦点，ego 后台跑不可靠）
      // 编辑器可能是 iframe（UEditor）或顶层 contenteditable——两种都试
      const injected = await page.evaluate((html) => {
        const isBig = (e) => { const r = e.getBoundingClientRect(); return r.height > 300 && r.width > 300; };
        // 顶层 contenteditable
        const top = Array.from(document.querySelectorAll('[contenteditable="true"]')).find(isBig);
        if (top) {
          top.innerHTML = html;
          top.dispatchEvent(new InputEvent("input", { bubbles: true }));
          return { target: "top-ce", len: (top.innerText || "").length };
        }
        // UEditor iframe
        const fr = Array.from(document.querySelectorAll("iframe")).find(isBig);
        if (fr) {
          const d = fr.contentDocument;
          if (d && d.body) {
            d.body.innerHTML = html;
            d.body.dispatchEvent(new InputEvent("input", { bubbles: true }));
            return { target: "iframe", len: (d.body.innerText || "").length };
          }
        }
        return { target: null, len: 0 };
      }, CONFIG.body_html).catch(() => ({ target: null, len: 0 }));
      ev("body-html", injected);
      await sleep(1200);
      if (injected.len < 100) {
        throw new Error(`排版正文注入失败（目标=${injected.target}，字数=${injected.len}）`);
      }
    } else {
      await insertTextParas(page, CONFIG.body);
      ev("body-text", { chars: (CONFIG.body || "").length });
    }
    await stepShot(page, "02-body");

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

    // 5.5 设置文章封面（横版 2.35:1 单独封面图，从图片库上传，不进正文）
    await page.evaluate(() => { const area = document.querySelector(".setting-group__cover_area"); if (area) area.scrollIntoView({ block: "center" }); }).catch(() => {});
    await sleep(600);
    let coverHover = false;
    try {
      const cardSel = await page.evaluate(() => {
        const cards = Array.from(document.querySelectorAll(".select-cover__btn, [class*='select-cover']"))
          .filter((b) => b.getBoundingClientRect().width > 50);
        if (!cards.length) return null;
        cards[0].setAttribute("data-wx-coverbtn", "1");
        return '[data-wx-coverbtn="1"]';
      });
      if (cardSel) { await page.hover(cardSel); await sleep(1200); coverHover = true; }
    } catch {}
    ev("cover-card-hover", { hovered: coverHover });
    const clickCoverBtn = async (label) => {
      const ok = await page.evaluate((txt) => {
        document.querySelectorAll("[data-wx-coverbtn]").forEach((e) => e.removeAttribute("data-wx-coverbtn"));
        const btns = Array.from(document.querySelectorAll("button, a, div, span, .weui-desktop-btn"))
          .filter((b) => (b.innerText || "").trim() === txt && b.getBoundingClientRect().width > 20 && b.getBoundingClientRect().height > 10);
        if (!btns.length) return false;
        btns.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
        btns[0].setAttribute("data-wx-coverbtn", "1");
        return true;
      }, label).catch(() => false);
      if (ok) await page.click('[data-wx-coverbtn="1"]').catch(() => {});
      return ok;
    };
    const libClicked = await clickCoverBtn("从图片库选择");
    ev("cover-lib-open", { clicked: libClicked });
    if (!libClicked) throw new Error("封面浮层没找到「从图片库选择」");
    await sleep(3000);
    await stepShot(page, "035-cover-lib");
    const libInfo = await page.evaluate(() => {
      const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const inputs = Array.from(document.querySelectorAll("input[type=file]")).map((i) => ({ name: i.name, accept: i.accept, cls: String(i.className).slice(0, 40), vis: vis(i) }));
      const btns = Array.from(document.querySelectorAll("button, a, .weui-desktop-btn"))
        .filter(vis).map((b) => ({ t: (b.innerText || "").trim().slice(0, 16), w: Math.round(b.getBoundingClientRect().width), h: Math.round(b.getBoundingClientRect().height) }))
        .filter((b) => b.t && b.w > 20 && b.w < 400).slice(0, 25);
      const texts = Array.from(document.querySelectorAll("div"))
        .filter((d) => { const r = d.getBoundingClientRect(); const s = (d.innerText || "").trim(); return r.width > 300 && r.width < 1400 && r.height > 200 && r.height < 1000 && s.length < 500; })
        .map((d) => (d.innerText || "").replace(/\n+/g, " | ").slice(0, 160)).slice(0, 6);
      return { inputs, btns, texts };
    }).catch((e) => ({ err: String(e).slice(0, 100) }));
    ev("cover-lib-info", libInfo);

    // 上传横版封面：必须用「图片库弹层内」的 file input（页面工具栏也有同名 input，
    // 误用会把图插进正文——13:31 实测判例）
    const upMark = await page.evaluate(() => {
      document.querySelectorAll("[data-wx-upfile]").forEach((e) => e.removeAttribute("data-wx-upfile"));
      const cands = Array.from(document.querySelectorAll("div"))
        .filter((d) => {
          const s = d.innerText || "";
          const r = d.getBoundingClientRect();
          if (!(r.width > 400 && r.height > 250)) return false;
          if (!(s.includes("我的图片") || s.includes("上传文件") || s.includes("上传图片"))) return false;
          return d.querySelectorAll('input[type=file]').length > 0;
        })
        .map((d) => ({ d, a: d.getBoundingClientRect().width * d.getBoundingClientRect().height }))
        .sort((x, y) => x.a - y.a);
      if (!cands.length) return { ok: false };
      const dlg = cands[0].d;
      const inputs = Array.from(dlg.querySelectorAll('input[type=file]'));
      const inp = inputs.find((i) => (i.accept || "").includes("image")) || inputs[0];
      inp.setAttribute("data-wx-upfile", "1");
      return { ok: true, n: inputs.length, accept: (inp.accept || "").slice(0, 60), cls: String(dlg.className).slice(0, 50) };
    }).catch(() => ({ ok: false }));
    ev("cover-upload-input", upMark);
    if (!upMark.ok) throw new Error("图片库弹层里没找到上传文件 input");
    // 记录上传前的首项，用于判断新图出现
    const beforeFirst = await page.evaluate(() => {
      const it = document.querySelector(".weui-desktop-img-picker__item");
      return it ? (it.innerText || "").trim().slice(0, 50) : "";
    }).catch(() => "");
    await page.setInputFiles('[data-wx-upfile="1"]', [CONFIG.images[0]]).catch((e) => ev("cover-setfile-err", { e: String(e).slice(0, 120) }));
    // 轮询等新图出现（网格首项变化，最多 25s），同时 dump 前 3 项便于核对
    let newItem = null;
    for (let i = 0; i < 12 && !newItem; i++) {
      await sleep(2000);
      newItem = await page.evaluate((prev) => {
        const items = Array.from(document.querySelectorAll(".weui-desktop-img-picker__item"));
        if (!items.length) return null;
        const first = items[0];
        const t0 = (first.innerText || "").trim().slice(0, 60);
        if (t0 === prev) return null;
        return { total: items.length,
                 items: items.slice(0, 3).map((x) => (x.innerText || "").trim().slice(0, 60)) };
      }, beforeFirst).catch(() => null);
    }
    ev("cover-upload-result", { newItem });
    await stepShot(page, "036-cover-uploaded");
    if (!newItem) throw new Error("封面上传后图片库没有刷新出新图");

    // 选中刚上传的第 1 张（新图在网格最前）
    const selState = await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll(".weui-desktop-img-picker__item"));
      if (!items.length) return { ok: false };
      const item = items[0];
      const already = /selected/.test(String(item.className));
      item.setAttribute("data-wx-libitem", "1");
      const r = item.getBoundingClientRect();
      return { ok: true, already, text: (item.innerText || "").trim().slice(0, 40),
               pt: [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)] };
    }).catch((e) => ({ ok: false, err: String(e).slice(0, 80) }));
    ev("cover-lib-select", selState);
    if (selState.ok && !selState.already) {
      try { await page.click('[data-wx-libitem="1"]', { timeout: 2500 }); }
      catch {
        await page.evaluate(() => {
          const el = document.querySelector('[data-wx-libitem="1"]');
          if (!el) return;
          const r = el.getBoundingClientRect();
          const o = { bubbles: true, cancelable: true, view: window, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 };
          el.dispatchEvent(new MouseEvent("mousedown", o));
          el.dispatchEvent(new MouseEvent("mouseup", o));
          el.dispatchEvent(new MouseEvent("click", o));
        }).catch(() => {});
      }
      await sleep(1200);
    }
    await sleep(800);

    // 循环点「下一步 / 确认 / 完成」（裁剪页可能多步），直到封面区出现缩略图
    // 验证：封面区不再显示「拖拽或选择封面 / 必须插入一张图片」，或有 img/背景图
    // 实测：封面区 DOM 里始终有隐藏占位/图标元素（0 尺寸），文案也不可靠；
    // 唯一可靠判据 = 封面区里出现可见的大缩略图（img 或 background-image，宽>50 高>30）
    const coverIsSet = () => page.evaluate(() => {
      const area = document.querySelector(".setting-group__cover_area");
      if (!area) return false;
      const big = (e) => { const r = e.getBoundingClientRect(); return r.width > 50 && r.height > 30; };
      if (Array.from(area.querySelectorAll("img")).some(big)) return true;
      return Array.from(area.querySelectorAll("*")).some((e) => big(e) && /url\(/.test(String(e.style.backgroundImage || "")));
    }).catch(() => false);
    let coverSet = false;
    for (let i = 0; i < 8 && !coverSet; i++) {
      coverSet = await coverIsSet();
      if (coverSet) break;
      const nxt = await page.evaluate(() => {
        document.querySelectorAll("[data-wx-nxt]").forEach((e) => e.removeAttribute("data-wx-nxt"));
        for (const el of document.querySelectorAll("button, a, .weui-desktop-btn")) {
          const s = (el.innerText || "").trim();
          const r = el.getBoundingClientRect();
          if ((s === "下一步" || s === "确认" || s === "完成") && r.width > 0 && r.width < 300
              && !/disabled/.test(String(el.className)) && !el.disabled) {
            el.setAttribute("data-wx-nxt", "1");
            return s;
          }
        }
        return null;
      }).catch(() => null);
      if (!nxt) { await sleep(1500); continue; }
      ev("cover-next", { step: nxt });
      try { await page.click('[data-wx-nxt="1"]', { timeout: 3000 }); }
      catch {
        const pt = await page.evaluate(() => {
          const el = document.querySelector('[data-wx-nxt="1"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }).catch(() => null);
        if (pt) await page.mouse.click(pt.x, pt.y).catch(() => {});
      }
      await sleep(2500);
    }
    ev("cover-set", { done: coverSet });
    if (!coverSet) throw new Error("封面设置未完成（封面区缩略图未出现）");
    await stepShot(page, "037-cover-set");

    // 5. 原创声明（页面内设置行：原创 未声明 → 文字原创 → 确定）
    // 铁律：绝不点底部「发表」按钮——有封面后它会弹出最终发表确认框（13:36 实测判例）；
    // 原创/合集等设置行本来就内联在封面区下方，不需要打开发表面板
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

    // 6.5 创作来源（2026-12-17 用户要求：投资观点，仅供参考）
    const srcRes = await setCreationSource(page, "投资观点，仅供参考");
    if (!srcRes.ok) throw new Error("创作来源设置失败：" + srcRes.why);
    await stepShot(page, "055-source");

    // 7.5 文末插入小程序卡片（2026-12-22 用户要求：每篇文章都带「小报童投递 · 打工人的标普纳指 QDII 投资参谋」）
    // 链路：光标到文末 → 工具栏「小程序」→ 填小程序链接 → 选「小程序卡片」→ 填卡片标题 → 上传卡片图（5:4）→ 确定
    if (CONFIG.miniprogram_link) {
      await page.evaluate(() => {
        const ed = Array.from(document.querySelectorAll('[contenteditable="true"]'))
          .find((e) => e.getBoundingClientRect().height > 300);
        if (ed) ed.focus();
      }).catch(() => {});
      await sleep(300);
      await page.keyboard.press("Control+End").catch(() => {});
      await page.keyboard.press("Meta+ArrowDown").catch(() => {});
      await sleep(300);
      await page.keyboard.press("Enter").catch(() => {});
      await sleep(300);
      // 点工具栏「小程序」
      const miniBtnPt = await page.evaluate(() => {
        const els = Array.from(document.querySelectorAll("li.tpl_item, a, button, span"))
          .filter((e) => (e.innerText || "").trim() === "小程序"
            && e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().y < 120);
        if (!els.length) return null;
        els.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
        const r = els[0].getBoundingClientRect();
        return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
      }).catch(() => null);
      ev("miniprogram-toolbar", { found: !!miniBtnPt });
      if (!miniBtnPt) throw new Error("工具栏没找到「小程序」按钮");
      await page.mouse.click(miniBtnPt[0], miniBtnPt[1]).catch(() => {});
      await sleep(2500);
      // 等「插入小程序」对话框
      let dlgReady = false;
      for (let t = 0; t < 6 && !dlgReady; t++) {
        dlgReady = await page.evaluate(() => {
          const d = Array.from(document.querySelectorAll("div.weui-desktop-dialog"))
            .find((x) => (x.innerText || "").includes("插入小程序") && x.getBoundingClientRect().width > 0);
          if (!d) return false;
          d.setAttribute("data-wx-minidlg", "1");
          return true;
        }).catch(() => false);
        if (!dlgReady) await sleep(1000);
      }
      ev("miniprogram-dialog", { open: dlgReady });
      if (!dlgReady) throw new Error("插入小程序对话框没打开");
      // 填「小程序链接」
      const linkSel = 'div[data-wx-minidlg="1"] input[placeholder*="微信打开小程序"]';
      await page.click(linkSel, { timeout: 3000 }).catch(() => {});
      await page.keyboard.insertText(CONFIG.miniprogram_link).catch(() => {});
      await sleep(2000);
      // 选展示方式「小程序卡片」
      const cardPt = await page.evaluate(() => {
        const d = document.querySelector('[data-wx-minidlg="1"]');
        if (!d) return null;
        const lbl = Array.from(d.querySelectorAll("label"))
          .find((e) => (e.innerText || "").trim() === "小程序卡片" && e.getBoundingClientRect().width > 0);
        if (!lbl) return null;
        const r = lbl.getBoundingClientRect();
        return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
      }).catch(() => null);
      if (!cardPt) throw new Error("对话框里没找到「小程序卡片」选项");
      await page.mouse.click(cardPt[0], cardPt[1]).catch(() => {});
      await sleep(2000);
      // 填「卡片标题」（卡片模式下的 maxlength=20 输入框）
      const titleFilled = await page.evaluate((ttl) => {
        const d = document.querySelector('[data-wx-minidlg="1"]');
        if (!d) return false;
        const inp = Array.from(d.querySelectorAll("input"))
          .find((i) => i.getAttribute("maxlength") === "20" && i.getBoundingClientRect().width > 0);
        if (!inp) return false;
        inp.focus();
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
        setter.call(inp, ttl);
        inp.dispatchEvent(new Event("input", { bubbles: true }));
        inp.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      }, CONFIG.miniprogram_title).catch(() => false);
      ev("miniprogram-title", { filled: titleFilled });
      if (!titleFilled) throw new Error("对话框里没找到卡片标题输入框");
      // 上传卡片图（5:4）
      const chooserP = page.waitForFileChooser({ timeout: 8000 }).catch(() => null);
      const upPt = await page.evaluate(() => {
        const d = document.querySelector('[data-wx-minidlg="1"]');
        if (!d) return null;
        const a = Array.from(d.querySelectorAll("a, button, .weui-desktop-btn"))
          .find((e) => (e.innerText || "").trim() === "上传图片" && e.getBoundingClientRect().width > 0);
        if (!a) return null;
        const r = a.getBoundingClientRect();
        return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
      }).catch(() => null);
      ev("miniprogram-upload-btn", { found: !!upPt });
      if (upPt) {
        await page.mouse.click(upPt[0], upPt[1]).catch(() => {});
        const chooser = await chooserP;
        if (chooser) await chooser.setFiles([CONFIG.miniprogram_image]).catch(() => {});
        let previewOk = false;
        for (let t = 0; t < 10 && !previewOk; t++) {
          await sleep(1200);
          previewOk = await page.evaluate(() => {
            const d = document.querySelector('[data-wx-minidlg="1"]');
            if (!d) return false;
            return Array.from(d.querySelectorAll("img")).some((i) => {
              const r = i.getBoundingClientRect();
              return r.width > 80 && r.height > 50 && (i.src || "").includes("mmbiz");
            });
          }).catch(() => false);
        }
        ev("miniprogram-image", { previewOk });
        if (!previewOk) throw new Error("卡片图上传后没出现预览");
      }
      // 点「确定」
      const okPt = await page.evaluate(() => {
        const d = document.querySelector('[data-wx-minidlg="1"]');
        if (!d) return null;
        const b = Array.from(d.querySelectorAll("button, a"))
          .find((e) => (e.innerText || "").trim() === "确定" && e.getBoundingClientRect().width > 0);
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
      }).catch(() => null);
      if (!okPt) throw new Error("对话框里没找到确定按钮");
      await page.mouse.click(okPt[0], okPt[1]).catch(() => {});
      // 点确定后按钮有加载 spinner，插入完成前编辑器里还没出现 mp-common-miniprogram
      // （2026-12-22 15:14 判例：固定 sleep 3s 不够误判失败）→ 轮询等待最多 20s
      let miniIn = { ok: false };
      for (let t = 0; t < 90 && !miniIn.ok; t++) {
        await sleep(1000);
        miniIn = await page.evaluate(() => {
          const ed = Array.from(document.querySelectorAll('[contenteditable="true"]'))
            .find((e) => e.getBoundingClientRect().height > 300);
          const scope = ed || document;
          const m = scope.querySelector("mp-common-miniprogram");
          return m ? { ok: true, title: m.getAttribute("data-miniprogram-title") || "",
                       appid: m.getAttribute("data-miniprogram-appid") || "" } : { ok: false };
        }).catch(() => ({ ok: false }));
      }
      ev("miniprogram-inserted", miniIn);
      if (!miniIn.ok) throw new Error("小程序卡片没有插入正文");
      await stepShot(page, "065-miniprogram");
      clicks.push({ purpose: "文末插入小程序", text: "小程序卡片", ok: miniIn.ok });
    }

    // 7.6 原文链接（2026-12-22 用户要求：指向小报童知识库）
    if (CONFIG.source_url) {
      let srcSet = false;
      for (let attempt = 0; attempt < 3 && !srcSet; attempt++) {
        const rowPt = await page.evaluate(() => {
          const rows = Array.from(document.querySelectorAll("div")).filter((d) => {
            const s = (d.innerText || "").trim();
            const r = d.getBoundingClientRect();
            return s.startsWith("原文链接") && s.length < 60 && r.width > 100;
          });
          if (!rows.length) return null;
          const row = rows[0];
          row.scrollIntoView({ block: "center" });
          const vals = Array.from(row.querySelectorAll("div,span")).filter((e) => (e.innerText || "").trim() === "未添加" && e.getBoundingClientRect().width > 0);
          let t = row;
          if (vals.length) { vals.sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width); t = vals[0]; }
          const r = t.getBoundingClientRect();
          return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
        }).catch(() => null);
        if (!rowPt) break;
        await page.mouse.click(rowPt[0], rowPt[1]).catch(() => {});
        await sleep(1200);
        let inputReady = false;
        for (let t = 0; t < 6 && !inputReady; t++) {
          inputReady = await page.evaluate(() => !!document.querySelector('input[placeholder="输入或粘贴原文链接"]')).catch(() => false);
          if (!inputReady) await sleep(800);
        }
        ev("source-url-dialog", { attempt, open: inputReady });
        if (!inputReady) continue;
        const inpPt = await page.evaluate(() => {
          const inp = document.querySelector('input[placeholder="输入或粘贴原文链接"]');
          if (!inp) return null;
          inp.scrollIntoView({ block: "center" });
          const r = inp.getBoundingClientRect();
          inp.setAttribute("data-wx-srcinp", "1");
          return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
        }).catch(() => null);
        if (inpPt) await page.mouse.click(inpPt[0], inpPt[1]).catch(() => {});
        await page.keyboard.insertText(CONFIG.source_url).catch(() => {});
        await sleep(600);
        const okPt = await page.evaluate(() => {
          const inp = document.querySelector('[data-wx-srcinp="1"]') || document.querySelector('input[placeholder="输入或粘贴原文链接"]');
          if (!inp) return null;
          let box = inp.parentElement;
          for (let i = 0; i < 8 && box; i++) {
            const btns = Array.from(box.querySelectorAll("button, a, .weui-desktop-btn"))
              .filter((b) => (b.innerText || "").trim() === "确定" && b.getBoundingClientRect().width > 0);
            if (btns.length) {
              const r = btns[btns.length - 1].getBoundingClientRect();
              return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
            }
            box = box.parentElement;
          }
          return null;
        }).catch(() => null);
        if (!okPt) { ev("source-url-no-ok", {}); await page.keyboard.press("Escape").catch(() => {}); await sleep(500); continue; }
        await page.mouse.click(okPt[0], okPt[1]).catch(() => {});
        await sleep(1500);
        srcSet = await page.evaluate(() => {
          const rows = Array.from(document.querySelectorAll("div")).filter((d) => {
            const s = (d.innerText || "").trim();
            const r = d.getBoundingClientRect();
            return s.startsWith("原文链接") && s.length < 220 && r.width > 100;
          });
          if (!rows.length) return false;
          return !(rows[0].innerText || "").includes("未添加");
        }).catch(() => false);
        ev("source-url", { attempt, ok: srcSet });
      }
      if (!srcSet) throw new Error("原文链接设置失败");
      await stepShot(page, "067-source-url");
    }

    // 7.7 文末结尾文字（2026-12-22 用户要求：👇点击原文购买小报童知识库。）
    if (CONFIG.ending_text) {
      await page.evaluate(() => {
        const ed = Array.from(document.querySelectorAll('[contenteditable="true"]'))
          .find((e) => e.getBoundingClientRect().height > 300);
        if (ed) ed.focus();
      }).catch(() => {});
      await sleep(300);
      await page.keyboard.press("Control+End").catch(() => {});
      await page.keyboard.press("Meta+ArrowDown").catch(() => {});
      await sleep(300);
      await page.keyboard.press("Enter").catch(() => {});
      await sleep(200);
      await page.keyboard.insertText(CONFIG.ending_text).catch(() => {});
      await sleep(600);
      const endingOk = await page.evaluate((t) => {
        const ed = Array.from(document.querySelectorAll('[contenteditable="true"]'))
          .find((e) => e.getBoundingClientRect().height > 300);
        return !!ed && (ed.innerText || "").includes(t);
      }, CONFIG.ending_text).catch(() => false);
      ev("ending-text", { ok: endingOk });
      if (!endingOk) throw new Error("文末结尾文字写入失败");
      await stepShot(page, "068-ending");
    }

    // 8a. 存草稿兜底（所有模式都先把内容落袋）
    await dismissDialogs(page, "before-save");
    await clickMarked(page, "保存为草稿", "保存草稿");
    await sleep(3500);
    const saved = await page.evaluate(() =>
      /已保存|保存成功/.test(document.body.innerText || "")).catch(() => false);
    ev("draft-saved", { saved });
    await stepShot(page, "07-draft");
    if (!saved) throw new Error("草稿保存失败");

    // 8b. 定时发送（2026-12-24 重写：弹层内一律真实坐标点击 page.mouse.click。
    //     血泪判例：合成 el.click() 会让 weui switch 的 DOM checked 翻转、事件流看着
    //     timer on:true，但组件 state 没变——发表实际走了立即群发（API 查证 is_timer=0）。
    //     修复三板斧：① 真实坐标点击（isTrusted）② 确认弹窗必须显示目标定时时间才许
    //     点确认（安全闸门，防立即群发）③ 发表后平台 API 核验 is_timer=1）
    if (CONFIG.mode === "schedule" || CONFIG.mode === "schedule-dry") {
      // 最上层可见弹层（或全页）内按精确文本找最小可见元素 → 返回中心视口坐标
      const centerOf = async (text) => await page.evaluate((t) => {
        const vis = (d) => { const r = d.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const dlgs = Array.from(document.querySelectorAll(".weui-desktop-dialog__wrp, .weui-desktop-dialog")).filter(vis);
        const scope = dlgs.length ? dlgs[dlgs.length - 1] : document;
        const cands = [];
        scope.querySelectorAll("button, div, span, li, label, a").forEach((el) => {
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return;
          if ((el.innerText || "").trim() !== t) return;
          cands.push({ a: r.width * r.height, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
        });
        if (!cands.length) return null;
        cands.sort((p2, q2) => p2.a - q2.a);
        return cands[0];
      }, text).catch(() => null);
      // 真实坐标点击（page.mouse.click，isTrusted=true；每次重取坐标防弹层重排错位）
      const realClick = async (text, label) => {
        for (let i = 0; i < 3; i++) {
          const c = await centerOf(text);
          if (c) { await page.mouse.click(c.x, c.y, { label: label || text }); return true; }
          await sleep(700);
        }
        return false;
      };
      const timerChecked = async () => await page.evaluate(() => {
        const t = document.querySelector(".timer_setting");
        return t && t.querySelector("input") ? t.querySelector("input").checked : false;
      }).catch(() => false);

      // 发表链：真实点击「发表」直至最终弹层出现（弹层标志 = .timer_setting 存在）
      let dialogOpen = false;
      for (let round = 0; round < 4 && !dialogOpen; round++) {
        dialogOpen = await page.evaluate(() => !!document.querySelector(".timer_setting")).catch(() => false);
        if (dialogOpen) break;
        const byText = await realClick("发表", `发表第${round + 1}次`);
        if (!byText) await clickMarked(page, "发表", `发表(第${round + 1}次)`);
        await sleep(2500);
        // 创作来源声明弹窗可能插入
        if (await page.evaluate(() => (document.body.innerText || "").includes("需对创作来源进行声明")).catch(() => false)) {
          await realClick("无需声明并发表", "无需声明并发表");
          await sleep(2500);
        }
      }
      if (!dialogOpen) {
        result.ok = true;
        result.result = "schedule-dialog-missing";
        result.note = "4 次点发表都没等到最终弹层（可能额度已用/平台改版），已停在草稿。绝不重复发。";
        await stepShot(page, "schedule-dialog-missing");
        console.log("EGO_RESULT " + JSON.stringify(result));
        await task.finish({ keep: [] });
        return;
      }
      await stepShot(page, "08-publish-dialog");

      // 额度检查
      const quota = await page.evaluate(() => {
        const t = (document.querySelector(".mass-send") || document.body).innerText || "";
        const m = t.match(/今天还有\s*(\d+)\s*次通知次数/);
        return m ? parseInt(m[1], 10) : null;
      }).catch(() => null);
      ev("quota", { left: quota });
      if (quota === 0) {
        result.ok = false; result.result = "quota-exhausted";
        result.note = "今天群发额度已用完，无法定时发表。已保留草稿。";
        await stepShot(page, "quota-zero");
        console.log("EGO_RESULT " + JSON.stringify(result));
        await task.finish({ keep: [] });
        return;
      }

      // 勾「定时发表」：真实坐标点 switch 本体（点文字不生效 + 合成点击不进组件 state，双判例）
      let timerOn = false; let how = "none";
      for (let attempt = 0; attempt < 4 && !timerOn; attempt++) {
        const c = await page.evaluate(() => {
          const t = document.querySelector(".timer_setting");
          if (!t) return null;
          const el = t.querySelector(".weui-desktop-switch__box") || t.querySelector("input[type=checkbox]");
          if (!el) return null;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        }).catch(() => null);
        if (c) { await page.mouse.click(c.x, c.y, { label: "打开定时发表开关" }); how = "real-switch"; }
        await sleep(1600);
        timerOn = await timerChecked();
        ev("timer-toggle", { attempt, how, on: timerOn });
      }
      if (!timerOn) {
        await stepShot(page, "fail-timer-toggle");
        throw Object.assign(new Error("「定时发表」开关没能打开（真实坐标点击重试4次）"), { step: "timer-toggle" });
      }
      ev("timer-switch", { on: timerOn });

      // 日期：真实点当前值「今天」展开 7 天列表 → 真实点目标日期
      await realClick("今天", "展开日期列表");
      await sleep(1200);
      let dayOk = false;
      for (let dayTry = 0; dayTry < 6 && !dayOk; dayTry++) {
        dayOk = await realClick(CONFIG.schedule_day_label, `选日期${CONFIG.schedule_day_label}`);
        if (dayOk) await sleep(800);
        if (!dayOk) { await dlgClickScopeExpand(page); await sleep(1200); }
      }
      if (!dayOk) throw Object.assign(
        new Error(`日期列表里找不到/选不上「${CONFIG.schedule_day_label}」`), { step: "schedule-date" });
      ev("date-set", { label: CONFIG.schedule_day_label });
      await stepShot(page, "09-date-set");

      // 时间：点开时间选择器（OL 滚动面板）→ 先把目标项滚进面板中间（等滚动稳定）→ 取坐标真实点击
      // （2026-12-24 修复2：面板是平滑滚动，设完 scrollTop 立刻取坐标会点到旧位置的项）
      const hh = CONFIG.schedule_time.slice(0, 2), mm = CONFIG.schedule_time.slice(3, 5);
      let timeSet = false;
      for (let attempt = 0; attempt < 3 && !timeSet; attempt++) {
        const inpPt = await page.evaluate(() => {
          const t = document.querySelector(".timer_setting");
          if (!t) return null;
          const inp = Array.from(t.querySelectorAll("input.weui-desktop-form__input")).find((i) => i.getBoundingClientRect().width > 0);
          if (!inp) return null;
          inp.scrollIntoView({ block: "center" });
          const r = inp.getBoundingClientRect();
          return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
        }).catch(() => null);
        if (!inpPt) break;
        await page.mouse.click(inpPt[0], inpPt[1]).catch(() => {});
        await sleep(1100);
        for (const part of [{ i: 0, val: hh, name: "hour" }, { i: 1, val: mm, name: "minute" }]) {
          // 滚动面板到目标项
          await page.evaluate(({ idx, val }) => {
            const panels = Array.from(document.querySelectorAll("ol[class*='weui-desktop-picker__time__panel']"))
              .filter((o) => { const r = o.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
              .sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x);
            const ol = panels[idx];
            if (!ol) return;
            const li = Array.from(ol.querySelectorAll("li")).find((x) => (x.textContent || "").trim() === val && !/disabled/.test(String(x.className)));
            if (!li) return;
            const lr = li.getBoundingClientRect(), or = ol.getBoundingClientRect();
            const relTop = lr.top - or.top + ol.scrollTop;
            ol.scrollTop = Math.max(0, relTop - ol.clientHeight / 2 + lr.height / 2);
          }, { idx: part.i, val: part.val }).catch(() => {});
          await sleep(600);   // 等平滑滚动稳定
          // 重新取目标项坐标（此时滚动已到位）
          const liPt = await page.evaluate(({ idx, val }) => {
            const panels = Array.from(document.querySelectorAll("ol[class*='weui-desktop-picker__time__panel']"))
              .filter((o) => { const r = o.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
              .sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x);
            const ol = panels[idx];
            if (!ol) return null;
            const li = Array.from(ol.querySelectorAll("li")).find((x) => (x.textContent || "").trim() === val && !/disabled/.test(String(x.className)));
            if (!li) return null;
            const r = li.getBoundingClientRect(), or = ol.getBoundingClientRect();
            if (r.top < or.top - 2 || r.bottom > or.bottom + 2) return null;   // 没滚到可见区
            return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
          }, { idx: part.i, val: part.val }).catch(() => null);
          ev("time-pick", { part: part.name, val: part.val, ok: !!liPt });
          if (liPt) await page.mouse.click(liPt[0], liPt[1]).catch(() => {});
          await sleep(700);
        }
        // 点弹层标题收掉下拉（不下拉会挡住「发表」按钮）
        const titlePt = await page.evaluate(() => {
          const t = document.querySelector(".weui-desktop-dialog__title");
          if (!t) return null;
          const r = t.getBoundingClientRect();
          return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
        }).catch(() => null);
        if (titlePt) await page.mouse.click(titlePt[0], titlePt[1]).catch(() => {});
        await sleep(700);
        timeSet = await page.evaluate((hhmm) => {
          const t = document.querySelector(".timer_setting");
          if (!t) return false;
          const inp = Array.from(t.querySelectorAll("input.weui-desktop-form__input")).find((i) => i.getBoundingClientRect().width > 0);
          if (!inp) return false;
          const v = (inp.value || "").trim();
          return v === hhmm || v.replace(/：/g, ":") === hhmm;
        }, CONFIG.schedule_time).catch(() => false);
        ev("time-set", { attempt, ok: timeSet, value: CONFIG.schedule_time });
      }
      if (!timeSet) {
        await stepShot(page, "fail-time-set");
        throw Object.assign(new Error(`时间没选上（目标 ${CONFIG.schedule_time}）`), { step: "time-set" });
      }
      await stepShot(page, "10-timer-set");

      // 安全闸门（2026-12-24 更新：当前微信确认弹窗只提示「已开启群发通知」，不再重复显示定时时间；
      // 改为点「发表」前先读定时面板状态：定时开关 ON + 日期=目标日 + 时间=目标时间，全部相符才继续）
      const panelState = await page.evaluate(({ dayLabel, hhmm }) => {
        const t = document.querySelector(".timer_setting");
        if (!t) return { ok: false, err: "no-timer-setting" };
        const sw = t.querySelector("input[type=checkbox]");
        const on = !!(sw && sw.checked);
        const dayVal = ((t.querySelector(".weui-desktop-form__dropdown__value") || {}).innerText || "").trim();
        const inp = Array.from(t.querySelectorAll("input.weui-desktop-form__input")).find((i) => i.getBoundingClientRect().width > 0);
        const timeVal = inp ? (inp.value || "").trim() : "";
        return { ok: on && dayVal.includes(dayLabel) && timeVal === hhmm, on, dayVal, timeVal };
      }, { dayLabel: CONFIG.schedule_day_label, hhmm: CONFIG.schedule_time }).catch(() => ({ ok: false }));
      ev("pre-publish-gate", panelState);
      if (!panelState.ok) {
        await realClick("取消", "闸门拦截取消发表");
        await sleep(1500);
        result.ok = false;
        result.result = "schedule-gate-blocked";
        result.note = `安全闸门拦截：定时面板状态不符（开关=${panelState.on}，日期=${panelState.dayVal}，时间=${panelState.timeVal}，目标 ${CONFIG.schedule_day_label} ${CONFIG.schedule_time}），已取消未发表。`;
        console.log("EGO_RESULT " + JSON.stringify(result));
        await task.finish({ keep: [] });
        return;
      }

      // 真实点弹层内「发表」→ 等确认弹窗
      const pub = await realClick("发表", "弹层内发表");
      ev("publish-click", { ok: pub });
      if (!pub) throw Object.assign(new Error("弹层内「发表」按钮没点中"), { step: "publish-click" });
      await sleep(3000);

      // 确认弹窗安全闸门：含「立即/马上发表」字样 = 定时状态未生效 → 取消；
      // 微信当前弹窗 =「已开启群发通知 … 继续发表 / 取消」（不再显示定时时间）
      let confText = "";
      for (let i = 0; i < 6; i++) {
        confText = await page.evaluate(() => {
          const vis = (d) => { const r = d.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
          const dlgs = Array.from(document.querySelectorAll(".weui-desktop-dialog__wrp, .weui-desktop-dialog")).filter(vis);
          for (const d of dlgs) {
            const txt = d.innerText || "";
            if (/确认发表|继续发表/.test(txt)) return txt;
          }
          return "";
        }).catch(() => "");
        if (confText) break;
        await sleep(1000);
      }
      const gateHasTime = confText.includes(CONFIG.schedule_time);
      const gateDanger = /立即发表|马上发表|立刻发表/.test(confText);
      const gateHasTimerWord = /定时|将于|自动发表|群发通知/.test(confText);
      ev("confirm-gate", { hasTime: gateHasTime, hasTimerWord: gateHasTimerWord, danger: gateDanger, snippet: confText.slice(0, 150) });
      await stepShot(page, "11-confirm-gate");
      if (!confText || gateDanger || !gateHasTimerWord) {
        await realClick("取消", "闸门拦截取消发表");
        await sleep(1500);
        result.ok = false;
        result.result = "schedule-gate-blocked";
        result.note = `安全闸门拦截：确认弹窗文案异常（未显示定时/群发通知文案，或出现「立即发表」），已自动取消，未发表（草稿保留）。`;
        console.log("EGO_RESULT " + JSON.stringify(result));
        await task.finish({ keep: [] });
        return;
      }

      if (CONFIG.mode === "schedule-dry") {
        // 干跑：全链路走到确认弹窗（闸门已验证定时文案），最后取消，不占额度
        await realClick("取消", "干跑取消发表");
        await sleep(1500);
        result.ok = true;
        result.result = "schedule-dry-ok";
        result.verify = { gate_has_time: gateHasTime, gate_text: confText.slice(0, 200) };
        result.note = `干跑全链路 OK：定时 ${CONFIG.schedule_day_label} ${CONFIG.schedule_time} 已设置，确认弹窗已显示定时文案，已取消未发表。`;
        console.log("EGO_RESULT " + JSON.stringify(result));
        await task.finish({ keep: [] });
        return;
      }

      // 真确认（真实点击）
      const confBtn = /继续发表/.test(confText) ? "继续发表" : (/确认发表/.test(confText) ? "确认发表" : "确认");
      const conf = await realClick(confBtn, "确认定时发表");
      ev("confirm-clicked", { btn: confBtn, ok: conf });
      await sleep(4000);
      await stepShot(page, "12-scheduled");

      // 核验：平台 API 查最新文章 is_timer=1（拿不到 token 就退回页面文案）
      let apiCheck = null;
      try {
        apiCheck = await page.evaluate(async (wantTitle) => {
          const w = window;
          const tok = (w.wx && w.wx.commonData && w.wx.commonData.data && w.wx.commonData.data.t)
            || ((location.href.match(/token=(\d+)/) || [])[1]);
          if (!tok) return { token: null };
          const r = await fetch(`/cgi-bin/appmsg?action=list_ex&begin=0&count=8&token=${tok}&lang=zh_CN&f=json&ajax=1`, { credentials: "include" });
          const j = await r.json();
          const list = (j.app_msg_list || j.app_msg_ext_list || []).map((a) => ({
            title: a.title, is_timer: a.is_timer, timer_time: a.timer_time || null }));
          const key = (wantTitle || "").slice(0, 8);
          const hit = list.find((a) => (a.title || "").includes(key)) || null;
          return { token: tok, hit };
        }, CONFIG.title).catch((e) => ({ err: String(e) }));
      } catch (e) { apiCheck = { err: String(e) }; }
      ev("api-verify", apiCheck || {});
      const apiOk = !!(apiCheck && apiCheck.hit && String(apiCheck.hit.is_timer) === "1");

      const verifyText = await page.evaluate(() =>
        (document.body.innerText || "").slice(0, 3000)).catch(() => "");
      const toastOk = /定时发表成功|已定时|定时内容将在|发表成功/.test(verifyText);

      // 兜底核验（2026-12-24）：list_ex API 拿不到 is_timer 时，回首页「定时发表」列表核对标题+时间
      let homeOk = false;
      if (!apiOk && !toastOk) {
        try {
          await page.goto("https://mp.weixin.qq.com", { timeout: 30000 });
          await sleep(2500);
          await page.evaluate(() => {
            const els = Array.from(document.querySelectorAll("a, span, div, button")).filter((e) => (e.innerText || "").trim() === "显示全部" && e.getBoundingClientRect().width > 0);
            if (els.length) els[els.length - 1].click();
          }).catch(() => {});
          await sleep(1500);
          const seg = await page.evaluate(() => {
            const t = (document.body.innerText || "").replace(/\n+/g, " | ");
            const i = t.indexOf("定时发表"), j = t.indexOf("近期发表");
            return i >= 0 ? t.slice(i, j > i ? j : i + 4000) : "";
          }).catch(() => "");
          homeOk = !!seg && seg.includes((CONFIG.title || "").slice(0, 12)) && seg.includes(CONFIG.schedule_time);
          ev("home-sched-verify", { ok: homeOk });
        } catch (e) { ev("home-sched-verify-err", { e: String(e).slice(0, 80) }); }
      }
      result.verify = { api_ok: apiOk, api: apiCheck, toast_ok: toastOk, home_ok: homeOk };
      result.ok = apiOk || toastOk || homeOk;
      result.result = result.ok ? "scheduled" : "scheduled-unverified";
      result.note = apiOk
        ? `定时发表成功（API 核验 is_timer=1，timer=${apiCheck.hit.timer_time}）`
        : toastOk ? "定时发表成功（页面提示）"
        : homeOk ? `定时发表成功（首页定时发表列表核对到标题+${CONFIG.schedule_time}）`
        : "已确认发表但未核验到 is_timer，请到发表记录核对（绝不重复发）";
      console.log("EGO_RESULT " + JSON.stringify(result));
      await task.finish({ keep: [] });
      return;
    }

    result.ok = saved && !!filled.title;
    result.result = saved ? "draft-ok" : "draft-unverified";
    result.note = "文章草稿已保存（排版正文+原创声明+合集长期主义+创作来源+原文链接+文末小程序卡片+结尾文字），未点任何发表按钮";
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
