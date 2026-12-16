"""只读打开本任务成品，用独立 Office 实例导出 PDF 和文字边界报告。

需要本机 Word、PowerPoint 与 .venv 中的 pywin32。已有 Office 进程时拒绝执行。
"""
from pathlib import Path
import json
import subprocess
import pythoncom
import win32com.client

ROOT = Path(__file__).resolve().parent.parent / "方案材料"
RENDER = Path(__file__).resolve().parents[3] / ".superpowers/sdd/proposals/renders"
NAMES = ("在OA里加AI方案", "新系统取代OA方案")
REFERENCE = next((ROOT / "参考资料").rglob("TeamHub_产品需求规格说明书_V0.7.docx"))


def main():
    active = subprocess.run(["tasklist", "/FO", "CSV", "/NH"], capture_output=True).stdout.lower()
    if b'"winword.exe"' in active or b'"powerpnt.exe"' in active:
        raise RuntimeError("已有 Office 进程；不接管或关闭已有应用。")
    RENDER.mkdir(parents=True, exist_ok=True)
    reports = []
    pythoncom.CoInitialize()
    word = win32com.client.DispatchEx("Word.Application")
    try:
        word.Visible = False
        word.DisplayAlerts = 0
        word.AutomationSecurity = 3
        documents = [ROOT / f"{name}.docx" for name in (*NAMES, "两种方案对照")]
        for source in [*documents, REFERENCE]:
            name = source.stem
            doc = word.Documents.Open(str(source), ConfirmConversions=False,
                                      ReadOnly=True, AddToRecentFiles=False)
            try:
                doc.Repaginate()
                pages = doc.ComputeStatistics(2)
                doc.ExportAsFixedFormat(str(RENDER / f"{name}_doc.pdf"), 17)
                reports.append({"file": name + ".docx", "pages": pages})
                print(f"{name}.docx: {pages} pages -> PDF", flush=True)
            finally:
                doc.Close(SaveChanges=0)
    finally:
        word.Quit(SaveChanges=0)
    ppt = win32com.client.DispatchEx("PowerPoint.Application")
    try:
        ppt.AutomationSecurity = 3
        for name in NAMES:
            deck = ppt.Presentations.Open(str(ROOT / f"{name}.pptx"), ReadOnly=True, WithWindow=False)
            try:
                issues = []
                for slide in deck.Slides:
                    for shape in slide.Shapes:
                        if shape.HasTextFrame and shape.TextFrame2.HasText:
                            frame = shape.TextFrame2
                            text = frame.TextRange
                            h = shape.Height - frame.MarginTop - frame.MarginBottom
                            w = shape.Width - frame.MarginLeft - frame.MarginRight
                            if text.BoundHeight > h + 2 or text.BoundWidth > w + 2:
                                issues.append({"slide": slide.SlideIndex, "shape": shape.Name,
                                               "text": text.Text, "height": text.BoundHeight,
                                               "available_height": h, "width": text.BoundWidth,
                                               "available_width": w})
                deck.SaveCopyAs(str(RENDER / f"{name}_ppt.pdf"), 32)
                reports.append({"file": name + ".pptx", "pages": deck.Slides.Count, "overflow": issues})
                print(f"{name}.pptx: {deck.Slides.Count} slides, overflow={len(issues)} -> PDF", flush=True)
            finally:
                deck.Close()
    finally:
        ppt.Quit()
        pythoncom.CoUninitialize()
    (RENDER / "office-layout.json").write_text(json.dumps(reports, ensure_ascii=False, indent=2), encoding="utf-8")
    if any(r.get("overflow") for r in reports):
        raise SystemExit("FAIL: PowerPoint reports overflowing text; see office-layout.json")


if __name__ == "__main__":
    main()
