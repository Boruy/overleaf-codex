// ==UserScript==
// @name         Overleaf Codex
// @namespace    local.overleaf-codex
// @version      0.7.0
// @description  在 Overleaf 中使用本机 Codex，载入桌面项目、对话和记忆
// @match        https://cn.overleaf.com/project/*
// @match        https://www.overleaf.com/project/*
// @match        https://overleaf.com/project/*
// @run-at       document-idle
// @noframes
// @sandbox      JavaScript
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_listValues
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// ==/UserScript==

(() => {
  'use strict';

  const endpoint = 'http://127.0.0.1:18765/native/';
  const pairingKey = 'overleafCodexPairingCode';
  const storagePrefix = 'overleafCodex/';
  const validPairingCode = /^[a-f0-9]{48}$/;
  const validProjectKey = /^(?:cn\.overleaf\.com|www\.overleaf\.com|overleaf\.com)\/[a-z0-9_-]{1,128}$/i;
  const validConversation = /^[a-z0-9_-]{1,64}$/i;
  const validDesktopProject = /^[a-z0-9_-]{1,56}$/i;
  const turnPollInterval = 1500;
  const turnWaitLimit = 21 * 60 * 1000;
  const consecutivePollFailures = 6;
  const maxAttachments = 8;
  const maxAttachmentBytes = 8 * 1024 * 1024;
  const efforts = {
    none: '无', minimal: '最小', low: '低', medium: '中',
    high: '高', xhigh: '极高', max: '最大', ultra: 'Ultra',
  };

  function getProjectKey() {
    const match = location.pathname.match(/^\/project\/([a-z0-9_-]+)(?:\/|$)/i);
    return match ? location.hostname + '/' + match[1] : null;
  }

  const project = getProjectKey();
  if (!validProjectKey.test(project || '')) return;
  const projectPrefix = storagePrefix + project + '/';
  const memoryKey = projectPrefix + 'memory';
  const turnPrefix = projectPrefix + 'turn/';
  const conversationKey = projectPrefix + 'conversation';
  const groupsPrefix = projectPrefix + 'groups/';
  const chatsPrefix = projectPrefix + 'conversations/';
  const groupKey = projectPrefix + 'activeGroup';
  const nativeMemoryKey = projectPrefix + 'nativeMemory';
  const modelKey = projectPrefix + 'nativeModel';
  const defaultGroup = 'default';
  const savedGroup = GM_getValue(groupKey, defaultGroup);
  let activeGroup = typeof savedGroup === 'string' && validConversation.test(savedGroup)
    && GM_getValue(groupsPrefix + savedGroup, null) ? savedGroup : defaultGroup;
  let activeConversation = selectedConversation(activeGroup);
  if (!activeConversation) {
    activeGroup = defaultGroup;
    activeConversation = selectedConversation(defaultGroup);
  }
  const drafts = new Map();
  const projectNoteDrafts = new Map();
  const attachmentDrafts = new Map();
  const skillDrafts = new Map();

  class LoopbackInterrupted extends Error {}

  class BridgeResponseError extends Error {
    constructor(message, statusCode) {
      super(message);
      this.statusCode = statusCode;
    }
  }

  function turnKeys() {
    return GM_listValues().filter((key) => key.startsWith(turnPrefix)).sort();
  }

  function allTurns() {
    return turnKeys().map((key) => GM_getValue(key, null)).filter(Boolean);
  }

  function projectMemoryKey() {
    return activeGroup === defaultGroup ? memoryKey : projectPrefix + 'groupMemory/' + activeGroup;
  }

  function readMemory() {
    return GM_getValue(projectMemoryKey(), '');
  }

  function desktopGroup(group = activeGroup) {
    const entry = GM_getValue(groupsPrefix + group, null);
    return entry?.desktopId ? entry : null;
  }

  function desktopChat(group = activeGroup, id = activeConversation) {
    return desktopGroup(group)?.chats.find((chat) => chat.conversation === id);
  }

  function belongsToGroup(id, group) {
    const stored = GM_getValue(chatsPrefix + id, null);
    if (stored) return (stored.group || defaultGroup) === group;
    if (typeof id === 'string' && id.startsWith('desktop-')) return Boolean(desktopChat(group, id));
    return group === defaultGroup;
  }

  function chatSelectionKey(group) {
    return group === defaultGroup ? conversationKey : projectPrefix + 'selectedChat/' + group;
  }

  function selectedConversation(group) {
    const id = GM_getValue(chatSelectionKey(group), '');
    if (typeof id === 'string' && validConversation.test(id) && belongsToGroup(id, group)) return id;
    return desktopGroup(group)?.chats[0]?.conversation || (group === defaultGroup ? 'initial' : '');
  }

  function registerConversation(group) {
    const id = crypto.randomUUID();
    GM_setValue(chatsPrefix + id, { group, created: Date.now() });
    return id;
  }

  function rememberProject() {
    const title = (document.title || '').replace(/\s+-\s+(?:Overleaf\b.*|Online LaTeX Editor Overleaf)$/i, '').trim();
    try {
      GM_setValue(projectPrefix + 'info', { title, lastOpened: Date.now() });
    } catch {
      // The current project and existing chats can still be shown.
    }
  }

  function knownProjects(storedKeys) {
    const keys = new Set([project]);
    for (const key of storedKeys) {
      if (!key.startsWith(storagePrefix)) continue;
      const [, host, id] = key.split('/', 3);
      const stored = host + '/' + id;
      if (validProjectKey.test(stored)) keys.add(stored);
    }
    return Array.from(keys, (key) => {
      const info = GM_getValue(storagePrefix + key + '/info', {}) || {};
      return { key, title: info.title || key.split('/')[1], lastOpened: info.lastOpened || 0 };
    }).sort((left, right) => right.lastOpened - left.lastOpened);
  }

  function projectRows(storedKeys) {
    return knownProjects(storedKeys).flatMap((paper) => {
      const prefix = storagePrefix + paper.key + '/groups/';
      const groups = [];
      for (const key of storedKeys) {
        if (!key.startsWith(prefix)) continue;
        const id = key.slice(prefix.length);
        const group = GM_getValue(key, null);
        if (validConversation.test(id) && id !== defaultGroup && typeof group?.title === 'string') {
          groups.push({ id, paper, title: group.title, created: group.created });
        }
      }
      groups.sort((left, right) => right.created - left.created);
      return [{ id: defaultGroup, paper, title: paper.title }, ...groups];
    });
  }

  function getEditor() {
    const store = unsafeWindow.overleaf?.unstable?.store;
    const view = store?.get?.('editor.view');
    const id = store?.get?.('editor.open_doc_id');
    if (!id || !view?.contentDOM?.isConnected || !view.contentDOM.getClientRects().length) {
      return null;
    }
    const name = store.get('editor.open_doc_name') || '当前文件';
    const writable = !view.state.readOnly && view.contentDOM.isContentEditable;
    return { view, id, name, writable };
  }

  function pairBridge() {
    if (desktopBusy) return;
    const code = window.prompt('粘贴启动 Overleaf Codex 的 PowerShell 窗口中显示的配对码。');
    if (code === null) return;
    const token = code.trim().toLowerCase();
    if (!validPairingCode.test(token)) {
      status.textContent = '请从 PowerShell 复制「配对码」后面的 48 位字符。';
      return;
    }
    if (token !== GM_getValue(pairingKey, '')) {
      accountMemory = null;
      accountInput.value = '';
      accountStatus.textContent = '';
      desktopMemorySnapshot = null;
      desktopHistory = null;
      renderConversation();
      renderMemorySource();
    }
    GM_setValue(pairingKey, token);
    status.textContent = '配对码已保存。';
    connectPanel(true);
    if (accountSettings.open) void syncAccountMemory();
  }

  function postNative(route, payload, token) {
    return new Promise((resolve, reject) => {
      let request;
      const timer = setTimeout(() => {
        reject(new LoopbackInterrupted('等待本地服务超时。'));
        request?.abort();
      }, route === 'settings' ? 120000 : 45000);
      const connectionError = '连不上本地服务。请保持 PowerShell 窗口打开，并允许篡改猴访问 127.0.0.1。';
      function fail(message) {
        clearTimeout(timer);
        reject(new LoopbackInterrupted(message));
      }
      try {
        request = GM_xmlhttpRequest({
          method: 'POST',
          url: endpoint + route,
          anonymous: true,
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            'X-Overleaf-Codex-Token': token,
          },
          data: JSON.stringify(payload),
          onload(response) {
            clearTimeout(timer);
            try {
              if (response.status === 403) {
                throw new BridgeResponseError('配对码已失效。请点「配对本机 Codex」，粘贴当前窗口里的配对码。', 403);
              }
              if (response.status === 404) {
                throw new Error('请关闭旧桥接窗口，再双击启动快捷方式打开原生 Codex 版。');
              }
              const body = JSON.parse(response.responseText);
              if (response.status !== 200) throw new Error(body.error || connectionError);
              resolve(body);
            } catch (error) {
              reject(error instanceof SyntaxError ? new LoopbackInterrupted(connectionError) : error);
            }
          },
          onerror: () => fail(connectionError),
          onabort: () => fail('请求已取消。'),
          ontimeout: () => fail('等待本地服务超时。'),
        });
      } catch {
        fail(connectionError);
      }
    });
  }

  function pausePolling() {
    return new Promise((resolve) => setTimeout(resolve, turnPollInterval));
  }

  async function startNativeTurn(payload, token) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await postNative('turn/start', payload, token);
        return;
      } catch (error) {
        if (!(error instanceof LoopbackInterrupted) || attempt >= 3) throw error;
        status.textContent = '连接中断，正在重新确认同一条请求…';
        await pausePolling();
      }
    }
  }

  async function waitForTurn(turn, token) {
    const ticket = { project, conversation: turn.conversation, request_id: turn.requestId };
    const deadline = Date.now() + turnWaitLimit;
    let failures = 0;
    while (Date.now() < deadline) {
      try {
        const response = await postNative('turn/status', ticket, token);
        updateActivity(turn, response);
        if (response.state === 'completed') return response.result;
        if (response.state === 'failed') throw new Error(response.error || '原生 Codex 本次未完成。');
        if (response.state === 'missing') throw new Error('当前桥接找不到这条请求的结果。若桥接已重启，可重新发送。');
        if (response.state !== 'running') throw new Error('桥接返回的请求状态无效。');
        failures = 0;
        status.textContent = '原生 Codex 正在处理…';
      } catch (error) {
        if (!(error instanceof LoopbackInterrupted)) throw error;
        failures += 1;
        if (failures >= consecutivePollFailures) {
          throw new LoopbackInterrupted('本地连接持续中断。恢复连接后，重新打开 Codex 面板可查询这条请求。');
        }
        status.textContent = '等待重新连上桥接，以取回这条请求的结果…';
      }
      await pausePolling();
    }
    throw new LoopbackInterrupted('等待结果超时。重新打开 Codex 面板可再查询这条请求。');
  }

  function captureFile() {
    const editor = getEditor();
    if (!editor) return null;
    const { doc } = editor.view.state;
    return { ...editor, doc, text: doc.toString() };
  }

  function documentChange(before, after) {
    let from = 0;
    let to = before.length;
    let end = after.length;
    while (from < to && from < end && before[from] === after[from]) from += 1;
    while (to > from && end > from && before[to - 1] === after[end - 1]) {
      to -= 1;
      end -= 1;
    }
    return { from, to, insert: after.slice(from, end) };
  }

  function applyDocument(file, updated) {
    if (updated === null) return '';
    const editor = getEditor();
    if (!file?.writable || !editor?.writable) return '未修改。请打开可编辑的代码文件后重发要求。';
    if (getProjectKey() !== project || editor.id !== file.id || editor.view !== file.view ||
        editor.view.state.doc !== file.doc || editor.view.composing) {
      return '未修改。文件已切换、内容有变动或仍在输入，请重新发送要求。';
    }
    const expected = updated.replace(/\r\n?/g, '\n');
    if (expected === file.text) return '当前内容已符合返回的修改。';
    const change = documentChange(file.text, expected);

    const { view } = editor;
    try {
      view.dispatch({
        changes: change,
        selection: { anchor: change.from },
        scrollIntoView: true,
        userEvent: 'input.paste',
      });
    } catch {
      // Inspect the resulting document below in case a listener failed after applying it.
    }
    if (view.state.doc.toString() === expected) {
      return '已直接修改 ' + file.name + '。';
    }
    if (view.state.doc === file.doc) return '编辑器未接受本次修改。';
    return '编辑器内容与预期修改不符，请检查当前文件。';
  }

  function add(parent, tag, properties = {}) {
    const element = Object.assign(document.createElement(tag), properties);
    parent.append(element);
    return element;
  }

  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'closed' });
  const stylesheet = new CSSStyleSheet();
  stylesheet.replaceSync(`
    :host {
      all: initial;
      color-scheme: light;
      color: #162b24;
      font: 14px/1.5 Inter, "Microsoft YaHei UI", system-ui, sans-serif;
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    button, summary, textarea, select, a { color: inherit; font: inherit; }
    button {
      background: #fff; border: 1px solid #b9c9c0; border-radius: 7px;
      cursor: pointer; padding: 6px 10px;
    }
    button:hover:not(:disabled) { box-shadow: 0 0 0 2px #d2e9db; }
    button:disabled { opacity: .55; cursor: default; }
    :focus-visible { outline: 2px solid #23724d; outline-offset: 2px; }
    .primary { color: #fff; background: #185c3d; border-color: #185c3d; font-weight: 600; }
    .launcher, .panel { position: fixed; right: 16px; z-index: 2147483646; }
    .launcher { bottom: 16px; padding: 8px 16px; box-shadow: 0 3px 14px #17362633; }
    .panel {
      bottom: 62px; width: min(744px, calc(100vw - 32px));
      height: min(658px, calc(100vh - 82px)); display: grid; grid-template-rows: auto minmax(0, 1fr);
      padding: 14px; gap: 8px; background: #fbfdfc; border: 1px solid #c1d0c6;
      border-radius: 12px; box-shadow: 0 9px 32px #17362633;
    }
    .layout { min-height: 0; display: grid; grid-template-columns: clamp(104px, 26%, 180px) minmax(0, 1fr); gap: 12px; }
    .sidebar {
      min-height: 0; overflow: auto; overscroll-behavior: contain; background: #edf4ef;
      border: 1px solid #e1ebe4; border-radius: 9px; padding: 8px;
    }
    .sidebar > button { width: 100%; margin-top: 4px; text-align: left; }
    .sidebar h3 { margin: 12px 4px 4px; color: #385448; font-size: 12px; }
    .desktop-picker { display: grid; gap: 4px; margin-top: 4px; }
    .desktop-picker select { width: 100%; }
    .nav-list { display: flex; flex-direction: column; gap: 2px; }
    .nav-item {
      display: block; width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      text-align: left; text-decoration: none; font-size: 13px; padding: 5px 7px; border-radius: 6px;
      border: 1px solid transparent; background: transparent;
    }
    .nav-item:hover { background: #e1eee4; }
    .nav-item[aria-current], .nav-item[aria-pressed="true"] {
      background: #dcefe2; border-color: #bfd9c8; font-weight: 600;
    }
    .chat { min-height: 0; min-width: 0; display: flex; flex-direction: column; gap: 8px; }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .controls { display: flex; gap: 6px; flex-wrap: wrap; }
    select {
      min-width: 0; padding: 4px 7px; background: #fff; border: 1px solid #b9c9c0;
      border-radius: 7px;
    }
    h2 { margin: 0; font-size: 17px; }
    .context, .status { margin: 0; color: #385448; font-size: 12px; overflow-wrap: anywhere; }
    details { padding: 6px 8px; background: #edf4ef; border-radius: 7px; }
    summary { cursor: pointer; }
    .memory { margin: 7px 0 4px; }
    .thread {
      flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain;
      padding: 5px 2px; border-block: 1px solid #e1ebe4;
      display: flex; flex-direction: column; gap: 8px;
    }
    .message {
      padding: 7px 10px; border-radius: 10px; white-space: pre-wrap; overflow-wrap: anywhere;
      width: fit-content; max-width: 94%; margin: 0; flex: none; background: #eef2ef;
    }
    .user { align-self: flex-end; background: #dcefe2; }
    .outcome { color: #315445; font-size: 12px; margin: -4px 0 2px; overflow-wrap: anywhere; }
    .reasoning { color: #385448; font-size: 13px; flex: none; }
    .reasoning-text { margin: 5px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
    .reasoning-summary { margin-top: 7px; }
    textarea {
      display: block; width: 100%; resize: vertical; min-height: 42px; max-height: 130px;
      padding: 6px 8px; background: #fff; border: 1px solid #b9c9c0; border-radius: 7px;
    }
    .status { min-height: 1.5em; }
  `);
  shadow.adoptedStyleSheets = [stylesheet];

  const launcher = add(shadow, 'button', { type: 'button', className: 'launcher primary', textContent: 'Codex' });
  launcher.setAttribute('aria-expanded', 'false');
  launcher.setAttribute('aria-controls', 'codex-panel');
  const panel = add(shadow, 'section', { id: 'codex-panel', className: 'panel', hidden: true });
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-labelledby', 'codex-title');
  const header = add(panel, 'div', { className: 'row' });
  add(header, 'h2', { id: 'codex-title', textContent: 'Overleaf Codex' });
  const pair = add(header, 'button', { type: 'button', textContent: '配对本机 Codex' });
  const layout = add(panel, 'div', { className: 'layout' });
  const sidebar = add(layout, 'aside', { className: 'sidebar' });
  add(sidebar, 'h3', { id: 'codex-projects-title', textContent: '项目' });
  const newProject = add(sidebar, 'button', { type: 'button', textContent: '新建项目', title: '给当前 Overleaf 稿件创建对话项目' });
  const desktopProjects = add(sidebar, 'button', { type: 'button', textContent: '载入桌面项目' });
  const desktopPicker = add(sidebar, 'div', { className: 'desktop-picker', hidden: true });
  const desktopSelect = add(desktopPicker, 'select');
  desktopSelect.setAttribute('aria-label', '选择桌面 Codex 项目');
  const desktopLoad = add(desktopPicker, 'button', { type: 'button', textContent: '载入', disabled: true });
  const projectList = add(sidebar, 'nav', { className: 'nav-list' });
  projectList.setAttribute('aria-labelledby', 'codex-projects-title');
  add(sidebar, 'h3', { id: 'codex-conversations-title', textContent: '对话' });
  const newConversation = add(sidebar, 'button', { type: 'button', textContent: '新对话' });
  const conversationList = add(sidebar, 'nav', { className: 'nav-list' });
  conversationList.setAttribute('aria-labelledby', 'codex-conversations-title');
  const chat = add(layout, 'div', { className: 'chat' });
  const context = add(chat, 'p', { className: 'context' });
  const settings = add(chat, 'details');
  add(settings, 'summary', { textContent: '项目记忆' });
  const nativeMemoryRow = add(settings, 'div', { className: 'row' });
  const memorySource = add(nativeMemoryRow, 'span', { textContent: 'Codex 项目记忆' });
  const memoryLink = add(nativeMemoryRow, 'button', { type: 'button', textContent: '连接' });
  const desktopMemory = add(settings, 'textarea', { className: 'memory', rows: 4, readOnly: true, hidden: true });
  desktopMemory.setAttribute('aria-label', '桌面 Codex 项目记忆');
  let shownMemory = readMemory();
  const memoryInput = add(settings, 'textarea', {
    className: 'memory', rows: 3, value: shownMemory,
    placeholder: '这个对话项目的补充要求',
  });
  memoryInput.setAttribute('aria-label', '项目记忆');
  const memoryActions = add(settings, 'div', { className: 'controls' });
  const memorySave = add(memoryActions, 'button', { type: 'button', textContent: '保存项目记忆' });
  const memorySubmit = add(memoryActions, 'button', {
    type: 'button', textContent: '提交本机 Codex', disabled: true,
    title: '提交所选文字给本机 Codex 记忆。无选择时使用输入框全文。',
  });
  const memoryCopy = add(memoryActions, 'button', {
    type: 'button', textContent: '复制给 ChatGPT', title: '复制所选文字为 ChatGPT 记忆指令。',
  });
  const accountSettings = add(chat, 'details');
  add(accountSettings, 'summary', { textContent: 'ChatGPT 账号记忆' });
  const accountStatus = add(accountSettings, 'p', { className: 'context' });
  accountStatus.setAttribute('role', 'status');
  const accountInput = add(accountSettings, 'textarea', {
    className: 'memory', rows: 3, maxLength: 24000, disabled: true,
    placeholder: '粘贴桌面 ChatGPT「设置 → 个性化 → 记忆」中的内容',
  });
  accountInput.setAttribute('aria-label', '导入的 ChatGPT 记忆');
  const accountSave = add(accountSettings, 'button', {
    type: 'button', textContent: '保存并共用', disabled: true,
    title: '为当前账号的所有 Overleaf Codex 项目和对话使用这份记忆',
  });
  const thread = add(chat, 'div', { className: 'thread' });
  thread.setAttribute('role', 'log');
  thread.setAttribute('aria-label', '项目对话');
  const composer = add(chat, 'textarea', {
    rows: 2,
    placeholder: '描述你想怎么改，或询问当前文件',
  });
  composer.setAttribute('aria-label', '给 Codex 的消息');
  const attachmentInput = add(chat, 'input', { type: 'file', multiple: true, hidden: true });
  attachmentInput.setAttribute('aria-label', '选择本地文件');
  const materials = add(chat, 'div', { className: 'controls', hidden: true });
  const inputActions = add(chat, 'div', { className: 'controls' });
  const attach = add(inputActions, 'button', {
    type: 'button', textContent: '添加附件', title: '选择本地文件，或把文件拖入、粘贴到输入框',
  });
  const skillButton = add(inputActions, 'button', { type: 'button', textContent: '技能' });
  const skillPicker = add(inputActions, 'select', { hidden: true });
  skillPicker.setAttribute('aria-label', '添加本机 Codex 技能');
  const status = add(chat, 'p', { className: 'status' });
  status.setAttribute('role', 'status');
  const turnControls = add(chat, 'div', { className: 'controls' });
  const modelSelect = add(turnControls, 'select', { disabled: true });
  modelSelect.setAttribute('aria-label', '模型');
  add(modelSelect, 'option', { value: '', textContent: '模型' });
  const effortSelect = add(turnControls, 'select', { disabled: true });
  effortSelect.setAttribute('aria-label', '推理强度');
  add(effortSelect, 'option', { value: '', textContent: '推理强度' });
  const send = add(turnControls, 'button', { type: 'button', className: 'primary', textContent: '发送' });
  document.body.append(host);

  let pending = false;
  let scopeTimer;
  let loadedSettings = null;
  let settingsToken = '';
  let settingsRequest;
  let liveActivity;
  let submittingMemory = false;
  let accountMemory = null;
  let accountBusy = false;
  let skillBusy = false;
  let skillOptions = [];
  let desktopBusy = false;
  let desktopMemorySnapshot = null;
  let desktopHistory = null;

  function renderSidebar(turns) {
    const keys = GM_listValues();
    projectList.replaceChildren();
    for (const item of projectRows(keys)) {
      const local = item.paper.key === project;
      const title = item.id === defaultGroup ? item.title : item.title + ' · ' + item.paper.title;
      if (local) {
        const button = add(projectList, 'button', {
          className: 'nav-item', type: 'button', textContent: item.title, title, disabled: pending || desktopBusy,
        });
        button.setAttribute('aria-pressed', String(item.id === activeGroup));
        button.addEventListener('click', () => selectGroup(item.id));
      } else {
        const [hostName, id] = item.paper.key.split('/');
        const row = add(projectList, 'a', {
          className: 'nav-item', textContent: item.title, title,
          href: 'https://' + hostName + '/project/' + id,
        });
        row.addEventListener('click', (event) => {
          try {
            if (pending) event.preventDefault();
            else GM_setValue(storagePrefix + item.paper.key + '/activeGroup', item.id);
          } catch {
            event.preventDefault();
            status.textContent = '未能保存项目选择，请检查浏览器存储。';
          }
        });
      }
    }
    const conversations = new Map();
    for (const turn of turns) {
      const id = turn.conversation || 'initial';
      if (!belongsToGroup(id, activeGroup)) continue;
      const first = conversations.get(id) || GM_getValue(chatsPrefix + id, null)?.title
        || String(turn.message ?? '').trim().replace(/\s+/g, ' ').slice(0, 160) || '对话';
      conversations.delete(id);
      conversations.set(id, first);
    }
    const emptyChats = [];
    for (const key of keys) {
      if (!key.startsWith(chatsPrefix)) continue;
      const id = key.slice(chatsPrefix.length);
      const entry = GM_getValue(key, null);
      if (validConversation.test(id) && entry?.group === activeGroup && !conversations.has(id)) {
        emptyChats.push({ id, title: entry.title, created: entry.created });
      }
    }
    emptyChats.sort((left, right) => left.created - right.created);
    for (const [index, chat] of emptyChats.entries()) {
      conversations.set(chat.id, chat.title || drafts.get(chat.id)?.trim().slice(0, 160) || '空白对话 ' + (index + 1));
    }
    for (const chat of [...(desktopGroup()?.chats || [])].reverse()) {
      conversations.set(chat.conversation, chat.title + (chat.archived ? ' · 已归档' : ''));
    }
    if (!conversations.has(activeConversation)) conversations.set(activeConversation, '当前对话');
    conversationList.replaceChildren();
    for (const [id, title] of Array.from(conversations).reverse()) {
      const button = add(conversationList, 'button', {
        className: 'nav-item', type: 'button', textContent: title, title, disabled: pending || desktopBusy,
      });
      button.setAttribute('aria-pressed', String(id === activeConversation));
      button.addEventListener('click', () => selectConversation(id));
    }
  }

  function renderConversation() {
    const turns = allTurns();
    renderSidebar(turns);
    thread.replaceChildren();
    liveActivity = null;
    renderDesktopHistory();
    const currentTurns = turns.filter((turn) => (turn.conversation || 'initial') === activeConversation);
    for (const [index, turn] of currentTurns.entries()) {
      const user = add(thread, 'p', { className: 'message user', textContent: turn.message });
      user.setAttribute('aria-label', '你');
      if (turn.attachments?.length || turn.skills?.length) {
        const labels = [...(turn.attachments || []), ...(turn.skills || []).map((name) => '$' + name)];
        add(thread, 'p', { className: 'outcome', textContent: labels.join(' · ') });
      }
      if (turn.progress?.length || turn.commentary || turn.reasoningSummary || turn.awaiting) {
        const detail = add(thread, 'details', {
          className: 'reasoning', open: turn.awaiting || index === currentTurns.length - 1,
        });
        add(detail, 'summary', { textContent: '分析进度' });
        const progress = add(detail, 'p', { className: 'reasoning-text' });
        const commentary = add(detail, 'p', { className: 'reasoning-text' });
        const summary = add(detail, 'div', { className: 'reasoning-summary' });
        add(summary, 'strong', { textContent: '推理摘要' });
        const text = add(summary, 'p', { className: 'reasoning-text' });
        const view = { requestId: turn.requestId, progress, commentary, summary, text };
        renderActivity(turn, view);
        if (turn.awaiting) liveActivity = view;
      }
      if (turn.reply) {
        const answer = add(thread, 'p', { className: 'message', textContent: turn.reply });
        answer.setAttribute('aria-label', 'Codex');
      }
      if (turn.files?.length) {
        const downloads = add(thread, 'div', { className: 'controls' });
        for (const file of turn.files) {
          const button = add(downloads, 'button', { type: 'button', textContent: '下载 ' + file.name });
          button.addEventListener('click', () => downloadFile(turn, file, button));
        }
      }
      if (turn.outcome) add(thread, 'p', { className: 'outcome', textContent: turn.outcome });
    }
    thread.scrollTop = thread.scrollHeight;
  }

  function renderDesktopHistory() {
    if (!desktopChat()) return;
    const history = desktopHistory?.conversation === activeConversation ? desktopHistory : null;
    if (!history || history.nextCursor) {
      const earlier = add(thread, 'button', { type: 'button', disabled: pending,
        textContent: history ? '加载更早消息' : '读取桌面对话' });
      earlier.addEventListener('click', () => withDesktopRead((token) => readDesktopHistory(token, Boolean(history))));
    }
    for (const entry of history?.messages || []) {
      if (entry.kind === 'summary') {
        const summary = add(thread, 'details', { className: 'reasoning' });
        add(summary, 'summary', { textContent: '推理摘要' });
        add(summary, 'p', { className: 'reasoning-text', textContent: entry.text });
      } else {
        const user = entry.role === 'user';
        const message = add(thread, 'p', { className: user ? 'message user' : 'message', textContent: entry.text });
        message.setAttribute('aria-label', user ? '你' : 'Codex');
      }
    }
  }

  function renderActivity(turn, view) {
    const progress = turn.progress?.join('\n') || (turn.awaiting ? '正在等待本机 Codex。' : '');
    view.progress.textContent = progress;
    view.progress.hidden = !progress;
    view.commentary.hidden = !turn.commentary;
    view.commentary.textContent = turn.commentary || '';
    view.summary.hidden = !turn.reasoningSummary;
    view.text.textContent = turn.reasoningSummary || '';
  }

  function updateActivity(turn, update) {
    if (Array.isArray(update.progress)) turn.progress = update.progress.filter((line) => typeof line === 'string');
    if (typeof update.commentary === 'string') turn.commentary = update.commentary;
    if (typeof update.reasoning_summary === 'string') turn.reasoningSummary = update.reasoning_summary;
    if (liveActivity && liveActivity.requestId === turn.requestId) renderActivity(turn, liveActivity);
  }

  function renderMaterials() {
    materials.replaceChildren();
    for (const [entries, label] of [[attachmentDrafts, '附件'], [skillDrafts, '技能']]) {
      const draft = entries.get(activeConversation) || [];
      for (const [index, entry] of draft.entries()) {
        const button = add(materials, 'button', {
          type: 'button', textContent: entry.name + ' ×', disabled: pending,
        });
        button.setAttribute('aria-label', '移除' + label + ' ' + entry.name);
        button.addEventListener('click', () => {
          draft.splice(index, 1);
          if (!draft.length) entries.delete(activeConversation);
          renderMaterials();
        });
      }
    }
    materials.hidden = !materials.children.length;
  }

  function addAttachments(selected) {
    if (pending || !selected.length) return;
    const attachments = [...(attachmentDrafts.get(activeConversation) || []), ...selected];
    if (attachments.length > maxAttachments ||
        attachments.reduce((sum, file) => sum + file.size, 0) > maxAttachmentBytes) {
      status.textContent = '单轮最多添加 8 个附件，总大小最多 8 MiB。';
      return;
    }
    attachmentDrafts.set(activeConversation, attachments);
    renderMaterials();
  }

  async function encodeAttachment(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 16384) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
    }
    return { name: file.name, data: btoa(binary) };
  }

  async function openSkills() {
    if (pending || submittingMemory || accountBusy || skillBusy || desktopBusy) return;
    skillBusy = true;
    renderMemorySource();
    status.textContent = '正在读取本机 Codex 技能…';
    try {
      await loadSettings();
      const token = GM_getValue(pairingKey, '');
      const desktop = desktopGroup();
      const scope = desktop ? { desktop_project_id: desktop.desktopId }
        : { codex_memory_id: GM_getValue(nativeMemoryKey, null)?.id || '' };
      const { skills } = await postNative('skills', scope, token);
      skillOptions = Array.isArray(skills) ? skills : [];
      skillPicker.replaceChildren();
      add(skillPicker, 'option', { value: '', textContent: '选择技能' });
      for (const skill of skillOptions) {
        add(skillPicker, 'option', {
          value: skill.id, textContent: skill.plugin ? skill.name + ' · ' + skill.plugin : skill.name,
          title: skill.description || '',
        });
      }
      skillPicker.value = '';
      skillPicker.hidden = !skillOptions.length;
      status.textContent = skillOptions.length ? '' : '本机 Codex 没有返回已启用技能。';
      if (!skillPicker.hidden) skillPicker.focus();
    } catch (error) {
      showConnectionError(error);
    } finally {
      skillBusy = false;
      renderMemorySource();
    }
  }

  function addSkill() {
    const entry = skillOptions.find((skill) => skill.id === skillPicker.value);
    skillPicker.value = '';
    if (!entry) return;
    const skills = skillDrafts.get(activeConversation) || [];
    if (skills.some((skill) => skill.id === entry.id)) return;
    if (skills.length >= 8) {
      status.textContent = '单轮最多选择 8 个技能。';
      return;
    }
    skillDrafts.set(activeConversation, [...skills, entry]);
    skillPicker.hidden = true;
    renderMaterials();
    composer.focus();
  }

  async function downloadFile(turn, file, button) {
    const token = GM_getValue(pairingKey, '');
    if (!validPairingCode.test(token)) {
      status.textContent = '请先配对本机 Codex。';
      return;
    }
    button.disabled = true;
    try {
      const saved = await postNative('file/download', {
        project, conversation: turn.conversation, request_id: turn.requestId, file_id: file.id,
      }, token);
      const binary = atob(saved.data);
      const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
      const link = add(shadow, 'a', { href: url, download: saved.name, hidden: true });
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (error) {
      showConnectionError(error);
    } finally {
      button.disabled = false;
    }
  }

  function updateContext() {
    const editor = getEditor();
    if (!editor) {
      context.textContent = '打开代码编辑器即可修改文件。';
    } else if (editor.writable) {
      context.textContent = '修改指令会直接更新 ' + editor.name;
    } else {
      context.textContent = editor.name + ' 为只读，当前可以对话。';
    }
  }

  function togglePanel(open) {
    panel.hidden = !open;
    launcher.setAttribute('aria-expanded', String(open));
    clearInterval(scopeTimer);
    if (open) {
      rememberProject();
      syncMemory();
      renderConversation();
      updateContext();
      scopeTimer = setInterval(updateContext, 1000);
      composer.focus();
      connectPanel(true);
      if (accountSettings.open) void syncAccountMemory();
    }
  }

  function syncMemory() {
    if (memoryInput.value === shownMemory) {
      shownMemory = readMemory();
      memoryInput.value = shownMemory;
    }
  }

  function writeMemory(text) {
    GM_setValue(projectMemoryKey(), text);
    shownMemory = text;
    memoryInput.value = text;
    projectNoteDrafts.delete(activeGroup);
  }

  function renderAccountControls() {
    accountInput.disabled = accountBusy || !accountMemory;
    accountSave.disabled = pending || submittingMemory || accountBusy || skillBusy || desktopBusy || !accountMemory;
    send.disabled = pending || submittingMemory || accountBusy || skillBusy || desktopBusy;
    attach.disabled = pending;
    skillButton.disabled = send.disabled;
    skillPicker.disabled = send.disabled;
  }

  async function syncAccountMemory(save = false) {
    if (pending || submittingMemory || accountBusy || skillBusy || desktopBusy || (save && !accountMemory)) return;
    const token = GM_getValue(pairingKey, '');
    if (!validPairingCode.test(token)) {
      accountStatus.textContent = '请先配对本机 Codex。';
      return;
    }
    const previous = accountMemory;
    const text = accountInput.value;
    accountBusy = true;
    renderMemorySource();
    try {
      await loadSettings();
      if (token !== GM_getValue(pairingKey, '')) return;
      const payload = save ? { account_id: previous.id, revision: previous.revision, text } : {};
      const { account } = await postNative(save ? 'account-memory/save' : 'account-memory', payload, token);
      if (token !== GM_getValue(pairingKey, '')) return;
      const hasDraft = !save && previous && account?.id === previous.id && text !== previous.text;
      if (hasDraft && account.revision !== previous.revision) {
        accountStatus.textContent = '账号记忆已在别处更新。请复制当前输入，再刷新页面。';
        return;
      }
      accountMemory = account;
      if (!hasDraft) accountInput.value = account?.text || '';
      accountStatus.textContent = account
        ? account.label + (account.text ? ' · 已在此账号的项目和对话中启用' : ' · 等待导入记忆')
        : '请用 ChatGPT 账号登录本机 Codex。';
    } catch (error) {
      if (token === GM_getValue(pairingKey, '')) accountStatus.textContent = error.message;
    } finally {
      accountBusy = false;
      renderMemorySource();
    }
  }

  function selectedMemory() {
    const { value, selectionStart, selectionEnd } = memoryInput;
    return (selectionStart < selectionEnd ? value.slice(selectionStart, selectionEnd) : value).trim();
  }

  async function copyProjectMemory() {
    const text = selectedMemory();
    if (!text) {
      status.textContent = '请先填写想记住的项目要求。';
      return;
    }
    const linked = GM_getValue(nativeMemoryKey, null);
    const title = GM_getValue(groupsPrefix + activeGroup, null)?.title
      || linked?.name || GM_getValue(projectPrefix + 'info', {})?.title || 'Overleaf';
    const prompt = '请记住我在「' + title + '」项目中的这项偏好。\n\n' + text;
    try {
      await navigator.clipboard.writeText(prompt);
      status.textContent = '已复制。请在桌面 ChatGPT 的普通聊天中发送。';
    } catch {
      window.prompt('请复制这段记忆指令，再发给普通 ChatGPT。', prompt);
    }
  }

  async function submitProjectMemory() {
    const linked = GM_getValue(nativeMemoryKey, null);
    const token = GM_getValue(pairingKey, '');
    const text = selectedMemory();
    if (pending || submittingMemory || accountBusy || desktopBusy || desktopGroup()
        || !linked || getProjectKey() !== project) return;
    if (!text) {
      status.textContent = '请先填写想记住的项目要求。';
      return;
    }
    if (!validPairingCode.test(token)) {
      status.textContent = '请先配对本机 Codex。';
      return;
    }
    submittingMemory = true;
    renderMemorySource();
    try {
      const result = await postNative('memory/note', { project, codex_memory_id: linked.id, text }, token);
      if (!result.saved) throw new Error('本机 Codex 未确认保存。');
      status.textContent = '已提交给本机 Codex。记忆会在后台整理。';
    } catch (error) {
      showConnectionError(error);
    } finally {
      submittingMemory = false;
      renderMemorySource();
    }
  }

  function showConnectionError(error) {
    status.textContent = error.message;
  }

  function renderModelControls() {
    const options = loadedSettings?.models || [];
    if (!options.length) return;
    const saved = GM_getValue(modelKey, {});
    const model = options.find(({ id }) => id === saved.model)
      || options.find(({ default: current }) => current) || options[0];
    modelSelect.replaceChildren();
    for (const entry of options) add(modelSelect, 'option', { value: entry.id, textContent: entry.name });
    modelSelect.value = model.id;
    effortSelect.replaceChildren();
    add(effortSelect, 'option', { value: '', textContent: '默认强度' });
    for (const effort of model.efforts) {
      add(effortSelect, 'option', { value: effort, textContent: efforts[effort] || effort });
    }
    effortSelect.value = model.efforts.includes(saved.effort) ? saved.effort : '';
    modelSelect.disabled = pending;
    effortSelect.disabled = pending;
  }

  function renderMemorySource() {
    const desktop = desktopGroup();
    const linked = GM_getValue(nativeMemoryKey, null);
    const source = linked || loadedSettings?.project;
    memorySource.textContent = desktop ? '桌面 Codex · ' + desktop.title
      : source ? '本机 Codex · ' + source.name : '本机 Codex 自动记忆';
    const snapshot = desktopMemorySnapshot?.group === activeGroup ? desktopMemorySnapshot : null;
    desktopMemory.hidden = !desktop;
    desktopMemory.value = snapshot ? snapshot.text || snapshot.error || '本机尚无这个项目的专属记忆。' : '';
    desktopMemory.placeholder = desktopBusy ? '正在读取桌面项目记忆…' : '载入桌面项目后显示记忆';
    memoryLink.hidden = memorySubmit.hidden = Boolean(desktop);
    memoryLink.textContent = linked ? '取消连接' : '连接';
    memoryLink.disabled = pending || accountBusy || skillBusy || desktopBusy;
    memorySubmit.disabled = pending || submittingMemory || accountBusy || skillBusy || desktopBusy || !linked;
    renderAccountControls();
    renderNavigationControls();
  }

  function renderNavigationControls() {
    const busy = pending || desktopBusy;
    newProject.disabled = newConversation.disabled = busy;
    desktopProjects.disabled = desktopSelect.disabled = busy || accountBusy || submittingMemory || skillBusy;
    desktopLoad.disabled = desktopSelect.disabled || !desktopSelect.value;
    pair.disabled = desktopBusy;
    for (const container of [projectList, conversationList]) {
      for (const button of container.children) {
        if (button.tagName === 'BUTTON') button.disabled = busy;
      }
    }
  }

  async function withDesktopRead(action) {
    if (pending || desktopBusy || accountBusy || submittingMemory || skillBusy) return;
    const token = GM_getValue(pairingKey, '');
    if (!validPairingCode.test(token)) {
      status.textContent = '请先配对本机 Codex。';
      return;
    }
    desktopBusy = true;
    renderMemorySource();
    try {
      await loadSettings();
      await action(token);
    } catch (error) {
      showConnectionError(error);
    } finally {
      desktopBusy = false;
      renderMemorySource();
    }
  }

  function checkDesktopScope(token) {
    if (getProjectKey() !== project || token !== GM_getValue(pairingKey, '')) {
      throw new Error('Overleaf 项目或配对码已切换，请重试。');
    }
  }

  function openDesktopProjects() {
    if (!desktopPicker.hidden) {
      desktopPicker.hidden = true;
      return;
    }
    return withDesktopRead(async (token) => {
      status.textContent = '正在读取桌面 Codex 项目…';
      const { projects } = await postNative('desktop/projects', {}, token);
      checkDesktopScope(token);
      desktopSelect.replaceChildren();
      add(desktopSelect, 'option', { value: '', textContent: '选择项目' });
      for (const entry of projects) {
        if (validDesktopProject.test(entry.id)) {
          add(desktopSelect, 'option', { value: entry.id, textContent: entry.name });
        }
      }
      desktopSelect.value = '';
      desktopPicker.hidden = desktopSelect.children.length < 2;
      status.textContent = desktopPicker.hidden ? '本机 Codex 尚无可载入的项目。' : '';
      if (!desktopPicker.hidden) desktopSelect.focus();
    });
  }

  async function readDesktopProject(id, token) {
    const result = await postNative('desktop/project', { desktop_project_id: id }, token);
    checkDesktopScope(token);
    if (result.project?.id !== id || typeof result.project.name !== 'string' || !Array.isArray(result.chats)) {
      throw new Error('本机 Codex 返回了无效的项目数据。');
    }
    const group = 'desktop-' + id;
    const previous = desktopGroup(group);
    GM_setValue(groupsPrefix + group, {
      title: result.project.name, created: previous?.created || Date.now(), desktopId: id, chats: result.chats,
    });
    desktopMemorySnapshot = { group, text: result.memory || '', error: result.memory_error || '' };
    return group;
  }

  function openImportedGroup(group) {
    if (activeGroup !== group) {
      selectGroup(group, false);
      return;
    }
    if (!belongsToGroup(activeConversation, group)) {
      const conversation = selectedConversation(group) || registerConversation(group);
      GM_setValue(chatSelectionKey(group), conversation);
      showConversation(conversation, false);
    } else {
      renderConversation();
    }
  }

  function importDesktopProject() {
    const id = desktopSelect.value;
    if (!validDesktopProject.test(id)) return;
    return withDesktopRead(async (token) => {
      status.textContent = '正在载入桌面项目及其对话…';
      const group = await readDesktopProject(id, token);
      openImportedGroup(group);
      if (activeGroup !== group) return;
      desktopPicker.hidden = true;
      settings.open = true;
      await readDesktopHistory(token);
      const entry = desktopGroup();
      status.textContent = '已载入「' + entry.title + '」，共 ' + entry.chats.length + ' 条桌面对话。';
    });
  }

  async function readDesktopHistory(token, older = false) {
    const desktop = desktopGroup();
    const conversation = activeConversation;
    const chat = desktop?.chats.find((entry) => entry.conversation === conversation);
    if (!chat) return;
    const previous = desktopHistory?.conversation === conversation ? desktopHistory : null;
    const cursor = older ? previous?.nextCursor : null;
    if (older && !cursor) return;
    const { messages, nextCursor } = await postNative('desktop/history', {
      desktop_project_id: desktop.desktopId, desktop_thread_id: chat.id, cursor,
    }, token);
    checkDesktopScope(token);
    if (activeConversation !== conversation) return;
    if (!Array.isArray(messages)) throw new Error('本机 Codex 返回了无效的对话历史。');
    desktopHistory = { conversation, messages: older ? [...messages, ...previous.messages] : messages, nextCursor };
    const distanceFromBottom = thread.scrollHeight - thread.scrollTop;
    renderConversation();
    if (older) thread.scrollTop = Math.max(0, thread.scrollHeight - distanceFromBottom);
  }

  function loadSettings() {
    const token = GM_getValue(pairingKey, '');
    if (!validPairingCode.test(token)) {
      return Promise.reject(new Error('启动本地桥接，再点「配对本机 Codex」。'));
    }
    if (settingsToken === token && loadedSettings) return Promise.resolve(loadedSettings);
    if (settingsToken === token && settingsRequest) return settingsRequest;
    settingsToken = token;
    loadedSettings = null;
    settingsRequest = postNative('settings', {}, token).then((result) => {
      if (settingsToken !== token) throw new Error('配对码已更换，请重试。');
      if (!Array.isArray(result.models) || !result.models.length) {
        throw new Error('原生 Codex 没有返回可用模型。');
      }
      loadedSettings = result;
      renderModelControls();
      renderMemorySource();
      return result;
    }).finally(() => {
      if (settingsToken === token) settingsRequest = null;
    });
    return settingsRequest;
  }

  async function connectMemory() {
    if (pending) return;
    if (getProjectKey() !== project) {
      status.textContent = '项目已切换，请刷新当前编辑页。';
      return;
    }
    if (GM_getValue(nativeMemoryKey, null)) {
      GM_setValue(nativeMemoryKey, null);
      renderMemorySource();
      status.textContent = '已取消 Codex 项目记忆连接。';
      return;
    }
    try {
      const current = await loadSettings();
      if (getProjectKey() !== project) throw new Error('项目已切换，请刷新当前编辑页。');
      if (!current.project) throw new Error(current.memory_error || '请用配置了 Codex 项目的快捷方式启动桥接。');
      GM_setValue(nativeMemoryKey, current.project);
      renderMemorySource();
      status.textContent = '已连接 ' + current.project.name + '。';
    } catch (error) {
      showConnectionError(error);
    }
  }

  function connectPanel(refreshDesktop = false) {
    const token = GM_getValue(pairingKey, '');
    if (pending || desktopBusy || !validPairingCode.test(token) || recoverPendingTurn(token)) return;
    const desktop = desktopGroup();
    if (desktop) {
      void withDesktopRead(async (pairedToken) => {
        if (refreshDesktop || desktopMemorySnapshot?.group !== activeGroup) {
          desktopHistory = null;
          renderConversation();
          const group = await readDesktopProject(desktop.desktopId, pairedToken);
          openImportedGroup(group);
        }
        await readDesktopHistory(pairedToken);
      });
    } else {
      void loadSettings().catch(showConnectionError);
    }
  }

  function recoverPendingTurn(token) {
    for (const key of turnKeys().reverse()) {
      const turn = GM_getValue(key, null);
      if (turn?.awaiting && turn.requestId && turn.conversation === activeConversation) {
        void recoverTurn(key, turn, token);
        return true;
      }
    }
    return false;
  }

  function commitReply(turn, result, file, recovered = false) {
    if (!result || typeof result.reply !== 'string' || typeof result.note !== 'string' ||
        (result.updated !== null && typeof result.updated !== 'string')) {
      throw new Error('原生桥接返回了无效结果。');
    }
    turn.reply = result.reply || '本次操作已完成。';
    if (Array.isArray(result.files)) turn.files = result.files;
    updateActivity(turn, result);
    if (!Array.isArray(result.progress)) turn.progress = ['Codex 已返回答复。'];
    const outcome = recovered && typeof result.updated === 'string'
      ? '已取回回复。重新打开页面后，文件修改未自动写回。'
      : applyDocument(file, result.updated);
    turn.outcome = [outcome, result.note].filter(Boolean).join(' ');
    turn.awaiting = false;
    GM_setValue(projectPrefix + 'nativeStarted/' + turn.conversation, true);
  }

  function recordTurnFailure(turn, error) {
    turn.awaiting = error instanceof LoopbackInterrupted || error.statusCode === 403;
    turn.outcome = turn.reply ? [turn.outcome, error.message].filter(Boolean).join(' ') : error.message;
    if (!turn.awaiting && !turn.reply) turn.reply = '这条请求未完成。';
  }

  function saveTurnResult(key, turn) {
    status.textContent = '';
    try {
      GM_setValue(key, turn);
      renderConversation();
    } catch {
      status.textContent = [turn.outcome, '本次回复保存失败。', turn.reply].filter(Boolean).join(' ');
    }
    finishTurn();
  }

  async function recoverTurn(key, turn, token) {
    setPending(true);
    status.textContent = '正在取回上次请求的结果…';
    try {
      const result = await waitForTurn(turn, token);
      const current = GM_getValue(key, turn);
      if (current.awaiting) commitReply(turn, result, null, true);
      else turn = current;
    } catch (error) {
      const current = GM_getValue(key, turn);
      if (current.awaiting) recordTurnFailure(turn, error);
      else turn = current;
    } finally {
      saveTurnResult(key, turn);
      if (desktopGroup() && !turn.awaiting) connectPanel(true);
      else void loadSettings().catch(showConnectionError);
    }
  }

  async function sendMessage() {
    if (pending || submittingMemory || accountBusy || skillBusy || desktopBusy) return;
    const draft = composer.value;
    if (draft.trim() === '/skills') {
      composer.value = '';
      await openSkills();
      return;
    }
    const files = attachmentDrafts.get(activeConversation) || [];
    const skills = skillDrafts.get(activeConversation) || [];
    if (!draft.trim() && !files.length) return;
    if (getProjectKey() !== project) {
      status.textContent = '项目已切换，请刷新当前编辑页。';
      return;
    }
    const savedToken = GM_getValue(pairingKey, '');
    if (validPairingCode.test(savedToken) && recoverPendingTurn(savedToken)) return;
    syncMemory();
    const file = captureFile();
    const conversation = activeConversation;
    setPending(true);
    status.textContent = '正在连接原生 Codex…';
    let attachments;
    try {
      const current = await loadSettings();
      if ((files.length || skills.length) && !current.attachments) {
        throw new Error('请先重启新版桥接，再发送附件或使用技能。');
      }
      if (files.length) status.textContent = '正在读取选中的附件…';
      attachments = await Promise.all(files.map(encodeAttachment));
    } catch (error) {
      showConnectionError(error);
      finishTurn();
      return;
    }
    const token = GM_getValue(pairingKey, '');
    const requestId = crypto.randomUUID();
    const turn = {
      message: draft.trim() ? draft : '请查看我上传的附件。',
      reply: '', outcome: '', conversation, native: true, requestId, awaiting: true,
      progress: ['正在提交给本机 Codex。'],
      attachments: attachments.map(({ name }) => name), skills: skills.map(({ name }) => name),
    };
    if (!turn.message.trim() || getProjectKey() !== project) {
      status.textContent = getProjectKey() !== project ? '项目已切换，请刷新当前编辑页。' : '';
      finishTurn();
      return;
    }
    const alreadyStarted = GM_getValue(projectPrefix + 'nativeStarted/' + conversation, false)
      || (conversation === 'initial' && GM_getValue(projectPrefix + 'nativeStarted', false));
    const carryOver = alreadyStarted ? [] : allTurns().filter(
      (item) => !item.native && (item.conversation || 'initial') === conversation,
    );
    const desktop = desktopGroup();
    const payload = {
      project, conversation, request_id: requestId,
      message: turn.message,
      memory: readMemory(),
      codex_memory_id: desktop ? '' : GM_getValue(nativeMemoryKey, null)?.id || '',
      model: modelSelect.value,
      effort: effortSelect.value,
      carry_over: carryOver,
      document: file ? {
        name: file.name,
        text: file.text,
        writable: file.writable,
      } : null,
    };
    if (desktop) payload.desktop_project_id = desktop.desktopId;
    const imported = desktopChat();
    const sourceThread = imported?.id || GM_getValue(chatsPrefix + conversation, null)?.desktopThreadId;
    if (sourceThread) payload.desktop_thread_id = sourceThread;
    if (attachments.length) payload.attachments = attachments;
    if (skills.length) payload.skill_ids = skills.map(({ id }) => id);
    const turnKey = turnPrefix + Date.now() + '-' + requestId;
    try {
      if (imported && !GM_getValue(chatsPrefix + conversation, null)) {
        GM_setValue(chatsPrefix + conversation, {
          group: activeGroup, created: Date.now(), title: imported.title, desktopThreadId: imported.id,
        });
      }
      GM_setValue(turnKey, turn);
    } catch {
      status.textContent = '本地对话记录写入失败，草稿仍在输入框。';
      finishTurn();
      return;
    }
    if (composer.value === draft) composer.value = '';
    drafts.delete(conversation);
    status.textContent = '原生 Codex 正在处理…';
    renderConversation();

    try {
      await startNativeTurn(payload, token);
      attachmentDrafts.delete(conversation);
      skillDrafts.delete(conversation);
      renderMaterials();
      updateActivity(turn, { progress: ['本机 Codex 已接收请求。'] });
      commitReply(turn, await waitForTurn(turn, token), file);
    } catch (error) {
      const hasReply = Boolean(turn.reply);
      recordTurnFailure(turn, error);
      if (!turn.awaiting && !hasReply) {
        if (files.length) attachmentDrafts.set(conversation, files);
        if (skills.length) skillDrafts.set(conversation, skills);
        if (!composer.value) composer.value = draft;
      }
    } finally {
      saveTurnResult(turnKey, turn);
    }
  }

  function setPending(value) {
    pending = value;
    renderModelControls();
    renderMemorySource();
    renderMaterials();
  }

  function finishTurn() {
    setPending(false);
    if (!panel.hidden) updateContext();
  }

  function selectConversation(id) {
    if (pending || desktopBusy || id === activeConversation || !belongsToGroup(id, activeGroup)
        || getProjectKey() !== project) return;
    try {
      GM_setValue(chatSelectionKey(activeGroup), id);
    } catch {
      status.textContent = '未能保存对话选择，请检查浏览器存储。';
      return;
    }
    showConversation(id);
  }

  function showConversation(id, connect = true, refreshDesktop = false) {
    if (composer.value.trim()) drafts.set(activeConversation, composer.value);
    else drafts.delete(activeConversation);
    activeConversation = id;
    desktopHistory = null;
    composer.value = drafts.get(id) || '';
    status.textContent = '';
    renderConversation();
    renderMaterials();
    composer.focus();
    if (connect) connectPanel(refreshDesktop);
  }

  function selectGroup(id, connect = true) {
    if (pending || (desktopBusy && connect) || id === activeGroup || getProjectKey() !== project) return;
    let conversation = selectedConversation(id);
    try {
      if (!conversation) {
        conversation = registerConversation(id);
        GM_setValue(chatSelectionKey(id), conversation);
      }
      GM_setValue(groupKey, id);
    } catch {
      status.textContent = '未能打开项目，请检查浏览器存储。';
      return;
    }
    if (memoryInput.value !== shownMemory) {
      projectNoteDrafts.set(activeGroup, { saved: shownMemory, value: memoryInput.value });
    } else {
      projectNoteDrafts.delete(activeGroup);
    }
    activeGroup = id;
    const draft = projectNoteDrafts.get(id);
    shownMemory = draft?.saved ?? readMemory();
    memoryInput.value = draft?.value ?? shownMemory;
    skillPicker.hidden = true;
    renderMemorySource();
    showConversation(conversation, connect, true);
  }

  function createProject() {
    if (pending || desktopBusy || getProjectKey() !== project) return;
    const title = window.prompt('给当前 Overleaf 稿件新建一个对话项目。请输入项目名称。')?.trim();
    if (!title) return;
    if (title.length > 80) {
      status.textContent = '项目名称最多 80 个字符。';
      return;
    }
    try {
      const id = crypto.randomUUID();
      GM_setValue(groupsPrefix + id, { title, created: Date.now() });
      selectGroup(id);
    } catch {
      status.textContent = '未能创建项目，请检查浏览器存储。';
    }
  }

  function createConversation() {
    if (pending || desktopBusy || getProjectKey() !== project) return;
    try {
      selectConversation(registerConversation(activeGroup));
    } catch {
      status.textContent = '未能创建对话，请检查浏览器存储。';
    }
  }

  launcher.addEventListener('mousedown', (event) => event.preventDefault());
  launcher.addEventListener('click', () => togglePanel(panel.hidden));
  pair.addEventListener('click', pairBridge);
  newProject.addEventListener('click', createProject);
  desktopProjects.addEventListener('click', openDesktopProjects);
  desktopSelect.addEventListener('change', renderNavigationControls);
  desktopLoad.addEventListener('click', importDesktopProject);
  newConversation.addEventListener('click', createConversation);
  attach.addEventListener('click', () => attachmentInput.click());
  attachmentInput.addEventListener('change', () => {
    const selected = Array.from(attachmentInput.files || []);
    attachmentInput.value = '';
    addAttachments(selected);
  });
  composer.addEventListener('dragover', (event) => {
    if (Array.from(event.dataTransfer?.types || []).includes('Files')) event.preventDefault();
  });
  composer.addEventListener('drop', (event) => {
    const selected = Array.from(event.dataTransfer?.files || []);
    if (!selected.length) return;
    event.preventDefault();
    event.stopPropagation();
    addAttachments(selected);
  });
  composer.addEventListener('paste', (event) => {
    const selected = Array.from(event.clipboardData?.files || []);
    if (!selected.length) return;
    event.preventDefault();
    addAttachments(selected);
  });
  skillButton.addEventListener('click', openSkills);
  skillPicker.addEventListener('change', addSkill);
  modelSelect.addEventListener('change', () => {
    GM_setValue(modelKey, { model: modelSelect.value, effort: '' });
    renderModelControls();
  });
  effortSelect.addEventListener('change', () => {
    GM_setValue(modelKey, { model: modelSelect.value, effort: effortSelect.value });
  });
  memoryLink.addEventListener('click', connectMemory);
  memoryCopy.addEventListener('click', copyProjectMemory);
  memorySubmit.addEventListener('click', submitProjectMemory);
  settings.addEventListener('toggle', () => {
    if (settings.open) accountSettings.open = false;
  });
  accountSettings.addEventListener('toggle', () => {
    if (accountSettings.open) {
      settings.open = false;
      return syncAccountMemory();
    }
  });
  accountSave.addEventListener('click', () => syncAccountMemory(true));
  renderMemorySource();
  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('配对本机 Codex', () => {
      togglePanel(true);
      pairBridge();
    });
  }
  memorySave.addEventListener('click', () => {
    if (getProjectKey() !== project) {
      status.textContent = '项目已切换，请刷新当前编辑页。';
      return;
    }
    const current = readMemory();
    if (current !== shownMemory && current !== memoryInput.value) {
      status.textContent = '另一标签页已更新项目记忆，请先备份当前输入并刷新。';
      return;
    }
    writeMemory(memoryInput.value);
    status.textContent = '项目记忆已保存。';
  });
  send.addEventListener('click', sendMessage);
  composer.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      void sendMessage();
    }
  });
  panel.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      togglePanel(false);
      launcher.focus();
    }
  });
})();
