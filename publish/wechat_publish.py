#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""微信公众号「文章」发布器（ego lite 浏览器版，2026-12-08 定稿）。

流程：新建文章 → 正文纯文字 → 标题(≤64)/作者/摘要(≤120) → 横版封面(2.35:1)
→ 原创声明 → 合集 → 创作来源 → 原文链接 → 文末小程序卡片 → 文末结尾文字 → 保存草稿；或 --schedule 定时发表
（2026-12-24 群发扫码保护已关，流水线可自动定时发表；每天仅 1 次群发额度，绝不重复提交）。
正文支持 --body-md（long.md → doocs 简洁主题排版 HTML，富粘贴进编辑器）。

用法（一般由 make.py --platform wechat 调用）：
    python3 wechat_publish.py --images ../notes/xxx/out --title 标题 \
        --digest 摘要 --body 正文文字 [--draft | --dry-run]
"""

import argparse
import datetime
import json
import subprocess
import sys
import threading
from pathlib import Path

PUBLISH_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(PUBLISH_DIR))
from publish import normalize_title, parse_schedule, resolve_images, validate_schedule_target  # noqa: E402
from wechat_format import format_article  # noqa: E402

DRIVER = PUBLISH_DIR / "wechat_publish.mjs"
LOGS_DIR = PUBLISH_DIR / "logs"
RUN_TIMEOUT = 15 * 60
MAX_TITLE = 64          # 文章模式标题上限（沿用流水线打磨好的 ≤20 字标题，也兼容更长）
MAX_DIGEST = 120         # 摘要上限（转发卡片展示）


def run_ego(cfg):
    LOGS_DIR.mkdir(parents=True, exist_ok=True)
    script = "const CONFIG = %s;\n%s" % (json.dumps(cfg, ensure_ascii=False),
                                         DRIVER.read_text(encoding="utf-8"))
    proc = subprocess.Popen(["ego-browser", "nodejs"], stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    result_line = None

    def pump():
        nonlocal result_line
        for line in proc.stdout:
            line = line.rstrip()
            if not line:
                continue
            if line.startswith("EGO_RESULT "):
                result_line = line[len("EGO_RESULT "):]
                print("■ 驱动结论已返回")
            elif line.startswith("{") and '"ev"' in line:
                try:
                    d = json.loads(line)
                    print("  · %-14s %s" % (d.get("ev"), json.dumps(
                        {k: v for k, v in d.items() if k != "ev"}, ensure_ascii=False)[:150]))
                except ValueError:
                    print(" ", line[:150])
            else:
                print(" ", line[:180])

    t = threading.Thread(target=pump, daemon=True)
    t.start()
    try:
        proc.stdin.write(script)
        proc.stdin.close()
        proc.wait(timeout=RUN_TIMEOUT)
    except subprocess.TimeoutExpired:
        proc.kill()
        raise SystemExit("❌ ego-browser 执行超时")
    t.join(timeout=5)
    if result_line is None:
        raise SystemExit("❌ 没收到 EGO_RESULT（code=%s）" % proc.returncode)
    return json.loads(result_line)


def main():
    ap = argparse.ArgumentParser(description="公众号文章发布（ego lite）")
    ap.add_argument("--images", required=True, help="图片目录 / 逗号分隔 / 通配符")
    ap.add_argument("--title", required=True, help="标题（≤64 字）")
    ap.add_argument("--digest", default="", help="摘要（≤120 字，转发卡片展示；不填抓正文开头）")
    ap.add_argument("--body", default="", help="文章正文文字（追加在卡片图之后；不填=纯图文章）")
    ap.add_argument("--author", default="署名", help="作者名（≤8 字）")
    ap.add_argument("--collection", default="长期主义", help="加入合集（文章模式）")
    ap.add_argument("--miniprogram-link",
                    default="#小程序://小报童/7PesLREwLsEVVXy",
                    help="文末小程序链接（默认：小报童投递·标普纳指QDII投资参谋）")
    ap.add_argument("--miniprogram-title",
                    default="打工人的标普纳指 QDII 投资参谋",
                    help="小程序卡片标题（≤20 字）")
    ap.add_argument("--miniprogram-image",
                    default=str(PUBLISH_DIR / "assets" / "miniprogram-xiaobot.jpg"),
                    help="小程序卡片图（5:4，默认 assets/miniprogram-xiaobot.jpg）")
    ap.add_argument("--no-miniprogram", action="store_true",
                    help="不插入小程序卡片（默认每篇都插）")
    ap.add_argument("--source-url",
                    default="https://xiaobot.net/p/qishuai?refer=4c751a01-8c3a-4f2b-b6df-5b8751606071",
                    help="原文链接（默认：小报童知识库）")
    ap.add_argument("--ending-text",
                    default="👇点击原文购买小报童知识库。",
                    help="文末结尾文字（默认：👇点击原文购买小报童知识库。）")
    ap.add_argument("--body-md", default=None, help="文章排版源：long.md（md→简洁主题 HTML，富粘贴进正文）")
    ap.add_argument("--schedule", default=None, help="定时发表 \"YYYY-MM-DD HH:MM\"（5分钟后~7天内）")
    ap.add_argument("--draft", action="store_true", help="只保存草稿（默认）")
    ap.add_argument("--dry-run", action="store_true", help="填好+保存草稿，不点任何发表按钮")
    args = ap.parse_args()

    images = resolve_images(args.images, str(PUBLISH_DIR))
    body_text = (args.body or "").strip()
    # 复制到临时目录并加唯一前缀：素材库按文件名勾选，必须避免与历史图同名
    import shutil
    up_dir = Path("/tmp") / ("wx-upload-" + datetime.datetime.now().strftime("%Y%m%d%H%M%S"))
    up_dir.mkdir(parents=True, exist_ok=True)
    uniq_images = []
    for i, src in enumerate(images, 1):
        dst = up_dir / ("wx%s-%02d-%s" % (datetime.datetime.now().strftime("%H%M%S"), i, Path(src).name))
        shutil.copy2(src, dst)
        uniq_images.append(str(dst))
    images = uniq_images
    title = normalize_title(args.title)[:MAX_TITLE]
    digest = (args.digest or "")[:MAX_DIGEST]

    if args.schedule:
        mode = "schedule-dry" if args.dry_run else "schedule"
    else:
        mode = "dry-run" if args.dry_run else "draft"

    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    cfg = {
        "mode": mode,
        "space_name": "wx-pub-%s" % stamp,
        "images": images,
        "title": title,
        "digest": digest,
        "author": args.author[:8],
        "collection": args.collection,
        "body": body_text,
        "body_html": None,
        "body_plain": body_text,
        "schedule": None,
        "schedule_day_label": None,
        "schedule_time": None,
        "miniprogram_link": "" if args.no_miniprogram else args.miniprogram_link,
        "miniprogram_title": args.miniprogram_title,
        "miniprogram_image": args.miniprogram_image,
        "source_url": args.source_url,
        "ending_text": args.ending_text,
        "logs_dir": str(LOGS_DIR),
        "stamp": stamp,
    }
    if args.body_md:
        md_path = Path(args.body_md).expanduser()
        if not md_path.exists():
            raise SystemExit("❌ --body-md 文件不存在：%s" % md_path)
        cfg["body_html"], cfg["body_plain"] = format_article(
            md_path.read_text(encoding="utf-8"))
    if args.schedule:
        from datetime import timedelta
        dt = parse_schedule(args.schedule)
        if dt is None:
            raise SystemExit("❌ 定时时间格式不对：%s" % args.schedule)
        validate_schedule_target(dt)
        delta = (dt.date() - datetime.datetime.now().date()).days
        if delta > 6:
            raise SystemExit("❌ 公众号定时仅支持 7 天内")
        cfg["schedule"] = dt.strftime("%Y-%m-%d %H:%M")
        cfg["schedule_day_label"] = ("今天" if delta == 0 else
                                     "明天" if delta == 1 else
                                     "%d月%d日" % (dt.month, dt.day))
        cfg["schedule_time"] = dt.strftime("%H:%M")
    print("=" * 60)
    print("公众号文章：封面 %d 图 / 标题 %d 字 / 描述 %d 字 / 小程序 %s / 排版 %s / 模式 %s"
          % (len(images), len(title), len(digest), "开" if cfg["miniprogram_link"] else "关",
             "HTML" if cfg["body_html"] else "纯文字", mode))
    if cfg["schedule"]:
        print("   定时发表：%s" % cfg["schedule"])
    print("=" * 60)

    result = run_ego(cfg)

    report = {
        "stamp": stamp, "engine": "ego-browser", "platform": "wechat",
        "space": cfg["space_name"], "result": result.get("result"), "ok": result.get("ok"),
        "meta": {k: cfg[k] for k in ("mode", "title", "digest", "author")} | {"miniprogram_title": cfg["miniprogram_title"] if cfg["miniprogram_link"] else ""},
        "images": [Path(p).name for p in images],
        "clicks": result.get("clicks", []),
        "verify": result.get("verify"),
        "error_step": result.get("error_step"), "error": result.get("error"),
    }
    report_path = LOGS_DIR / ("run-report-%s-wechat.json" % stamp)
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print("\n📄 运行报告：%s" % report_path)

    if result.get("error_step") == "login":
        print("\n❌ ego lite 未登录公众号。请先跑：python3 publish/wechat_login.py --qr")
        return 2
    if not result.get("ok"):
        print("\n❌ 失败（步骤 %s）：%s" % (result.get("error_step"), result.get("error")))
        return 1
    if mode == "schedule":
        print("\n✓ 定时发表流程完成：%s（到点自动群发）" % cfg["schedule"])
        print("  发表前可在 mp.weixin.qq.com → 发表记录 取消（恢复草稿，不占次数）。")
    else:
        print("\n✓ 文章已填好并保存草稿（未点任何发表按钮）。")
        print("  到 mp.weixin.qq.com → 内容管理 → 草稿 检查，由你决定何时发表。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
