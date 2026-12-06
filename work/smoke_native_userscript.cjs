const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class Node {
  constructor(tag) {
    this.tag = tag;
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.actions = new Map();
    this.attributes = new Map();
    this.value = '';
  }
  append(child) { child.parentElement = this; this.children.push(child); }
  replaceChildren() { this.children.length = 0; }
  attachShadow() { this.shadow = new Node('shadow'); return this.shadow; }
  setAttribute(name, value) { this.attributes.set(name, value); }
  focus() {}
  addEventListener(type, action) { this.actions.set(type, action); }
  fire(type, event) { if (!this.disabled) return this.actions.get(type)?.(event); }
  click() { return this.fire('click'); }
  remove() { this.parentElement.children = this.parentElement.children.filter((node) => node !== this); }
  find(predicate) {
    return predicate(this) ? this : this.children.map((node) => node.find(predicate)).find(Boolean);
  }
}

function doc(text) { return { length: text.length, toString: () => text }; }

const values = new Map();
const initialText = '\\section{🧪 Test}\n保留引用 \\cite{demo}。\n';
const editedText = initialText.replace('Test', 'Demo');
const pairing = 'fe'.repeat(24);
const memory = { id: 'ad'.repeat(12), name: 'ExamplePaper' };
const modelCatalog = [
  { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', default: true, effort: 'low', efforts: ['low', 'high'] },
  { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', default: false, effort: 'low', efforts: ['low', 'ultra'] },
];
const settingsResult = { models: modelCatalog, project: memory, memory_error: '', attachments: true };
const script = fs.readFileSync(path.join(__dirname, '..', 'outputs', 'overleaf-codex.user.js'), 'utf8');
const tick = () => new Promise(setImmediate);
let time = 1700000000100;

function openProject(id) {
  const body = new Node('body');
  const view = {
    contentDOM: { isConnected: true, isContentEditable: true, getClientRects: () => [true] },
    state: { doc: doc(initialText) },
    dispatch({ changes }) {
      const { from, to, insert } = changes;
      const text = this.state.doc.toString();
      this.state.doc = doc(text.slice(0, from) + insert + text.slice(to));
    },
  };
  const editor = { 'editor.view': view, 'editor.open_doc_id': 'file1', 'editor.open_doc_name': 'main.tex' };
  const requests = [];
  const clipboard = [];
  const downloads = [];
  const urls = new Map();
  let projectTitle = '';
  vm.runInNewContext(script, {
    document: {
      body, title: id + ' - Overleaf, 在线LaTeX编辑器',
      createElement(tag) {
        const node = new Node(tag);
        if (tag === 'a') node.click = () => downloads.push({ name: node.download, blob: urls.get(node.href) });
        return node;
      },
    },
    location: { hostname: 'cn.overleaf.com', pathname: '/project/' + id },
    window: { prompt: (message) => message.startsWith('给当前 Overleaf 稿件') ? projectTitle : pairing },
    navigator: { clipboard: { writeText: async (text) => clipboard.push(text) } },
    Blob,
    btoa: (text) => Buffer.from(text, 'binary').toString('base64'),
    atob: (data) => Buffer.from(data, 'base64').toString('binary'),
    URL: {
      createObjectURL(blob) { const url = 'blob:fixture'; urls.set(url, blob); return url; },
      revokeObjectURL(url) { urls.delete(url); },
    },
    unsafeWindow: { overleaf: { unstable: { store: { get: (key) => editor[key] } } } },
    CSSStyleSheet: class { replaceSync() {} },
    GM_getValue: (key, fallback) => values.has(key) ? structuredClone(values.get(key)) : fallback,
    GM_setValue: (key, value) => values.set(key, structuredClone(value)),
    GM_listValues: () => [...values.keys()],
    GM_xmlhttpRequest: (options) => {
      requests.push(options);
      return { abort: () => options.onabort() };
    },
    crypto: { randomUUID },
    Date: class extends Date { static now() { return time++; } },
    setTimeout: (callback, ms) => setTimeout(callback, [1500, 2000].includes(ms) ? 0 : ms),
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
  });
  const shadow = body.children[0].shadow;
  const named = (name) => shadow.find((node) => node.textContent === name);
  const aria = (name) => shadow.find((node) => node.attributes.get('aria-label') === name);
  const status = shadow.find((node) => node.className === 'status');
  const composer = aria('给 Codex 的消息');
  named('Codex').fire('click');
  async function deliver(result, status = 200) {
    requests.at(-1).onload({ status, responseText: JSON.stringify(result) });
    await tick();
  }
  async function start(message) {
    composer.value = message;
    const done = named('发送').fire('click');
    await tick();
    return { done, request: requests.at(-1) };
  }
  function createProject(title) {
    projectTitle = title;
    return named('新建项目').fire('click');
  }
  function openAccountMemory() {
    const section = named('ChatGPT 账号记忆').parentElement;
    section.open = true;
    return section.fire('toggle');
  }
  return {
    named, aria, status, composer, view, editor, requests, clipboard, downloads, deliver, start,
    createProject, openAccountMemory,
  };
}

async function waitForRequest(app, previousCount) {
  for (let index = 0; index < 30 && app.requests.length === previousCount; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.ok(app.requests.length > previousCount, 'Expected another request after polling or reconnect.');
  return app.requests.at(-1);
}

async function finishRunningTurn(app, result) {
  await app.deliver({ state: 'running' });
  assert.match(app.requests.at(-1).url, /turn\/status$/);
  await app.deliver({ state: 'completed', result });
}

(async () => {
  assert.match(script, /@match +https:\/\/cn\.overleaf\.com\/project\/\*/);
  const prefix = 'overleafCodex/cn.overleaf.com/paper/';
  for (let index = 0; index < 65; index += 1) {
    values.set(prefix + 'turn/' + (1700000000000 + index), {
      message: 'legacy ' + index, reply: '原答复 ' + index, outcome: '未修改',
    });
  }
  values.set(prefix + 'turn/1700000000066', {
    conversation: 'archived', message: '较早的独立对话', reply: '仍然保留', outcome: '',
  });
  const app = openProject('paper');
  const blocked = await app.start('Try before pairing.');
  await blocked.done;
  assert.equal(app.requests.length, 0);
  assert.match(app.status.textContent, /配对/);
  app.named('配对本机 Codex').fire('click');
  assert.equal(app.requests[0].url, 'http://127.0.0.1:18765/native/settings');
  await app.deliver(settingsResult);
  await app.named('连接').fire('click');
  assert.match(app.status.textContent, /已连接 ExamplePaper/);
  const memoryInput = app.aria('项目记忆');
  memoryInput.value = '仅保存在浏览器\n保留已核对的数据。';
  memoryInput.selectionStart = memoryInput.value.indexOf('保留已核对');
  memoryInput.selectionEnd = memoryInput.value.length;
  await app.named('复制给 ChatGPT').fire('click');
  assert.equal(app.clipboard[0], '请记住我在「ExamplePaper」项目中的这项偏好。\n\n保留已核对的数据。');
  const submitted = app.named('提交本机 Codex').fire('click');
  assert.match(app.requests.at(-1).url, /memory\/note$/);
  assert.deepEqual(JSON.parse(app.requests.at(-1).data), {
    project: 'cn.overleaf.com/paper', codex_memory_id: memory.id, text: '保留已核对的数据。',
  });
  await app.deliver({ saved: true });
  await submitted;
  assert.match(app.status.textContent, /已提交给本机 Codex/);
  assert.equal(values.has(prefix + 'memory'), false);
  const model = app.aria('模型');
  const effort = app.aria('推理强度');
  model.value = 'gpt-6.2-astra';
  model.fire('change');
  effort.value = 'ultra';
  effort.fire('change');

  const fullMessage = '  改标题，保留引用。\n  Keep this formatting.  ';
  const first = await app.start(fullMessage);
  assert.equal(first.request.url, 'http://127.0.0.1:18765/native/turn/start');
  assert.equal(app.named('分析进度').parentElement.open, true);
  assert.ok(app.named('正在提交给本机 Codex。'));
  assert.equal(first.request.headers['X-Overleaf-Codex-Token'], pairing);
  const data = JSON.parse(first.request.data);
  assert.equal(data.model, 'gpt-6.2-astra');
  assert.equal(data.effort, 'ultra');
  assert.equal(data.codex_memory_id, memory.id);
  assert.equal(data.message, fullMessage);
  assert.equal(data.carry_over.length, 65);
  assert.equal(data.document.text, initialText);
  let requestCount = app.requests.length;
  first.request.onerror();
  const retriedStart = await waitForRequest(app, requestCount);
  assert.equal(retriedStart.url, first.request.url);
  assert.equal(retriedStart.data, first.request.data);
  await app.deliver({ state: 'running' });
  const statusRequest = app.requests.at(-1);
  assert.equal(statusRequest.url, 'http://127.0.0.1:18765/native/turn/status');
  assert.equal(JSON.parse(statusRequest.data).request_id, data.request_id);
  requestCount = app.requests.length;
  statusRequest.onerror();
  const retriedStatus = await waitForRequest(app, requestCount);
  assert.equal(retriedStatus.url, statusRequest.url);
  assert.equal(retriedStatus.data, statusRequest.data);
  requestCount = app.requests.length;
  await app.deliver({
    state: 'running', reasoning_summary: '核对标题和引用。',
    progress: ['已读取标题。'], commentary: '我会保留原有引用。',
  });
  assert.equal(app.named('核对标题和引用。').className, 'reasoning-text');
  assert.ok(app.named('已读取标题。'));
  assert.ok(app.named('我会保留原有引用。'));
  await waitForRequest(app, requestCount);
  await app.deliver({ state: 'completed', result: {
    reply: '已更改标题。', updated: editedText, note: '', reasoning_summary: '已核对标题和引用。',
    progress: ['Codex 已返回答复。'], commentary: '我会保留原有引用。',
  } });
  await first.done;
  assert.ok(app.named('已核对标题和引用。'));
  assert.equal(app.view.state.doc.toString(), editedText);
  assert.match(app.aria('项目对话').children.at(-1).textContent, /已直接修改 main\.tex/);
  assert.equal([...values.keys()].filter((key) => key.startsWith(prefix + 'turn/')).length, 67);

  const stale = await app.start('改第二段。');
  assert.equal(JSON.parse(stale.request.data).carry_over.length, 0);
  app.view.state.doc = doc(editedText + 'Collaborator text');
  await finishRunningTurn(app, { reply: '已编辑暂存文件。', updated: 'stale change', note: '' });
  await stale.done;
  const noSummaryProgress = app.aria('项目对话').children.filter((node) => node.className === 'reasoning').at(-1);
  assert.equal(noSummaryProgress.open, true);
  assert.ok(noSummaryProgress.find((node) => node.textContent === 'Codex 已返回答复。'));
  assert.equal(noSummaryProgress.find((node) => node.className === 'reasoning-summary').hidden, true);
  assert.match(app.view.state.doc.toString(), /Collaborator text/);
  assert.match(app.aria('项目对话').children.at(-1).textContent, /内容有变动/);

  app.named('新对话').fire('click');
  assert.equal(app.aria('项目对话').children.length, 0);
  const fresh = await app.start('另开对话。');
  assert.notEqual(JSON.parse(fresh.request.data).conversation, 'initial');
  await finishRunningTurn(app, { reply: '已开始。', updated: null, note: '' });
  await fresh.done;
  assert.ok(!app.aria('项目对话').children.some((node) => node.textContent === 'legacy 0'));
  app.composer.value = '第二条对话的草稿';
  app.named('legacy 0').fire('click');
  assert.ok(app.aria('项目对话').children.some((node) => node.textContent === 'legacy 0'));
  assert.ok(app.named('已核对标题和引用。'));
  assert.equal(app.composer.value, '');
  assert.equal(app.named('legacy 0').attributes.get('aria-pressed'), 'true');
  app.named('另开对话。').fire('click');
  assert.equal(app.composer.value, '第二条对话的草稿');
  assert.ok(!app.named('已核对标题和引用。'));
  app.named('legacy 0').fire('click');
  const resumed = await app.start('接续原对话。');
  assert.equal(JSON.parse(resumed.request.data).conversation, 'initial');
  assert.equal(JSON.parse(resumed.request.data).carry_over.length, 0);
  await finishRunningTurn(app, { reply: '已续接。', updated: null, note: '' });
  await resumed.done;

  app.named('较早的独立对话').fire('click');
  const old = await app.start('接续这条较早的对话。');
  const oldData = JSON.parse(old.request.data);
  assert.equal(oldData.conversation, 'archived');
  assert.equal(oldData.carry_over.length, 1);
  assert.equal(oldData.carry_over[0].message, '较早的独立对话');
  await finishRunningTurn(app, { reply: '已恢复较早的对话。', updated: null, note: '' });
  await old.done;
  app.named('legacy 0').fire('click');

  const other = openProject('other');
  await other.deliver(settingsResult);
  assert.equal(other.named('paper').href, 'https://cn.overleaf.com/project/paper');
  assert.equal(other.named('legacy 0'), undefined);
  assert.equal(other.named('提交本机 Codex').disabled, true);
  const isolated = await other.start('这里有记忆吗？');
  assert.equal(JSON.parse(isolated.request.data).codex_memory_id, '');
  await finishRunningTurn(other, { reply: '请连接项目记忆。', updated: null, note: '' });
  await isolated.done;

  const waitingId = randomUUID();
  const waitingKey = prefix + 'turn/' + time++ + '-' + waitingId;
  values.set(waitingKey, {
    message: 'Close my tab while waiting', native: true, awaiting: true, conversation: 'initial',
    requestId: waitingId, reply: '', outcome: '',
  });
  const reopened = openProject('paper');
  assert.match(reopened.requests[0].url, /turn\/status$/);
  assert.equal(JSON.parse(reopened.requests[0].data).request_id, waitingId);
  await reopened.deliver({
    state: 'completed', result: { reply: '重新打开后已找回。', updated: 'stale output', note: '' },
  });
  assert.equal(reopened.view.state.doc.toString(), initialText);
  assert.equal(values.get(waitingKey).reply, '重新打开后已找回。');
  assert.equal(values.get(waitingKey).awaiting, false);
  assert.match(values.get(waitingKey).outcome, /未自动写回/);
  assert.match(reopened.requests.at(-1).url, /settings$/);
  await reopened.deliver(settingsResult);

  reopened.createProject('正文');
  const proseGroup = values.get(prefix + 'activeGroup');
  assert.equal(reopened.named('正文').attributes.get('aria-pressed'), 'true');
  assert.equal(reopened.aria('项目对话').children.length, 0);
  const firstEmpty = values.get(prefix + 'selectedChat/' + proseGroup);
  reopened.named('新对话').fire('click');
  const secondEmpty = values.get(prefix + 'selectedChat/' + proseGroup);
  assert.notEqual(firstEmpty, secondEmpty);
  reopened.named('空白对话 1').fire('click');
  assert.equal(values.get(prefix + 'selectedChat/' + proseGroup), firstEmpty);
  reopened.aria('项目记忆').value = '正文项目专用要求。';
  reopened.named('保存项目记忆').fire('click');

  reopened.createProject('审稿');
  assert.equal(reopened.named('审稿').attributes.get('aria-pressed'), 'true');
  assert.equal(reopened.aria('项目记忆').value, '');
  assert.equal(reopened.named('legacy 0'), undefined);
  reopened.named('正文').fire('click');
  assert.equal(reopened.aria('项目记忆').value, '正文项目专用要求。');
  assert.equal(values.get(prefix + 'selectedChat/' + proseGroup), firstEmpty);
  assert.ok(reopened.named('空白对话 2'));

  const account = { id: 'ab'.repeat(32), label: 'te…@example.test', text: '', revision: 'cd'.repeat(32) };
  const loadAccount = reopened.openAccountMemory();
  await tick();
  assert.match(reopened.requests.at(-1).url, /account-memory$/);
  await reopened.deliver({ account });
  await loadAccount;
  const text = '桌面 ChatGPT 中导入的偏好。';
  reopened.aria('导入的 ChatGPT 记忆').value = text;
  const saveAccount = reopened.named('保存并共用').fire('click');
  await tick();
  assert.match(reopened.requests.at(-1).url, /account-memory\/save$/);
  assert.deepEqual(JSON.parse(reopened.requests.at(-1).data), {
    account_id: account.id, revision: account.revision, text,
  });
  await reopened.deliver({ account: { ...account, text, revision: '9f'.repeat(32) } });
  await saveAccount;
  const restored = openProject('paper');
  assert.equal(restored.named('正文').attributes.get('aria-pressed'), 'true');
  assert.ok(restored.named('空白对话 1'));
  assert.ok(restored.named('空白对话 2'));
  await restored.deliver(settingsResult);
  restored.named('审稿').fire('click');
  assert.equal(restored.aria('项目对话').children.length, 0);
  restored.named('paper').fire('click');
  assert.ok(restored.named('legacy 0'));
  const otherLoad = other.openAccountMemory();
  await tick();
  await other.deliver({ account: { ...account, text, revision: '9f'.repeat(32) } });
  await otherLoad;
  assert.equal(other.aria('导入的 ChatGPT 记忆').value, text);

  restored.createProject('附件验证');
  const chooseSkill = restored.named('技能').fire('click');
  await tick();
  assert.match(restored.requests.at(-1).url, /native\/skills$/);
  const chosen = { id: 'ca'.repeat(32), name: 'academic-humanizer', plugin: null };
  await restored.deliver({ skills: [chosen] });
  await chooseSkill;
  const skillsPicker = restored.aria('添加本机 Codex 技能');
  skillsPicker.value = chosen.id;
  skillsPicker.fire('change');
  assert.ok(restored.aria('移除技能 academic-humanizer'));

  const filePicker = restored.aria('选择本地文件');
  filePicker.files = [{ name: 'draft.txt', size: 3, arrayBuffer: async () => Uint8Array.from([65, 66, 67]).buffer }];
  filePicker.fire('change');
  assert.ok(restored.aria('移除附件 draft.txt'));
  const exchange = await restored.start('读附件并给我结果文件。');
  const exchangeBody = JSON.parse(exchange.request.data);
  assert.deepEqual(exchangeBody.skill_ids, [chosen.id]);
  assert.deepEqual(exchangeBody.attachments, [{ name: 'draft.txt', data: 'QUJD' }]);
  const downloadId = 'fa'.repeat(16);
  await finishRunningTurn(restored, {
    reply: '文件已生成。', updated: null, note: '', files: [{ id: downloadId, name: 'result.txt', size: 3 }],
  });
  await exchange.done;
  assert.equal(restored.aria('移除附件 draft.txt'), undefined);
  const download = restored.named('下载 result.txt').fire('click');
  await tick();
  assert.match(restored.requests.at(-1).url, /native\/file\/download$/);
  assert.deepEqual(JSON.parse(restored.requests.at(-1).data), {
    project: 'cn.overleaf.com/paper', conversation: exchangeBody.conversation,
    request_id: exchangeBody.request_id, file_id: downloadId,
  });
  await restored.deliver({ id: downloadId, name: 'result.txt', size: 3, data: 'YWJj' });
  await download;
  assert.equal(restored.downloads[0].name, 'result.txt');
  assert.equal(await restored.downloads[0].blob.text(), 'abc');
  assert.equal([...values.values()].some((value) => JSON.stringify(value).includes('QUJD')), false);

  const desktop = openProject('desktop-import');
  await desktop.deliver(settingsResult);
  const desktopProject = { id: 'example-desktop', name: 'Example desktop project' };
  const desktopChats = [
    { id: randomUUID(), conversation: 'desktop-' + '1'.repeat(48), title: 'Recent desktop chat', archived: false },
    { id: randomUUID(), conversation: 'desktop-' + '2'.repeat(48), title: 'Archived desktop chat', archived: true },
  ];
  const projectSnapshot = { project: desktopProject, chats: desktopChats, memory: 'Desktop-only project memory' };
  const openPicker = desktop.named('载入桌面项目').fire('click');
  await tick();
  assert.match(desktop.requests.at(-1).url, /desktop\/projects$/);
  await desktop.deliver({ projects: [desktopProject] });
  await openPicker;
  const picker = desktop.aria('选择桌面 Codex 项目');
  picker.value = desktopProject.id;
  picker.fire('change');
  const importProject = desktop.named('载入').fire('click');
  await tick();
  assert.match(desktop.requests.at(-1).url, /desktop\/project$/);
  assert.deepEqual(JSON.parse(desktop.requests.at(-1).data), { desktop_project_id: desktopProject.id });
  await desktop.deliver(projectSnapshot);
  assert.match(desktop.requests.at(-1).url, /desktop\/history$/);
  assert.equal(JSON.parse(desktop.requests.at(-1).data).desktop_thread_id, desktopChats[0].id);
  await desktop.deliver({
    messages: [{ role: 'assistant', kind: 'message', text: 'Most recent original answer' }], nextCursor: 'earlier',
  });
  await importProject;
  assert.equal(desktop.aria('桌面 Codex 项目记忆').value, projectSnapshot.memory);
  assert.ok(desktop.named('Example desktop project'));
  assert.ok(desktop.named('Archived desktop chat · 已归档'));
  assert.ok(desktop.named('Most recent original answer'));
  const loadEarlier = desktop.named('加载更早消息').fire('click');
  await tick();
  assert.equal(JSON.parse(desktop.requests.at(-1).data).cursor, 'earlier');
  await desktop.deliver({
    messages: [{ role: 'user', kind: 'message', text: 'First original question' }], nextCursor: null,
  });
  await loadEarlier;
  assert.ok(desktop.named('First original question'));
  assert.ok(desktop.named('Most recent original answer'));

  const continuation = await desktop.start('Continue this imported chat.');
  const importBody = JSON.parse(continuation.request.data);
  assert.equal(importBody.desktop_project_id, desktopProject.id);
  assert.equal(importBody.desktop_thread_id, desktopChats[0].id);
  assert.equal(importBody.conversation, desktopChats[0].conversation);
  assert.equal(importBody.codex_memory_id, '');
  assert.deepEqual(importBody.carry_over, []);
  await finishRunningTurn(desktop, { reply: 'A local follow-up', updated: null, note: '' });
  await continuation.done;

  const reopenedDesktop = openProject('desktop-import');
  await reopenedDesktop.deliver(settingsResult);
  assert.match(reopenedDesktop.requests.at(-1).url, /desktop\/project$/);
  await reopenedDesktop.deliver({ ...projectSnapshot, memory: 'Updated desktop project memory' });
  await reopenedDesktop.deliver({
    messages: [{ role: 'assistant', kind: 'message', text: 'Most recent original answer' }], nextCursor: null,
  });
  assert.equal(reopenedDesktop.aria('桌面 Codex 项目记忆').value, 'Updated desktop project memory');
  assert.ok(reopenedDesktop.named('A local follow-up'));
  reopenedDesktop.named('Archived desktop chat · 已归档').fire('click');
  await tick();
  assert.equal(JSON.parse(reopenedDesktop.requests.at(-1).data).desktop_thread_id, desktopChats[1].id);
  await reopenedDesktop.deliver({
    messages: [{ role: 'user', kind: 'message', text: 'Archived original question' }], nextCursor: null,
  });
  assert.ok(reopenedDesktop.named('Archived original question'));
  assert.equal([...values.values()].some((value) => /desktop project memory|original answer/i.test(JSON.stringify(value))), false);
  console.log('Verified desktop project import, archived chats, history pages, scope and automatic memory reload.');
  console.log('Verified file upload/download, skill selection, durable projects and conversations, progress and safe writeback.');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
