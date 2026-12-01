/**
 * PrivSight — safe markdown renderer (shared/markdown.js)
 *
 * Turns the agent's final answer (markdown) into DOM nodes for the island.
 * The answer is model output built from web page text, so it is untrusted:
 * this renderer never uses innerHTML. Every node is created with
 * createElement / createTextNode, raw HTML is shown as plain text, and links
 * are kept only for http(s) URLs.
 *
 * Supported: headings, paragraphs, line breaks, bullet / numbered lists (two
 * levels), blockquotes, code blocks, rules, tables, **bold**, *italic*,
 * ~~strike~~, `code`, [links](https://...), bare https:// links, and
 * placeholders such as [EMAIL_1] / [REDACTED] (shown as a small chip).
 *
 * UMD: loaded as a content script (window.PrivSightMarkdown) and by node tests.
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else global.PrivSightMarkdown = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MAX_CHARS = 20000;
  const MAX_DEPTH = 6;

  // One pass over inline text: the earliest match wins.
  //  1 code ticks, 2 code body | 3 placeholder | 4 link text, 5 link url |
  //  6 strong marker, 7 strong body | 8 em marker, 9 em body | 10 strike body | 11 bare url
  const INLINE = new RegExp([
    '(`+)([^`]|[^`][\\s\\S]*?[^`])\\1',
    '\\[([A-Z][A-Z_]*_\\d+|REDACTED|redacted)\\]',
    '\\[([^\\]\\n]+)\\]\\(\\s*<?([^\\s)>]+)>?(?:\\s+"[^"]*")?\\s*\\)',
    '(?<![\\w*])(\\*\\*|__)(?=\\S)([\\s\\S]*?\\S)\\6(?![\\w*])',
    '(?<![\\w*])(\\*|_)(?=[^\\s*_])([\\s\\S]*?[^\\s\\\\])\\8(?![\\w*])',
    '~~(?=\\S)([\\s\\S]*?\\S)~~',
    '(https?:\\/\\/[^\\s<>()]+[^\\s<>().,;:!?\'"\\]])',
  ].join('|'));

  const ESCAPE_RE = /\\([\\`*_{}[\]()#+\-.!|~>])/g;

  function safeUrl(raw) {
    try {
      const url = new URL(String(raw).trim());
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
    } catch (_) {
      return null;
    }
  }

  function inline(doc, text, out, depth) {
    let rest = text;
    while (rest) {
      const m = depth < MAX_DEPTH ? INLINE.exec(rest) : null;
      if (!m) { out.append(doc.createTextNode(rest.replace(ESCAPE_RE, '$1'))); return; }
      if (m.index) out.append(doc.createTextNode(rest.slice(0, m.index).replace(ESCAPE_RE, '$1')));
      rest = rest.slice(m.index + m[0].length);

      if (m[2] !== undefined) {
        const code = doc.createElement('code');
        code.textContent = m[2].trim() ? m[2].replace(/^ (.*) $/s, '$1') : m[2];
        out.append(code);
      } else if (m[3] !== undefined) {
        const chip = doc.createElement('span');
        chip.className = 'md-token';
        chip.title = 'Private value: the AI only saw this placeholder';
        chip.textContent = m[3].toUpperCase() === 'REDACTED' ? 'redacted' : m[3];
        out.append(chip);
      } else if (m[4] !== undefined) {
        const href = safeUrl(m[5]);
        if (href) {
          const a = doc.createElement('a');
          a.href = href;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          inline(doc, m[4], a, depth + 1);
          out.append(a);
        } else {
          inline(doc, m[4], out, depth + 1);   // unsafe link: keep the text, drop the URL
        }
      } else if (m[7] !== undefined) {
        const strong = doc.createElement('strong');
        inline(doc, m[7], strong, depth + 1);
        out.append(strong);
      } else if (m[9] !== undefined) {
        const em = doc.createElement('em');
        inline(doc, m[9], em, depth + 1);
        out.append(em);
      } else if (m[10] !== undefined) {
        const del = doc.createElement('del');
        inline(doc, m[10], del, depth + 1);
        out.append(del);
      } else if (m[11] !== undefined) {
        const href = safeUrl(m[11]);
        if (href) {
          const a = doc.createElement('a');
          a.href = href;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.textContent = m[11];
          out.append(a);
        } else {
          out.append(doc.createTextNode(m[11]));
        }
      }
    }
  }

  /** Inline content with single newlines kept as <br>. */
  function inlineLines(doc, lines, out) {
    lines.forEach((line, i) => {
      if (i) out.append(doc.createElement('br'));
      inline(doc, line, out, 0);
    });
  }

  const RE = {
    fence: /^\s{0,3}(```+|~~~+)\s*([\w-]*)\s*$/,
    heading: /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/,
    hr: /^\s{0,3}([-*_])(\s*\1){2,}\s*$/,
    quote: /^\s{0,3}>\s?(.*)$/,
    item: /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/,
    tableSep: /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/,
  };

  function splitRow(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    const cells = [];
    let cell = '';
    let inCode = false;
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      if (ch === '\\' && s[i + 1] === '|') { cell += '|'; i += 1; continue; }
      if (ch === '`') inCode = !inCode;
      if (ch === '|' && !inCode) { cells.push(cell.trim()); cell = ''; continue; }
      cell += ch;
    }
    cells.push(cell.trim());
    return cells;
  }

  function isTableStart(lines, i) {
    return i + 1 < lines.length && lines[i].includes('|') && RE.tableSep.test(lines[i + 1]) && lines[i + 1].includes('-');
  }

  function buildTable(doc, lines, i) {
    const head = splitRow(lines[i]);
    const aligns = splitRow(lines[i + 1]).map((c) => (
      c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : ''
    ));
    const wrap = doc.createElement('div');
    wrap.className = 'md-table';
    const table = doc.createElement('table');
    const thead = doc.createElement('thead');
    const tr = doc.createElement('tr');
    head.forEach((text, c) => {
      const th = doc.createElement('th');
      if (aligns[c]) th.style.textAlign = aligns[c];
      inline(doc, text, th, 0);
      tr.append(th);
    });
    thead.append(tr);
    table.append(thead);
    const tbody = doc.createElement('tbody');
    let j = i + 2;
    for (; j < lines.length && lines[j].trim() && lines[j].includes('|'); j += 1) {
      const row = doc.createElement('tr');
      const cells = splitRow(lines[j]);
      for (let c = 0; c < head.length; c += 1) {
        const td = doc.createElement('td');
        if (aligns[c]) td.style.textAlign = aligns[c];
        inline(doc, cells[c] || '', td, 0);
        row.append(td);
      }
      tbody.append(row);
    }
    if (tbody.childNodes.length) table.append(tbody);
    wrap.append(table);
    return { node: wrap, next: j };
  }

  function indentOf(s) {
    return s.replace(/\t/g, '    ').match(/^ */)[0].length;
  }

  /** Lists: items indented deeper than the first one nest one level down. */
  function buildList(doc, lines, i, depth) {
    const first = RE.item.exec(lines[i]);
    const baseIndent = indentOf(first[1]);
    const ordered = /\d/.test(first[2]);
    const list = doc.createElement(ordered ? 'ol' : 'ul');
    if (ordered) {
      const start = parseInt(first[2], 10);
      if (start > 1) list.setAttribute('start', String(start));
    }
    let li = null;
    let j = i;
    while (j < lines.length) {
      const line = lines[j];
      if (!line.trim()) {
        // a blank line ends the list unless another item follows
        if (j + 1 < lines.length && RE.item.test(lines[j + 1])) { j += 1; continue; }
        break;
      }
      const m = RE.item.exec(line);
      if (m) {
        const indent = indentOf(m[1]);
        if (indent < baseIndent) break;
        if (indent > baseIndent && li && depth < 2) {
          const sub = buildList(doc, lines, j, depth + 1);
          li.append(sub.node);
          j = sub.next;
          continue;
        }
        if (/\d/.test(m[2]) !== ordered && indent === baseIndent) break;
        li = doc.createElement('li');
        inline(doc, m[3], li, 0);
        list.append(li);
        j += 1;
        continue;
      }
      // a continuation line of the current item
      if (li && indentOf(line) > baseIndent) {
        li.append(doc.createElement('br'));
        inline(doc, line.trim(), li, 0);
        j += 1;
        continue;
      }
      break;
    }
    return { node: list, next: j };
  }

  function startsBlock(lines, i) {
    const line = lines[i];
    return RE.fence.test(line) || RE.heading.test(line) || RE.hr.test(line)
      || RE.quote.test(line) || RE.item.test(line) || isTableStart(lines, i);
  }

  function blocks(doc, lines, out, depth) {
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i += 1; continue; }

      const fence = RE.fence.exec(line);
      if (fence) {
        const body = [];
        let j = i + 1;
        while (j < lines.length && !lines[j].trim().startsWith(fence[1])) body.push(lines[j++]);
        const pre = doc.createElement('pre');
        const code = doc.createElement('code');
        code.textContent = body.join('\n');
        pre.append(code);
        out.append(pre);
        i = j + 1;
        continue;
      }

      const heading = RE.heading.exec(line);
      if (heading) {
        // h3..h6 only: the island is small
        const h = doc.createElement(`h${Math.min(6, heading[1].length + 2)}`);
        inline(doc, heading[2], h, 0);
        out.append(h);
        i += 1;
        continue;
      }

      if (RE.hr.test(line) && !RE.item.test(line)) {
        out.append(doc.createElement('hr'));
        i += 1;
        continue;
      }

      if (isTableStart(lines, i)) {
        const t = buildTable(doc, lines, i);
        out.append(t.node);
        i = t.next;
        continue;
      }

      if (RE.item.test(line)) {
        const l = buildList(doc, lines, i, 0);
        out.append(l.node);
        i = Math.max(l.next, i + 1);
        continue;
      }

      if (RE.quote.test(line)) {
        const inner = [];
        let j = i;
        while (j < lines.length && RE.quote.test(lines[j])) inner.push(RE.quote.exec(lines[j++])[1]);
        const bq = doc.createElement('blockquote');
        if (depth < MAX_DEPTH) blocks(doc, inner, bq, depth + 1);
        else bq.textContent = inner.join('\n');
        out.append(bq);
        i = j;
        continue;
      }

      // paragraph: until a blank line or the start of another block
      const para = [line.trim()];
      let j = i + 1;
      while (j < lines.length && lines[j].trim() && !startsBlock(lines, j)) para.push(lines[j++].trim());
      const p = doc.createElement('p');
      inlineLines(doc, para, p);
      out.append(p);
      i = j;
    }
  }

  /**
   * @param {string} text markdown
   * @param {Document} [doc] document to create nodes with (defaults to the global one)
   * @returns {DocumentFragment}
   */
  function renderMarkdown(text, doc) {
    const d = doc || (typeof document !== 'undefined' ? document : null);
    const frag = d.createDocumentFragment();
    const src = String(text == null ? '' : text).slice(0, MAX_CHARS).replace(/\r\n?/g, '\n');
    blocks(d, src.split('\n'), frag, 0);
    return frag;
  }

  /** True when the text uses markdown worth rendering (cheap check). */
  function looksLikeMarkdown(text) {
    return /(^|\n)\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|\|.*\|)|\*\*|__|`|\[[^\]]+\]\(|~~/.test(String(text || ''));
  }

  return { renderMarkdown, looksLikeMarkdown, safeUrl };
});
