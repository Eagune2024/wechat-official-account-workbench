const MAX = { title: 120, brief: 1200, summary: 300, body: 30000, id: 160, stage: 80 };
const OPENING_ID = 'ill-opening';
const BOLD = /\*\*([^*\n]+)\*\*|__([^_\n]+)__/g;
const MARKUP = /<[^<>]*>/g;
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const MAX_RECENT = 64;
const MAX_SIMILARITY_TEXT = 12000;
const COMMON_TERMS = new Set('公众号 工作台 这篇文 篇文章 文章中 在这里 这是一个 需要注 要注意 第一步 下一步 更多的 the and for are was with from this that you your our article content post'.split(' '));

function clip(text, limit) {
  if (text.length <= limit) return text;
  return text.slice(0, limit).replace(/[\ud800-\udbff]$/, '');
}

function field(article, name) {
  const value = article?.[name];
  const text = typeof value === 'string' ? value : name === 'id' && typeof value === 'number' ? String(value) : '';
  return clip(text.replace(/\r\n?/g, '\n').trim(), MAX[name]);
}

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (character) => ESCAPES[character]);
}

function boldText(text) {
  return text.replace(BOLD, '$1$2');
}

function visibleText(text) {
  return boldText(text).replace(MARKUP, '').replace(/[<>]/g, '').replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim();
}

function parseLine(line) {
  if (!line.trim()) return { kind: 'blank', text: '' };
  const heading = /^ {0,3}(#{1,6})[\t ]+(.+)$/.exec(line);
  if (heading) {
    const text = heading[2].replace(/[\t ]+#+[\t ]*$/, '').trim();
    if (text) return { kind: 'heading', level: heading[1].length, text };
  }
  const quote = /^ {0,3}>[\t ]?(.*)$/.exec(line);
  if (quote) return { kind: 'quote', text: quote[1] };
  const unordered = /^ {0,3}[-+*][\t ]+(.+)$/.exec(line);
  if (unordered) return { kind: 'unordered', text: unordered[1] };
  const ordered = /^ {0,3}(\d{1,9})[.)][\t ]+(.+)$/.exec(line);
  if (ordered) return { kind: 'ordered', text: ordered[2], number: Number(ordered[1]) };
  return { kind: 'paragraph', text: line };
}

function parseBody(article) {
  return field(article, 'body').split('\n').map(parseLine);
}

function headingHash(text) {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < text.length; index += 1) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(text.charCodeAt(index))) * 0x100000001b3n);
  }
  return hash.toString(36);
}

function anchors(lines) {
  const result = new Map();
  const occurrences = new Map();
  for (let index = 0; index < lines.length && result.size < 4; index += 1) {
    const line = lines[index];
    if (line.kind !== 'heading' || line.level !== 2) continue;
    const key = line.text.normalize('NFC').replace(/\s+/g, ' ');
    const occurrence = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, occurrence);
    result.set(index, {
      id: `ill-${headingHash(`${key}\0${occurrence}`)}`,
      heading: clip(visibleText(line.text), 72) || '小节',
      occurrence,
    });
  }
  return result;
}

function slot(id, kind, label, placement, ratio, dimensions, optional, hint) {
  return {
    id, kind, label, placement, ratio, dimensions, optional, hint,
    checklist: ['画面与本节或全文主题相符', '主体远离裁切边缘，保留文字留白', '核对版权、肖像权及使用授权'],
  };
}

export function imagePlan(article) {
  const plans = [
    slot('cover', 'cover', '横版封面', '文章顶部', '2.35:1', '900×383 px', false, '突出全文主题，缩小后仍能辨认主体。'),
    slot('cover-square', 'square', '方形封面', '分享卡片或列表缩略图', '1:1', '900×900 px', true, '主体居中，检查方形裁切效果。'),
  ];
  const sections = anchors(parseBody(article));
  for (const { id, heading, occurrence } of sections.values()) {
    const repeat = occurrence > 1 ? `（第${occurrence}处）` : '';
    plans.push(slot(id, 'illustration', `小节插图：${heading}${repeat}`, `“${heading}”标题后${repeat}`, '16:9', '960×540 px', true, '用场景、步骤或图解补充本节，不重复正文。'));
  }
  if (!sections.size) {
    plans.push(slot(OPENING_ID, 'illustration', '开篇插图', '正文开头', '16:9', '960×540 px', true, '用与主题相关的画面建立阅读语境。'));
  }
  return plans;
}

function plainObject(value) {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function rasterSource(assets, id) {
  if (!plainObject(assets) || !Object.hasOwn(assets, id) || typeof assets[id] !== 'string') return '';
  const value = assets[id];
  const match = /^data:image\/(?:jpeg|png|webp);base64,([a-z0-9+/]+={0,2})$/i.exec(value);
  if (!match || match[0] !== value) return '';
  const payload = match[1];
  const remainder = payload.length % 4;
  return remainder === 1 || (payload.endsWith('=') && remainder !== 0) ? '' : value;
}

function image(assets, id, alt) {
  const source = rasterSource(assets, id);
  return source ? `<figure style="margin:16px 0;"><img src="${escapeHtml(source)}" alt="${escapeHtml(alt)}" style="display:block;width:100%;max-width:100%;height:auto;border-radius:6px;"></figure>` : '';
}

function inlineHtml(text) {
  return escapeHtml(text).replace(BOLD, '<strong>$1$2</strong>');
}

// A closed set of text blocks and image slots is shared by the in-page preview and offline HTML.
export function articleLayout(article) {
  const lines = parseBody(article), sections = anchors(lines), blocks = [];
  if (!sections.size) blocks.push({ kind: 'image', slot: OPENING_ID, label: '开篇插图' });
  for (let index = 0; index < lines.length;) {
    const { kind, level, number, text } = lines[index];
    if (kind === 'blank') {
      index += 1;
    } else if (kind === 'heading') {
      const anchor = sections.get(index);
      blocks.push({ kind, level, text, anchor: anchor?.id });
      if (anchor) blocks.push({ kind: 'image', slot: anchor.id, label: `${anchor.heading}插图` });
      index += 1;
    } else {
      const group = [];
      do {
        group.push(lines[index].text);
        index += 1;
      } while (lines[index]?.kind === kind);
      blocks.push({ kind, lines: group, number });
    }
  }
  return { title: field(article, 'title') || '未命名文章', summary: field(article, 'summary'), blocks };
}

function bodyHtml(blocks, assets) {
  return blocks.map(({ kind, level, text, anchor, slot, label, lines, number }) => {
    if (kind === 'image') return image(assets, slot, label);
    if (kind === 'heading') {
      const id = anchor ? ` id="${anchor}"` : '';
      const size = level === 1 ? 24 : level === 2 ? 21 : level === 3 ? 18 : 16;
      return `<h${level}${id} style="font-size:${size}px;font-weight:650;line-height:1.4;margin:24px 0 10px;">${inlineHtml(text)}</h${level}>`;
    }
    const group = lines.map(inlineHtml);
    if (kind === 'ordered' || kind === 'unordered') {
      const tag = kind === 'ordered' ? 'ol' : 'ul';
      const start = kind === 'ordered' && number !== 1 ? ` start="${number}"` : '';
      return `<${tag}${start} style="margin:0 0 16px;padding-left:1.6em;">${group.map((item) => `<li style="margin:0 0 4px;line-height:1.75;">${item}</li>`).join('')}</${tag}>`;
    }
    const tag = kind === 'quote' ? 'blockquote' : 'p';
    const style = kind === 'quote' ? 'margin:0 0 16px;padding:8px 12px;background:#f4f6f5;border-left:3px solid #658477;' : 'margin:0 0 16px;line-height:1.75;';
    return `<${tag} style="${style}">${group.join('<br>')}</${tag}>`;
  }).join('\n');
}

export function renderArticle(article, assets = {}) {
  const layout = articleLayout(article);
  const title = escapeHtml(layout.title), { summary } = layout;
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; object-src 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title></head>
<body style="margin:0;background:#fff;color:#17211b;font:16px/1.75 system-ui,'Microsoft YaHei',sans-serif;overflow-wrap:anywhere;">
<main style="box-sizing:border-box;max-width:720px;margin:0 auto;padding:20px 16px 48px;"><article>
${image(assets, 'cover', '横版封面')}<h1 style="font-size:27px;line-height:1.35;margin:0 0 12px;">${title}</h1>
${summary ? `<p style="margin:0 0 16px;padding:8px 12px;background:#f4f6f5;border-left:3px solid #658477;">${summary.split('\n').map(inlineHtml).join('<br>')}</p>` : ''}
${bodyHtml(layout.blocks, assets)}
</article></main></body></html>`;
}

export function plainArticle(article) {
  return parseBody(article).map(({ kind, text, number }) => {
    const marker = kind === 'quote' ? '> ' : kind === 'unordered' ? '- ' : kind === 'ordered' ? `${number}. ` : '';
    return `${marker}${boldText(text).replace(MARKUP, '')}`.trimEnd();
  }).join('\n').trim();
}

function similarityText(article) {
  // Similarity is a reminder about reusable prose, not shared editorial metadata.
  // Briefs are often copied across a series and must not make unrelated short drafts match.
  const prose = parseBody(article).filter(line => line.kind !== 'heading').map(line => visibleText(line.text));
  return clip(prose.filter(Boolean).join('\n'), MAX_SIMILARITY_TEXT);
}

// Han trigrams preserve local word order without a dictionary. Short isolated
// words, repeated terms and common boilerplate tokens add little/no evidence.
function termLocations(text) {
  const terms = new Map();
  const folded = text.replace(/[A-Z]/g, (character) => character.toLowerCase());
  for (const { 0: run, index } of folded.matchAll(/[\u3400-\u9fff]+|[a-z][a-z0-9]*/g)) {
    if (/^[a-z]/.test(run)) {
      if (run.length >= 3 && run.length <= 24 && !COMMON_TERMS.has(run) && !terms.has(run)) terms.set(run, index);
    } else {
      for (let offset = 0; offset + 3 <= run.length; offset += 1) {
        const term = run.slice(offset, offset + 3);
        if (!COMMON_TERMS.has(term) && !terms.has(term) && !(term[0] === term[1] && term[1] === term[2])) {
          terms.set(term, index + offset);
        }
      }
    }
  }
  return { folded, terms };
}

function sharedSpan(first, second, current, other, length) {
  let left = 0;
  let right = length;
  while (left > -20 && current + left > 0 && other + left > 0) {
    const character = first[current + left - 1];
    if (character === '\n' || character !== second[other + left - 1]) break;
    left -= 1;
  }
  while (right < length + 20 && current + right < first.length && other + right < second.length) {
    const character = first[current + right];
    if (character === '\n' || character !== second[other + right]) break;
    right += 1;
  }
  return { current: current + left, other: other + left, size: right - left };
}

function excerpt(text, index, size) {
  const nextBreak = text.indexOf('\n', index);
  const end = nextBreak < 0 ? text.length : nextBreak;
  const start = index === 0 ? 0 : text.lastIndexOf('\n', index - 1) + 1;
  const left = Math.max(start, index - 8);
  const right = Math.min(end, index + Math.min(42, size) + 8);
  const content = text.slice(left, right).replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, '').trim();
  return `${left > start ? '…' : ''}${content}${right < end ? '…' : ''}`;
}

function compare(first, second, currentText, otherText) {
  const spans = [];
  let strongest = 0;
  for (const [term, current] of first.terms) {
    const other = second.terms.get(term);
    if (other === undefined) continue;
    const span = sharedSpan(first.folded, second.folded, current, other, term.length);
    spans.push(span);
    strongest = Math.max(strongest, span.size);
  }
  if (spans.length < 3) return null;
  const density = 2 * spans.length / (first.terms.size + second.terms.size);
  const coverage = spans.length / Math.min(first.terms.size, second.terms.size);
  const score = Math.min(100, Math.round(100 * (0.58 * density + 0.27 * coverage + Math.min(0.15, Math.max(0, strongest - 5) * 0.0125))));
  if (score < 20) return null;
  spans.sort((a, b) => b.size - a.size || a.current - b.current || a.other - b.other);
  const selected = [];
  for (const span of spans) {
    const separate = selected.every((previous) => ['current', 'other'].every((key) => (
      span[key] >= previous[key] + previous.size + 8 || previous[key] >= span[key] + span.size + 8
    )));
    if (separate) selected.push(span);
    if (selected.length === 3) break;
  }
  return {
    score,
    overlaps: selected.map(({ current, other, size }) => ({
      current: excerpt(currentText, current, size),
      other: excerpt(otherText, other, size),
    })),
  };
}

export function similarArticles(current, recent) {
  const currentText = similarityText(current);
  const hasText = /[\p{L}\p{N}]/u;
  if (!hasText.test(currentText)) return { compared: 0, matches: [] };
  const currentId = field(current, 'id');
  const first = termLocations(currentText);
  const matches = [];
  let compared = 0;
  for (const article of Array.isArray(recent) ? recent.slice(0, MAX_RECENT) : []) {
    const id = field(article, 'id');
    if (article === current || (id && id === currentId)) continue;
    const otherText = similarityText(article);
    if (!hasText.test(otherText)) continue;
    compared += 1;
    const comparison = compare(first, termLocations(otherText), currentText, otherText);
    if (!comparison) continue;
    matches.push({
      id: id.replace(MARKUP, '').replace(/[<>\x00-\x1f\x7f]/g, ''),
      title: visibleText(field(article, 'title')) || '未命名文章',
      stage: visibleText(field(article, 'stage')),
      score: comparison.score,
      overlaps: comparison.overlaps,
    });
  }
  matches.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { compared, matches: matches.slice(0, 3) };
}
