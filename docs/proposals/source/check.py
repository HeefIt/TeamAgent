"""检查 Markdown 内容稿及任务 3 成品；只读、仅使用标准库。

格式：shared.md 用 <!-- block: 名字 --> 分块，其他稿件用
{{block: 名字}} 引用。Word 章标题为 ## 序号. 标题；PPT 页标题为
## 第 N 页：标题，每页展开后须有 ### 页面文字 和 ### 讲稿备注。
汉字数只计汉字，不计标点、数字和拉丁字母。排版及语义公平性仍需人工审阅。
"""

from pathlib import Path
import re
import sys
import argparse
import copy
import xml.etree.ElementTree as ET
from zipfile import ZipFile


FILES = ("shared.md", "A_doc.md", "B_doc.md", "A_ppt.md", "B_ppt.md", "compare.md")
BLOCK = re.compile(r"^<!-- block: ([^\r\n]+?) -->\s*$", re.M)
REF = re.compile(r"\{\{block:\s*([^{}\r\n]+?)\s*\}\}")
CHAPTERS = (
    "一页看懂", "现在的情况", "方案怎么做", "AI 能做什么",
    "上线第一天，和用一段时间以后，分别是什么样", "要做的事情清单",
    "代价和风险", "对大家日常工作的影响", "AI 的边界", "需要领导决定的事",
    "附录：AI 构想来源表",
)
DIMENSIONS = (
    "是什么", "大家的使用习惯", "历史数据怎么处理", "AI 四件事上线第一天的效果",
    "需要新做或补做的东西", "实施人", "工期", "主要风险", "安全和权限",
    "以后能扩展到什么程度", "对大家的影响", "需要领导决定的事",
)
FORBIDDEN = re.compile(
    r"FR-|NFR-|AT-|D-\d+|P[012]|M[123]|数据库|接口|API|服务器|部署|Docker|"
    r"模型参数|提示词|token|Claude|Codex|astra|推荐选择|建议选择|更好的方案|"
    r"优先选择|首选方案|最优方案|彻底解决|勉强可行", re.I
)
NUMBER = r"(?:\d+(?:\.\d+)?|[零一二两三四五六七八九十百千万几数半]+)"
DURATION = re.compile(r"(?<![下第每\d零一二两三四五六七八九十百千万几数半])" + NUMBER
                      + r"\s*(?:个\s*)?(?:工作日|星期|礼拜|小时|季度|周|月|天|年)(?:内|后|左右)?")
MONEY = re.compile(r"[￥¥$€£]\s*\d|" + NUMBER + r"\s*(?:万元|亿元|元|美元|美金|人民币)")
REAL_NUMBERS = re.compile(r"(?<!\d)(?:1365|97|63|17)(?!\d)")
HAN = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")
DOC_SECTION = re.compile(r"^## (\d+)\. (.+)$", re.M)
SLIDE = re.compile(r"^## 第 (\d+) 页：(.+)$", re.M)
INDEPENDENCE = re.compile(
    r"方案[AB]|[AB][、/／][AB]|另一个方案|另一(?:个)?方案|两种方案|两个方案|两方案|"
    r"选(?:择)?哪个方案|采用哪个方案|对照|比在OA里|比新系统|"
    r"(?:相比|相较|比较).{0,12}(?:OA|新系统)|(?<![A-Za-z])[AB][：:]", re.I
)
NUMBERING = re.compile(r"方案[AB]|[AB][、/／][AB]|(?<![A-Za-z])[AB][：:]", re.I)
REFERENCE_FILES = ("OAgentFN.docx", "TeamHub_产品需求规格说明书_V0.7.md",
                   "TeamHub_产品需求规格说明书_V0.7.docx")
REFERENCE_NOTICE = "两份原始文档见本文件夹的'参考资料'子文件夹。"


def independence_errors(text, location, comparison=False):
    # 合并跨 run、换行或空格的词，避免排版拆字绕过检查。
    text = re.sub(r"<!--.*?-->", "", text, flags=re.S)
    pattern = NUMBERING if comparison else INDEPENDENCE
    return [f"{location}: {'方案编号' if comparison else '独立性禁用词'} {hit[0]}"
            for hit in pattern.finditer(re.sub(r"\s+", "", text))]


def reference_errors(names):
    return [f"参考资料: 缺少文件 {name}" for name in REFERENCE_FILES if name not in names]


def sections(text, pattern):
    matches = list(pattern.finditer(text))
    return [(int(m[1]), m[2], text[m.end():matches[i + 1].start() if i + 1 < len(matches) else len(text)].strip())
            for i, m in enumerate(matches)]


def validate(contents):
    """接收文件名到正文的映射，返回全部问题；便于无落盘负例检查。"""
    errors = []
    for name in FILES:
        if not contents.get(name, "").strip():
            errors.append(f"{name}: 缺少内容文件或内容为空")

    shared = contents.get("shared.md", "")
    markers = list(BLOCK.finditer(shared))
    blocks = {}
    for i, marker in enumerate(markers):
        name = marker[1].strip()
        body = shared[marker.end():markers[i + 1].start() if i + 1 < len(markers) else len(shared)].strip()
        if name in blocks:
            errors.append(f"shared.md: 重复块 {name}")
        if not body:
            errors.append(f"shared.md: 空块 {name}")
        blocks[name] = body
    if not markers:
        errors.append("shared.md: 没有共用块")
    elif shared[:markers[0].start()].strip():
        errors.append("shared.md: 块外存在内容")

    def expand(text, location, trail=()):
        def replace(match):
            name = match[1].strip()
            if name not in blocks:
                errors.append(f"{location}: 未定义块 {name}")
                return ""
            if name in trail:
                errors.append(f"{location}: 循环块引用 {' -> '.join((*trail, name))}")
                return ""
            return expand(blocks[name], location, (*trail, name))
        result = REF.sub(replace, text)
        if "{{" in result or "}}" in result:
            errors.append(f"{location}: 未解析或格式错误的块引用")
        return result

    def scan(text, location):
        for pattern, label in ((FORBIDDEN, "禁用词"), (DURATION, "具体工期"), (MONEY, "具体金额")):
            # 现状中的日历日期不是实施工期；仍检查其余所有文字。
            target = re.sub(r"(?:\d{4}\s*年\s*)?\d{1,2}\s*月\s*\d{1,2}\s*日", "", text) if pattern is DURATION else text
            if pattern is DURATION:
                target = re.sub(r"半年的?(?:日报|历史数据)", "历史资料", target)
            for match in pattern.finditer(target):
                errors.append(f"{location}: {label} {match[0]}")

    for name, body in blocks.items():
        expanded = expand(body, f"shared.md/{name}", (name,))
        scan(expanded, f"shared.md/{name}")
        if name != "现状" and REAL_NUMBERS.search(body):
            errors.append(f"shared.md/{name}: 真实数字只能出现在现状块")
        if "示意" in name:
            if "示意" not in expanded or re.search(r"\d", expanded):
                errors.append(f"shared.md/{name}: 示意例子须标明示意且不含数字")
    for value in ("1365", "97", "63", "17"):
        if value not in blocks.get("现状", ""):
            errors.append(f"shared.md/现状: 缺少真实数字 {value}")

    expanded_files = {}
    for name in FILES[1:]:
        raw = contents.get(name, "")
        text = expand(raw, name)
        expanded_files[name] = text
        scan(text, name)
        errors.extend(independence_errors(text, name, comparison=name == "compare.md"))
        if REAL_NUMBERS.search(raw):
            errors.append(f"{name}: 真实数字只能出现在现状块")
    if re.search(r"内置|现成", expanded_files["compare.md"]):
        errors.append("compare.md: 禁用词 内置/现成")
    for dimension in DIMENSIONS:
        if not re.search(r"^\| " + re.escape(dimension) + r" \|", expanded_files["compare.md"], re.M):
            errors.append(f"compare.md: 缺少比较维度 {dimension}")

    # 不仅比较引用集合，也核对展开后的共用章/页（包括讲稿）逐字相同。
    def used(text, seen=None):
        found = set() if seen is None else seen
        for match in REF.finditer(text):
            name = match[1].strip()
            if name not in found:
                found.add(name)
                used(blocks.get(name, ""), found)
        return found

    for suffix in ("doc.md", "ppt.md"):
        a = used(contents.get(f"A_{suffix}", ""))
        b = used(contents.get(f"B_{suffix}", ""))
        if a != b:
            errors.append(f"A/B_{suffix}: 共用块集合不同 {sorted(a ^ b)}")

    docs, slides = {}, {}
    for group in ("A", "B"):
        filename = f"{group}_doc.md"
        chapters = sections(expanded_files[filename], DOC_SECTION)
        docs[group] = chapters
        if [(n, title) for n, title, _ in chapters] != list(enumerate(CHAPTERS, 1)):
            errors.append(f"{filename}: 必须按顺序包含修订后的 11 个章节标题")
        if REFERENCE_NOTICE not in text_body(chapters, 11):
            errors.append(f"{filename}: 附录缺少参考资料说明")
        for n, _, body in chapters:
            if not body:
                errors.append(f"{filename}: 第 {n} 章内容为空")
            if n != 11 and re.search(r"OAgent|TeamHub 需求说明书|来源(?:对照)?表", body):
                errors.append(f"{filename}: 来源只能出现在附录")
        filename = f"{group}_ppt.md"
        pages = sections(expanded_files[filename], SLIDE)
        slides[group] = pages
        if not 12 <= len(pages) <= 16:
            errors.append(f"{filename}: 页数 {len(pages)}，要求 12 到 16")
        if [n for n, _, _ in pages] != list(range(1, len(pages) + 1)):
            errors.append(f"{filename}: 页码不连续")
        for n, _, body in pages:
            parts = re.fullmatch(r"### 页面文字\s*\n(.+?)\n### 讲稿备注\s*\n(.+)", body, re.S)
            if not parts:
                errors.append(f"{filename}: 第 {n} 页缺少页面文字或讲稿备注")
                continue
            notes = parts[2].strip()
            count = len(HAN.findall(notes))
            if not 100 <= count <= 200:
                errors.append(f"{filename}: 第 {n} 页备注 {count} 个汉字，要求 100 到 200")
            if "我" in notes:
                errors.append(f"{filename}: 第 {n} 页备注出现第一人称")
            if re.search(r"OAgent|TeamHub 需求说明书|来源对照表", body):
                errors.append(f"{filename}: PPT 不应标来源")
    if len(slides["A"]) != len(slides["B"]):
        errors.append("A/B_ppt.md: 页数不一致")
    for label, groups, common in (("Word", docs, (2, 4, 9, 10, 11)),
                                  ("PPT", slides, (2, 4, 5, 6, 7, 8, 9, 10, 14))):
        a = {n: (title, body) for n, title, body in groups["A"]}
        b = {n: (title, body) for n, title, body in groups["B"]}
        for n in common:
            if n not in a or n not in b or a[n] != b[n]:
                errors.append(f"{label}: 共用章/页 {n} 缺失或文字不同")
    return list(dict.fromkeys(errors))


def text_body(chapters, number):
    return next((body for n, _, body in chapters if n == number), "")


OUTPUTS = {
    "A_doc.md": "在OA里加AI方案.docx",
    "B_doc.md": "新系统取代OA方案.docx",
    "compare.md": "两种方案对照.docx",
    "A_ppt.md": "在OA里加AI方案.pptx",
    "B_ppt.md": "新系统取代OA方案.pptx",
}
COMMON_SLIDES = (2, 4, 5, 6, 7, 8, 9, 10, 14)
NS = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
      "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
      "p": "http://schemas.openxmlformats.org/presentationml/2006/main"}


def expand_files(contents):
    markers = list(BLOCK.finditer(contents["shared.md"]))
    blocks = {m[1]: contents["shared.md"][m.end():markers[i + 1].start()
              if i + 1 < len(markers) else len(contents["shared.md"])].strip()
              for i, m in enumerate(markers)}

    def expand(text, trail=()):
        def replace(m):
            name = m[1].strip()
            if name in trail or name not in blocks:
                raise ValueError(f"无效块引用：{name}")
            return expand(blocks[name], (*trail, name))
        return REF.sub(replace, text)
    return {name: expand(contents[name]) for name in FILES[1:]}


def plain(text):
    return re.sub(r"\s+", "", text.replace("**", ""))


def content_lines(text):
    text = re.sub(r"<!--.*?-->", "", text, flags=re.S)
    for line in text.splitlines():
        line = line.strip()
        if not line or re.fullmatch(r"[|:\s-]+", line):
            continue
        if line.startswith("|"):
            yield from (c.strip() for c in line.strip("|").split("|"))
        else:
            yield re.sub(r"^(?:#{1,6}\s+|-\s+)", "", line)


def ppt_parts(body):
    parts = re.fullmatch(r"### 页面文字\s*\n(.+?)\n### 讲稿备注\s*\n(.+)", body, re.S)
    if not parts:
        raise ValueError("页面文字/讲稿备注格式错误")
    return parts[1].strip(), parts[2].strip()


def expected_slide_lines(number, body):
    visible, _ = ppt_parts(body)
    lines = list(content_lines(visible))
    if number == 3:
        # 编排指令变成原生形状，箭头不再作为文字。
        return [s.strip() for s in lines[0].split("→")] + [lines[1].split("说明框：", 1)[1]]
    return lines


def validate_records(contents, records):
    """校验从 OOXML 抽取的文字；同一入口支持无落盘破坏性负例。"""
    errors = []
    expanded = expand_files(contents)
    for source, filename in OUTPUTS.items():
        if filename not in records:
            errors.append(f"{filename}: 缺少生成文件")
            continue
        record = records[filename]
        all_text = record.get("text", "")
        if source.endswith("_ppt.md"):
            pages = sections(expanded[source], SLIDE)
            slides = record.get("slides", [])
            if len(slides) != len(pages):
                errors.append(f"{filename}: 页数 {len(slides)} 与内容稿 {len(pages)} 不同")
            for (n, title, body), slide in zip(pages, slides):
                _, notes = ppt_parts(body)
                if plain(title) not in plain(slide["text"]):
                    errors.append(f"{filename}: 第 {n} 页缺标题 {title}")
                if slide["notes"].strip() != notes:
                    errors.append(f"{filename}: 第 {n} 页备注缺失或与内容稿不同")
                required = expected_slide_lines(n, body)
                if 5 <= n <= 8:
                    # 审查批准：类别前缀移到左列；第 7 页两条 AI 内容用分号连接。
                    required = [re.sub(r"^(场景|AI|人|示意)：", "", line) for line in required]
                    if n == 7:
                        required[1] = required[1].rstrip("。")
                for line in required:
                    if plain(line) not in plain(slide["text"]):
                        errors.append(f"{filename}: 第 {n} 页缺内容 {line[:35]}")
            all_text += "\n" + "\n".join(s["text"] + "\n" + s["notes"] for s in slides)
        else:
            for line in content_lines(expanded[source]):
                if plain(line) not in plain(all_text):
                    errors.append(f"{filename}: 缺内容 {line[:35]}")
            if source != "compare.md":
                for n, title, _ in sections(expanded[source], DOC_SECTION):
                    if f"{n}. {title}" not in record.get("headings", []):
                        errors.append(f"{filename}: 正文章标题缺失 {n}. {title}")
        for hit in FORBIDDEN.finditer(all_text):
            errors.append(f"{filename}: 禁用词 {hit[0]}")
        errors.extend(independence_errors(all_text, filename, comparison=source == "compare.md"))
        if "{{" in all_text or "}}" in all_text:
            errors.append(f"{filename}: 残留块引用")
    a = records.get(OUTPUTS["A_ppt.md"], {}).get("slides", [])
    b = records.get(OUTPUTS["B_ppt.md"], {}).get("slides", [])
    for n in COMMON_SLIDES:
        if n <= min(len(a), len(b)) and a[n - 1] != b[n - 1]:
            errors.append(f"PPT: 共用页 {n} 的内容、备注或版式不完全相同")
    return errors


def package_text(package):
    """所有 XML 文本，包括页眉页脚、表格、讲稿、隐藏页、母版及批注。"""
    texts = []
    tags = {f"{{{NS[prefix]}}}t" for prefix in ("w", "a")}
    for part in package.namelist():
        if part.endswith(".xml"):
            node = ET.fromstring(package.read(part))
            texts.append("".join(t.text or "" for t in node.iter() if t.tag in tags))
    return "\n".join(texts)


def xml_text(element, namespace):
    return "\n".join("".join(t.text or "" for t in p.findall(f".//{namespace}:t", NS))
                     for p in element.findall(f".//{namespace}:p", NS))


def extract_outputs(root):
    records, errors = {}, []
    for source, filename in OUTPUTS.items():
        path = root / filename
        if not path.exists():
            continue
        try:
            with ZipFile(path) as package:
                if source.endswith("_ppt.md"):
                    # presentation.xml 与关系表确定真实放映顺序，不依赖文件名排序。
                    presentation = ET.fromstring(package.read("ppt/presentation.xml"))
                    rels = ET.fromstring(package.read("ppt/_rels/presentation.xml.rels"))
                    targets = {r.attrib["Id"]: r.attrib["Target"] for r in rels}
                    slides = []
                    for sid in presentation.findall("p:sldIdLst/p:sldId", NS):
                        rid = sid.attrib["{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"]
                        target = targets[rid]
                        part = target.lstrip("/") if target.startswith("/") else "ppt/" + target
                        raw = package.read(part)
                        node = ET.fromstring(raw)
                        relpath = str(Path(part).parent / "_rels" / (Path(part).name + ".rels")).replace("\\", "/")
                        notes = ""
                        if relpath in package.namelist():
                            import posixpath
                            for rel in ET.fromstring(package.read(relpath)):
                                if rel.attrib["Type"].endswith("/notesSlide"):
                                    target = rel.attrib["Target"]
                                    npart = target.lstrip("/") if target.startswith("/") else posixpath.normpath(posixpath.join(posixpath.dirname(part), target))
                                    nroot = ET.fromstring(package.read(npart))
                                    for shape in nroot.findall(".//p:sp", NS):
                                        ph = shape.find("p:nvSpPr/p:nvPr/p:ph", NS)
                                        if ph is not None and ph.get("type") == "body":
                                            notes = xml_text(shape, "a")
                        slides.append({"text": xml_text(node, "a"), "notes": notes, "xml": raw})
                    records[filename] = {"slides": slides, "text": package_text(package)}
                else:
                    node = ET.fromstring(package.read("word/document.xml"))
                    headings = []
                    for p in node.findall(".//w:p", NS):
                        style = p.find("w:pPr/w:pStyle", NS)
                        if style is not None and style.get("{" + NS["w"] + "}val") == "Heading1":
                            headings.append("".join(t.text or "" for t in p.findall(".//w:t", NS)))
                    texts = [xml_text(node, "w")]
                    for part in package.namelist():
                        if re.match(r"word/(header|footer)\d+\.xml$", part):
                            texts.append(xml_text(ET.fromstring(package.read(part)), "w"))
                    records[filename] = {"text": "\n".join(texts) + "\n" + package_text(package), "headings": headings,
                                         "xml": package.read("word/document.xml")}
        except Exception as exc:
            errors.append(f"{filename}: 无法读取成品 {exc}")
    return records, errors


def slide_shapes(raw):
    """读取实际成品的文字、字号、位置和颜色，而不是匹配生成脚本源码。"""
    result = []
    for shape in ET.fromstring(raw).findall(".//p:sp", NS):
        value = xml_text(shape, "a")
        if not value.strip():
            continue
        transform = shape.find("p:spPr/a:xfrm", NS)
        off, extent = transform.find("a:off", NS), transform.find("a:ext", NS)
        sizes = [float(p.get("sz")) / 100 for p in shape.findall(".//a:rPr", NS) if p.get("sz")]
        colors = [p.get("val") for p in shape.findall(".//a:rPr/a:solidFill/a:srgbClr", NS)]
        result.append({"text": value, "x": int(off.get("x")) / 914400,
                       "y": int(off.get("y")) / 914400, "w": int(extent.get("cx")) / 914400,
                       "h": int(extent.get("cy")) / 914400, "sizes": sizes, "colors": colors})
    return result


def review_slide_errors(number, shapes):
    errors = []
    page_marks = [s["text"] for s in shapes if s["x"] < 1.5 and s["y"] < .85]
    if (number == 1 and page_marks) or (number != 1 and page_marks != [f"{number:02d}"]):
        errors.append("封面不应显示页码，其他页应保留原页码")
    if number >= 4:
        title = [s for s in shapes if .85 <= s["y"] < 1.8]
        body = [s for s in shapes if s["y"] >= 1.8 and s["x"] >= 1.2]
        if not title or any(not s["sizes"] or any(not 28 <= x <= 32 for x in s["sizes"]) for s in title):
            errors.append("标题字号应约 30 pt")
        if not body or any(not s["sizes"] or min(s["sizes"]) < 20 for s in body):
            errors.append("正文应至少 20 pt，不得缩小字填入")
        if body and (max(s["y"] + s["h"] for s in body) < 6.4
                     or max(s["y"] + s["h"] for s in body) > 7.15):
            errors.append("正文须纵向铺开且不超出页面下边界")
        ordered = sorted(body, key=lambda s: s["y"])
        if any(a["y"] + a["h"] > b["y"] + .01 for a, b in zip(ordered, ordered[1:])):
            errors.append("正文文本框重叠")
        if 5 <= number <= 8:
            labels = [s for s in shapes if s["y"] >= 1.8 and s["x"] < 1.2]
            if [s["text"] for s in labels] != ["场景", "AI 做什么", "人做什么", "示意"]:
                errors.append("四件事分页必须使用四个类别标签，不得用步骤编号")
            if len({(s["x"], s["w"]) for s in labels}) != 1 or any(s["colors"] != ["7DD3FC"] for s in labels):
                errors.append("类别标签列须等宽对齐并使用强调色")
            if len(body) != 4 or any(re.match(r"^(场景|AI|人|示意)：", s["text"]) for s in body):
                errors.append("类别正文须四项且不重复标签前缀")
            if number == 7 and len(body) == 4:
                expected = "建议承接／有条件承接／暂不建议／信息不足；看能力缺口、资源冲突、复用资产和交期风险；列调整方向。"
                if plain(body[1]["text"]) != expected:
                    errors.append("第 7 页 AI 两条内容必须按原文用分号合并")
        if number == 14:
            labels = [s["text"] for s in shapes if s["y"] >= 1.8 and s["x"] < 1.2]
            numbered_body = [s for s in body if re.match(r"^\d+\.", s["text"])]
            if labels != ["1.", "2.", "3.", "4."] or numbered_body:
                errors.append("第 14 页只保留一套原文编号，不得重复或给对照引用编号")
    return errors


def review_compare_errors(raw):
    root = ET.fromstring(raw)
    errors = []
    paragraphs = ["".join(t.text or "" for t in p.findall(".//w:t", NS))
                  for p in root.findall("w:body/w:p", NS)]
    if "比较维度" in paragraphs:
        errors.append("删除表格外孤立的比较维度")
    if any("共同要求" in s and "各自怎么做" in s for s in paragraphs):
        errors.append("对照文件目录不得挤在同一行")
    tables = root.findall("w:body/w:tbl", NS)
    rows = tables[0].findall("w:tr", NS) if len(tables) == 1 else []
    if len(rows) != 13 or any(len(r.findall("w:tc", NS)) != 3 for r in rows):
        return errors + ["对照表须三列、一个表头及十二个维度"]
    widths = [int(c.get("{" + NS["w"] + "}w")) for c in tables[0].findall("w:tblGrid/w:gridCol", NS)]
    if len(widths) != 3 or not widths[0] < widths[1] == widths[2]:
        errors.append("维度列须窄于等宽的 A/B 列")
    for i, row in enumerate(rows):
        cells = row.findall("w:tc", NS)
        values = [xml_text(c, "w") for c in cells]
        if i == 0 and values != ["比较维度", "在 OA 里加 AI", "新系统取代 OA"]:
            errors.append("对照表表头须使用方案名称，不用编号")
        if i and (values[0] != DIMENSIONS[i - 1] or any(v.startswith(values[0] + "\n") for v in values[1:])):
            errors.append("维度名仅放在第一列")
        fill = cells[0].find("w:tcPr/w:shd", NS)
        if fill is None or fill.get("{" + NS["w"] + "}fill") != "E5E7EB":
            errors.append("维度列须用浅灰底")
        if ET.tostring(cells[1].find("w:tcPr", NS)) != ET.tostring(cells[2].find("w:tcPr", NS)):
            errors.append("A/B 列单元格样式须相同")
        styles = [set(ET.tostring(r) for r in cell.findall(".//w:rPr", NS)) for cell in cells[1:]]
        if styles[0] != styles[1]:
            errors.append("A/B 列文字样式须相同")
    return list(dict.fromkeys(errors))


def review_errors(records):
    errors = []
    for group in ("A", "B"):
        doc = records.get(OUTPUTS[f"{group}_doc.md"])
        if doc:
            body = ET.fromstring(doc["xml"]).find("w:body", NS)
            last = list(body)[-2]  # 最后一项是 sectPr。
            spacing = last.find("w:pPr/w:spacing", NS)
            if (last.tag != "{" + NS["w"] + "}p" or "".join(t.text or "" for t in last.findall(".//w:t", NS)).strip()
                    or spacing is None or spacing.get("{" + NS["w"] + "}line") != "20"):
                errors.append(f"{group} Word: 附录表后空段须为 1 pt，避免产生空白尾页")
        for n, slide in enumerate(records.get(OUTPUTS[f"{group}_ppt.md"], {}).get("slides", []), 1):
            errors.extend(f"{group} PPT 第 {n} 页: {e}" for e in review_slide_errors(n, slide_shapes(slide["xml"])))
    if OUTPUTS["compare.md"] in records:
        errors.extend(review_compare_errors(records[OUTPUTS["compare.md"]]["xml"]))
    return errors


def review_self_test(root):
    records, errors = extract_outputs(root)
    assert not errors, errors
    errors = review_errors(records)
    assert not errors, "审查回归失败：\n" + "\n".join(errors)
    # 用实际成品的内存副本逐项破坏，证明检查器不是只检查成功路径。
    slides = records[OUTPUTS["A_ppt.md"]]["slides"]
    cases = []
    shapes = slide_shapes(slides[0]["xml"])
    shapes.append({"text": "01", "x": .65, "y": .35})
    cases.append(("封面页码", review_slide_errors(1, shapes), "封面"))
    shapes = slide_shapes(slides[13]["xml"])
    next(s for s in shapes if s["x"] >= 1.2 and s["y"] >= 1.8)["text"] = "1. 重复编号"
    cases.append(("重复编号", review_slide_errors(14, shapes), "一套"))
    for label, key, value, wanted in (("小字", "sizes", [16], "至少 20"),
                                      ("上半页拥挤", "y", 2.0, "纵向铺开")):
        shapes = slide_shapes(slides[3]["xml"])
        for s in shapes:
            if s["y"] >= 1.8 and s["x"] >= 1.2:
                s[key] = value
        cases.append((label, review_slide_errors(4, shapes), wanted))
    shapes = slide_shapes(slides[4]["xml"])
    next(s for s in shapes if s["text"] == "场景")["text"] = "01"
    cases.append(("类别误作步骤", review_slide_errors(5, shapes), "类别标签"))
    shapes = slide_shapes(slides[6]["xml"])
    bodies = [s for s in shapes if s["y"] >= 1.8 and s["x"] >= 1.2]
    bodies[1]["text"] = bodies[1]["text"].replace("；", "。", 1)
    cases.append(("AI 合并丢失分号", review_slide_errors(7, shapes), "分号合并"))
    raw = records[OUTPUTS["compare.md"]]["xml"]
    for label, mutate, wanted in (
        ("回退两列", lambda r: r.find("w:body/w:tbl/w:tr", NS).remove(r.find("w:body/w:tbl/w:tr/w:tc", NS)), "三列"),
        ("维度底色丢失", lambda r: r.find("w:body/w:tbl/w:tr/w:tc/w:tcPr/w:shd", NS).set("{" + NS["w"] + "}fill", "FFFFFF"), "浅灰"),
    ):
        root = ET.fromstring(raw)
        mutate(root)
        cases.append((label, review_compare_errors(ET.tostring(root)), wanted))
    for label, errors, expected in cases:
        assert any(expected in e for e in errors), (label, errors)
        print(f"PASS 审查负例：{label}")
    print(f"PASS：五项审查成品回归及 {len(cases)} 个破坏性负例。")


def self_test(contents):
    expanded = expand_files(contents)
    records = {}
    for source, filename in OUTPUTS.items():
        if source.endswith("_ppt.md"):
            records[filename] = {"slides": [
                {"text": title + "\n" + "\n".join(expected_slide_lines(n, body)),
                 "notes": ppt_parts(body)[1], "xml": b"same-layout"}
                for n, title, body in sections(expanded[source], SLIDE)]}
        else:
            records[filename] = {"text": "\n".join(content_lines(expanded[source])),
                                 "headings": [f"{n}. {title}" for n, title, _ in sections(expanded[source], DOC_SECTION)]}
    assert not validate_records(contents, records), validate_records(contents, records)
    cases = []
    missing = copy.deepcopy(contents)
    missing["A_doc.md"] = ""
    cases.append(("内容稿缺内容", validate(missing), "缺少内容"))
    banned = copy.deepcopy(contents)
    banned["A_doc.md"] += "\n数据库\n"
    cases.append(("内容稿禁用词", validate(banned), "禁用词 数据库"))
    bad = copy.deepcopy(records)
    del bad[OUTPUTS["A_doc.md"]]
    cases.append(("成品缺文件", validate_records(contents, bad), "缺少生成文件"))
    for label, mutate, expected in (
        ("Word 缺正文标题", lambda r: r[OUTPUTS["A_doc.md"]]["headings"].clear(), "正文章标题缺失"),
        ("PPT 缺页", lambda r: r[OUTPUTS["A_ppt.md"]]["slides"].pop(), "页数"),
        ("PPT 缺标题", lambda r: r[OUTPUTS["A_ppt.md"]]["slides"][4].update(text=""), "缺标题"),
        ("PPT 缺备注", lambda r: r[OUTPUTS["A_ppt.md"]]["slides"][0].update(notes=""), "备注缺失"),
        ("PPT 错备注", lambda r: r[OUTPUTS["A_ppt.md"]]["slides"][0].update(notes="备注被改变"), "与内容稿不同"),
        ("Word 禁用词", lambda r: r[OUTPUTS["A_doc.md"]].update(text=r[OUTPUTS["A_doc.md"]]["text"] + "数据库"), "禁用词 数据库"),
        ("PPT 禁用词", lambda r: r[OUTPUTS["A_ppt.md"]]["slides"][0].update(text="API"), "禁用词 API"),
        ("备注禁用词", lambda r: r[OUTPUTS["B_ppt.md"]]["slides"][0].update(notes="token"), "禁用词 token"),
        ("共用页版式漂移", lambda r: r[OUTPUTS["B_ppt.md"]]["slides"][1].update(xml=b"different"), "不完全相同"),
    ):
        bad = copy.deepcopy(records)
        mutate(bad)
        cases.append((label, validate_records(contents, bad), expected))
    for label, errors, expected in cases:
        assert any(expected in e for e in errors), (label, errors)
        print(f"PASS 负例：{label} -> 预期失败：{next(e for e in errors if expected in e)}")
    print(f"PASS：{len(cases)} 个负例及一个完整正例；未修改任何内容稿或成品。")
    independence_self_test(contents, records)


def independence_self_test(contents, records):
    assert not independence_errors("OA：保留原入口，OA\nAI 整理资料。", "正常措辞")
    cases = ("方案 A", "方案 B", "方案A", "方案B", "A、B", "另一个方案", "两种方案",
             "两个方案", "选哪个方案", "对照", "比在 OA 里加 AI 大", "比新系统少",
             "另一方案", "两方案相同", "选择哪个方案", "A：", "B：", "方\n案 A")
    count = 0
    for source in ("A_doc.md", "B_doc.md", "A_ppt.md", "B_ppt.md"):
        for phrase in cases:
            bad_source = copy.deepcopy(contents)
            bad_source[source] += "\n" + phrase
            assert any("独立性禁用词" in e for e in validate(bad_source)), (source, phrase)
            # 成品独立扫描不能只靠逐字匹配内容稿发现问题。
            bad = copy.deepcopy(records)
            record = bad[OUTPUTS[source]]
            record["text"] = record.get("text", "") + phrase
            assert any("独立性禁用词" in e for e in validate_records(contents, bad)), (source, phrase)
            count += 2
        if source.endswith("_ppt.md"):
            bad = copy.deepcopy(records)
            bad[OUTPUTS[source]]["slides"][0]["notes"] += "另一方案"
            assert any("独立性禁用词" in e for e in validate_records(contents, bad))
            count += 1
    for phrase in ("A：", "B：", "A:", "B:", "方案 A", "A、B"):
        bad = copy.deepcopy(records)
        bad[OUTPUTS["compare.md"]]["text"] += phrase
        assert any("方案编号" in e for e in validate_records(contents, bad))
        count += 1
    assert not reference_errors(set(REFERENCE_FILES))
    for name in REFERENCE_FILES:
        assert reference_errors(set(REFERENCE_FILES) - {name}) == [f"参考资料: 缺少文件 {name}"]
        count += 1
    # 真实 ZIP/XML 抽取路径：跨 run、页眉、批注、讲稿及隐藏页均不能漏检。
    from io import BytesIO
    for part, prefix in (("word/header1.xml", "w"), ("word/comments.xml", "w"),
                         ("ppt/notesSlides/notesSlide1.xml", "a"), ("ppt/slides/slide99.xml", "a")):
        data = BytesIO()
        with ZipFile(data, "w") as package:
            package.writestr(part, f'<root xmlns:{prefix}="{NS[prefix]}"><{prefix}:p>'
                             f'<{prefix}:r><{prefix}:t>方案</{prefix}:t></{prefix}:r>'
                             f'<{prefix}:r><{prefix}:t> B</{prefix}:t></{prefix}:r>'
                             f'</{prefix}:p></root>')
        with ZipFile(data) as package:
            assert independence_errors(package_text(package), part), part
        count += 1
    print(f"PASS：任务 3 独立性、备注、对照编号、参考资料共 {count} 个内存负例。")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-only", action="store_true")
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--output-dir", type=Path)
    args = parser.parse_args()
    root = Path(__file__).resolve().parent
    contents, read_errors = {}, []
    for name in FILES:
        try:
            contents[name] = (root / name).read_text(encoding="utf-8")
        except (OSError, UnicodeError) as exc:
            read_errors.append(f"{name}: 读取失败 {exc}")
    output = args.output_dir or root.parent / "方案材料"
    references = output / "参考资料"
    names = {p.name for p in references.rglob("*") if p.is_file()} if references.is_dir() else set()
    errors = read_errors + validate(contents) + reference_errors(names)
    if not errors and args.self_test:
        self_test(contents)
        review_self_test(output)
        return 0
    if not errors and not args.source_only:
        records, extraction_errors = extract_outputs(output)
        errors += extraction_errors + validate_records(contents, records) + review_errors(records)
    if errors:
        print("FAIL：内容/成品检查未通过")
        for error in errors:
            print(f"- {error}")
        return 1
    print("PASS：6 个内容文件；引用、禁用词、备注、页数、章节、共用文字、工期金额及真实数字检查通过。")
    if not args.source_only:
        print("PASS：5 个成品；全文、标题、PPT 页数、逐页原文备注、禁用词、共用页文字与版式检查通过。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
