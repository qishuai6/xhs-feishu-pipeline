#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
长文 -> 小红书图文（3:4 多页 PNG）

用法:
  python3 render.py --input note.md --out ../out/demo
  python3 render.py --input note.md --out ../out/demo --style magazine
  python3 render.py --input note.md --out ../out/demo --style dark --kicker "长期主义 · 05"

输入 markdown 约定:
  # 大字标题          -> 封面主标题（可写多行，用 \n 或空行分隔）
  > 导语一句话        -> 封面副标题
  其余段落            -> 正文，自动分页
  支持 **加粗**  和  ==高亮==
  以 - 开头的行      -> 列表项

输出:
  out/page-01.png ...  1080x1440
  out/meta.json        页数与文件清单，供发布端读取
"""

import argparse
import json
import re
import sys
from pathlib import Path
from string import Template

from PIL import Image
from playwright.sync_api import sync_playwright

W, H = 1080, 1440
PAD_X = 96
PAD_TOP = 100
PAD_BOTTOM = 96
TOPLINE_H = 60
FOOT_H = 44
CONTENT_W = W - PAD_X * 2          # 888
CONTENT_H = H - PAD_TOP - PAD_BOTTOM - TOPLINE_H - FOOT_H  # 1140（.content flex:1 实际可用的高度：页高减去上下 padding、页眉 60、页脚 44）
DSF = 2                             # 先 2 倍渲染再降采样，字更锐

# ---------------------------------------------------------------- 风格

STYLES = {
    "minimal": {
        "bg": "#FDFDFB", "fg": "#1B1B1B", "muted": "#8C8C8C", "line": "#E6E6E2",
        "accent": "#E2452F", "hl": "#FFE27A",
        "font": "'PingFang SC','Hiragino Sans GB','STHeiti',system-ui,sans-serif",
        "title_font": "'PingFang SC','Hiragino Sans GB','STHeiti',sans-serif",
        "fs": 34, "lh": 1.95, "title_weight": 800, "quote_bg": "#F5F4EF",
        "tbl_head": "rgba(27,27,27,0.06)",
    },
    "magazine": {
        "bg": "#F6F1E6", "fg": "#22201C", "muted": "#8A8073", "line": "#D8CFBC",
        "accent": "#A63B2A", "hl": "#E9C87A",
        "font": "'PingFang SC','Hiragino Sans GB','STHeiti',system-ui,sans-serif",
        "title_font": "'Songti SC','STSong',serif",
        "fs": 34, "lh": 2.0, "title_weight": 700, "quote_bg": "#EFE7D6",
        "tbl_head": "rgba(34,32,28,0.07)",
    },
    "dark": {
        "bg": "#141414", "fg": "#EDEBE6", "muted": "#7E7B76", "line": "#2E2C29",
        "accent": "#E8503A", "hl": "#6E5A1F",
        "font": "'PingFang SC','Hiragino Sans GB','STHeiti',system-ui,sans-serif",
        "title_font": "'PingFang SC','Hiragino Sans GB','STHeiti',sans-serif",
        "fs": 34, "lh": 1.95, "title_weight": 700, "quote_bg": "#1F1E1C",
        "tbl_head": "rgba(237,235,230,0.10)",
    },
    # 白底信息图风（2026-12-08，色值实测自参考信息图）：内容页白底黑字，
    # 小节标题=彩色分组药丸（青/金/紫/橄榄/蓝/灰轮换），强调蓝、警示红；封面仍用深色大字
    "light": {
        "bg": "#FFFFFF", "fg": "#333333", "muted": "#999A9C", "line": "#C9CCCE",
        "accent": "#386B9E", "hl": "rgba(56,107,158,0.15)",
        "font": "'PingFang SC','Hiragino Sans GB','STHeiti',system-ui,sans-serif",
        "title_font": "'PingFang SC','Hiragino Sans GB','STHeiti',system-ui,sans-serif",
        "fs": 34, "lh": 1.9, "title_weight": 800, "quote_bg": "#F4F6F8",
        "tbl_head": "rgba(51,51,51,0.06)",
        "warn_red": "#B32224",
        "pill_colors": ["#2E7A77", "#C08A3F", "#7E6BA8", "#6E7F45", "#386B9E", "#9AA0A5"],
        "extra_css": (
            ".h2{display:inline-block;border-left:none;border-radius:14px;"
            "padding:12px 30px;color:#FCFBF7;margin:44px 0 26px}"
            ".t-main strong{color:$accent}"
            ".p.list .bu{color:$warn_red}"
        ),
    },
    # light 封面专用深色配色（内部用，不在 CLI 暴露）
    "light_cover": {
        "bg": "#1E1D1B", "fg": "#F0ECDF", "muted": "rgba(240,236,223,0.62)",
        "line": "rgba(240,236,223,0.26)",
        "accent": "#F0ECDF", "hl": "rgba(240,236,223,0.22)",
        "font": "'PingFang SC','Hiragino Sans GB','STHeiti',system-ui,sans-serif",
        "title_font": "'PingFang SC','Hiragino Sans GB','STHeiti',system-ui,sans-serif",
        "fs": 34, "lh": 1.95, "title_weight": 800, "quote_bg": "rgba(255,255,255,0.07)",
        "tbl_head": "rgba(240,236,223,0.10)",
        "extra_css": ".h2{display:inline-block;border-left:none;border-radius:14px;"
                     "padding:12px 30px;color:#FCFBF7;margin:44px 0 26px}",
    },
    # 深色卡片风：整篇统一一个深色底，颜色在笔记之间轮换（001 蓝→002 绿→003 红→004 黑）
    # 2026-12-04 用户要求：全部无衬线体，标题粗体重感、正文 regular
    "card": {
        "bg": "#2B3D6E",
        "fg": "#F0ECDF", "muted": "rgba(240,236,223,0.62)",
        "line": "rgba(240,236,223,0.26)",
        "accent": "#F0ECDF", "hl": "rgba(240,236,223,0.22)",
        "font": "'PingFang SC','Hiragino Sans GB','STHeiti',system-ui,sans-serif",
        "title_font": "'PingFang SC','Hiragino Sans GB','STHeiti',system-ui,sans-serif",
        "fs": 34, "lh": 1.95, "title_weight": 800, "quote_bg": "rgba(255,255,255,0.07)",
        "tbl_head": "rgba(240,236,223,0.10)",
        "bg_cycle": ["#2B3D6E", "#2E4A3D", "#682A34", "#1E1D1B"],  # 蓝/绿/红/黑
    },
}

CSS_TMPL = Template("""
*{margin:0;padding:0;box-sizing:border-box;-webkit-font-smoothing:antialiased}
html,body{width:${W}px;height:${H}px;overflow:hidden}
.page{width:${W}px;height:${H}px;position:relative;background:$bg;color:$fg;
  padding:${PAD_TOP}px ${PAD_X}px ${PAD_BOTTOM}px;display:flex;flex-direction:column;
  font-family:$font}
#m{width:${CONTENT_W}px;padding-bottom:2px;overflow:hidden}

/* ---------- 正文 ---------- */
.p{font-size:${fs}px;line-height:${lh};letter-spacing:.015em;margin-bottom:32px;
   text-align:left}
.p:last-child{margin-bottom:0}
.p.list{padding-left:34px;text-indent:-34px;margin-bottom:22px}
.p.list .bu{color:$accent;font-weight:700;margin-right:8px}
quote-block{display:block}
.q{background:$quote_bg;border-left:5px solid $accent;padding:30px 34px;margin:8px 0 34px;
   font-size:${fs_q}px;line-height:1.85;color:$fg}
.tbl{width:100%;border-collapse:collapse;margin:10px 0 34px;font-size:${fs_tbl}px;
     line-height:1.5;letter-spacing:.01em}
.tbl th{background:$tbl_head;color:$fg;font-weight:700;text-align:left;padding:16px 18px;
        border-bottom:2px solid $line}
.tbl td{color:$fg;padding:14px 18px;border-bottom:1px solid $line;vertical-align:top}
.tbl tr:last-child td{border-bottom:none}
.tbl td:first-child,.tbl th:first-child{padding-left:4px}

/* ---------- 信息图化：步骤条 / 数字卡片 / 对比链 ---------- */
.step{display:flex;align-items:flex-start;gap:22px;margin:0 0 26px}
.stepnum{flex:none;width:64px;height:64px;border-radius:50%;background:$accent;
  color:$bg;font-weight:800;font-size:30px;display:flex;align-items:center;
  justify-content:center;letter-spacing:.02em}
.stepbody{flex:1;font-size:${fs}px;line-height:1.8;padding-top:6px}
.tiles{display:flex;gap:20px;margin:6px 0 34px;flex-wrap:wrap}
.tiles .tile{flex:1;min-width:200px;background:$quote_bg;border-radius:16px;
  padding:28px 30px 24px;text-align:left}
.tiles .tv{font-size:58px;font-weight:800;color:$accent;line-height:1.1;
  font-variant-numeric:tabular-nums;letter-spacing:-.01em}
.tiles .tl{font-size:24px;color:$muted;margin-top:12px;line-height:1.5}
.chain{display:flex;align-items:center;flex-wrap:wrap;gap:14px;margin:6px 0 34px}
.chain .chip{background:$quote_bg;border:1.5px solid $line;border-radius:14px;
  padding:16px 26px;font-size:${fs_c}px;font-weight:600;color:$fg}
.chain .lt{color:$accent;font-weight:800;font-size:${fs_lt}px}
.h2{font-size:44px;line-height:1.55;font-weight:700;letter-spacing:-.005em;
   margin:46px 0 28px;padding-left:24px;border-left:7px solid $accent}
.content>.h2:first-child{margin-top:0}
strong{font-weight:700}
.hl{background:linear-gradient(transparent 62%,$hl 62%);font-weight:600;padding:0 2px}
.u{background:linear-gradient(transparent 88%,$accent 88%,$accent 94%,transparent 94%)}

/* ---------- 页眉页脚 ---------- */
.topline{height:${TOPLINE_H}px;display:flex;justify-content:flex-end;align-items:flex-start}
.pg{font-size:22px;letter-spacing:.12em;color:$muted;font-variant-numeric:tabular-nums}
.content{flex:1;overflow:hidden}
.foot{height:44px;display:flex;justify-content:space-between;align-items:flex-end;
  font-size:19px;letter-spacing:.08em;color:$muted}
.foot .bar{width:44px;height:2px;background:$line;display:block}

/* ---------- 封面 ---------- */
.cover{flex:1;display:flex;flex-direction:column}
.kicker{display:flex;align-items:center;gap:14px;font-size:23px;letter-spacing:.18em;
  color:$muted}
.kicker i{display:block;width:36px;height:3px;background:$accent;margin-top:-1px}
.cover-mid{flex:1;display:flex;flex-direction:column;justify-content:center;padding-bottom:60px}
.t-main{font-family:$title_font;line-height:1.32;font-weight:${tw};
   letter-spacing:-.02em;color:$fg}
.t-sub{font-weight:500;line-height:1.75;color:$muted;margin-top:26px;letter-spacing:.005em}
.t-sub2{font-weight:700;line-height:1.4;color:$fg;margin-top:30px;letter-spacing:.01em}
.rule{width:96px;height:4px;background:$accent;margin:44px 0 0}
.lead{font-size:29px;line-height:1.85;color:$muted;margin-top:34px;max-width:820px}
.cover-foot{display:flex;justify-content:space-between;align-items:flex-end;font-size:22px;
  color:$muted;letter-spacing:.06em}

/* ---------- 结尾页 ---------- */
.end-mid{height:100%;display:flex;flex-direction:column;justify-content:center}
.end-tag{font-size:24px;letter-spacing:.2em;color:$accent;margin-bottom:36px}
.end-big{font-family:$title_font;font-size:58px;line-height:1.5;font-weight:700;letter-spacing:.01em}
.end-sub{font-size:30px;line-height:1.9;color:$muted;margin-top:44px}
""")

# ---------------------------------------------------------------- 文本处理

def md_to_html(text: str) -> str:
    """行内标记转 HTML"""
    s = (text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;"))
    s = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", s)
    s = re.sub(r"==(.+?)==", r'<span class="hl">\1</span>', s)
    s = s.replace("\n", "<br>")
    return s


def parse_input(raw: str):
    lines = [l.rstrip() for l in raw.replace("\r\n", "\n").split("\n")]
    title_parts, lead, blocks, buf = [], "", [], []
    mode = "pre"

    def flush():
        nonlocal buf
        if buf:
            blocks.append(("p", "\n".join(buf).strip()))
            buf = []

    for ln in lines:
        s = ln.strip()
        if not s:
            if mode == "pre":
                continue
            flush()
            continue
        if s.startswith("# ") and mode == "pre":
            title_parts.append(s[2:].strip())
            continue
        if s.startswith("> ") and mode == "pre":
            lead = (lead + " " + s[2:].strip()).strip()
            continue
        mode = "body"
        if s.startswith("## "):
            flush()
            blocks.append(("h2", s[3:].strip()))
            continue
        if s.startswith(("- ", "· ", "• ")):
            flush()
            blocks.append(("list", s[2:].strip()))
            continue
        m_oli = re.match(r"^(\d{1,2})[.、)）]\s+(.*)", s)
        if m_oli:
            flush()
            blocks.append(("oli", m_oli.group(2).strip()))
            continue
        if s.startswith("> "):
            flush()
            blocks.append(("q", s[2:].strip()))
            continue
        buf.append(s)
    flush()
    return "\n".join(title_parts).strip(), lead, blocks


_TABLE_ROW = re.compile(r"^\|(.+)\|\s*$")
_TABLE_SEP = re.compile(r"^\|[\s:|-]+\|\s*$")


def _rows_from(lines):
    rows = []
    for l in lines:
        l = l.strip()
        if not l or _TABLE_SEP.match(l):
            continue
        cells = [c.strip() for c in _TABLE_ROW.match(l).group(1).split("|")]
        rows.append(cells)
    return rows


NUM_HIT = re.compile(r"[+-]?\d+(?:\.\d+)?\s*(?:%|个百分点|pp|亿|万|倍|天|日|个月|年|人|美元|元)")


def promote_visual_blocks(blocks):
    """信息图化检测：数字密集的短段 → stat 卡片行；A＜B＜C 对比链 → chain chips。"""
    out = []
    for kind, text in blocks:
        if kind != "p":                      # table 块的 text 是 list，必须跳过
            out.append((kind, text))
            continue
        flat = text.replace("\n", " ").strip()
        nums = NUM_HIT.findall(flat)
        # chain：≥3 段的 ＜/< 比较链，各段短
        if ("＜" in flat or flat.count(" < ") >= 2) and flat.count("<") + flat.count("＜") >= 2:
            segs = [x.strip(" 。；;") for x in re.split(r"\s*[＜<]\s*", flat) if x.strip()]
            if len(segs) >= 3 and all(len(x) <= 22 for x in segs):
                out.append(("chain", " < ".join(segs)))
                continue
        # stat：数字卡片行。只认「短数据段」：全文 ≤60 字、按标点切出的每段 ≤14 字、
        # 且段内不含叙述性字眼（已/都在/以来…）——叙述句保持文字排版，不拆卡
        if len(nums) >= 2 and len(flat) <= 60 and kind == "p":
            segs = [x.strip(" 。；;，,") for x in re.split(r"[；;。]|，(?=.*\d)", flat) if x.strip()]
            narr = ("已", "都在", "以来", "的话", "要是", "后来", "当时")
            segs = [x for x in segs
                    if NUM_HIT.search(x) and len(x) <= 14 and not any(w in x for w in narr)]
            if len(segs) >= 2:
                out.append(("stat", " | ".join(segs)))
                continue
        out.append((kind, text))
    return out


def parse_tables(blocks):
    """把段落块里的表格行（即使与正文紧贴）提取成 table 块：rows=[[c,...],...]，首行为表头。"""
    out = []
    for kind, text in blocks:
        if kind != "p" or "|" not in text:
            out.append((kind, text))
            continue
        lines = text.split("\n")
        is_tbl = [bool(_TABLE_ROW.match(l) or _TABLE_SEP.match(l)) for l in lines if l.strip()]
        if not any(is_tbl):
            out.append((kind, text))
            continue
        # 行级拆分：收集连续表格行段；与正文混排时各自成块
        cur_text, cur_tbl, flushed = [], [], False
        for l in lines:
            if _TABLE_ROW.match(l) or _TABLE_SEP.match(l):
                flushed = False
                cur_tbl.append(l)
            else:
                if cur_tbl:
                    rows = _rows_from(cur_tbl)
                    if len(rows) >= 2:
                        out.append(("table", rows))
                    else:
                        cur_text.extend(cur_tbl)
                    cur_tbl = []
                cur_text.append(l)
        if cur_tbl:
            rows = _rows_from(cur_tbl)
            if len(rows) >= 2:
                out.append(("table", rows))
            else:
                cur_text.extend(cur_tbl)
        rest = [x for x in cur_text if x.strip()]
        if rest:
            out.append(("p", "\n".join(rest)))
    return out


_PILL_COLORS = None
_PILL_CTR = [0]
_OLI_CTR = [0]


def reset_oli():
    _OLI_CTR[0] = 0


def set_pill_colors(colors):
    global _PILL_COLORS
    _PILL_COLORS = colors or None


def reset_pills():
    _PILL_CTR[0] = 0


SENT_SPLIT = re.compile(r"(?<=[。！？!?；;])")


def to_units(blocks):
    """切成最小排版单元：段落按句切（可在句子间断页），列表/引用/小标题/表格/oli/stat/chain
    整体不可分。返回 (kind, text, pid)，同一段的句子共享 pid，渲染时再合并回整段。"""
    units, pid = [], 0
    for kind, text in blocks:
        if kind in ("list", "q", "h2", "oli", "stat", "chain", "table"):
            pid += 1
            units.append((kind, text, f"s{pid}"))
            continue
        for para in text.split("\n"):
            para = para.strip()
            if not para:
                continue
            pid += 1
            for sent in SENT_SPLIT.split(para):
                if sent.strip():
                    units.append(("p", sent.strip(), f"p{pid}"))
    return units


def unit_html(kind, text):
    if kind == "list":
        return f'<div class="p list"><span class="bu">—</span>{md_to_html(text)}</div>'
    if kind == "q":
        return f'<div class="q">{md_to_html(text)}</div>'
    if kind == "h2":
        style = ""
        if _PILL_COLORS:
            c = _PILL_COLORS[_PILL_CTR[0] % len(_PILL_COLORS)]
            _PILL_CTR[0] += 1
            style = f' style="background:{c};color:#FCFBF7"'
        return f'<div class="h2"{style}>{md_to_html(text)}</div>'
    if kind == "oli":
        n = _OLI_CTR[0] + 1
        _OLI_CTR[0] += 1
        return (f'<div class="step"><span class="stepnum">{n:02d}</span>'
                f'<div class="stepbody">{md_to_html(text)}</div></div>')
    if kind == "stat":
        tiles = []
        for seg in (text or "").split(" | "):
            m_num = re.search(r"[+-]?\d+(?:\.\d+)?\s*(?:%|个百分点|pp|亿|万|倍|天|日|个月|年|人|美元|元)?", seg)
            if not m_num:
                continue
            val = m_num.group(0).strip()
            label = (seg[:m_num.start()] + seg[m_num.end():]).strip(" ：:，,。") or "—"
            tiles.append(f'<div class="tile"><div class="tv">{md_to_html(val)}</div>'
                         f'<div class="tl">{md_to_html(label)}</div></div>')
        return f'<div class="tiles">{"".join(tiles)}</div>'
    if kind == "chain":
        parts = [x.strip() for x in (text or "").split(" < ")]
        chips = "".join(f'<span class="chip">{md_to_html(x)}</span>'
                        + ('<span class="lt">&lt;</span>' if i < len(parts) - 1 else "")
                        for i, x in enumerate(parts))
        return f'<div class="chain">{chips}</div>'
    if kind == "table":
        header, rows = text[0], text[1:]
        th = "".join(f"<th>{md_to_html(c)}</th>" for c in header)
        trs = "".join("<tr>" + "".join(f"<td>{md_to_html(c)}</td>" for c in r) + "</tr>" for r in rows)
        return f'<table class="tbl"><thead><tr>{th}</tr></thead><tbody>{trs}</tbody></table>'
    return f'<div class="p">{md_to_html(text)}</div>'


def render_units(items):
    """把单元渲染成 HTML：同一段落的连续句子合并回一个 <p>，保证断页不断段。"""
    out, i, n = [], 0, len(items)
    while i < n:
        kind, text, pid = items[i]
        if kind != "p":
            out.append(unit_html(kind, text))
            i += 1
            continue
        buf, j = [], i
        while j < n and items[j][0] == "p" and items[j][2] == pid:
            buf.append(items[j][1])
            j += 1
        out.append(f'<div class="p">{md_to_html("".join(buf))}</div>')
        i = j
    return "".join(out)


def paginate(page, units, css):
    """贪心装页：逐单元塞入并实测高度，溢出就翻页。
    另外保证小标题后面至少跟得下 2 行正文，否则整体推到下一页。"""
    page.set_content(
        f'<!doctype html><html><head><meta charset="utf-8"><style>{css}</style></head>'
        f'<body><div class="page"><div class="content"><div id="m"></div></div></div></body></html>'
    )

    def measure(items):
        page.eval_on_selector("#m", "(el,h)=>{el.innerHTML=h}", render_units(items))
        return page.eval_on_selector("#m", "el=>el.scrollHeight")

    pages, cur, h_cur = [], [], 0
    MIN_AFTER_H2 = 440
    for unit in units:
        if unit[0] == "h2" and cur and (CONTENT_H - h_cur) < MIN_AFTER_H2:
            pages.append(cur)
            cur, h_cur = [], 0
        cand = cur + [unit]
        h = measure(cand)
        if h > CONTENT_H and len(cand) > 1:
            pages.append(cur)
            cur = [unit]
            h_cur = measure(cur)
        else:
            cur, h_cur = cand, h
    if cur:
        pages.append(cur)
    for i in range(len(pages) - 1):
        while len(pages[i]) > 1 and pages[i][-1][0] == "h2":
            pages[i + 1].insert(0, pages[i].pop())
    return pages


# ---------------------------------------------------------------- 组页

def css_for(style_key, fs_override=None, bg_override=None):
    st = STYLES[style_key]
    fs = fs_override or st["fs"]
    return CSS_TMPL.substitute(
        W=W, H=H, PAD_TOP=PAD_TOP, PAD_X=PAD_X, PAD_BOTTOM=PAD_BOTTOM,
        CONTENT_W=CONTENT_W, TOPLINE_H=TOPLINE_H,
        bg=bg_override or st["bg"], fg=st["fg"], muted=st["muted"], line=st["line"],
        accent=st["accent"], hl=st["hl"], font=st["font"], title_font=st["title_font"],
        quote_bg=st["quote_bg"],
        tbl_head=st.get("tbl_head", "rgba(0,0,0,0.05)"),
        fs=fs, fs_q=fs - 2, fs_tbl=fs - 7, fs_c=fs - 4, fs_lt=fs - 2,
        lh=st["lh"], tw=st["title_weight"],
        title_fs=title_size("")[0],
    ) + st.get("extra_css", "").replace("$accent", st["accent"]).replace("$warn_red", st.get("warn_red", "#B32224"))


def note_color_index(input_path, cycle_len):
    """由笔记目录名稳定决定本篇用第几个颜色：
    数字前缀优先（001→0、002→1、003→2……），无前缀则用目录名的稳定哈希。
    同一篇永远同一色，重渲染不变。"""
    import hashlib
    d = Path(input_path).resolve().parent.name
    m = re.match(r"^(\d+)", d)
    if m:
        return (int(m.group(1)) - 1) % max(cycle_len, 1)
    return int(hashlib.md5(d.encode("utf-8")).hexdigest(), 16) % max(cycle_len, 1)


def note_css(style_key, color_idx, fs_override=None):
    """card 风格整篇统一一个背景色（由笔记目录名轮换决定）。其余风格单色。"""
    st = STYLES[style_key]
    cycle = st.get("bg_cycle")
    if not cycle:
        return css_for(style_key, fs_override)
    return css_for(style_key, fs_override, bg_override=cycle[color_idx % len(cycle)])


def title_size(title):
    n = max((len(x) for x in title.split("\n") if x), default=6)
    if n <= 8:
        return 112, 1.26
    if n <= 12:
        return 96, 1.3
    if n <= 16:
        return 82, 1.34
    return 68, 1.4


MAX_MAIN_FS = 150          # 封面主标题字号上限
MAIN_LINE_H = 1.22         # 大字号折行时的紧凑行高


PUNCT = "，。：、！？；,%）】》」‘’"
LATIN_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9.:%±]*|.", re.S)


def _tokens(title):
    """切成原子 token：连续拉丁/数字串（ETF、6.49%、41%）不可切开。
    每个 token 记 (文本, 显示宽度)：拉丁/数字按 0.6 汉字宽折算。"""
    out = []
    for m in LATIN_RE.finditer(title):
        s = m.group(0)
        w = len(s) * (0.6 if s[0].isascii() and not s[0].isspace() else 1.0)
        out.append([s, w])
    return out


def split_title_lines(title):
    """主标题折行：原子 token 不切开（ETF/6.49% 保持完整），标点断行优先，
    行宽按真实显示宽度均衡，字号尽量大（≤150px），最多 3 行。"""
    toks = _tokens(title or "标题")
    n = len(toks)
    total_w = sum(w for _, w in toks)
    # 2026-12-23：≤8 字（主标题上限）优先单行，避免 7 字标题被拦腰拆词（「指数基/金就够了」）
    rows = max(1, min(3, -(-int(total_w) // 8)))   # 按宽度折算行数
    target = total_w / rows

    def widths_of(cuts):
        ws, acc = [], 0.0
        for i, (_, w) in enumerate(toks):
            acc += w
            if i in cuts or i == n - 1:
                ws.append(acc); acc = 0.0
        return ws

    def cost(cuts):
        ws = widths_of(cuts)
        c = sum((x - target) ** 2 for x in ws) * 10
        c += (max(ws) - min(ws)) ** 2 * 8
        for i in cuts:                       # cuts[i]=在第 i 个 token 后断行
            if toks[i][0][-1] in PUNCT:      # 断在标点后：好（2026-12-23 加强：优先不在词中拆行）
                c -= 250
            if i + 1 < n and toks[i + 1][0][0] in PUNCT:  # 行首标点：差
                c += 200
        return c

    best_cuts, best_cost = None, None
    import itertools
    for cuts in itertools.combinations(range(n - 1), rows - 1):
        c = cost(cuts)                        # 组合数 ≤C(19,2)≈171，全量算分
        if best_cost is None or c < best_cost:
            best_cuts, best_cost = cuts, c
    if best_cuts is None:                    # 兜底：按 token 均衡切
        base, extra = n // rows, n % rows
        best_cuts, i = [], 0
        for k in range(rows - 1):
            i += base + (1 if k < extra else 0)
            best_cuts = best_cuts + (i - 1,)
    # 组装行与字号
    lines, cur = [], ""
    for i, (s, _) in enumerate(toks):
        cur += s
        if i in best_cuts or i == n - 1:
            lines.append(cur); cur = ""
    widest = max(widths_of(best_cuts))
    fs = min(MAX_MAIN_FS, int(CONTENT_W / widest * 0.94))
    return lines, fs


def cover_html(st, title, lead, kicker, author, css):
    lines = [l for l in title.split("\n") if l.strip()]
    # 2026-12-08 用户要求：主标题只放最核心的短钩子（大字折行），其余 # 行做副标题（中字号）
    parts = []
    for i, l in enumerate(lines):
        if i == 0:
            tl, fs = split_title_lines(l)
            for seg in tl:
                parts.append(f'<div class="t-main" style="font-size:{fs}px;line-height:{MAIN_LINE_H}">'
                             f'{md_to_html(seg)}</div>')
        else:
            # 副标题：中字号粗体，一行放不下自动缩
            sub_fs = max(40, min(52, int(CONTENT_W / max(len(l), 1) * 0.96)))
            parts.append(f'<div class="t-sub2" style="font-size:{sub_fs}px">{md_to_html(l)}</div>')
    t = "".join(parts)
    kick = f'<div class="kicker"><i></i>{md_to_html(kicker)}</div>' if kicker else "<div></div>"
    lead_html = f'<div class="lead">{md_to_html(lead)}</div>' if lead else ""
    return f"""<!doctype html><html><head><meta charset="utf-8"><style>{css}</style></head><body>
<div class="page"><div class="cover">
{kick}
<div class="cover-mid">{t}<div class="rule"></div>{lead_html}</div>
<div class="cover-foot"><span>{md_to_html(author)}</span><span>01</span></div>
</div></div></body></html>"""


COVER_W, COVER_H = 1080, 460      # 公众号横版封面 2.35:1
COVER_PAD_X, COVER_PAD_Y = 64, 42


def fit_hcover_title(text, max_w=None):
    """横版封面主标题：按宽度自适应 1~2 行，字号上限 96px。"""
    max_w = max_w or (COVER_W - COVER_PAD_X * 2)
    toks = _tokens(text or "标题")
    wid = [w for _, w in toks]
    total = sum(wid)
    # 1 行放得下且字号够大
    fs1 = min(96, int(max_w / max(total, 1) * 0.96))
    if fs1 >= 64:
        return [text], fs1
    # 2 行：找最均衡的切点
    best_i, best_w = 1, total
    for i in range(1, len(toks)):
        w = max(sum(wid[:i]), sum(wid[i:]))
        if w < best_w:
            best_w, best_i = w, i
    l1 = "".join(s for s, _ in toks[:best_i])
    l2 = "".join(s for s, _ in toks[best_i:])
    fs2 = min(70, int(max_w / max(best_w, 1) * 0.96))   # 2026-12-23：两行主标题压到 70px，避免横版封面(460高)溢出
    return [l1, l2], fs2


def wechat_cover_html(title, lead, kicker, author, css):
    """公众号横版封面（2.35:1，1080×460）：与卡片封面同配色/同字体。
    第 1 个 # 行=主标题大字，后续 # 行=副标题，> 行=导语小字。"""
    lines = [l for l in title.split("\n") if l.strip()]
    main = lines[0] if lines else "标题"
    subs = lines[1:]
    tl, fs = fit_hcover_title(main)
    parts = [f'<div class="t-main" style="font-size:{fs}px;line-height:1.16">{md_to_html(seg)}</div>'
             for seg in tl]
    for l in subs:
        sub_fs = max(26, min(40, int((COVER_W - COVER_PAD_X * 2) / max(len(l), 1) * 0.96)))
        parts.append(f'<div class="wcov-sub" style="font-size:{sub_fs}px">{md_to_html(l)}</div>')
    if lead:
        parts.append(f'<div class="wcov-lead">{md_to_html(lead)}</div>')
    kick = f'<div class="kicker"><i></i>{md_to_html(kicker)}</div>' if kicker else "<div></div>"
    fg = STYLES["light_cover"]["fg"]
    muted = STYLES["light_cover"]["muted"]
    override = f"""
html,body{{width:{COVER_W}px;height:{COVER_H}px;overflow:hidden}}
.page{{width:{COVER_W}px;height:{COVER_H}px;padding:{COVER_PAD_Y}px {COVER_PAD_X}px}}
.wcov-mid{{flex:1;display:flex;flex-direction:column;justify-content:center;padding:2px 0 0}}
.wcov-sub{{font-weight:700;line-height:1.32;color:{fg};margin-top:14px;letter-spacing:.01em}}
.wcov-lead{{font-size:25px;line-height:1.45;color:{muted};margin-top:12px}}
.page .kicker{{font-size:20px}}
.page .cover-foot{{font-size:18px}}
"""
    return f"""<!doctype html><html><head><meta charset="utf-8"><style>{css}\n{override}</style></head><body>
<div class="page"><div class="cover">
{kick}
<div class="wcov-mid">{''.join(parts)}</div>
<div class="cover-foot"><span>{md_to_html(author)}</span><span>公众号封面</span></div>
</div></div></body></html>"""


def body_html(units, page_no, total, css, author):
    inner = render_units(units)
    return f"""<!doctype html><html><head><meta charset="utf-8"><style>{css}</style></head><body>
<div class="page">
<div class="topline"><span class="pg">{page_no:02d} / {total:02d}</span></div>
<div class="content">{inner}</div>
<div class="foot"><span>{md_to_html(author)}</span><span class="bar"></span></div>
</div></body></html>"""


def end_html(closing, page_no, total, css, author, kicker):
    return f"""<!doctype html><html><head><meta charset="utf-8"><style>{css}</style></head><body>
<div class="page">
<div class="topline"><span class="pg">{page_no:02d} / {total:02d}</span></div>
<div class="content"><div class="end-mid">
<div class="end-tag">{md_to_html(kicker or '写在最后')}</div>
<div class="end-big">{md_to_html(closing)}</div>
</div></div>
<div class="foot"><span>{md_to_html(author)}</span><span class="bar"></span></div>
</div></body></html>"""


# ---------------------------------------------------------------- 主流程

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True, help="长文 markdown")
    ap.add_argument("--out", required=True, help="输出目录")
    ap.add_argument("--style", default="light", choices=["card", "minimal", "magazine", "dark", "light"])
    ap.add_argument("--kicker", default="", help="封面左上小标签 / 结尾页小标签")
    ap.add_argument("--author", default="署名")
    ap.add_argument("--closing", default="", help="结尾页大字，留空则不生成结尾页")
    ap.add_argument("--lead", default="", help="覆盖封面导语")
    ap.add_argument("--title", default="", help="覆盖封面标题")
    ap.add_argument("--fs", type=int, default=None, help="正文字号，默认 34（2026-12-23 从 40 下调）；想更小可传 30-32")
    args = ap.parse_args()

    raw = Path(args.input).read_text(encoding="utf-8")
    title, lead, blocks = parse_input(raw)
    blocks = parse_tables(blocks)
    blocks = promote_visual_blocks(blocks)
    title = args.title or title or "无标题"
    lead = args.lead or lead
    units = to_units(blocks)
    if not units:
        sys.exit("正文为空，检查输入文件格式")

    css = css_for(args.style, args.fs)
    # 2026-12-18 修：light 正文实际用 light_cover 的 CSS 渲染（lh 1.95），分页测量须用同一份，
    # 否则按 light（lh 1.9）量完刚好放得下，渲染成 1.95 就溢出被裁（069 第 3 页踩到）
    css_paginate = css_for("light_cover", args.fs) if args.style == "light" else css
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    tmp = out / "_hi"
    tmp.mkdir(exist_ok=True)

    with sync_playwright() as p:
        browser = p.chromium.launch(channel="chrome", headless=True)
        mpage = browser.new_page(viewport={"width": W, "height": H}, device_scale_factor=1)
        pages = paginate(mpage, units, css_paginate)
        mpage.close()

        has_end = bool(args.closing)
        total = 1 + len(pages) + (1 if has_end else 0)

        shot = browser.new_page(viewport={"width": W, "height": H}, device_scale_factor=DSF)
        reset_oli()
        if args.style == "light":
            # 2026-12-16 用户要求：整篇统一一个深色底（封面+内容页同色），颜色按笔记序号轮换；
            # 信息图元素（药丸小节/表格/步骤条/数字卡/对比链）全部保留在深色上
            ccycle = STYLES["card"]["bg_cycle"]
            cidx = note_color_index(args.input, len(ccycle))
            chosen = ccycle[cidx]
            css_note = css_for("light_cover", args.fs, bg_override=chosen)
            set_pill_colors(STYLES["light"]["pill_colors"])
            jobs = [(1, cover_html(STYLES["light_cover"], title, lead, args.kicker,
                                   args.author, css_note))]
            for i, pgs in enumerate(pages, start=2):
                reset_pills()
                jobs.append((i, body_html(pgs, i, total, css_note, args.author)))
            if has_end:
                jobs.append((total, end_html(args.closing, total, total,
                                             css_note, args.author, args.kicker)))
        else:
            cycle = STYLES[args.style].get("bg_cycle") or [STYLES[args.style]["bg"]]
            color_idx = note_color_index(args.input, len(cycle))
            chosen_bg = cycle[color_idx % len(cycle)]
            css_note = note_css(args.style, color_idx, args.fs)
            jobs = [(1, cover_html(STYLES[args.style], title, lead, args.kicker, args.author, css_note))]
            for i, pgs in enumerate(pages, start=2):
                jobs.append((i, body_html(pgs, i, total, css_note, args.author)))
            if has_end:
                jobs.append((total, end_html(args.closing, total, total, css_note,
                                             args.author, args.kicker)))

        files = []
        for idx, html in jobs:
            shot.set_content(html)
            shot.wait_for_timeout(60)
            hi = tmp / f"p{idx:02d}.png"
            shot.screenshot(path=str(hi))
            im = Image.open(hi).convert("RGB")
            im = im.resize((W, H), Image.LANCZOS)
            dst = out / f"page-{idx:02d}.png"
            im.save(dst, "PNG", optimize=True)
            files.append(str(dst))
        shot.close()

        # 公众号横版封面（2.35:1，1080×460）：单独一张，供公众号封面设置上传（不进正文、不进小红书图片列表）
        cover_dst = None
        try:
            wc_shot = browser.new_page(viewport={"width": COVER_W, "height": COVER_H},
                                       device_scale_factor=DSF)
            wc_shot.set_content(wechat_cover_html(title, lead, args.kicker, args.author, css_note))
            wc_shot.wait_for_timeout(60)
            hi_cov = tmp / "wechat-cover.png"
            wc_shot.screenshot(path=str(hi_cov))
            wc_shot.close()
            im = Image.open(hi_cov).convert("RGB").resize((COVER_W, COVER_H), Image.LANCZOS)
            cover_dst = out / "wechat-cover.png"
            im.save(cover_dst, "PNG", optimize=True)
        except Exception as e:
            print(f"⚠️ 横版公众号封面生成失败：{e}")
        browser.close()

    for f in tmp.glob("*.png"):
        f.unlink()
    tmp.rmdir()

    meta_bg = (STYLES["card"]["bg_cycle"] or ["#1E1D1B"])[
        note_color_index(args.input, len(STYLES["card"]["bg_cycle"] or [1]))] \
        if args.style in ("light", "card") else STYLES[args.style]["bg"]
    meta = {
        "style": args.style, "title": title, "lead": lead, "bg": meta_bg,
        "pages": len(files), "images": files, "out_dir": str(out),
        "wechat_cover": str(cover_dst) if cover_dst else "",
    }
    (out / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"✓ 生成 {len(files)} 页 -> {out}")
    for f in files:
        print("   ", Path(f).name)


if __name__ == "__main__":
    main()
