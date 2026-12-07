/**
 * su_Antigravity_CN — 前端 DOM 翻译引擎（克制精准 + 官方 DOM 级物理安全隔离 + 开发态漏翻采集器）
 *
 * 设计原则：
 * 1. 匹配管道：豁免规则 -> 精确匹配 -> 技术标识符守卫后的忽略大小写匹配 -> 动态正则 -> 尾标点剥离 -> 整句优先的相邻文本节点无损合并
 * 2. 绝不做逐词硬拼，绝不做无条件独立标点替换，绝不误翻纯小写/下划线/驼峰技术标识符（如 skill ID）
 * 3. 解耦「子树硬免疫」与「输入框自身安全属性可译」：原生 <input>/<textarea> 的 placeholder 正常翻译，但其 value/aria-label 与子树绝不触碰
 * 4. 真实 DOM 对齐的物理安全隔离：绝不触碰用户输入、虚拟化源码行、Markdown/AI/思考链正文、语音转写、侧栏对话标题、Skill 名称、文件名与 document.title
 * 5. 零异常外溢：全部回调包裹 try/catch，微任务批处理 + 祖先剪枝 + 高频突变熔断保护
 * 6. 内置开发态漏翻采集器（默认关闭），通过 window.__AGY_I18N__ 暴露
 *
 * License: CC BY-NC-SA 4.0
 */

function createDomI18nEngine(config = {}) {
  const MAX_CACHE_SIZE = Number(config.maxCacheSize) > 0 ? Number(config.maxCacheSize) : 5000;
  const MAX_ADJACENT_NODES = 10;
  const MAX_ADJACENT_LEN = 360;
  const MAX_TRANSLATABLE_LEN = 600;
  const BURST_WINDOW_MS = 1000;
  const BURST_LIMIT = 400; // 1 秒内触发突变批次上限，触发熔断降频
  const BURST_COOLDOWN_MS = 600;

  // 允许翻译的属性白名单（严禁包含 aria-label 和 value）
  const ALLOWED_ATTRS = ['placeholder', 'title', 'data-tooltip', 'data-placeholder'];

  // 允许翻译自身安全属性（如 placeholder/title），但绝不进入子树的输入类标签与选择器
  const SELF_ATTR_ALLOWED_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
  const SELF_ATTR_ALLOWED_SELECTORS = [
    '[contenteditable="true"]',
    '[contenteditable="plaintext-only"]',
    '[role="textbox"]',
    '[data-lexical-editor="true"]',
  ];

  // 严格免疫标签（整棵子树跳过）
  const IMMUNE_TAGS = new Set([
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'KBD',
    'SAMP',
    'VAR',
    'PRE',
    'CODE',
    'INPUT',
    'TEXTAREA',
    'SELECT',
    'OPTION',
    'SVG',
    'MATH',
    'CANVAS',
    'IFRAME',
    'WEBVIEW',
  ]);

  // 绝对硬免疫容器（整棵子树永不进入；非输入类连自身属性也不译）
  const HARD_IMMUNE_SELECTORS = [
    ...SELF_ATTR_ALLOWED_SELECTORS,
    '.monaco-editor',
    '.cm-editor',
    '.CodeMirror',
    '.xterm',
    '[data-testid="terminal-surface"]',
    '[data-testid="terminal-tab-surface"]',
    '[data-testid="setup-script-output"]',
    '[data-line-tokens]', // Antigravity 自研虚拟化代码查看器/Diff 源码行
    '.code-line', // 源码行容器（含行号与代码 token）
    '[data-testid="markdown-frontmatter"]', // Markdown Frontmatter YAML 原始块
    '[data-testid="artifact-pdf-view"]', // PDF 预览区
    '[data-testid="doc-row-title"]', // Skill / Rule / Hook / Custom Agent 技术名称
    '[data-testid="file-title-name"]', // 文件路径/文件名标题（不影响兄弟 file-title-badge）
    '[data-su-i18n-ignore="true"]',
  ];

  // 对话正文、用户消息、语音转写与侧栏自定义标题软隔离容器（内部文本默认跳过，允许白名单 UI 控件放行）
  const SOFT_ISOLATED_SELECTORS = [
    '[data-markdown-root]', // AI 回复正文、思考链正文、Markdown Artifact 正文
    '[data-testid="user-message-content"]', // 用户发送的消息正文（含排队消息）
    '[data-testid="side-question-followup-user"]', // 侧栏追问用户消息正文
    '[data-testid="transcript-line-text"]', // 语音转写逐行文本
    '[data-testid="live-user-turn"]', // 实时语音用户发言
    '[data-testid="live-agent-turn"]', // 实时语音智能体发言
    '[data-testid="voice-transcript-summary-lead"]',
    '[data-testid="voice-transcript-summary-point"]',
    '[data-sidebar-row-id]', // 侧栏用户自定义对话标题行
    // 兼容扩展契约选择器
    '[data-message-content]',
    '[data-user-message]',
    '[data-transcript-content]',
    '[data-thinking-content]',
    '[data-step-output]',
    '[data-artifact-content]',
  ];

  // 软隔离区内明确允许翻译的真实 UI 控件白名单
  const WHITELIST_CONTROL_SELECTORS = [
    '[data-testid="code-block-preview-toggle"]',
    '[data-testid="code-block-preview-button"]',
    '[data-testid="code-block-raw-button"]',
    '[data-testid="markdown-table-menu"]',
    '[data-testid="markdown-table-copy-markdown"]',
    '[data-testid="markdown-table-width-toggle"]',
    '[data-testid="cascade-system-message-toolbar"]',
    '[data-testid="user-message-actions"]',
    '[data-testid="thinking-collapsible-trigger"]',
    '[data-testid="conversation-row-draft"]',
    // 兼容扩展契约选择器
    '[data-message-actions]',
    '[data-thinking-toggle]',
    '[data-thinking-header]',
    '[data-message-timestamp]',
  ];

  // 技术标识符守卫：禁止纯小写单 token、snake_case/kebab-case、小驼峰走忽略大小写回退（防止 skill ID 如 automation/conversations 被误翻）
  const TECH_IDENTIFIER_RE =
    /^(?:[a-z][a-z0-9]*|[a-z][a-z0-9]*(?:[_-][a-z0-9]+)+|[a-z]+[A-Z][A-Za-z0-9]*)$/;

  function canUseLowerFallback(str) {
    return !TECH_IDENTIFIER_RE.test(str);
  }

  // 默认豁免正则（绝不翻译的路径、URL、版本号、纯数字、邮箱、快捷键等）
  const DEFAULT_EXEMPT_PATTERNS = [
    /^[\d\s.,:%+\-–—/\\()[\]{}<>|~`'"]+$/,
    /^https?:\/\//i,
    /^[a-zA-Z]:\\/,
    /^\/(?:[a-zA-Z0-9._-]+\/)+/,
    /^v?\d+\.\d+(?:\.\d+)?(?:-[a-zA-Z0-9.-]+)?$/,
    /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/,
    /^[a-f0-9]{7,64}$/i,
    /^(?:Ctrl|Alt|Shift|Cmd|Meta|Esc|Tab|Enter|Space)(?:\+[A-Za-z0-9]+)+$/i,
  ];

  // 疑似报错关键词（采集器单独高亮归类）
  const ERROR_HINT_RE =
    /\b(error|failed|failure|timeout|timed out|denied|invalid|unable|cannot|can't|couldn't|refused|unauthorized|forbidden|quota|rate limit|crash|crashed|exception|disconnected|unreachable|not found|expired|blocked|rejected)\b/i;

  // 尾部标点映射（仅当主体命中词典时生效）
  const TRAILING_PUNCT_MAP = {
    '.': '。',
    '?': '？',
    '!': '！',
    ':': '：',
    '...': '…',
    '…': '…',
  };

  // 构建索引
  const exactMap = new Map();
  const lowerMap = new Map();
  const regexRules = [];
  const contextualRules = [];
  const exemptRegexes = [...DEFAULT_EXEMPT_PATTERNS];
  const preserveWhitelist = new Set();

  if (Array.isArray(config.preserveWhitelist)) {
    for (const w of config.preserveWhitelist) {
      if (typeof w === 'string' && w.trim()) {
        const clean = w.trim();
        preserveWhitelist.add(clean);
        // 纯大写缩写（如 PR/OK/ID）仅区分大小写豁免，避免误伤普通英文单词
        if (clean !== clean.toUpperCase()) {
          preserveWhitelist.add(clean.toLowerCase());
        }
      }
    }
  }

  if (Array.isArray(config.exemptPatterns)) {
    for (const p of config.exemptPatterns) {
      try {
        exemptRegexes.push(p instanceof RegExp ? p : new RegExp(p));
      } catch {
        // 忽略非法正则
      }
    }
  }

  function registerExactDict(obj) {
    if (!obj || typeof obj !== 'object') return;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof k !== 'string' || typeof v !== 'string') continue;
      const trimmed = k.trim();
      if (!trimmed || !v) continue;
      exactMap.set(trimmed, v);
      const lower = trimmed.toLowerCase();
      if (!lowerMap.has(lower)) {
        lowerMap.set(lower, v);
      }
    }
  }

  function registerRegexList(list) {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || typeof item.pattern !== 'string' || typeof item.replace !== 'string') continue;
      try {
        const re = new RegExp(item.pattern, item.flags || '');
        regexRules.push({ re, replace: item.replace, isError: Boolean(item.isError) });
      } catch {
        // 忽略非法正则
      }
    }
  }

  registerExactDict(config.exact);
  registerExactDict(config.errorExact);
  registerRegexList(config.regex);
  registerRegexList(config.errorRegex);

  if (Array.isArray(config.contextualExact)) {
    for (const rule of config.contextualExact) {
      if (!rule || typeof rule.selector !== 'string' || !rule.exact || typeof rule.exact !== 'object') continue;
      const map = new Map();
      for (const [k, v] of Object.entries(rule.exact)) {
        if (typeof k === 'string' && typeof v === 'string' && k.trim() && v) {
          map.set(k.trim(), v);
        }
      }
      if (map.size > 0) {
        contextualRules.push({ selector: rule.selector, map });
      }
    }
  }

  // 有限容量缓存
  const cache = new Map();
  function cacheSet(key, val) {
    if (cache.size >= MAX_CACHE_SIZE) {
      const evictCount = Math.max(1, Math.floor(MAX_CACHE_SIZE * 0.2));
      let n = 0;
      for (const k of cache.keys()) {
        cache.delete(k);
        if (++n >= evictCount) break;
      }
    }
    cache.set(key, val);
  }

  // 开发态漏翻采集器（默认关闭）
  let collectorEnabled = false;
  const missingUi = new Set();
  const missingErrors = new Set();
  const MAX_COLLECTED = 2000;

  const stats = {
    translatedNodes: 0,
    translatedAttrs: 0,
    cacheHits: 0,
    cacheMisses: 0,
    circuitTrips: 0,
  };

  function hasLatinLetters(str) {
    return /[A-Za-z]/.test(str);
  }

  function isAlreadyMostlyChinese(str) {
    // 至少含 1 个汉字，且不含连续 2 个及以上英文字母（避免拦截 "Hi 小明" / "Welcome back, 小明..." 等混合动态句）
    return /[\u4e00-\u9fff]/.test(str) && !/[A-Za-z]{2,}/.test(str);
  }

  function isExempt(trimmed) {
    if (!trimmed || trimmed.length > MAX_TRANSLATABLE_LEN) return true;
    if (!hasLatinLetters(trimmed)) return true;
    if (isAlreadyMostlyChinese(trimmed)) return true;
    if (preserveWhitelist.has(trimmed) || preserveWhitelist.has(trimmed.toLowerCase())) return true;
    for (const re of exemptRegexes) {
      if (re.test(trimmed)) return true;
    }
    return false;
  }

  function recordMissing(trimmed) {
    if (!collectorEnabled) return;
    if (trimmed.length < 2 || trimmed.length > MAX_TRANSLATABLE_LEN) return;
    if (/\t/.test(trimmed) || trimmed.split(/\r?\n/).length > 4) return;
    if (missingUi.size + missingErrors.size >= MAX_COLLECTED) return;
    if (ERROR_HINT_RE.test(trimmed)) {
      missingErrors.add(trimmed);
    } else {
      missingUi.add(trimmed);
    }
  }

  /**
   * 翻译核心管道（严格顺序短路，不做逐词硬拼）
   */
  function translateCore(rawText) {
    if (typeof rawText !== 'string') return rawText;
    const trimmed = rawText.trim();
    if (!trimmed) return rawText;

    if (cache.has(trimmed)) {
      stats.cacheHits += 1;
      const hit = cache.get(trimmed);
      if (hit === null) {
        if (collectorEnabled && !isExempt(trimmed)) {
          recordMissing(trimmed);
        }
        return rawText;
      }
      return restoreWhitespace(rawText, hit);
    }
    stats.cacheMisses += 1;

    if (isExempt(trimmed)) {
      cacheSet(trimmed, null);
      return rawText;
    }

    // 1. 精确匹配（区分大小写）
    let matched = exactMap.get(trimmed);

    // 2. 空白折叠精确匹配 & 带技术标识符守卫的忽略大小写匹配
    if (matched === undefined) {
      const collapsed = trimmed.replace(/\s+/g, ' ');
      matched = exactMap.get(collapsed);
      if (matched === undefined && canUseLowerFallback(collapsed)) {
        matched = lowerMap.get(collapsed.toLowerCase());
      }
    }

    // 3. 动态正则匹配（锚定规则）
    if (matched === undefined) {
      const collapsed = trimmed.replace(/\s+/g, ' ');
      for (const rule of regexRules) {
        if (rule.re.test(collapsed)) {
          const out = collapsed.replace(rule.re, rule.replace);
          if (out !== collapsed) {
            matched = out;
            break;
          }
        }
      }
    }

    // 4. 尾部标点剥离匹配（仅主体命中时替换尾标点，同样受技术标识符守卫约束）
    if (matched === undefined) {
      const punctMatch = /^(.*?)(\.\.\.|…|[.?!:])$/.exec(trimmed);
      if (punctMatch && punctMatch[1].trim().length >= 2) {
        const stem = punctMatch[1].trim();
        const punct = punctMatch[2];
        const collapsedStem = stem.replace(/\s+/g, ' ');
        let stemHit = exactMap.get(stem) ?? exactMap.get(collapsedStem);
        if (stemHit === undefined && canUseLowerFallback(collapsedStem)) {
          stemHit = lowerMap.get(collapsedStem.toLowerCase());
        }
        if (stemHit !== undefined) {
          const cnPunct = TRAILING_PUNCT_MAP[punct] || punct;
          matched = stemHit.endsWith(cnPunct) ? stemHit : `${stemHit}${cnPunct}`;
        }
      }
    }

    if (matched === undefined) {
      cacheSet(trimmed, null);
      recordMissing(trimmed);
      return rawText;
    }

    cacheSet(trimmed, matched);
    return restoreWhitespace(rawText, matched);
  }

  function restoreWhitespace(original, translated) {
    const leadMatch = /^(\s*)/.exec(original);
    const trailMatch = /(\s*)$/.exec(original);
    const lead = leadMatch ? leadMatch[1] : '';
    const trail = trailMatch ? trailMatch[1] : '';
    return `${lead}${translated}${trail}`;
  }

  function matchesAnySelector(el, selectors) {
    if (!el || typeof el.matches !== 'function') return false;
    for (const sel of selectors) {
      try {
        if (el.matches(sel)) return true;
      } catch {
        // ignore invalid selector
      }
    }
    return false;
  }

  function canTranslateSelfAttrs(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName ? el.tagName.toUpperCase() : '';
    if (SELF_ATTR_ALLOWED_TAGS.has(tag)) return true;
    return matchesAnySelector(el, SELF_ATTR_ALLOWED_SELECTORS);
  }

  function isHardImmuneElement(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName ? el.tagName.toUpperCase() : '';
    if (IMMUNE_TAGS.has(tag)) return true;
    return matchesAnySelector(el, HARD_IMMUNE_SELECTORS);
  }

  function isAncestorProtected(el) {
    if (!el || el.nodeType !== 1) return false;
    const parent = el.parentElement || (el.parentNode && el.parentNode.host) || null;
    return parent ? isElementProtected(parent) : false;
  }

  /**
   * 物理安全隔离判断：检查元素或其祖先是否属于免疫区
   * 若落在软隔离区内，但元素自身（或更近祖先）属于明确界面控件白名单，则放行
   */
  function isElementProtected(el) {
    let cur = el;
    let sawWhitelistControl = false;

    while (cur && cur.nodeType === 1) {
      if (isHardImmuneElement(cur)) {
        return true;
      }
      if (!sawWhitelistControl && matchesAnySelector(cur, WHITELIST_CONTROL_SELECTORS)) {
        sawWhitelistControl = true;
      }
      if (matchesAnySelector(cur, SOFT_ISOLATED_SELECTORS)) {
        return !sawWhitelistControl;
      }
      cur = cur.parentElement || (cur.parentNode && cur.parentNode.host) || null;
    }
    return false;
  }

  function translateElementAttributes(el) {
    if (!el || el.nodeType !== 1) return;
    // 解耦：输入类元素只要其祖先不受硬/软保护，允许翻译自身的 placeholder/title/data-tooltip（绝不触碰 value/aria-label 与子树）
    const allowed = canTranslateSelfAttrs(el) ? !isAncestorProtected(el) : !isElementProtected(el);
    if (!allowed) return;

    for (const attr of ALLOWED_ATTRS) {
      if (!el.hasAttribute || !el.hasAttribute(attr)) continue;
      const val = el.getAttribute(attr);
      if (!val || typeof val !== 'string') continue;
      const next = translateCore(val);
      if (next !== val) {
        try {
          el.setAttribute(attr, next);
          stats.translatedAttrs += 1;
        } catch {
          // ignore
        }
      }
    }
  }

  /**
   * 相邻纯文本兄弟节点合并尝试（处理 React JSX 拆句，不增删 DOM 节点）
   */
  function tryMergeAdjacentTextNodes(startNode) {
    const parent = startNode.parentElement;
    if (!parent || isElementProtected(parent)) return false;

    const firstVal = startNode.nodeValue || '';
    if (!firstVal.trim()) return false;

    const run = [startNode];
    let totalLen = firstVal.length;
    let cur = startNode.nextSibling;

    while (cur && cur.nodeType === 3 && run.length < MAX_ADJACENT_NODES) {
      const val = cur.nodeValue || '';
      totalLen += val.length;
      if (totalLen > MAX_ADJACENT_LEN) break;
      run.push(cur);
      cur = cur.nextSibling;
    }

    if (run.length < 2) return false;

    const combined = run.map((n) => n.nodeValue || '').join('');
    const translated = translateCore(combined);
    if (translated === combined) return false;

    try {
      run[0].nodeValue = translated;
      for (let i = 1; i < run.length; i += 1) {
        run[i].nodeValue = '';
      }
      stats.translatedNodes += 1;
      return true;
    } catch {
      return false;
    }
  }

  function hasMatchingAncestor(el, selector) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (matchesAnySelector(cur, [selector])) return true;
      cur = cur.parentElement || (cur.parentNode && cur.parentNode.host) || null;
    }
    return false;
  }

  function translateContextual(rawText, parentEl) {
    if (contextualRules.length === 0 || !parentEl || typeof rawText !== 'string') return null;
    const trimmed = rawText.trim();
    if (!trimmed) return null;
    const collapsed = trimmed.replace(/\s+/g, ' ');
    for (const rule of contextualRules) {
      const hit = rule.map.get(trimmed) ?? rule.map.get(collapsed);
      if (hit !== undefined && hasMatchingAncestor(parentEl, rule.selector)) {
        return restoreWhitespace(rawText, hit);
      }
    }
    return null;
  }

  function translateTextNode(textNode) {
    if (!textNode || textNode.nodeType !== 3) return;
    const parent = textNode.parentElement;
    if (!parent || isElementProtected(parent)) return;

    const orig = textNode.nodeValue;
    if (!orig || !orig.trim()) return;

    // 整句优先于碎片：若存在相邻纯文本兄弟节点，先尝试无损合并整句匹配
    if (textNode.nextSibling && textNode.nextSibling.nodeType === 3) {
      if (tryMergeAdjacentTextNodes(textNode)) {
        return;
      }
    }

    // 上下文精确覆盖（如顶栏 View=视图 vs 按钮 View=查看，侧边栏新建按钮 New=新建 vs 模型徽章 New=新）
    const contextual = translateContextual(orig, parent);
    if (contextual !== null && contextual !== orig) {
      try {
        textNode.nodeValue = contextual;
        stats.translatedNodes += 1;
      } catch {
        // ignore
      }
      return;
    }

    const next = translateCore(orig);
    if (next !== orig) {
      try {
        textNode.nodeValue = next;
        stats.translatedNodes += 1;
      } catch {
        // ignore
      }
    }
  }

  const observedRoots = new WeakSet();

  function walkSubtree(root) {
    if (!root) return;
    if (root.nodeType === 3) {
      translateTextNode(root);
      return;
    }
    if (root.nodeType === 1) {
      if (isHardImmuneElement(root)) {
        if (canTranslateSelfAttrs(root)) {
          translateElementAttributes(root);
        }
        return;
      }
      if (!isElementProtected(root)) {
        translateElementAttributes(root);
      }
      if (root.shadowRoot) {
        observeRoot(root.shadowRoot);
        walkSubtree(root.shadowRoot);
      }
    }

    const doc = root.ownerDocument || (root.nodeType === 9 ? root : globalThis.document);
    if (!doc || typeof doc.createTreeWalker !== 'function') {
      // 兼容简化测试 DOM
      const children = root.childNodes || [];
      for (let i = 0; i < children.length; i += 1) {
        walkSubtree(children[i]);
      }
      return;
    }

    const walker = doc.createTreeWalker(
      root,
      5 /* SHOW_ELEMENT | SHOW_TEXT */,
      {
        acceptNode(n) {
          if (n.nodeType === 1 && isHardImmuneElement(n)) {
            if (canTranslateSelfAttrs(n)) {
              translateElementAttributes(n);
            }
            return 2; /* NodeFilter.FILTER_REJECT: 跳过整棵子树，但已翻译输入元素自身安全属性 */
          }
          return 1; /* NodeFilter.FILTER_ACCEPT */
        },
      }
    );
    let node = walker.nextNode();
    while (node) {
      if (node.nodeType === 1) {
        if (!isElementProtected(node)) {
          translateElementAttributes(node);
        }
        if (node.shadowRoot) {
          observeRoot(node.shadowRoot);
          walkSubtree(node.shadowRoot);
        }
      } else if (node.nodeType === 3) {
        translateTextNode(node);
      }
      node = walker.nextNode();
    }
  }

  // 微任务批处理 + 祖先剪枝 + 高频突变熔断保护
  const pendingRoots = new Set();
  let flushScheduled = false;
  let burstWindowStart = 0;
  let burstCount = 0;
  let cooldownTimer = null;

  function pruneAndFlush() {
    flushScheduled = false;
    const now = Date.now();
    if (now - burstWindowStart > BURST_WINDOW_MS) {
      burstWindowStart = now;
      burstCount = 0;
    }
    burstCount += 1;

    if (burstCount > BURST_LIMIT) {
      stats.circuitTrips += 1;
      if (!cooldownTimer) {
        cooldownTimer = setTimeout(() => {
          cooldownTimer = null;
          burstCount = 0;
          burstWindowStart = Date.now();
          if (pendingRoots.size > 0) pruneAndFlush();
        }, BURST_COOLDOWN_MS);
      }
      return;
    }

    const batch = Array.from(pendingRoots);
    pendingRoots.clear();

    // 祖先节点剪枝：若某节点的祖先已在待处理集合中，跳过该子节点
    const batchSet = new Set(batch);
    const pruned = batch.filter((node) => {
      let p = node.parentNode;
      while (p) {
        if (batchSet.has(p)) return false;
        p = p.parentNode;
      }
      return true;
    });

    for (const node of pruned) {
      try {
        walkSubtree(node);
      } catch {
        // 绝不外溢异常到宿主页面
      }
    }
  }

  function enqueueNode(node) {
    if (!node) return;
    pendingRoots.add(node);
    if (!flushScheduled && !cooldownTimer) {
      flushScheduled = true;
      queueMicrotask(pruneAndFlush);
    }
  }

  function observeRoot(root) {
    if (!root || observedRoots.has(root) || typeof MutationObserver !== 'function') return;
    observedRoots.add(root);
    try {
      const obs = new MutationObserver((mutations) => {
        try {
          for (const m of mutations) {
            if (m.type === 'characterData') {
              enqueueNode(m.target);
            } else if (m.type === 'attributes') {
              if (ALLOWED_ATTRS.includes(m.attributeName)) {
                translateElementAttributes(m.target);
              }
            } else if (m.type === 'childList') {
              for (const added of m.addedNodes) {
                enqueueNode(added);
              }
            }
          }
        } catch {
          // ignore
        }
      });
      obs.observe(root, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ALLOWED_ATTRS,
      });
    } catch {
      // ignore
    }
  }

  function hookAttachShadow() {
    try {
      const proto = globalThis.Element && globalThis.Element.prototype;
      if (!proto || typeof proto.attachShadow !== 'function' || proto.attachShadow.__suAgyCnHooked) {
        return;
      }
      const orig = proto.attachShadow;
      proto.attachShadow = function patchedAttachShadow(init) {
        const sr = orig.call(this, init);
        try {
          observeRoot(sr);
          enqueueNode(sr);
        } catch {
          // ignore
        }
        return sr;
      };
      proto.attachShadow.__suAgyCnHooked = true;
    } catch {
      // ignore
    }
  }

  function start(doc = globalThis.document) {
    hookAttachShadow();
    const getDoc = () => doc || globalThis.document;
    const run = () => {
      try {
        const curDoc = getDoc();
        if (!curDoc) return;
        const root = curDoc.documentElement || curDoc.body;
        if (root) {
          observeRoot(root);
          walkSubtree(curDoc.body || root);
        }
      } catch {
        // ignore
      }
    };

    run();
    try {
      const curDoc = getDoc();
      curDoc?.addEventListener?.('DOMContentLoaded', () => {
        run();
        setTimeout(run, 500);
        setTimeout(run, 2000);
      }, { once: true });
      globalThis.addEventListener?.('load', run, { once: true });
    } catch {
      // ignore
    }
  }

  const debugApi = {
    version: config.version || '1.1.0',
    translate: (text) => translateCore(text),
    enableCollector: () => {
      collectorEnabled = true;
      return '[su_Antigravity_CN] 已开启漏翻采集器（浏览界面后调用 __AGY_I18N__.exportMissing() 导出）';
    },
    disableCollector: () => {
      collectorEnabled = false;
      return '[su_Antigravity_CN] 已关闭漏翻采集器';
    },
    clearMissing: () => {
      missingUi.clear();
      missingErrors.clear();
    },
    exportMissing: () => {
      const payload = {
        ui: Array.from(missingUi).sort(),
        errors: Array.from(missingErrors).sort(),
      };
      const json = JSON.stringify(payload, null, 2);
      try {
        if (globalThis.navigator?.clipboard?.writeText) {
          void globalThis.navigator.clipboard.writeText(json).catch(() => undefined);
        }
      } catch {
        // ignore
      }
      return payload;
    },
    getStats: () => ({
      ...stats,
      cacheSize: cache.size,
      exactCount: exactMap.size,
      regexCount: regexRules.length,
      collectorEnabled,
      missingUiCount: missingUi.size,
      missingErrorsCount: missingErrors.size,
    }),
  };

  return {
    start,
    translate: translateCore,
    walkSubtree,
    isElementProtected,
    debugApi,
  };
}

// 兼容 Node ESM / CommonJS 单元测试导入与浏览器/Preload 直接内联
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { createDomI18nEngine };
}
export { createDomI18nEngine };
