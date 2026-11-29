#!/usr/bin/env python3
"""逐张对比两份截图目录，输出差异像素数与差异包围盒。

用法：
  python scripts/visual/compare-web.py <baseline-dir> <candidate-dir> [--threshold 0.001]

有差异时在 candidate 目录旁生成 <name>.diff.png（红色为差异像素）。
退出码：0 全部在阈值内；1 存在超阈值差异；2 文件集合不一致或读取失败。
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

from PIL import Image, ImageChops


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("baseline", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("--threshold", type=float, default=0.001,
                        help="允许的差异像素占比（默认 0.1%%）")
    args = parser.parse_args()

    baseline_files = {p.name for p in args.baseline.glob("*.png")}
    candidate_files = {p.name for p in args.candidate.glob("*.png")}
    if baseline_files != candidate_files:
        missing = sorted(baseline_files - candidate_files)
        extra = sorted(candidate_files - baseline_files)
        print(f"截图集合不一致\n  缺少: {missing}\n  多出: {extra}")
        return 2

    failed = False
    print(f"{'截图':<40} {'差异像素':>10} {'占比':>8}  差异区域")
    print("-" * 88)
    for name in sorted(baseline_files):
        with Image.open(args.baseline / name) as a, Image.open(args.candidate / name) as b:
            if a.size != b.size:
                print(f"{name:<40} 尺寸不同: {a.size} vs {b.size}")
                failed = True
                continue
            diff = ImageChops.difference(a.convert("RGB"), b.convert("RGB"))
            bbox = diff.getbbox()
            if bbox is None:
                print(f"{name:<40} {0:>10} {0:>7.3f}%  -")
                continue
            gray = diff.convert("L")
            changed = sum(1 for value in gray.getdata() if value > 0)
            ratio = changed / (a.size[0] * a.size[1])
            marker = ""
            if ratio > args.threshold:
                marker = "  <-- 超阈值"
                failed = True
            print(f"{name:<40} {changed:>10} {ratio:>7.3f}%  {bbox}{marker}")
            diff.save(args.candidate / f"{name.replace('.png', '')}.diff.png")

    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
