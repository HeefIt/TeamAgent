// Used by build.py; source copy arrives on stdin, without rewriting it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pptxgen from 'pptxgenjs';

const decks = JSON.parse(fs.readFileSync(0, 'utf8'));
const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '方案材料');
const allowed = new Set(['在OA里加AI方案.pptx', '新系统取代OA方案.pptx']
  .map(name => path.join(out, name)));
if (decks.length !== 2 || new Set(decks.map(deck => path.resolve(deck.filename))).size !== 2
    || decks.some(deck => !allowed.has(path.resolve(deck.filename)))) {
  throw new Error('只允许写方案材料中的两个固定 PPT 成品');
}
const C = { bg: '0F172A', accent: '7DD3FC', text: 'E2E8F0', stroke: '475569' };
const FONT = '微软雅黑';

function text(slide, value, x, y, w, h, extra = {}) {
  slide.addText(value, { x, y, w, h, fontFace: FONT, fontSize: 23,
    color: C.text, margin: 0, breakLine: false, valign: 'mid',
    paraSpaceAfterPt: 0, lang: 'zh-CN', ...extra });
}

function estimateLines(value, width, size) {
  const units = [...value].reduce((sum, c) => sum + (/[^\x00-\xff]/.test(c) ? 1 : .55), 0);
  return Math.max(1, Math.ceil(units / (width * 72 / size)));
}

function wrap(value, width, size) {
  // Explicit soft layout breaks prevent Office's CJK punctuation hanging past boxes.
  const limit = width * 72 / size - 1.8;
  const lines = [];
  let line = '', used = 0;
  // Keep short Latin words and digit groups intact at line boundaries.
  for (const char of value.match(/[A-Za-z0-9]+|[\s\S]/gu) ?? []) {
    const unit = [...char].reduce((sum, c) => sum + (/[^\x00-\xff]/.test(c) ? 1 : .55), 0);
    if (used + unit > limit && line && !/[，。、；：！？）》”’]/.test(char)) {
      lines.push(line); line = ''; used = 0;
    }
    line += char; used += unit;
  }
  if (line) lines.push(line);
  return lines;
}

for (const deck of decks) {
  const ppt = new pptxgen();
  ppt.layout = 'LAYOUT_WIDE';
  ppt.author = '';
  ppt.subject = '';
  ppt.title = deck.pages[0].title;
  ppt.company = '';
  ppt.lang = 'zh-CN';
  ppt.theme = { headFontFace: FONT, bodyFontFace: FONT, lang: 'zh-CN' };
  for (const page of deck.pages) {
    const slide = ppt.addSlide();
    slide.background = { color: C.bg };
    if (page.number !== 1) {
      text(slide, String(page.number).padStart(2, '0'), .65, .35, .7, .45,
           { fontSize: 20, color: C.accent, bold: true });
    }
    if (page.number === 1) {
      text(slide, page.title, .8, 1.6, 11.75, 1.35, { fontSize: 37, bold: true });
      text(slide, page.lines[0], .85, 3.3, 11.5, 1.2, { fontSize: 25 });
      text(slide, page.lines[1], .85, 5.15, 11.5, .6, { fontSize: 25, color: C.accent });
    } else {
      text(slide, page.title, .7, .95, 12, .7, { fontSize: 30, bold: true });
      if (page.number === 3) {
        const x = .7, y = 2.5, w = 2.5, h = 1.25, gap = .62;
        for (let i = 0; i < 4; i++) {
          slide.addShape(ppt.ShapeType.rect, { x: x + i * (w + gap), y, w, h,
            rectRadius: 0, fill: { color: C.bg }, line: { color: C.accent, width: 1.4 } });
          text(slide, page.lines[i], x + i * (w + gap) + .17, y + .12, w - .34, h - .24,
               { fontSize: 22, align: 'center' });
          if (i < 3) slide.addShape(ppt.ShapeType.line, {
            x: x + i * (w + gap) + w + .10, y: y + h / 2, w: gap - .2, h: 0,
            line: { color: C.accent, width: 1.4, beginArrowType: 'none', endArrowType: 'triangle' } });
        }
        slide.addShape(ppt.ShapeType.rect, { x: 3.82, y: 4.55, w: 5.62, h: 1.4,
          fill: { color: C.bg }, line: { color: C.accent, width: 1.4 } });
        text(slide, page.lines[4], 4.04, 4.73, 5.18, 1.04, { fontSize: 22 });
      } else {
        const categories = page.number >= 5 && page.number <= 8;
        const labels = categories ? ['场景', 'AI 做什么', '人做什么', '示意'] : [];
        let values = [...page.lines];
        if (categories) {
          values = values.map(s => s.replace(/^(场景|AI|人|示意)：\s*/, ''));
          if (page.number === 7) {
            values.splice(1, 2, values[1].replace(/。$/, '') + '；' + values[2]);
          }
        } else if (page.number === 14) {
          values = values.map(s => {
            const numbered = s.match(/^(\d+\.)\s*(.*)$/);
            labels.push(numbered ? numbered[1] : '');
            return numbered ? numbered[2] : s;
          });
        } else {
          values.forEach((_, i) => labels.push(String(i + 1).padStart(2, '0')));
        }
        const size = 24, x = categories ? 2.75 : 1.35, width = 12.7 - x;
        const wrapped = values.map(s => wrap(s, width, size));
        const lineCounts = wrapped.map(lines => lines.length);
        const heights = lineCounts.map(n => n * .45 + .08);
        const total = heights.reduce((a, b) => a + b, 0);
        const gap = (4.9 - total) / Math.max(1, heights.length - 1);
        if (gap < .14) throw new Error(`Slide ${page.number}: layout budget exceeded`);
        let y = 1.95;
        values.forEach((value, i) => {
          if (labels[i]) text(slide, labels[i], .72, y, categories ? 1.85 : .55, heights[i],
               { fontSize: 20, color: C.accent, valign: 'top' });
          text(slide, wrapped[i].join('\n'), x, y, width, heights[i], { fontSize: size, valign: 'top' });
          y += heights[i] + gap;
        });
      }
    }
    slide.addNotes(page.notes);
  }
  await ppt.writeFile({ fileName: deck.filename });
  console.log(`生成 ${deck.filename}`);
}
