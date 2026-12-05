# -*- coding: utf-8 -*-
"""
生成安卓启动图标（v2：渐变 + 光晕 + 圆角箱体）。
源视觉：www/icon.svg —— 橙渐变圆角方块 + 高光 + 白色包裹图形。
安卓自适应图标规范：前景是 108dp 画布，中心 72dp 是安全区，系统会裁成圆形/方形等。
所以：
  - 背景层：渐变满铺（108dp）
  - 前景层：白色包裹图形，缩到安全区内（约占 60%）
同时生成传统 mipmap 的 ic_launcher.png / ic_launcher_round.png 作为兜底（老系统）。
"""
import os
from PIL import Image, ImageDraw

BASE = r"E:\doubaowork\聚水潭库存App\android\app\src\main\res"
TOP = (255, 154, 92)      # #FF9A5C
BOTTOM = (244, 81, 30)    # #F4511E
WHITE = (255, 255, 255, 255)
BOX_END = (255, 224, 204)  # #FFE0CC（箱体下缘浅橙）

# 各密度对应的启动图标尺寸（传统）与自适应图层尺寸
DENSITIES = {
    "mdpi": 48,
    "hdpi": 72,
    "xhdpi": 96,
    "xxhdpi": 144,
    "xxxhdpi": 192,
}


def gradient(px):
    """对角渐变（左上 #FF9A5C → 右下 #F4511E）"""
    img = Image.new("RGB", (px, px))
    d = ImageDraw.Draw(img)
    n = px - 1
    for y in range(px):
        for x in range(px):
            t = (x + y) / (2.0 * n)
            t = max(0.0, min(1.0, t))
            c = tuple(int(TOP[i] + (BOTTOM[i] - TOP[i]) * t) for i in range(3))
            d.point((x, y), fill=c)
    return img


def add_glow(img):
    """左上角高光（半透明白椭圆）"""
    px = img.width
    ov = Image.new("RGBA", (px, px), (0, 0, 0, 0))
    d = ImageDraw.Draw(ov)
    # 椭圆相对坐标：中心约 (0.27,0.20)，半径约 (0.62,0.40)
    x0 = int(px * -0.35); y0 = int(px * -0.20)
    x1 = int(px * 0.90);  y1 = int(px * 0.60)
    d.ellipse([x0, y0, x1, y1], fill=(255, 255, 255, 40))
    return Image.alpha_composite(img.convert("RGBA"), ov)


def add_shadow(img):
    """底部内阴影（深橙弧带）"""
    px = img.width
    ov = Image.new("RGBA", (px, px), (0, 0, 0, 0))
    d = ImageDraw.Draw(ov)
    d.ellipse([-px * 0.25, px * 0.74, px * 1.25, px * 1.35], fill=(122, 31, 5, 42))
    return Image.alpha_composite(img, ov)


def rounded_box_mask(draw, box, radius, color, width):
    """圆角矩形线框（outline 宽度由 rounded_rectangle 支持）"""
    draw.rounded_rectangle(box, radius=radius, outline=color, width=width)


def draw_box(draw, cx, cy, size, color, width):
    """白色包裹图形：圆角箱体 + 顶部折线 + 中缝。坐标基于 icon.svg 的 192 视图框"""
    s = size / 192.0

    def P(x, y):
        return (cx + (x - 96) * s, cy + (y - 96) * s)

    # 箱体：圆角矩形线框
    rounded_box_mask(draw,
                     [P(54, 70)[0], P(54, 70)[1], P(138, 124)[0], P(138, 124)[1]],
                     radius=max(3, int(10 * s)), color=color, width=max(2, int(width)))
    # 顶部折线（盖子）
    draw.line([P(54, 70), P(96, 93), P(138, 70)],
              fill=color, width=max(2, int(width)), joint="curve")
    # 中缝
    draw.line([P(96, 93), P(96, 124)], fill=color, width=max(2, int(width)))


def make_foreground(px):
    """前景层：透明底 + 白色图形。图形缩到中心安全区"""
    img = Image.new("RGBA", (px, px), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    inner = int(px * 0.60)
    w = max(2, int(inner * 12 / 192.0))
    draw_box(d, px / 2.0, px / 2.0, inner, WHITE, w)
    return img


def make_background(px):
    """背景层：渐变满铺 + 光晕 + 底部阴影"""
    return add_shadow(add_glow(gradient(px)))


def make_legacy(px, round_icon=False):
    """传统图标：渐变圆角（或圆形）底 + 白色图形"""
    img = gradient(px).convert("RGBA")
    img = add_glow(img)
    img = add_shadow(img)
    mask = Image.new("L", (px, px), 0)
    md = ImageDraw.Draw(mask)
    if round_icon:
        md.ellipse([0, 0, px - 1, px - 1], fill=255)
    else:
        r = int(px * 44 / 192.0)
        md.rounded_rectangle([0, 0, px - 1, px - 1], radius=r, fill=255)
    img.putalpha(mask)
    d = ImageDraw.Draw(img)
    inner = int(px * 0.60)
    w = max(2, int(inner * 12 / 192.0))
    draw_box(d, px / 2.0, px / 2.0, inner, WHITE, w)
    return img


def main():
    count = 0
    for name, px in DENSITIES.items():
        folder = os.path.join(BASE, "mipmap-" + name)
        os.makedirs(folder, exist_ok=True)

        # 自适应图标的前景/背景（是 108dp 画布，按 1.5 倍算）
        fg_px = int(px * 1.5)
        bg_px = int(px * 1.5)
        make_foreground(fg_px).save(os.path.join(folder, "ic_launcher_foreground.png"))
        make_background(bg_px).save(os.path.join(folder, "ic_launcher_background.png"))
        count += 2

        # 传统兜底
        make_legacy(px, False).save(os.path.join(folder, "ic_launcher.png"))
        make_legacy(px, True).save(os.path.join(folder, "ic_launcher_round.png"))
        count += 2
        print("[ok] %s -> %dpx" % (name, px))

    print("共生成 %d 个图标文件" % count)


if __name__ == "__main__":
    main()
