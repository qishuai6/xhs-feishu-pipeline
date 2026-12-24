#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""wechat_format.py — long.md → 公众号文章排版 HTML（inline style，简洁主题）。

排版主题：doocs/md「简洁」主题（simple.css，@okooo5km，MIT）移植为内联样式版：
  https://github.com/doocs/md  packages/shared/src/configs/theme-css/simple.css
  基准配置：无衬线 / 16px / 行高 1.75 / 主色 经典蓝 #0F4C81
  - H2：药丸感圆角标题（8px 24px 8px 24px）+ 主色底白字 + 轻阴影
  - H3：左主色竖条 + 淡主色底与细边
  - 引用：斜体 + 浅灰细边
  - 分割线：左右渐隐（linear-gradient）
  - 列表：圆点 + 舒展行距；表格：主色表头
公众号编辑器会剥离 class/<style>，因此全部样式内联到元素上。

用法：
    from wechat_format import format_article
    html, plain = format_article(long_md_text)
"""

import html as _html
import re
import sys
from pathlib import Path

# doocs/md 简洁主题（主色：经典蓝 #0F4C81）
ACCENT = "#0F4C81"
ACCENT_RGB = "15,76,129"
INK = "#3f3f3f"

S_SECTION = ("font-family:-apple-system,BlinkMacSystemFont,'Helvetica Neue','PingFang SC',"
             "'Hiragino Sans GB','Microsoft YaHei',Arial,sans-serif;"
             "font-size:16px;line-height:1.75;color:%s;letter-spacing:0.5px;text-align:left;" % INK)
S_P = "margin:0 8px 1.35em 8px;line-height:1.75;letter-spacing:0.5px;color:%s;text-align:left;" % INK
S_H2 = ("display:table;margin:1.8em auto 1.1em auto;padding:0.35em 1.2em;background:%s;color:#ffffff;"
        "font-size:20px;font-weight:bold;line-height:1.5;border-radius:8px 24px 8px 24px;"
        "box-shadow:0 2px 6px rgba(0,0,0,0.08);letter-spacing:1px;text-align:center;" % ACCENT)
S_H3 = ("margin:1.5em 8px 0.8em 8px;padding:5px 12px;border-left:4px solid %s;"
        "border-top:1px solid rgba(%s,0.10);border-right:1px solid rgba(%s,0.10);"
        "border-bottom:1px solid rgba(%s,0.10);background:rgba(%s,0.06);"
        "border-radius:0 6px 6px 0;color:#1f2d3d;font-size:17px;font-weight:bold;line-height:1.8;"
        % (ACCENT, ACCENT_RGB, ACCENT_RGB, ACCENT_RGB, ACCENT_RGB))
S_UL = "margin:0.3em 8px 1.2em 8px;padding-left:1.6em;list-style-type:disc;"
S_LI = "margin-bottom:0.45em;line-height:1.75;letter-spacing:0.5px;color:%s;" % INK
S_Q = ("margin:0 8px 1.2em 8px;padding:0.9em 1em 0.9em 1.8em;font-style:italic;color:rgba(0,0,0,0.6);"
       "border-top:0.2px solid rgba(0,0,0,0.06);border-bottom:0.2px solid rgba(0,0,0,0.06);"
       "border-right:0.2px solid rgba(0,0,0,0.06);border-left:4px solid %s;" % ACCENT)
S_STRONG = "color:%s;font-weight:bold;" % ACCENT
S_HL = "background:rgba(%s,0.10);color:%s;padding:0 2px;border-radius:2px;font-weight:600;" % (ACCENT_RGB, ACCENT)
S_HR = "border:none;height:1px;margin:2em 0;background:linear-gradient(to right,rgba(0,0,0,0),rgba(0,0,0,0.12),rgba(0,0,0,0));"
S_TABLE = "width:100%;border-collapse:collapse;margin:0 8px 1.35em 8px;font-size:14px;line-height:1.5;letter-spacing:0.3px;"
S_TH = "background:%s;color:#ffffff;padding:8px 10px;text-align:left;font-weight:bold;" % ACCENT
S_TD = "padding:8px 10px;border-bottom:1px solid #eaeaea;color:%s;vertical-align:top;" % INK

PUNCT = "，。：、！？；,%）】》」‘’"
ROW_RE = re.compile(r"^\|(.+)\|\s*$")
SEP_RE = re.compile(r"^\|[\s:|\-]+\|\s*$")


def md_inline(s: str) -> str:
    """行内标记：==高亮== 与 **加粗** → 主色强调；转义 HTML。"""
    s = _html.escape(s)
    s = re.sub(r"==(.+?)==", r'<span style="%s">\1</span>' % S_HL, s)
    s = re.sub(r"\*\*(.+?)\*\*", r'<strong style="%s">\1</strong>' % S_STRONG, s)
    return s


def format_article(md_text: str):
    """long.md → (排版 HTML, 纯文本 fallback)。# 标题/> 首行导语不进正文（公众号有独立标题与摘要）。"""
    lines = md_text.replace("\r\n", "\n").split("\n")
    out = ['<section style="%s">' % S_SECTION]
    plain = []
    mode = "pre"
    buf = []
    items = []

    def _rows_from(ls):
        rows = []
        for l in ls:
            l = l.strip()
            if not l or SEP_RE.match(l):
                continue
            rows.append([c.strip() for c in ROW_RE.match(l).group(1).split("|")])
        return rows

    def flush_para():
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

    def flush_list():
        nonlocal items
        if not items:
            return
        out.append('<ul style="%s">%s</ul>' % (S_UL, "".join(
            '<li style="%s">%s</li>' % (S_LI, md_inline(x)) for x in items)))
        for x in items:
            plain.append("• " + x)
        items = []

    for raw in lines:
        s = raw.rstrip()
        if not s.strip():
            if mode == "pre":
                continue
            flush_para(); flush_list()
            continue
        if s.startswith("# ") and mode == "pre":
            continue
        if s.startswith("> ") and mode == "pre":
            continue
        mode = "body"
        st = s.strip()
        if re.match(r"^(-|·|•) ", st):
            flush_para()
            items.append(st[2:].strip())
            continue
        flush_list()
        if st.startswith("## "):
            flush_para()
            out.append('<h2 style="%s">%s</h2>' % (S_H2, md_inline(st[3:].strip())))
            plain.append("\n\n" + st[3:].strip() + "\n")
            continue
        if st.startswith("### "):
            flush_para()
            out.append('<h3 style="%s">%s</h3>' % (S_H3, md_inline(st[4:].strip())))
            plain.append("\n" + st[4:].strip())
            continue
        if st.startswith("> "):
            flush_para()
            out.append('<blockquote style="%s"><p style="margin:0;font-size:15px;line-height:1.7;color:rgba(0,0,0,0.6);">%s</p></blockquote>'
                       % (S_Q, md_inline(st[2:].strip())))
            plain.append("\n" + st[2:].strip())
            continue
        if re.fullmatch(r"-{3,}", st) or re.fullmatch(r"\*{3,}", st):
            flush_para()
            out.append('<hr style="%s">' % S_HR)
            continue
        is_tbl = bool(ROW_RE.match(st) or SEP_RE.match(st))
        buf_is_tbl = bool(buf) and all(ROW_RE.match(l) or SEP_RE.match(l) for l in buf if l.strip())
        if buf and is_tbl != buf_is_tbl:
            flush_para()
        buf.append(st)
    flush_para(); flush_list()
    out.append("</section>")
    return "".join(out), "\n".join(plain).strip()


if __name__ == "__main__":
    src = Path(sys.argv[1]).read_text(encoding="utf-8") if len(sys.argv) > 1 else \
        "# 测试\n# 副题\n\n> 导语\n\n## 一、开始\n\n这是**正文**，含 ==高亮==。\n\n- 列表一\n- 列表二\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n"
    h, t = format_article(src)
    print(h[:1200])
    print("…\n[plain]\n" + t[:300])
