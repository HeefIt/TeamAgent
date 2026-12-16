"""把 Office 导出的 PDF 渲染为 100 dpi PNG 和 2x3 页缩略总览。"""
from pathlib import Path
import json
import pymupdf
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[3] / ".superpowers/sdd/proposals/renders"
ALIASES = {"在OA里加AI方案": "A", "新系统取代OA方案": "B", "两种方案对照": "compare",
           "TeamHub_产品需求规格说明书_V0.7": "requirements"}
FONT = ImageFont.truetype("C:/Windows/Fonts/msyh.ttc", 20)
summary = []
PDF_NAMES = [f"{name}_doc.pdf" for name in ALIASES]
PDF_NAMES += [f"{name}_ppt.pdf" for name in ("在OA里加AI方案", "新系统取代OA方案")]
for pdf in sorted(ROOT / name for name in PDF_NAMES):
    with pymupdf.open(pdf) as document:
        stem, kind = pdf.stem.rsplit("_", 1)
        tag = ALIASES[stem] + "-" + kind
        dest = ROOT / tag
        dest.mkdir(exist_ok=True)
        pages = []
        fonts = set()
        for index, page in enumerate(document):
            png = dest / f"page-{index + 1}.png"
            page.get_pixmap(dpi=100).save(png)
            pages.append(png)
            fonts.update(item[3] for item in page.get_fonts())
        for offset in range(0, len(pages), 6):
            thumbs = []
            for png in pages[offset:offset + 6]:
                with Image.open(png) as page:
                    thumb = page.convert("RGB")
                    thumb.thumbnail((600, 800))
                    thumbs.append(thumb)
            width, height = 600, max(im.height for im in thumbs)
            sheet = Image.new("RGB", (2 * width + 60, 3 * (height + 42) + 40), "#edf0f4")
            draw = ImageDraw.Draw(sheet)
            for i, thumb in enumerate(thumbs):
                x = 20 + (i % 2) * (width + 20)
                y = 20 + (i // 2) * (height + 42)
                sheet.paste(thumb, (x + (width - thumb.width) // 2, y))
                draw.text((x + width // 2, y + height + 7), f"第 {offset + i + 1} 页", font=FONT, fill="#111827", anchor="mt")
            sheet.save(ROOT / f"contact-{tag}-{offset // 6 + 1}.png")
        summary.append({"file": pdf.name, "tag": tag, "pages": len(document), "fonts": sorted(fonts)})
        print(f"{tag}: {len(document)} pages -> PNG + contact sheets; fonts={sorted(fonts)}")
(ROOT / "render-summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
