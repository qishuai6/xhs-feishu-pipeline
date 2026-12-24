#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""risk_scan.py — 发布前本地合规扫描（三层词库 + 变体归一化），流水线强制门禁。

来源（2026-12-01）：
- L1 illegal_keywords.txt：ToolGood.Words 开源敏感词库 10224 条（MIT），涉政/涉黄/赌毒等硬红线
- L2 ad_extreme.txt：广告法极限用语（财经内容重灾区），自建
- L3 finance_xhs.txt：小红书金融类高风险词（无资质荐股/导流打击面），自建
词表格式：每行「词|级别」或纯词（默认 warn），# 开头为注释。

用法：
    python3 risk_scan.py --dir notes/012-xxx          # 扫 note.json + long.md
    python3 risk_scan.py --text "待检文本"             # 快速扫一段文字
退出码：0=pass  1=warn（可发但需人工过目）  2=block（必须修改后重扫）
"""

import argparse
import json
import re
import sys
import unicodedata
from pathlib import Path

RISK_DIR = Path(__file__).resolve().parent / "risk_words"


# ---------------------------------------------------------------- 词库加载与缓存

def load_words():
    """返回 [(word, level, layer)]。"""
    layers = [
        ("L1硬红线", RISK_DIR / "illegal_keywords.txt"),
        ("L2广告法", RISK_DIR / "ad_extreme.txt"),
        ("L3金融风险", RISK_DIR / "finance_xhs.txt"),
    ]
    out = []
    for layer, path in layers:
        if not path.exists():
            continue
        for line in path.read_text(encoding="utf-8-sig").splitlines():
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            if "|" in line:
                word, _, level = line.rpartition("|")
                level = level.strip()
            else:
                word, level = line, "warn"
            if word:
                out.append((word, level if level in ("block", "warn") else "warn", layer))
    return out


_WORDS = None


def words():
    global _WORDS
    if _WORDS is None:
        _WORDS = load_words()
    return _WORDS


# ---------------------------------------------------------------- 变体归一化

VARIANT_STRIP = re.compile(r"[\s\.\-·•*_=+,，。!！?？、~/\\|()（）\[\]【】{}<>「」'\"“”‘’#@$%^&;:：;]+")


# 标的词 + 收益数字 组合触发器（2026-12-16 用户判例：「早5年买纳指，63岁差2000万」）
UNDERLYING_RE = re.compile(
    r"纳指|标普|纳斯达克|ETF|QDII|513\d{3}|159\d{3}|300\d{3}|基金|股票|股|指数|红利|银行股|"
    r"定投|港股|美股|A股|茅台|特斯拉|黄金ETF|VGT|VOO|QQQ")
RETURN_RE = re.compile(
    r"\d+(?:\.\d+)?\s*%|赚了?\s*\d+|亏了?\s*\d+|\d+\s*万|收益|回报|翻倍|财务自由|年化|"
    r"(?:早|晚|晚?\d+年|\d+岁)[^，。\n]{0,12}(?:差|赚|亏|攒)\s*\d+\s*万")


def title_combo_hits(title: str):
    """标题级强触发器：标题同时含「具体标的」和「收益数字/回报承诺」→ block。
    另：「N岁差N万 / 早N年攒N万」类未来收益测算 → block。标题是信息流第一眼，
    这类组合是投资类内容最强风控触发器（用户判例 2026-12-16）。"""
    hits = []
    t = title or ""
    has_u = bool(UNDERLYING_RE.search(t))
    has_r = bool(RETURN_RE.search(t))
    if has_u and has_r:
        hits.append({"word": "标的+收益数字组合", "level": "block",
                     "layer": "标题触发器", "source": "title",
                     "context": t[:60]})
    if re.search(r"(?:\d+岁|\d+年)[^，。\n]{0,10}(?:差|赚|亏|攒)\s*\d+\s*万", t):
        hits.append({"word": "未来收益测算式标题", "level": "block",
                     "layer": "标题触发器", "source": "title",
                     "context": t[:60]})
    return hits


def normalize(text: str) -> str:
    """对抗常见变体：全半角统一、繁简折叠（NFKC 基本覆盖常用）、剔除分隔符号。"""
    t = unicodedata.normalize("NFKC", text or "")
    t = VARIANT_STRIP.sub("", t)
    return t.lower()


# ---------------------------------------------------------------- 扫描

def scan(text: str, source: str = ""):
    """返回按 (level, layer) 汇总的命中列表。text 原文 + 归一化文都扫。"""
    hits = []
    if not text or not text.strip():
        return hits
    norm = normalize(text)
    for word, level, layer in words():
        w_raw = word
        w_norm = normalize(word)
        if not w_norm:
            continue
        # 原文命中（保留原文语境）或归一化后命中（对抗变体）
        pos = text.find(w_raw)
        matched_in = "raw"
        if pos < 0:
            start = 0
            while True:                       # 归一化命中 + 词边界检查（防 P10 误中 3p）
                pos = norm.find(w_norm, start)
                if pos < 0:
                    break
                before = norm[pos - 1] if pos > 0 else ""
                after = norm[pos + len(w_norm)] if pos + len(w_norm) < len(norm) else ""
            # 前或后紧邻字母数字 → 是更长词的一部分（如 413p10），跳过继续找
                if (before.isalnum() and w_norm[0].isalnum()) or (after.isalnum() and w_norm[-1].isalnum()):
                    start = pos + 1
                    continue
                matched_in = "norm"
                break
        if pos >= 0 and matched_in:
            # 取上下文片段作为证据
            ctx_src = text if matched_in == "raw" else norm
            a, b = max(0, pos - 12), min(len(ctx_src), pos + len(w_raw if matched_in == "raw" else w_norm) + 12)
            hits.append({
                "word": word, "level": level, "layer": layer,
                "source": source,
                "context": ctx_src[a:b],
            })
    return hits


def scan_note_dir(note_dir: Path):
    """扫一篇笔记：note.json(title/body/tags) + long.md（卡片文字）。"""
    texts = []
    nj = note_dir / "note.json"
    if nj.exists():
        d = json.loads(nj.read_text(encoding="utf-8"))
        texts.append((d.get("title", ""), "note.json/title"))
        texts.append((d.get("body", ""), "note.json/body"))
        tags = d.get("tags") or []
        texts.append((" ".join(tags) if isinstance(tags, list) else str(tags), "note.json/tags"))
        texts.append((d.get("kicker", ""), "note.json/kicker"))
        texts.append((d.get("closing", ""), "note.json/closing"))
    lm = note_dir / "long.md"
    if lm.exists():
        lm_text = lm.read_text(encoding="utf-8")
        texts.append((lm_text, "long.md(卡片文字)"))
    if not texts:
        raise SystemExit(f"❌ {note_dir} 里没有 note.json / long.md")
    all_hits = []
    for t, src in texts:
        all_hits.extend(scan(t, src))
        if src == "note.json/title":
            all_hits.extend(title_combo_hits(t))
    # 封面 # 行是信息流第一眼，同样过标题组合触发器
    if lm.exists():
        for l in lm_text.splitlines():
            if l.startswith("# ") and l[2:].strip():
                all_hits.extend(title_combo_hits(l[2:].strip()))
    return all_hits


# ---------------------------------------------------------------- 输出

def report(hits):
    blocks = [h for h in hits if h["level"] == "block"]
    warns = [h for h in hits if h["level"] == "warn"]
    # 同词去重（可能 raw/norm 或多处命中）——同 word+layer 只报一次
    def dedup(xs):
        seen, out = set(), []
        for h in xs:
            k = (h["word"], h["layer"])
            if k not in seen:
                seen.add(k)
                out.append(h)
        return out
    blocks, warns = dedup(blocks), dedup(warns)
    verdict = "block" if blocks else ("warn" if warns else "pass")
    return verdict, blocks, warns


def main():
    ap = argparse.ArgumentParser(description="发布前合规扫描（三层词库）")
    ap.add_argument("--dir", help="笔记目录（note.json + long.md）")
    ap.add_argument("--text", help="直接扫一段文本")
    args = ap.parse_args()

    if args.dir:
        hits = scan_note_dir(Path(args.dir).expanduser().resolve())
    elif args.text:
        hits = scan(args.text, "cli")
    else:
        ap.print_help()
        return 0

    verdict, blocks, warns = report(hits)
    print("=" * 56)
    print("合规扫描结果：%s" % {"pass": "✅ 通过", "warn": "⚠️ 有警告（发布前人工过目）",
                              "block": "⛔ 拦截（必须修改后重扫）"}[verdict])
    if blocks:
        print("\n⛔ 必改（%d）：" % len(blocks))
        for h in blocks:
            print("  [%s] %s  ← …%s…  (%s)" % (h["layer"], h["word"], h["context"], h["source"]))
    if warns:
        print("\n⚠️ 评估（%d）——结合上下文判断是否保留：" % len(warns))
        for h in warns[:15]:
            print("  [%s] %s  ← …%s…  (%s)" % (h["layer"], h["word"], h["context"], h["source"]))
        if len(warns) > 15:
            print("  …另有 %d 条" % (len(warns) - 15))
    print("=" * 56)
    # 机读输出
    out = {"verdict": verdict, "blocks": len(blocks), "warns": len(warns),
           "detail": {"block": blocks, "warn": warns[:30]}}
    stamp = __import__("datetime").datetime.now().strftime("%Y%m%d-%H%M%S")
    logs_dir = Path(__file__).resolve().parent / "logs"
    logs_dir.mkdir(parents=True, exist_ok=True)
    (logs_dir / f"risk-scan-{stamp}.json").write_text(
        json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    return {"pass": 0, "warn": 1, "block": 2}[verdict]


if __name__ == "__main__":
    sys.exit(main())
