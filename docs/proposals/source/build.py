"""从原始内容稿重复生成 3 份 Word 和 2 份 PPT；不修改内容稿。

运行：.venv/Scripts/python.exe docs/proposals/source/build.py
Python: python-docx==1.2.0；Node: pptxgenjs==4.0.1（同目录 node_modules）。
"""
from pathlib import Path
import json
import re
import subprocess
import sys

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT, WD_CELL_VERTICAL_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

import check

SOURCE = Path(__file__).resolve().parent
OUT = SOURCE.parent / "方案材料"
FONT = "微软雅黑"
NAVY = "0F172A"
CYAN = "7DD3FC"


def font(run, size=None, bold=None, color=None):
    run.font.name = FONT
    fonts = run._element.get_or_add_rPr().rFonts
    for key in ("ascii", "hAnsi", "eastAsia", "cs"):
        fonts.set(qn("w:" + key), FONT)
    for key in list(fonts.attrib):
        if key.endswith("Theme"):
            del fonts.attrib[key]
    if size is not None:
        run.font.size = Pt(size)
    if bold is not None:
        run.bold = bold
    if color:
        run.font.color.rgb = RGBColor.from_string(color)
    return run


def document():
    doc = Document()
    # Eliminate template font/theme fallbacks and the built-in Title border.
    for style in doc.styles:
        props = style._element.get_or_add_rPr()
        fonts = props.find(qn("w:rFonts"))
        if fonts is None:
            fonts = OxmlElement("w:rFonts")
            props.append(fonts)
        fonts.attrib.clear()
        for key in ("ascii", "hAnsi", "eastAsia", "cs"):
            fonts.set(qn("w:" + key), FONT)
        for border in style._element.findall(".//" + qn("w:pBdr")):
            border.getparent().remove(border)
    for level in doc.part.numbering_part.element.findall(".//" + qn("w:lvl")):
        kind = level.find(qn("w:numFmt"))
        if kind is not None and kind.get(qn("w:val")) == "bullet":
            level.find(qn("w:lvlText")).set(qn("w:val"), "•")
        for fonts in level.findall(".//" + qn("w:rFonts")):
            fonts.attrib.clear()
            for key in ("ascii", "hAnsi", "eastAsia", "cs"):
                fonts.set(qn("w:" + key), FONT)
    sec = doc.sections[0]
    sec.page_width, sec.page_height = Cm(21), Cm(29.7)
    sec.top_margin = sec.bottom_margin = Cm(1.8)
    sec.left_margin = sec.right_margin = Cm(2)
    sec.footer_distance = Cm(.8)
    for name, size in (("Normal", 10.5), ("Title", 25), ("Heading 1", 16), ("Heading 2", 12)):
        style = doc.styles[name]
        style.font.name = FONT
        style.font.size = Pt(size)
        style.font.color.rgb = RGBColor.from_string(NAVY if name != "Normal" else "253044")
        style._element.get_or_add_rPr().rFonts.set(qn("w:eastAsia"), FONT)
        pf = style.paragraph_format
        pf.line_spacing = 1.2
        pf.space_after = Pt(5)
        if name.startswith("Heading"):
            pf.space_before = Pt(10)
            pf.keep_with_next = True
    doc.styles["Title"].font.color.rgb = RGBColor(0, 0, 0)
    normal = doc.styles["Normal"].paragraph_format
    normal.widow_control = True
    footer = sec.footer.paragraphs[0]
    footer.alignment = WD_ALIGN_PARAGRAPH.CENTER
    field = OxmlElement("w:fldSimple")
    field.set(qn("w:instr"), "PAGE")
    footer._p.append(field)
    doc.core_properties.author = ""
    doc.core_properties.last_modified_by = ""
    return doc


def paragraph(doc, text, style=None):
    p = doc.add_paragraph(style=style)
    # 只改变字重，不改变原文字词和标点。
    lead = re.match(r"^([^：]{1,12}：)(.*)$", text)
    if lead and not style:
        font(p.add_run(lead[1]), bold=True)
        font(p.add_run(lead[2]))
    else:
        font(p.add_run(text))
    return p


def table(doc, rows, widths=None, compare=False, compact=False):
    cols = len(rows[0])
    t = doc.add_table(rows=0, cols=cols)
    t.alignment = WD_TABLE_ALIGNMENT.CENTER
    t.autofit = False
    widths = widths or [17 / cols] * cols
    for col, width in zip(t.columns, widths):
        col.width = Cm(width)
    borders = OxmlElement("w:tblBorders")
    for side in ("top", "left", "bottom", "right", "insideH", "insideV"):
        edge = OxmlElement("w:" + side)
        for k, v in (("val", "single"), ("sz", "4"), ("color", "D9D9D9")):
            edge.set(qn("w:" + k), v)
        borders.append(edge)
    t._tbl.tblPr.append(borders)
    for idx, values in enumerate(rows):
        row = t.add_row()
        trpr = row._tr.get_or_add_trPr()
        trpr.append(OxmlElement("w:cantSplit"))
        if idx == 0:
            trpr.append(OxmlElement("w:tblHeader"))
        for col_idx, (cell, value, width) in enumerate(zip(row.cells, values, widths)):
            cell.width = Cm(width)
            cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
            props = cell._tc.get_or_add_tcPr()
            shade = OxmlElement("w:shd")
            dimension = compare and col_idx == 0
            shade.set(qn("w:fill"), "E5E7EB" if dimension else
                      NAVY if idx == 0 else ("F0F7FB" if idx % 2 else "FFFFFF"))
            props.append(shade)
            margins = OxmlElement("w:tcMar")
            for side in ("top", "left", "bottom", "right"):
                m = OxmlElement("w:" + side)
                m.set(qn("w:w"), ("30" if compact else "55") if side in ("top", "bottom") else "85")
                m.set(qn("w:type"), "dxa")
                margins.append(m)
            props.append(margins)
            p = cell.paragraphs[0]
            p.paragraph_format.space_after = Pt(0)
            p.paragraph_format.line_spacing = 1.12
            for line_no, line in enumerate(value.split("\n")):
                if line_no:
                    p.add_run().add_break()
                font(p.add_run(line), size=10, bold=idx == 0 or dimension,
                     color="FFFFFF" if idx == 0 and not dimension else "253044")
    tail = doc.add_paragraph()
    tail.paragraph_format.space_after = Pt(0)
    if compact:
        # 附录表后的必需空段不占一行正文高度，避免挤出空白尾页。
        tail.paragraph_format.space_before = Pt(0)
        tail.paragraph_format.line_spacing = Pt(1)
        font(tail.add_run(), size=1)
    return t


def markdown(doc, text, compare=False, compact=False):
    lines = re.sub(r"<!--.*?-->", "", text, flags=re.S).splitlines()
    i = 0
    while i < len(lines):
        line = lines[i].strip()
        i += 1
        if not line:
            continue
        if line.startswith("|"):
            raw = [line]
            while i < len(lines) and lines[i].strip().startswith("|"):
                raw.append(lines[i].strip())
                i += 1
            rows = [[cell.strip() for cell in item.strip("|").split("|")]
                    for item in raw if not re.fullmatch(r"[|:\s-]+", item)]
            table(doc, rows, widths=[2.8, 7.1, 7.1] if compare else None,
                  compare=compare, compact=compact)
        elif line.startswith("## "):
            paragraph(doc, line[3:], "Heading 1")
        elif line.startswith("### "):
            paragraph(doc, line[4:], "Heading 2")
        else:
            is_bullet = line.startswith("- ")
            p = paragraph(doc, line[2:] if is_bullet else line)
            if is_bullet:
                p.paragraph_format.left_indent = Cm(.3)
                p.paragraph_format.first_line_indent = Cm(-.3)
                # Native Word bullet via the built-in style; text remains unchanged.
                p.style = doc.styles["List Bullet"]


def build_doc(source, text):
    doc = document()
    title, rest = text.split("\n", 1)
    paragraph(doc, title.removeprefix("# "), "Title")
    if source == "compare.md":
        # 两页对照直接进入正文，不额外增加目录。
        markdown(doc, rest, compare=True)
    else:
        p = paragraph(doc, "目录", "Heading 2")
        p.paragraph_format.space_before = Pt(20)
        chapters = check.sections(text, check.DOC_SECTION)
        for n, heading, _ in chapters:
            p = doc.add_paragraph()
            p.paragraph_format.space_after = Pt(7)
            link = OxmlElement("w:hyperlink")
            link.set(qn("w:anchor"), f"chapter_{n}")
            run = OxmlElement("w:r")
            props = OxmlElement("w:rPr")
            fonts = OxmlElement("w:rFonts")
            for key in ("ascii", "hAnsi", "eastAsia", "cs"):
                fonts.set(qn("w:" + key), FONT)
            props.append(fonts)
            run.append(props)
            txt = OxmlElement("w:t")
            txt.text = f"{n:02d}　{heading}"
            run.append(txt)
            link.append(run)
            p._p.append(link)
        doc.add_page_break()
        for n, heading, body in chapters:
            if n == 11:
                doc.add_page_break()
            p = paragraph(doc, f"{n}. {heading}", "Heading 1")
            start = OxmlElement("w:bookmarkStart")
            start.set(qn("w:id"), str(n))
            start.set(qn("w:name"), f"chapter_{n}")
            end = OxmlElement("w:bookmarkEnd")
            end.set(qn("w:id"), str(n))
            p._p.append(start)
            p._p.append(end)
            markdown(doc, body, compact=n == 11)
    path = OUT / check.OUTPUTS[source]
    doc.save(path)
    print(f"生成 {path.name}")


def main():
    contents = {name: (SOURCE / name).read_text(encoding="utf-8") for name in check.FILES}
    errors = check.validate(contents)
    if errors:
        raise ValueError("内容检查失败：\n" + "\n".join(errors))
    expanded = check.expand_files(contents)
    # 只创建输出目录（如不存在）并写五个固定成品；不清理目录或触碰参考资料。
    OUT.mkdir(exist_ok=True)
    for name in ("A_doc.md", "B_doc.md", "compare.md"):
        build_doc(name, expanded[name])
    decks = []
    for group in ("A", "B"):
        source = f"{group}_ppt.md"
        pages = []
        for n, title, body in check.sections(expanded[source], check.SLIDE):
            pages.append({"number": n, "title": title,
                          "lines": check.expected_slide_lines(n, body),
                          "notes": check.ppt_parts(body)[1]})
        decks.append({"filename": str(OUT / check.OUTPUTS[source]), "pages": pages})
    subprocess.run(["node", str(SOURCE / "build_slides.mjs")],
                   input=json.dumps(decks, ensure_ascii=False), encoding="utf-8", check=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
