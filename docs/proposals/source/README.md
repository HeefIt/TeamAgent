# 任务 3 生成与检查

所有命令从仓库根目录运行。内容稿是成品文字的唯一来源，修改后重新生成。
本任务不提交、不推送，改动留在工作区供审阅。参考资料只读。

## 内容稿与成品

保留内部文件名，A/B 仅用于脚本识别，不出现在方案成品文字中。

| 内容稿 | 成品（均在 `docs/proposals/方案材料/`） |
|---|---|
| `A_doc.md` | `在OA里加AI方案.docx` |
| `A_ppt.md` | `在OA里加AI方案.pptx` |
| `B_doc.md` | `新系统取代OA方案.docx` |
| `B_ppt.md` | `新系统取代OA方案.pptx` |
| `compare.md` | `两种方案对照.docx` |

`shared.md` 集中维护共用块，生成时递归展开。两份 Word 均为 11 章，
删除原对照章，附录顺延；两份 PPT 均为 14 页。来源表内容及来源名称不变，
表前增加“两份原始文档见本文件夹的'参考资料'子文件夹。”。

要求冲突的处理：设计第 14 节称保留“AI 构想来源对照表”，而 brief 要求
方案全文不能出现“对照”。本次保留整张表，标题改为“AI 构想来源表”，
共用块改名为“来源表”。“对照团队能力”“对照验收标准”分别改为
“结合团队能力”“按验收标准”，不减少含义或风险信息。

## 重建和检查

沿用根目录 `.venv` 和本目录 `node_modules`，不新增依赖。
Word 使用 python-docx，PPT 沿用 PptxGenJS，保留原生可编辑形状和逐页备注。
检查器仅使用 Python 标准库，渲染使用现有 Office、pywin32、PyMuPDF 和 Pillow。

```powershell
.\.venv\Scripts\python.exe -B docs/proposals/source/check.py --source-only
.\.venv\Scripts\python.exe -B docs/proposals/source/build.py
.\.venv\Scripts\python.exe -B docs/proposals/source/check.py --self-test
.\.venv\Scripts\python.exe -B docs/proposals/source/check.py
.\.venv\Scripts\python.exe -B docs/proposals/source/render_office.py
.\.venv\Scripts\python.exe -B docs/proposals/source/render_pages.py
```

`build.py` 可重复运行，只写五个固定成品，不删除或重建“方案材料”目录。
`build_slides.mjs` 接收标准输入，只允许写两个固定 PPT 路径。
两个生成脚本均不改 `参考资料/`（其下按作者分子文件夹：`子昂/`、`海明/`；检查按文件名递归查找），不删除根目录旧成品和旧渲染。

`check.py --source-only` 检查稿件和三个参考文件是否存在；默认还检查五个成品。
`--self-test` 检查真实成品版式，并运行内存违规负例，不落盘破坏文件。
`--output-dir` 可指定待检查的成品目录，其下也须有 `参考资料/`。
原有引用、禁词、字数、页数、章节、共用文字、工期金额、真实数字和版式检查保留，
章节编号与对照表头按本任务更新。新增独立性扫描会合并 run 和空白，
覆盖正文、表格、页眉页脚、讲稿、隐藏页、母版和批注。
自然语言规则不能穷举所有比较说法，仍需按 Review Focus 进行语义审阅。

## 渲染位置与安全

全部本轮渲染产物位于 `.superpowers/sdd/proposals/renders/`。
Office 以只读方式打开文件，关闭时不保存；已有 Office 进程时拒绝接管。
除五个成品外，还只读渲染参考资料中的需求说明书 V0.7 Word。

PDF 使用 `_doc` / `_ppt` 后缀；页图为 `<简称>-<类型>/page-N.png`；
总览为 `contact-<简称>-<类型>-N.png`，每张最多六页，2 列 3 行。
简称沿用 `A`、`B`、`compare`，需求说明书新增 `requirements`。
页数减少后的多余图只按已核实的精确路径清理，不清空整个目录。

## 本轮验证证据

- 先改 `check.py`，运行 `--source-only` 在旧稿上预期失败：
  编号、比较句、对照引用、旧章节与缺少参考说明均被检出；再修改稿件和生成器。
- 六份稿件、五个成品完整检查通过；12 个原有内容/成品负例、8 个版式负例、
  159 个新增独立性、备注、编号、参考文件及 ZIP/XML 抽取负例全部通过。
- 渲染发现附录表后的空段产生空白尾页；先补检查确认失败，再将空段设为 1 pt。
  最终两份方案 Word 各 9 页，对照 Word 2 页，两份 PPT 各 14 页。
- Office 两份 PPT 文字边界越界均为 0，见渲染目录 `office-layout.json`。
- 按文档与演示文稿技能的渲染核验要求逐页查看五个成品的 48 页图，
  未发现截断、重叠、乱码或空白尾页；保持既有版式。
- 参考需求说明书为 63 页，已生成并查看 11 张总览。
  第 1–4 页版本修订表、第 52–63 页附录表的长文本列过窄，频繁换行并跨页，
  存在明显阅读负担；未发现明显乱码。只报告问题，不修改原文件。

## 交接

下一步由审阅者检查独立性、风险信息完整性及参考资料指纹，再决定提交。
根目录旧五个成品和 `docs/proposals/renders/` 保留原样，后续清理由 Claude 处理。
