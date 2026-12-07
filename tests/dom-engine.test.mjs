import test from 'node:test';
import assert from 'node:assert/strict';
import { createDomI18nEngine } from '../src/runtime/dom-engine.js';
import { lintDictionaries } from '../scripts/lint-dict.mjs';

/**
 * 轻量模拟 DOM 节点，用于零依赖测试物理隔离、输入框 placeholder、技术标识符守卫、文本合并与采集器
 */
function createMockElement(tagName, attrs = {}, children = []) {
  const attrMap = new Map(Object.entries(attrs));
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    parentElement: null,
    parentNode: null,
    childNodes: [],
    nextSibling: null,
    hasAttribute: (k) => attrMap.has(k),
    getAttribute: (k) => (attrMap.has(k) ? attrMap.get(k) : null),
    setAttribute: (k, v) => attrMap.set(k, String(v)),
    matches: (selector) => {
      if (selector.startsWith('.')) {
        const cls = (attrMap.get('class') || '').split(/\s+/);
        return cls.includes(selector.slice(1));
      }
      const attrEq = /^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/.exec(selector);
      if (attrEq) return attrMap.get(attrEq[1]) === attrEq[2];
      const attrHas = /^\[([a-zA-Z0-9_-]+)\]$/.exec(selector);
      if (attrHas) return attrMap.has(attrHas[1]);
      return false;
    },
  };

  children.forEach((child, i) => {
    child.parentElement = el;
    child.parentNode = el;
    el.childNodes.push(child);
    if (i > 0) el.childNodes[i - 1].nextSibling = child;
  });

  return el;
}

function createTextNode(value) {
  return {
    nodeType: 3,
    nodeValue: value,
    parentElement: null,
    parentNode: null,
    nextSibling: null,
  };
}

test('DOM 引擎：精确/正则/尾标点/中文用户名动态句/白名单豁免/拒绝逐词硬拼', () => {
  const engine = createDomI18nEngine({
    preserveWhitelist: ['Git', 'MCP', 'API', 'Antigravity'],
    exact: {
      'Settings': '设置',
      'New Conversation': '新建对话',
      'Save Changes': '保存更改',
      'Automation': '自动化',
      'Conversations': '对话',
      'Global': '全局',
      'Built In': '内置',
    },
    regex: [
      { pattern: '^Thought for (\\d+)s$', replace: '已思考 $1 秒' },
      { pattern: '^Welcome back, (.+?)\\. Where should we pick up\\?$', replace: '欢迎回来，$1。我们从哪里继续？' },
    ],
    errorRegex: [
      { pattern: '^Request failed with status (\\d+):\\s*(.+)$', replace: '请求失败（HTTP $1）：$2' },
    ],
  });

  assert.equal(engine.translate('Settings'), '设置');
  assert.equal(engine.translate('SETTINGS'), '设置');
  assert.equal(engine.translate('  new conversation  '), '  新建对话  ');
  assert.equal(engine.translate('Save Changes:'), '保存更改：');
  assert.equal(engine.translate('Thought for 12s'), '已思考 12 秒');
  assert.equal(engine.translate('Welcome back, 小明. Where should we pick up?'), '欢迎回来，小明。我们从哪里继续？');
  assert.equal(engine.translate('Global'), '全局');
  assert.equal(engine.translate('Built In'), '内置');
  assert.equal(engine.translate('Request failed with status 429: Too many requests'), '请求失败（HTTP 429）：Too many requests');

  // 技术标识符守卫：纯小写单 token（如 skill ID）绝不走忽略大小写回退误翻！
  assert.equal(engine.translate('automation'), 'automation');
  assert.equal(engine.translate('conversations'), 'conversations');
  assert.equal(engine.translate('settings'), 'settings');
  assert.equal(engine.translate('agy-customizations'), 'agy-customizations');
  assert.equal(engine.translate('generative_ui'), 'generative_ui');

  // 白名单技术词与路径/URL 绝不翻译
  assert.equal(engine.translate('Git'), 'Git');
  assert.equal(engine.translate('MCP'), 'MCP');
  assert.equal(engine.translate('https://example.com/Settings'), 'https://example.com/Settings');
  assert.equal(engine.translate('C:\\Users\\Settings\\foo.json'), 'C:\\Users\\Settings\\foo.json');
  assert.equal(engine.translate('v2.35.1'), 'v2.35.1');

  // 绝不做逐词硬拼
  assert.equal(engine.translate('Settings foobar custom widget'), 'Settings foobar custom widget');
});

test('DOM 引擎：输入框自身 placeholder 放行翻译 + value/子树/编辑器内绝对免疫', () => {
  const engine = createDomI18nEngine({
    exact: {
      'Search flags': '搜索实验开关',
      'Ask anything, @ to mention, / for actions': '输入任何问题，输入 @ 提及上下文，输入 / 调用指令',
      'Settings': '设置',
    },
  });

  // 1. 普通原生 <input>：placeholder 必须翻译，value / aria-label 绝不动
  const searchInput = createMockElement('input', {
    placeholder: 'Search flags',
    value: 'Search flags',
    'aria-label': 'Search flags',
  });

  // 2. .monaco-editor 内的 <input>：连 placeholder 也不应触碰
  const monacoInput = createMockElement('input', { placeholder: 'Search flags' });
  const monacoBox = createMockElement('div', { class: 'monaco-editor' }, [monacoInput]);

  // 3. Lexical 聊天框：编辑器内用户文本绝不翻译，同级占位 <p> 正常翻译
  const userTypedText = createTextNode('Settings');
  const lexicalEl = createMockElement(
    'div',
    { contenteditable: 'true', role: 'textbox', 'data-lexical-editor': 'true' },
    [createMockElement('p', {}, [userTypedText])]
  );
  const placeholderText = createTextNode('Ask anything, @ to mention, / for actions');
  const placeholderOverlay = createMockElement('p', {}, [placeholderText]);
  const composerWrap = createMockElement('div', { 'data-testid': 'agent-input-box' }, [
    lexicalEl,
    placeholderOverlay,
  ]);

  const root = createMockElement('div', {}, [searchInput, monacoBox, composerWrap]);
  engine.walkSubtree(root);

  assert.equal(searchInput.getAttribute('placeholder'), '搜索实验开关', '原生 input placeholder 必须翻译');
  assert.equal(searchInput.getAttribute('value'), 'Search flags', '原生 input value 严禁修改');
  assert.equal(searchInput.getAttribute('aria-label'), 'Search flags', 'aria-label 严禁修改');
  assert.equal(monacoInput.getAttribute('placeholder'), 'Search flags', 'monaco 内部 input 绝不触碰');
  assert.equal(userTypedText.nodeValue, 'Settings', 'Lexical 编辑器内用户文本绝不翻译');
  assert.equal(placeholderText.nodeValue, '输入任何问题，输入 @ 提及上下文，输入 / 调用指令');
});

test('DOM 引擎：对齐官方真实 DOM 的物理安全隔离与白名单放行', () => {
  const engine = createDomI18nEngine({
    exact: {
      'Settings': '设置',
      'Copy': '复制',
      'Raw': '源码',
      'Global': '全局',
      'Draft': '草稿',
      'All': '全部',
      'All models': '全部模型',
    },
    regex: [{ pattern: '^Thought for (\\d+)s$', replace: '已思考 $1 秒' }],
  });

  // 1. 用户消息正文 [data-testid="user-message-content"] 免疫
  const userMsgText = createTextNode('Settings');
  const userMsg = createMockElement('div', { 'data-testid': 'user-message-content' }, [userMsgText]);

  // 2. 自研虚拟化代码查看器 [data-line-tokens] / .code-line 免疫
  const codeLineText = createTextNode('Settings');
  const codeLine = createMockElement('div', { 'data-line-tokens': '' }, [
    createMockElement('span', {}, [codeLineText]),
  ]);

  // 3. 语音转写 [data-testid="transcript-line-text"] 免疫
  const voiceText = createTextNode('Settings');
  const voiceLine = createMockElement('span', { 'data-testid': 'transcript-line-text' }, [voiceText]);

  // 4. Skill 标题 [data-testid="doc-row-title"] 免疫（即使首字母大写），兄弟徽章 Global 正常翻译
  const skillTitleText = createTextNode('Settings');
  const skillBadgeText = createTextNode('Global');
  const skillRow = createMockElement('div', {}, [
    createMockElement('span', { 'data-testid': 'doc-row-title' }, [skillTitleText]),
    createMockElement('span', {}, [skillBadgeText]),
  ]);

  // 5. 侧栏用户对话标题 [data-sidebar-row-id] 免疫，内部草稿标签白名单放行
  const convTitleText = createTextNode('Settings');
  const draftBadgeText = createTextNode('Draft');
  const sidebarRow = createMockElement('div', { 'data-sidebar-row-id': 'conv-1' }, [
    createMockElement('span', {}, [convTitleText]),
    createMockElement('span', { 'data-testid': 'conversation-row-draft' }, [draftBadgeText]),
  ]);

  // 6. [data-markdown-root] 正文免疫，内部代码块 Raw 按钮白名单放行
  const mdBodyText = createTextNode('Settings');
  const rawBtnText = createTextNode('Raw');
  const mdRoot = createMockElement('div', { 'data-markdown-root': '' }, [
    createMockElement('p', {}, [mdBodyText]),
    createMockElement('button', { 'data-testid': 'code-block-raw-button' }, [rawBtnText]),
  ]);

  // 7. 思考耗时按钮 [data-testid="thinking-collapsible-trigger"] 正常翻译
  const thinkText = createTextNode('Thought for 5s');
  const thinkBtn = createMockElement('button', { 'data-testid': 'thinking-collapsible-trigger' }, [thinkText]);

  // 8. 相邻文本节点整句合并优先于单节点碎片（["All", " ", "models"] -> "全部模型"，不被 "All" 截胡）
  const split1 = createTextNode('All');
  const split2 = createTextNode(' ');
  const split3 = createTextNode('models');
  const splitWrap = createMockElement('span', {}, [split1, split2, split3]);

  const root = createMockElement('div', {}, [
    userMsg,
    codeLine,
    voiceLine,
    skillRow,
    sidebarRow,
    mdRoot,
    thinkBtn,
    splitWrap,
  ]);
  engine.walkSubtree(root);

  assert.equal(userMsgText.nodeValue, 'Settings', '用户消息正文绝不翻译');
  assert.equal(codeLineText.nodeValue, 'Settings', '虚拟化代码行绝不翻译');
  assert.equal(voiceText.nodeValue, 'Settings', '语音转写绝不翻译');
  assert.equal(skillTitleText.nodeValue, 'Settings', 'doc-row-title 技能/规则名绝不翻译');
  assert.equal(skillBadgeText.nodeValue, '全局', '技能行兄弟 Global 徽章应正常翻译');
  assert.equal(convTitleText.nodeValue, 'Settings', '侧栏用户对话标题绝不翻译');
  assert.equal(draftBadgeText.nodeValue, '草稿', '侧栏草稿徽章白名单应放行');
  assert.equal(mdBodyText.nodeValue, 'Settings', 'Markdown 正文绝不翻译');
  assert.equal(rawBtnText.nodeValue, '源码', 'Markdown 代码块 Raw 按钮白名单应放行');
  assert.equal(thinkText.nodeValue, '已思考 5 秒');
  assert.equal(splitWrap.childNodes.length, 3, '整句合并绝不增删 DOM 节点');
  assert.equal(split1.nodeValue, '全部模型', '整句合并必须优先于单节点碎片');
  assert.equal(split2.nodeValue, '');
  assert.equal(split3.nodeValue, '');
});

test('DOM 引擎：开发态漏翻采集器支持长设置描述并自动区分 UI 与报错', () => {
  const engine = createDomI18nEngine({ exact: { Settings: '设置' } });
  const longUiDesc =
    'Choose the models Orchestrator uses. A larger, smarter orchestrator model with a faster, cheaper executor gives high quality for fewer tokens across complex engineering workflows.';
  const longQuotaDesc =
    "When toggled on, Antigravity will use your AI credits to fulfill model requests once you're out of model quota. Antigravity will always use your model quota first before using AI credits.";
  engine.translate('Unmapped Button');
  assert.equal(engine.debugApi.exportMissing().ui.length, 0, '默认关闭时不应采集');

  engine.debugApi.enableCollector();
  engine.translate('Unmapped Button');
  engine.translate(longUiDesc);
  engine.translate(longQuotaDesc);
  engine.translate('Unexpected network timeout occurred');
  const exported = engine.debugApi.exportMissing();
  assert.deepEqual(exported.ui, [longUiDesc, 'Unmapped Button']);
  assert.deepEqual(exported.errors, ['Unexpected network timeout occurred', longQuotaDesc]);
});

test('DOM 引擎：上下文精准歧义消解（New 徽章 vs 新建按钮、顶栏 View=视图 vs 按钮 View=查看）与配额刷新正则', async () => {
  const fs = await import('node:fs');
  const ui = JSON.parse(fs.readFileSync(new URL('../dict/ui.json', import.meta.url), 'utf8'));
  const engine = createDomI18nEngine({
    contextualExact: ui.contextualExact,
    exact: ui.exact,
    regex: ui.regex,
  });

  // 1. 顶栏菜单 View=视图, Window=窗口；普通按钮 View=查看
  const menuViewText = createTextNode('View');
  const menuWindowText = createTextNode('Window');
  const titleBar = createMockElement('div', { 'data-testid': 'title-menu-bar' }, [
    createMockElement('span', {}, [menuViewText]),
    createMockElement('span', {}, [menuWindowText]),
  ]);
  const btnViewText = createTextNode('View');
  const viewBtn = createMockElement('button', {}, [btnViewText]);

  // 2. 模型下拉徽章 New=新 / Leaving Soon=即将下线 / Notice=提示；侧栏新建按钮 New=新建
  const modelBadgeNew = createTextNode('New');
  const modelBadgeLeaving = createTextNode('Leaving Soon');
  const modelBadgeNotice = createTextNode('Notice');
  const modelMenu = createMockElement('div', { 'data-testid': 'model-selector-panel' }, [
    createMockElement('span', {}, [modelBadgeNew]),
    createMockElement('span', {}, [modelBadgeLeaving]),
    createMockElement('span', {}, [modelBadgeNotice]),
  ]);
  const sidecarNewText = createTextNode('New');
  const sidecarNewBtn = createMockElement('button', { 'data-testid': 'sidecar-new-button' }, [sidecarNewText]);

  const root = createMockElement('div', {}, [titleBar, viewBtn, modelMenu, sidecarNewBtn]);
  engine.walkSubtree(root);

  assert.equal(menuViewText.nodeValue, '视图');
  assert.equal(menuWindowText.nodeValue, '窗口');
  assert.equal(btnViewText.nodeValue, '查看');
  assert.equal(modelBadgeNew.nodeValue, '新');
  assert.equal(modelBadgeLeaving.nodeValue, '即将下线');
  assert.equal(modelBadgeNotice.nodeValue, '提示');
  assert.equal(sidecarNewText.nodeValue, '新建');

  // 3. 界面布局、用量刷新、设置 Chat、升级提示与内置技能描述
  assert.equal(engine.translate('Knowledge Work'), '知识办公');
  assert.equal(engine.translate('Software Engineering'), '软件工程');
  assert.equal(engine.translate('Chat'), '对话');
  assert.equal(engine.translate('Weekly Limit Remaining'), '本周剩余额度');
  assert.equal(engine.translate('Five Hour Limit Remaining'), '5 小时剩余额度');
  assert.equal(engine.translate('Claude and GPT models'), 'Claude 与 GPT 模型');
  assert.equal(
    engine.translate('You have used some of your weekly limit, it will fully refresh in 6 days, 5 hours.'),
    '你已使用部分本周额度，将于 6 天 5 小时后完全刷新。'
  );
  assert.equal(
    engine.translate('You have used some of your 5-hour limit, it will fully refresh in 3 hours, 14 minutes.'),
    '你已使用部分 5 小时额度，将于 3 小时 14 分钟后完全刷新。'
  );
  assert.equal(
    engine.translate('You can upgrade to a Google AI Ultra plan to receive higher rate limits.'),
    '你可以升级至 Google AI Ultra 方案以获取更高的速率限额。'
  );
  assert.equal(
    engine.translate(
      'Comprehensive guide and reference for the Antigravity Customization System. Use to explain how customizations work, their loading priority, discovery mechanisms, and to guide the creation of skills, rules, plugins, hooks, and MCP servers.'
    ),
    'Antigravity 自定义系统的完整指南与参考手册。用于说明自定义项的工作原理、加载优先级与发现机制，并指导创建技能、规则、插件、Hook 与 MCP 服务器。'
  );

  // 4. v2.38.0 新增界面文案（设置搜索、环境密钥/环境变量、Banked Resets、桌面操控权限、Chrome 导入）
  assert.equal(engine.translate('Search settings'), '搜索设置');
  assert.equal(
    engine.translate('Configure global network secrets and environment variables for your remote environments.'),
    '为你的远程环境配置全局网络密钥与环境变量。'
  );
  assert.equal(engine.translate('Network secrets'), '网络密钥');
  assert.equal(engine.translate('+ Add secret'), '+ 添加密钥');
  assert.equal(
    engine.translate('Never exposed inside your environment. Injected by the proxy only on requests to allowed hosts.'),
    '绝不会暴露在你的环境中。仅在向允许的主机发送请求时由代理服务器注入。'
  );
  assert.equal(engine.translate('No global network secrets saved yet.'), '尚未保存任何全局网络密钥。');
  assert.equal(engine.translate('Environment variables'), '环境变量');
  assert.equal(engine.translate('+ Add variable'), '+ 添加变量');
  assert.equal(
    engine.translate('Available directly inside your environment. Code running in the environment can read these values.'),
    '可在环境中直接访问。环境内运行的代码可以读取这些变量值。'
  );
  assert.equal(engine.translate('No global environment variables saved yet.'), '尚未保存任何全局环境变量。');
  assert.equal(engine.translate('Use banked reset (2 left)'), '使用储备重置（剩余 2 次）');
  assert.equal(engine.translate('Computer use: app permissions'), '桌面操控：应用权限');
  assert.equal(engine.translate('Approved Sites'), '已批准的网站');
});

test('词典质量门禁 scripts/lint-dict.mjs 全部通过（0 错误）', () => {
  const res = lintDictionaries();
  assert.equal(res.ok, true, `词典质检发现错误:\n${res.errors.join('\n')}`);
});
