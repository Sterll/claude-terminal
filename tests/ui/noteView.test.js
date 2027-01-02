/**
 * A note's text turned into DOM: links, tags and embeds found where Obsidian
 * finds them, and nothing a hostile note writes reaching the page. Run through
 * the app's real markdown renderer, whose output is what has to be safe.
 */

'use strict';

const { render } = require('../../src/renderer/services/MarkdownRenderer');
const view = require('../../src/renderer/ui/panels/notes/noteView');

function draw(body, links = []) {
  const div = document.createElement('div');
  div.appendChild(view.noteFragment({ body, links }, render));
  return div;
}

const links = (el) => [...el.querySelectorAll('a.note-link')].map((a) => [a.textContent, a.dataset.target, a.dataset.subpath]);

describe('links', () => {
  test('wikilinks with an alias, a heading, or inside a table and emphasis', () => {
    const el = draw([
      'See [[Auth plan]] and **[[Team/Budget|the budget]]**, then [[Auth plan#Open questions]] or [[#Here]].',
      '',
      '| a | b |',
      '|---|---|',
      '| [[Auth plan\\|plan]] | x |',
    ].join('\n'));
    expect(links(el)).toEqual([
      ['Auth plan', 'Auth plan', undefined],
      ['the budget', 'Team/Budget', undefined],
      ['Auth plan > Open questions', 'Auth plan', '#Open questions'],
      ['Here', '', '#Here'],
      ['plan', 'Auth plan', undefined],
    ]);
    expect(el.querySelector('strong a.note-link')).not.toBeNull();
    expect(el.querySelector('td a.note-link')).not.toBeNull();
  });

  test('a Markdown link to a note is a note link and keeps its formatting, a web link stays one', () => {
    const el = draw('[the *plan*](notes/Auth%20plan.md#Scope) and [site](https://example.com/a.md)');
    expect(links(el)).toEqual([['the plan', 'notes/Auth plan.md', '#Scope']]);
    expect(el.querySelector('a.note-link em').textContent).toBe('plan');
    expect(el.querySelector('a[href="https://example.com/a.md"]').textContent).toBe('site');
  });

  test('a link nothing answers to is marked, one that resolves is not', () => {
    const el = draw('[[Here]] [[Nowhere]]', [{ target: 'Here', path: 'Here.md' }, { target: 'Nowhere', path: null }]);
    const [here, nowhere] = el.querySelectorAll('a.note-link');
    expect(here.classList.contains('is-missing')).toBe(false);
    expect(nowhere.classList.contains('is-missing')).toBe(true);
  });

  test('code is left as written, and a comment is not shown', () => {
    const el = draw([
      'Type `[[not a link]]` or `#nope`. %%secret [[hidden]]%%',
      '',
      '```',
      '[[fenced]] #fenced',
      '```',
      '',
      'text',
      '',
      '    [[indented]]',
    ].join('\n'));
    expect(links(el)).toEqual([]);
    expect(el.querySelectorAll('.note-tag')).toHaveLength(0);
    expect(el.textContent).toContain('[[not a link]]');
    expect(el.textContent).toContain('[[fenced]] #fenced');
    expect(el.textContent).toContain('[[indented]]');
    expect(el.textContent).not.toContain('secret');
    expect(el.textContent).not.toMatch(/[\uE010\uE011]/);
  });

  test('a link between two prices is not swallowed by a formula', () => {
    const el = draw('It costs $5, see [[Budget]], then $6.');
    expect(links(el)).toEqual([['Budget', 'Budget', undefined]]);
    expect(el.textContent.trim()).toBe('It costs $5, see Budget, then $6.');
  });
});

describe('tags and tasks', () => {
  test('inline tags are links, a heading, a number and an address are not', () => {
    const el = draw('# Title\n\n#Work and #home/garden, issue #12, https://a.b/#frag, [x](#Title)');
    expect([...el.querySelectorAll('.note-tag')].map((a) => [a.textContent, a.dataset.tag])).toEqual([
      ['#Work', 'work'], ['#home/garden', 'home/garden'],
    ]);
    expect(el.querySelector('h1').textContent).toBe('Title');
  });

  test('a done task is shown done, and none can be ticked', () => {
    const el = draw('- [x] done\n- [ ] to do');
    const boxes = [...el.querySelectorAll('li.note-task input')];
    expect(boxes.map((b) => b.checked)).toEqual([true, false]);
    expect(boxes.every((b) => b.disabled)).toBe(true);
  });
});

describe('embeds and attachments', () => {
  test('an embedded note takes the place of its paragraph, an attachment is only named', () => {
    const el = draw('![[Other note#Part]]\n\n![[photo.png]] and ![local](img/plan%20b.png)', [{ target: 'Other note', path: 'x/Other note.md' }]);
    const embed = el.querySelector('.note-embed');
    expect(embed.parentElement).toBe(el);
    expect(embed.dataset.path).toBe('x/Other note.md');
    expect(embed.dataset.subpath).toBe('#Part');
    expect([...el.querySelectorAll('.note-attachment')].map((a) => a.textContent)).toEqual(['photo.png', 'local']);
    expect(el.querySelector('img')).toBeNull();
  });

  test('inside an embed, an embed is a link', () => {
    const fragment = view.noteFragment({ body: '![[Loop]]', links: [{ target: 'Loop', path: 'Loop.md' }] }, render, { embeds: false });
    expect(fragment.querySelector('.note-embed')).toBeNull();
    expect(fragment.querySelector('a.note-link').textContent).toBe('Loop');
  });

  test('a section runs to the next heading of its level, headings in code aside', () => {
    const body = '# A\none\n## B\ntwo\n```\n# not one\n```\n### C\nthree\n## D\nfour';
    expect(view.sectionOf(body, '#B')).toBe('## B\ntwo\n```\n# not one\n```\n### C\nthree');
    expect(view.sectionOf(body, '#A#D')).toBe('## D\nfour');
    expect(view.sectionOf(body, '#Missing')).toBeNull();
  });
});

describe('hostile content', () => {
  const html = '<img src=x onerror="window.pwned=1">';

  test('markup in a name, an alias, a tag or the text stays text', () => {
    const el = draw(`${html}\n\n[[${html}]] [[a|${html}]] [x${html}](a.md)\n\n<script>window.pwned=1</script>\n\n<a href="javascript:window.pwned=1">x</a>`);
    document.body.replaceChildren(el);
    expect(el.querySelector('script, img, iframe, [onerror], [onclick]')).toBeNull();
    expect(el.querySelector('a.note-link').textContent).toBe(html);
    expect([...el.querySelectorAll('a')].every((a) => !/^javascript:/i.test(a.getAttribute('href') || ''))).toBe(true);
    expect(window.pwned).toBeUndefined();
  });

  test('no picture is read from a server share, a file or this page\'s folder', () => {
    const el = draw('![a](//evil/share/a.png) ![b](\\\\evil\\share\\b.png) ![c](file:///etc/c.png) ![d](http://x.y/d.png) ![e](https://ok.example/e.png)');
    expect([...el.querySelectorAll('img')].map((i) => i.getAttribute('src'))).toEqual(['https://ok.example/e.png']);
  });

  test('the marks a note could forge are dropped', () => {
    const el = draw('\uE0100\uE011 then [[Real]] and [x](#ct-note-0) [y](#ct-note-99)');
    expect(el.textContent).toContain('0 then Real');
    // At worst one of the note's own links under another text.
    expect(links(el).every(([, target]) => target === 'Real')).toBe(true);
  });

  test('a row and the related notes escape their names', () => {
    const div = document.createElement('div');
    div.innerHTML = view.rowsHtml([{ path: `${html}".md`, name: html, folder: html, mtime: 0, tags: [html], line: html }], null)
      + view.relatedHtml({ path: 'a.md', links: [{ target: html, path: null }], backlinks: [`${html}.md`] });
    expect(div.querySelector('img')).toBeNull();
    expect(div.querySelector('.notes-row').dataset.path).toBe(`${html}".md`);
  });
});
