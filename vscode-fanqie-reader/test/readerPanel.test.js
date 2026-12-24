'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// readerPanel imports vscode at runtime. Load only the pure helper with a minimal module stub.
const Module = require('node:module');
const vm = require('node:vm');
const settings = {};
const vscodeStub = {
  workspace: {
    getConfiguration: () => ({
      get: (key, fallback) => settings[key] ?? fallback,
    }),
  },
  commands: { executeCommand: async () => {} },
  window: {},
};
const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'vscode') {
    return vscodeStub;
  }
  return originalLoad.call(this, request, parent, isMain);
};
const {
  READER_CONTAINER_COMMAND,
  READER_VIEW_ID,
  ReaderPanel,
  createTerminalPrompt,
  getChapterHtml,
  getEmptyHtml,
  sanitizeChapterContent,
} = require('../src/readerPanel');
Module._load = originalLoad;

const readableChapter = (id) => ({
  id, bookId: '7143038691944959011', bookName: '合成书', author: '', title: `章节 ${id}`,
  content: `<p>正文 ${id}</p>`, previousItemId: '', nextItemId: String(Number(id) + 1), order: Number(id),
});

function createReader(client, update = async () => {}) {
  const reader = new ReaderPanel(
    { globalState: { get: (_key, fallback) => fallback, update } },
    client,
  );
  const openView = () => {
    const view = {
      visible: true,
      show() {},
      onDidChangeVisibility() {},
      onDidDispose(callback) { view.dispose = callback; },
      webview: { html: '', onDidReceiveMessage(callback) { view.receive = callback; } },
    };
    reader.resolveWebviewView(view);
    return view;
  };
  return { reader, openView, view: openView() };
}

// Runs the real chapter script and returns the font size the reader ends up with.
function renderFontSize(store, action) {
  const html = getChapterHtml({}, readableChapter('10'));
  let size = Number(html.match(/--reader-size:(\d+)px/)[1]);
  const listeners = {};
  vm.runInNewContext(html.match(/<script[^>]*>([\s\S]*)<\/script>/)[1], {
    acquireVsCodeApi: () => ({
      getState: () => store.state,
      setState: (state) => { store.state = state; },
      postMessage() {},
    }),
    document: {
      documentElement: { style: { setProperty: (_name, value) => { size = parseFloat(value); } } },
      addEventListener: (type, callback) => { listeners[type] = callback; },
    },
    window: { addEventListener() {} },
    getComputedStyle: () => ({ getPropertyValue: () => `${size}px` }),
  });
  if (action) {
    listeners.click({ target: { closest: () => ({ disabled: false, dataset: { action } }) } });
  }
  return size;
}

test('font size buttons persist across chapters until the setting changes', (t) => {
  t.after(() => { delete settings.fontSize; });
  const store = {};
  settings.fontSize = 14;
  assert.equal(renderFontSize(store, 'larger'), 15);
  assert.equal(renderFontSize(store), 15);
  settings.fontSize = 22;
  assert.equal(renderFontSize(store), 22);
  assert.equal(renderFontSize(store, 'smaller'), 21);
  assert.equal(renderFontSize(store), 21);
  // State written before the configured size was recorded must not pin the reader.
  assert.equal(renderFontSize({ state: { fontSize: 15 } }), 22);
});

test('a progress write failure keeps the chapter on screen and warns once', async (t) => {
  const warnings = [];
  vscodeStub.window.showWarningMessage = (message) => { warnings.push(message); };
  t.after(() => { delete vscodeStub.window.showWarningMessage; });
  const { reader, view } = createReader(
    { getChapter: async (id) => readableChapter(id) },
    async () => { throw new Error('disk full'); },
  );
  await reader.openChapter('10');
  assert.match(view.webview.html, /<p>正文 10<\/p>/);
  assert.doesNotMatch(view.webview.html, /Failed to open chapter/);
  assert.equal(reader.currentChapter.id, '10');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /进度.*disk full/);
});

test('simultaneous requests for one chapter load it once without blocking later attempts', async () => {
  const requests = [];
  let gate;
  const { reader, view, openView } = createReader({
    async getChapter(id) {
      requests.push(id);
      await gate;
      if (id === '12' && requests.filter((value) => value === '12').length === 1) {
        throw new Error('offline');
      }
      return readableChapter(id);
    },
  });
  await reader.openChapter('10');

  // Alt+PageDown can reach both the webview handler and the contributed command.
  await Promise.all([view.receive({ type: 'next' }), reader.nextChapter()]);
  assert.deepEqual(requests, ['10', '11']);
  assert.equal(reader.currentChapter.id, '11');

  // Only the first caller reports a failure, and the chapter can be retried.
  const results = await Promise.allSettled([reader.openChapter('12'), reader.openChapter('12')]);
  assert.deepEqual(results.map((result) => result.status), ['rejected', 'fulfilled']);
  await view.receive({ type: 'retry' });
  assert.deepEqual(requests, ['10', '11', '12', '12']);
  assert.equal(reader.currentChapter.id, '12');

  // A load abandoned with its view must not swallow a request from the new view.
  let release;
  gate = new Promise((resolve) => { release = resolve; });
  const abandoned = reader.openChapter('13');
  await new Promise(setImmediate);
  view.dispose();
  const reopened = openView();
  const current = reader.openChapter('13');
  release();
  await Promise.all([abandoned, current]);
  assert.match(reopened.webview.html, /<p>正文 13<\/p>/);
});

test('invalid character references are replaced instead of failing the chapter', () => {
  assert.equal(
    sanitizeChapterContent('<p>甲&#9999999999;乙&#x110000;丙&#xD800;丁&#0;戊&#x4E00;&#19968;</p>'),
    '<p>甲\ufffd乙\ufffd丙\ufffd丁\ufffd戊一一</p>',
  );
});

test('sanitizeChapterContent preserves paragraphs and removes executable markup', () => {
  const result = sanitizeChapterContent(
    '<p>第一段 &amp; 文本</p><script>alert(1)</script><p>第二段<br>换行</p>',
  );
  assert.equal(result.includes('<script>'), false);
  assert.equal(result.includes('<p>第一段 &amp; 文本</p>'), true);
  assert.equal(result.includes('<p>alert(1)第二段<br>换行</p>'), true);
});

test('web-locked preview is not presented as full content or an App purchase requirement', () => {
  const html = getChapterHtml({}, {
    id: '7175147347041911356', bookId: '7143038691944959011',
    bookName: '十日终焉', title: '第11章 继续吧', order: 11,
    locked: true, content: '<p>TEST_PREVIEW_ONLY</p>', fontDataUri: '',
  });
  assert.match(html, /当前网页未提供完整正文/);
  assert.match(html, /网页阅读权限/);
  assert.doesNotMatch(html, /TEST_PREVIEW_ONLY|需要在番茄小说中解锁后阅读/);
});

test('web failure UI explains the actual state and offers the appropriate explicit action', () => {
  const base = { locked: true, content: 'PREVIEW', restrictionReason: '请求失败 <unsafe>', bookName: '合成', title: '章节' };
  const retry = getChapterHtml({}, { ...base, retryable: true });
  assert.match(retry, /请求失败 &lt;unsafe&gt;/);
  assert.match(retry, /data-action="retry"/);
  assert.doesNotMatch(retry, /data-action="login"|PREVIEW|当前网页未提供/);
  const login = getChapterHtml({}, { ...base, loginRequired: true });
  assert.match(login, /data-action="login"/);
  assert.doesNotMatch(login, /data-action="retry"/);
});

test('reader is contributed as a bottom panel Webview view', () => {
  const manifest = require('../package.json');
  assert.equal(READER_VIEW_ID, 'fanqieReader.readerView');
  assert.equal(
    READER_CONTAINER_COMMAND,
    'workbench.view.extension.fanqieReaderPanel',
  );
  assert.deepEqual(manifest.contributes.viewsContainers.panel, [
    {
      id: 'fanqieReaderPanel',
      title: 'fanqieReader',
      icon: 'resources/tomato.svg',
    },
  ]);
  assert.equal(
    manifest.contributes.views.fanqieReaderPanel[0].type,
    'webview',
  );
  for (const name of ['previousChapter', 'nextChapter']) {
    const id = `fanqieReader.${name}`;
    assert.ok(manifest.contributes.menus['view/title'].some(item => item.command === id
      && item.when.includes('view == fanqieReader.readerView')));
    assert.ok(manifest.contributes.commands.find(item => item.command === id).icon);
  }
});

test('chapter HTML uses terminal colors and accessible navigation', () => {
  const prompt = 'PS D:\\work\\projects\\supplychain-leasing-system>';
  const html = getChapterHtml(
    {},
    {
      id: '12345678901',
      bookId: '22345678901',
      bookName: '测试小说',
      author: '测试作者',
      title: '第 37 章 夜色',
      wordCount: 1234,
      content: '<p>夜色逐渐笼罩下来。</p>',
      previousItemId: '32345678901',
      nextItemId: '42345678901',
      order: 37,
      locked: false,
      fontDataUri: '',
    },
    { terminalPrompt: prompt },
  );
  assert.match(html, /--vscode-terminal-background/);
  assert.equal(
    html.match(/PS D:\\work\\projects\\supplychain-leasing-system&gt;/g)?.length,
    2,
  );
  assert.match(html, /\[INFO\]<\/span> Loading project context\.\.\./);
  assert.match(html, /Dependency resolution completed\./);
  assert.match(html, /Chapter resolved: 第 37 章 夜色 \(1,234 chars\)/);
  assert.doesNotMatch(html, /测试小说/);
  assert.match(html, /<header class="terminal-header" aria-label="当前章节终端状态">/);
  assert.match(html, /\.terminal-header\{position:sticky;top:0;/);
  assert.match(
    html,
    /<header class="terminal-header"[\s\S]*Loading project context[\s\S]*Dependency resolution completed[\s\S]*Chapter resolved:[\s\S]*<\/header>/,
  );
  assert.match(html, /aria-label="章节导航"/);
  assert.match(html, /Alt\+PageUp/);
  assert.match(html, /第 37 章/);
  assert.match(html, /\.toolbar\{[^}]*opacity:0/);
  assert.match(html, /\.footer-nav\{[^}]*opacity:\.55/);
  assert.match(html, /aria-label="上一章">← 上一章/);
  assert.match(html, /aria-label="下一章">下一章 →/);
  assert.doesNotMatch(html, /<h1>/);
  assert.doesNotMatch(html, /text-indent:2em/);
  assert.match(html, /prefers-reduced-motion:reduce/);
});

test('empty reader explains how to open and navigate chapters', () => {
  const html = getEmptyHtml({}, { terminalPrompt: 'PS D:\\work>' });
  assert.match(html, /Waiting for chapter selection/);
  assert.match(html, /Alt\+PageUp \/ Alt\+PageDown/);
  assert.match(html, /PS D:\\work&gt;/);
});

test('terminal prompt follows the current platform and workspace', () => {
  assert.equal(
    createTerminalPrompt('D:\\work\\projects\\demo', 'win32'),
    'PS D:\\work\\projects\\demo>',
  );
  assert.equal(createTerminalPrompt('/work/demo', 'linux'), '/work/demo $');
});
