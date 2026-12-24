#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""wechat_format.py — long.md → 公众号文章排版 HTML（inline style，简洁主题）。

排版基准：doocs/md（Markdown Nice）经典 default 主题的简化 px 版——
白底黑字、主色药丸节标题、主色强调、左线引用、舒展行距。
公众号编辑器会剥离 class/样式表，因此所有样式必须 inline（本模块输出的就是可直接粘贴的 HTML）。

用法：
    from wechat_format import format_article
    html, plain = format_article(long_md_text)
"""

import html as _html
import re
import sys
from pathlib import Path

# 简洁主题（主色与卡片图品牌砖红一致）
ACCENT = "#A63B2A"
INK = "#3f3f3f"
MUTED_BG = "#f7f7f7"

S_SECTION = "font-size:15px;color:%s;letter-spacing:0.5px;line-height:1.75em;text-align:justify;" % INK
S_P = "margin:0 8px 1.35em 8px;text-align:justify;"
S_H2 = ("display:table;margin:1.9em auto 1.2em;padding:0.28em 0.95em;"
        "background:%s;color:#ffffff;font-size:16px;font-weight:bold;"
        "border-radius:4px;letter-spacing:1px;text-align:center;" % ACCENT)
S_H3 = ("margin:1.5em 8px 0.8em;padding-left:10px;border-left:3px solid %s;"
        "color:%s;font-size:15.5px;font-weight:bold;" % (ACCENT, INK))
S_UL = "margin:0.4em 8px 1.2em 8px;padding-left:1.4em;"
S_LI = "margin-bottom:0.45em;line-height:1.75em;"
S_Q = ("margin:0 8px 1.2em;padding:0.9em 1em;border-left:4px solid %s;"
       "background:%s;color:#6b6b6b;border-radius:4px;" % (ACCENT, MUTED_BG))
S_STRONG = "color:%s;font-weight:bold;" % ACCENT
S_HR = "border:none;border-top:1px solid #dddddd;margin:1.6em 8px;"
S_TABLE = "width:100%;border-collapse:collapse;margin:0 8px 1.35em;font-size:13.5px;line-height:1.5;"
S_TH = ("background:%s;color:#ffffff;padding:8px 10px;text-align:left;font-weight:bold;" % ACCENT)
S_TD = "padding:8px 10px;border-bottom:1px solid #eaeaea;color:%s;vertical-align:top;" % INK

PUNCT = "，。：、！？；,%）】》」‘’"
ROW_RE = re.compile(r"^\|(.+)\|\s*$")
SEP_RE = re.compile(r"^\|[\s:|\-]+\|\s*$")
SENT_SPLIT = re.compile(r"(?<=[。！？!?；;])")


def md_inline(s: str) -> str:
    """行内标记：==高亮== 与 **加粗** → 主色加粗；转义 HTML。"""
    s = _html.escape(s)
    s = re.sub(r"==(.+?)==", r'<strong style="%s">\1</strong>' % S_STRONG, s)
    s = re.sub(r"\*\*(.+?)\*\*", r'<strong style="%s">\1</strong>' % S_STRONG, s)
    return s


def format_article(md_text: str):
    """long.md 全文 → (排版 HTML, 纯文本 fallback)。# 标题行不进正文（公众号有独立标题框）。
    支持：##/### 小节、列表、引用、---、**加粗**、==高亮==、Markdown 表格（带表头底色）。"""
    lines = md_text.replace("\r\n", "\n").split("\n")
    out = ['<section style="%s">' % S_SECTION]
    plain = []
    mode, buf = "pre", []
    started = False

    def _rows_from(ls):
        rows = []
        for l in ls:
            l = l.strip()
            if not l or SEP_RE.match(l):
                continue
            rows.append([c.strip() for c in ROW_RE.match(l).group(1).split("|")])
        return rows

    def flush():
        nonlocal buf
        if not buf:
            return
        if all(ROW_RE.match(l) or SEP_RE.match(l) for l in buf if l.strip()):
            rows = _rows_from(buf)
            if len(rows) >= 2:
                th = "".join('<th style="%s">%s</th>' % (S_TH, md_inline(c)) for c in rows[0])
                trs = "".join(
                    "<tr>" + "".join('<td style="%s">%s</td>' % (S_TD, md_inline(c)) for c in r) + "</tr>"
                    for r in rows[1:])
                out.append('<table style="%s"><thead><tr>%s</tr></thead><tbody>%s</tbody></table>'
                           % (S_TABLE, th, trs))
                for r in rows:
                    plain.append(" | ".join(r))
                buf = []
                return
        out.append('<p style="%s">%s</p>' % (S_P, md_inline("\n".join(buf))))
        plain.append("\n".join(buf))
        buf = []

    for raw in lines:
        s = raw.rstrip()
        if not s.strip():
            if mode == "pre":
                continue
            flush()
            continue
        if s.startswith("# ") and mode == "pre":
            continue                                # 封面标题不进正文
        if s.startswith("> ") and mode == "pre":
            continue
        started = True
        mode = "body"
        st = s.strip()
        is_tbl = bool(ROW_RE.match(st) or SEP_RE.match(st))
        buf_is_tbl = bool(buf) and all(ROW_RE.match(l) or SEP_RE.match(l) for l in buf if l.strip())
        if is_tbl:
            if buf and not buf_is_tbl:
                flush()
            buf.append(st)
            continue
        # 非表格行（2026-12-24 修复：原实现先 buf.append 再落盘，导致每段重复两遍）
        if st.startswith("## "):
            flush()
            out.append('<h2 style="%s">%s</h2>' % (S_H2, md_inline(st[3:].strip())))
            plain.append("\n\n" + st[3:].strip() + "\n")
            continue
        if st.startswith("### "):
            flush()
            out.append('<h3 style="%s">%s</h3>' % (S_H3, md_inline(st[4:].strip())))
            plain.append("\n" + st[4:].strip())
            continue
        if re.match(r"^- ", st) or re.match(r"^· ", st) or re.match(r"^• ", st):
            flush()
            out.append('<li style="%s">%s</li>' % (S_LI, md_inline(st[2:].strip())))
            plain.append("• " + st[2:].strip())
            continue
        if st.startswith("> "):
            flush()
            out.append('<blockquote style="%s"><p style="%s margin:0;">%s</p></blockquote>'
                       % (S_Q, S_P, md_inline(st[2:].strip())))
            plain.append("\n" + st[2:].strip())
            continue
        if re.fullmatch(r"-{3,}", st):
            flush()
            out.append('<hr style="%s">' % S_HR)
            continue
        if buf and buf_is_tbl:
            flush()
        buf.append(st)
    flush()
    out.append("</section>")
    return "".join(out), "\n".join(plain).strip()


if __name__ == "__main__":
    src = Path(sys.argv[1]).read_text(encoding="utf-8") if len(sys.argv) > 1 else \
        "# 测试\n# 副题\n\n> 导语\n\n## 一、开始\n\n这是**正文**，含 ==高亮==。\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n"
    h, t = format_article(src)
    print(h[:1000])
    print("…\n[plain]\n" + t[:300])
