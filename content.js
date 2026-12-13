chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  handleContentMessage(message)
    .then((result) => sendResponse(result))
    .catch((error) => sendResponse({ success: false, error: error.message || "页面脚本执行失败" }));
  return true;
});

let automationKeepAlivePort = null;
let automationKeepAliveTimer = null;

const NEXT_BUTTON_KEYWORDS = [
  "下一题",
  "下一步",
  "下一页",
  "继续",
  "确认提交",
  "下一道",
  "next",
  "continue",
  "submit",
  "confirm"
];

const ANSWER_CARD_KEYWORDS = [
  "答题卡",
  "题卡",
  "试题导航",
  "题目导航",
  "题号",
  "目录",
  "全部题目",
  "question",
  "questions",
  "navigation",
  "navigator",
  "palette"
];

async function handleContentMessage(message) {
  if (message?.action === "ping") {
    return { success: true };
  }
  if (message?.action === "startAutomationKeepAlive") {
    return startAutomationKeepAlive();
  }
  if (message?.action === "stopAutomationKeepAlive") {
    return stopAutomationKeepAlive();
  }
  if (message?.action === "clickAnswer") {
    return handleClickAnswer(message);
  }
  if (message?.action === "clickNext") {
    return handleClickNext(message);
  }
  if (message?.action === "focusFirstQuestion") {
    return focusFirstQuestion();
  }
  if (message?.action === "focusQuestionByNumber") {
    return focusQuestionByNumber(message.questionNumber);
  }
  if (message?.action === "focusNextUncompletedQuestion") {
    return focusNextUncompletedQuestion(message);
  }
  if (message?.action === "getCurrentQuestionRegion") {
    return getCurrentQuestionRegion(message);
  }
  if (message?.action === "getQuizProgress") {
    return getQuizProgress();
  }
  return { success: false, error: "未知操作" };
}

function startAutomationKeepAlive() {
  stopAutomationKeepAlive();
  try {
    automationKeepAlivePort = chrome.runtime.connect({ name: "autoQuizKeepAlive" });
    automationKeepAlivePort.onDisconnect.addListener(() => {
      automationKeepAlivePort = null;
    });
    const sendHeartbeat = () => {
      try {
        if (!automationKeepAlivePort) {
          automationKeepAlivePort = chrome.runtime.connect({ name: "autoQuizKeepAlive" });
        }
        automationKeepAlivePort.postMessage({ type: "heartbeat", time: Date.now() });
        chrome.runtime.sendMessage({ action: "automationHeartbeat", time: Date.now() }, () => {
          chrome.runtime.lastError;
        });
      } catch (_error) {
        automationKeepAlivePort = null;
      }
    };
    sendHeartbeat();
    automationKeepAliveTimer = setInterval(sendHeartbeat, 5000);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message || "无法启动答题心跳" };
  }
}

function stopAutomationKeepAlive() {
  if (automationKeepAliveTimer) {
    clearInterval(automationKeepAliveTimer);
    automationKeepAliveTimer = null;
  }
  if (automationKeepAlivePort) {
    try {
      automationKeepAlivePort.disconnect();
    } catch (_error) {
      // The port may already be closed if the background worker restarted.
    }
    automationKeepAlivePort = null;
  }
  return { success: true };
}

async function handleClickAnswer(message) {
  const jiakaobaodianResult = await handleJiakaobaodianClickAnswer(message);
  if (jiakaobaodianResult.handled) {
    return jiakaobaodianResult.response;
  }

  const matcher = new DOMTextMatcher({ threshold: message.threshold });
  let candidates = matcher.getCandidateElements();
  if (message.restrictToCurrentQuestion) {
    const groupedDetail = getActiveGroupedQuestionDetail(message.currentQuestionKey);
    if (groupedDetail?.error) return { success: false, error: groupedDetail.error };
    const currentBlock = groupedDetail?.content || getCurrentQuestionBlockByNumber(message.currentQuestionNumber) || getCurrentQuestionBlock();
    if (currentBlock) {
      candidates = candidates.filter((candidate) =>
        currentBlock.contains(candidate.element) || currentBlock.contains(candidate.sourceElement)
      );
      if (candidates.length === 0) {
        candidates = getCandidateElementsWithinBlock(matcher, currentBlock);
      }
    }
  }
  if (Array.isArray(message.answerText) && message.answerText.length > 1) {
    return handleGenericMultipleAnswers(message, matcher, candidates);
  }
  const match = matcher.findBestMatch(message.answerText, candidates);
  if (!match) {
    const topCandidates = candidates
      .map((candidate) => ({
        text: candidate.text,
        score: matcher.scoreCandidate(
          matcher.normalize(Array.isArray(message.answerText) ? message.answerText[0] : message.answerText),
          candidate.normalizedText
        )
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
      .map((candidate) => candidate.text);
    return { success: false, candidates: topCandidates };
  }

  await highlightElement(match.element);
  const questionContext = getQuestionContextFromElement(match.element);
  const verification = await clickAnswerWithVerification(matcher, match, message.delay);
  if (!verification.success) {
    return {
      success: false,
      error: verification.error,
      elementText: match.text,
      matchScore: Number(match.score.toFixed(3)),
      verified: false,
      attempts: verification.attempts
    };
  }

  let nextResult = null;
  if (message.autoNext) {
    await wait(Number(message.nextDelay) || 1000);
    nextResult = await handleClickNext({
      delay: message.delay,
      strict: false,
      currentQuestionElementPath: questionContext?.path || null,
      currentQuestionNumber: questionContext?.number || null
    });
  }

  return {
    success: true,
    elementText: match.text,
    matchScore: Number(match.score.toFixed(3)),
    verified: !verification.uncertain,
    bestEffort: Boolean(verification.uncertain),
    verificationMethod: verification.method,
    attempts: verification.attempts,
    questionNumber: questionContext?.number || null,
    nextResult
  };
}

async function handleGenericMultipleAnswers(message, matcher, candidates) {
  const matches = [];
  for (const answer of message.answerText) {
    const match = matcher.findBestMatch(answer, candidates.filter((candidate) =>
      !matches.some((previous) => previous.element === candidate.element)
    ));
    if (!match) {
      return { success: false, error: `未能匹配多选答案：${answer}` };
    }
    matches.push(match);
  }

  const attempts = [];
  for (const match of matches) {
    await highlightElement(match.element);
    const verification = await clickAnswerWithVerification(matcher, match, message.delay);
    attempts.push(...verification.attempts);
    if (!verification.success || verification.uncertain || !isGenericMultipleAnswerSelected(matcher, match)) {
      return { success: false, error: `无法确认多选答案已选中：${match.text}`, verified: false, attempts };
    }
  }
  // A later click may deselect an earlier choice (for example, on a single-choice question).
  if (!matches.every((match) => isGenericMultipleAnswerSelected(matcher, match))) {
    return { success: false, error: "无法同时确认所有多选答案已选中", verified: false, attempts };
  }

  const questionContext = getQuestionContextFromElement(matches[0].element);
  let nextResult = null;
  if (message.autoNext) {
    await wait(Number(message.nextDelay) || 1000);
    nextResult = await handleClickNext({
      delay: message.delay,
      strict: false,
      currentQuestionElementPath: questionContext?.path || null,
      currentQuestionNumber: questionContext?.number || null
    });
  }
  return {
    success: true,
    elementText: matches.map((match) => match.text).join("；"),
    matchScore: Number(Math.min(...matches.map((match) => match.score)).toFixed(3)),
    verified: true,
    bestEffort: false,
    verificationMethod: "all-options-selected",
    attempts,
    questionNumber: questionContext?.number || null,
    nextResult
  };
}

function isGenericMultipleAnswerSelected(matcher, match) {
  const elements = [match.element, match.sourceElement];
  for (const element of [...elements]) {
    if (!element) continue;
    elements.push(matcher.findRelatedInput(element));
    elements.push(element.closest?.("label, li, .option, [role='checkbox'], [role='radio']"));
  }
  return elements.filter(Boolean).some((element) => {
    if (element instanceof HTMLInputElement) return element.checked === true;
    const state = [element.className, element.getAttribute?.("data-state")].join(" ").toLowerCase();
    return /\b(selected|checked|active|chosen|is-active|is-checked|is-selected)\b/.test(state) ||
      ["aria-checked", "aria-selected", "aria-pressed", "data-checked", "data-selected"]
        .some((attribute) => element.getAttribute?.(attribute) === "true");
  });
}

async function handleJiakaobaodianClickAnswer(message) {
  const root = findJiakaobaodianQuestionRoot();
  if (!root) {
    return { handled: false };
  }

  const wrap = root.querySelector(".options-w");
  const options = Array.from(root.querySelectorAll(".options-w p[data-a-label]")).filter(isVisibleAndEnabled);
  if (!wrap || options.length === 0) {
    return { handled: false };
  }

  const targets = findJiakaobaodianAnswerTargets(options, message.answerText);
  if (targets.length === 0) {
    return {
      handled: true,
      response: {
        success: false,
        error: "未在驾考宝典选项中匹配到答案",
        candidates: options.map((option) => getElementText(option)).slice(0, 8)
      }
    };
  }

  const nativeAutoNextDisabled = disableJiakaobaodianNativeAutoNext();
  const attempts = [];
  for (const target of targets) {
    if (hasJiakaobaodianOptionState(target)) {
      attempts.push(`already-selected-${target.getAttribute("data-a-label")}`);
      continue;
    }
    await clickJiakaobaodianOption(target, Math.max(120, Number(message.delay) || 120));
    attempts.push(`jiakaobaodian-p-${target.getAttribute("data-a-label")}`);
    await wait(220);
    if (!hasJiakaobaodianOptionState(target)) {
      await clickJiakaobaodianOption(target, 80);
      attempts.push(`jiakaobaodian-p-${target.getAttribute("data-a-label")}:repair`);
      await wait(260);
    }
  }

  if (wrap.getAttribute("data-ismul") === "true") {
    const okButton = root.querySelector(".btn-answer-ok, [ref='btnAnswerOk']");
    if (okButton && isVisibleAndEnabled(okButton)) {
      await clickElementLikeUser(okButton, Math.max(120, Number(message.delay) || 120));
      attempts.push("jiakaobaodian-confirm");
      await wait(260);
    }
  }

  const verified = targets.every(hasJiakaobaodianOptionState) || wrap.classList.contains("complete");
  const questionContext = getJiakaobaodianQuestionContext(root);
  let nextResult = null;
  if (message.autoNext) {
    await wait(Number(message.nextDelay) || 1000);
    nextResult = await handleClickNext({
      delay: message.delay,
      strict: false,
      currentQuestionElementPath: questionContext?.path || null,
      currentQuestionNumber: questionContext?.number || null
    });
  }

  return {
    handled: true,
    response: {
      success: true,
      elementText: targets.map((target) => getElementText(target)).join("；"),
      matchScore: 1,
      verified,
      bestEffort: !verified,
      verificationMethod: verified ? "jiakaobaodian-option-state" : "jiakaobaodian-repair-click",
      attempts,
      nativeAutoNextDisabled,
      questionNumber: questionContext?.number || null,
      totalQuestions: questionContext?.total || null,
      nextResult
    }
  };
}

function disableJiakaobaodianNativeAutoNext() {
  const checkbox = document.querySelector(".com-mnks-datika .checkbox-next");
  if (!(checkbox instanceof HTMLInputElement) || !checkbox.checked) {
    return false;
  }
  checkbox.checked = false;
  checkbox.dispatchEvent(new Event("input", { bubbles: true }));
  checkbox.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}

function findJiakaobaodianQuestionRoot() {
  const roots = Array.from(document.querySelectorAll(".com-mnks-question-detail .detail-content, .com-mnks-question-detail"));
  return roots.find((root) =>
    isVisibleAndEnabled(root) &&
    root.querySelector(".options-w p[data-a-label]")
  ) || null;
}

function findJiakaobaodianAnswerTargets(options, answerText) {
  const labels = extractAnswerLabels(answerText);
  const byLabel = labels
    .map((label) => options.find((option) => option.getAttribute("data-a-label")?.toUpperCase() === label))
    .filter(Boolean);
  if (byLabel.length > 0) {
    return Array.from(new Set(byLabel));
  }

  const answers = (Array.isArray(answerText) ? answerText : [answerText])
    .map(normalizeLooseText)
    .filter(Boolean);
  const scored = [];
  for (const option of options) {
    const optionText = normalizeLooseText(getElementText(option));
    const optionBody = normalizeLooseText(getElementText(option).replace(/^[A-L]\s*[.、．,，:：-]?\s*/i, ""));
    const score = Math.max(...answers.map((answer) => {
      if (answer === optionText || answer === optionBody) {
        return 1;
      }
      if (optionText.includes(answer) || optionBody.includes(answer) || answer.includes(optionBody)) {
        return 0.86;
      }
      return 0;
    }), 0);
    if (score >= 0.8) {
      scored.push({ option, score });
    }
  }
  return scored.sort((a, b) => b.score - a.score).map((item) => item.option);
}

function extractAnswerLabels(answerText) {
  const values = Array.isArray(answerText) ? answerText : [answerText];
  const labels = [];
  const addLabel = (label) => {
    const value = String(label || "").toUpperCase();
    if (/^[A-L]$/.test(value) && !labels.includes(value)) {
      labels.push(value);
    }
  };

  for (const rawValue of values) {
    const value = String(rawValue || "").trim();
    const compact = value.replace(/\s+/g, "");
    const leading = compact.match(/^(?:答案|选项|正确答案|应选|选择|为|是)?[:：]?[（(【[]?([A-L]{1,8})[）)】\]]?(?:$|[.、．,，;；:：\s])/i);
    if (leading) {
      for (const label of leading[1]) {
        addLabel(label);
      }
    }

    const separated = value.matchAll(/(?:^|[^\p{L}\p{N}])([A-L])(?:[^\p{L}\p{N}]|$)/giu);
    for (const match of separated) {
      addLabel(match[1]);
    }
  }
  return labels;
}

async function clickJiakaobaodianOption(option, delayMs) {
  option.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
  await highlightElement(option);
  await wait(Math.max(40, Number(delayMs) || 40));
  const rect = option.getBoundingClientRect();
  const y = Math.round(rect.top + rect.height / 2);
  const points = [
    [rect.left + Math.min(22, Math.max(8, rect.width * 0.12)), y],
    [rect.left + rect.width / 2, y],
    [rect.right - Math.min(22, Math.max(8, rect.width * 0.12)), y]
  ];
  for (const [x, pointY] of points) {
    dispatchJiakaobaodianMouseClick(option, x, pointY);
    await wait(60);
    if (hasJiakaobaodianOptionState(option)) {
      return true;
    }
    if (typeof option.click === "function") {
      option.click();
      await wait(80);
      if (hasJiakaobaodianOptionState(option)) {
        return true;
      }
    }
  }
  return hasJiakaobaodianOptionState(option);
}

function dispatchJiakaobaodianMouseClick(option, x, y) {
  const eventOptions = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    button: 0,
    buttons: 1,
    clientX: Math.round(x),
    clientY: Math.round(y)
  };
  for (const eventName of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
    const event = eventName.startsWith("pointer") && typeof PointerEvent !== "undefined"
      ? new PointerEvent(eventName, { ...eventOptions, pointerId: 1, pointerType: "mouse", isPrimary: true })
      : new MouseEvent(eventName, eventOptions);
    option.dispatchEvent(event);
  }
}

function hasJiakaobaodianOptionState(option) {
  const stateText = String(option?.className || "").toLowerCase();
  return /\b(success|error|complete|bug)\b/.test(stateText);
}

function getJiakaobaodianQuestionContext(root) {
  const text = getElementText(root);
  const match = text.match(/(\d{1,3})\s*\/\s*(\d{1,3})/);
  return {
    number: match ? Number(match[1]) : null,
    total: match ? Number(match[2]) : null,
    path: elementPath(root)
  };
}

async function clickAnswerWithVerification(matcher, match, delayMs) {
  const attempts = [];
  const initialState = getAnswerSelectionState(match);
  if (initialState.selected) {
    return { success: true, method: initialState.method || "already-selected", attempts };
  }

  const strategies = [
    {
      name: "matcher-click",
      run: async () => matcher.clickAnswer(match.element, delayMs)
    },
    ...getAnswerClickTargets(match).map((target, index) => ({
      name: `target-click-${index + 1}`,
      run: async () => clickElementLikeUser(target, Math.max(120, Number(delayMs) || 120))
    })),
    {
      name: "center-point-click",
      run: async () => clickAnswerAtCenterPoint(match, Math.max(120, Number(delayMs) || 120))
    },
    {
      name: "keyboard-confirm",
      run: async () => keyboardConfirmAnswer(match)
    },
    {
      name: "native-input-setter",
      run: async () => forceNativeAnswerSelection(match)
    },
    {
      name: "label-input-chain",
      run: async () => clickLabelInputChain(match)
    }
  ];

  let lastState = initialState;
  for (const strategy of strategies) {
    const changed = await observeAnswerChange(match, () => strategy.run());
    attempts.push(`${strategy.name}${changed ? ":changed" : ""}`);
    await wait(240);
    lastState = getAnswerSelectionState(match);
    if (lastState.selected) {
      return { success: true, method: lastState.method || strategy.name, attempts };
    }
    if (changed && hasAnySelectionInCurrentQuestion(match)) {
      return { success: true, method: `${strategy.name}:question-selection-changed`, attempts };
    }
  }

  return {
    success: true,
    method: lastState.method || "best-effort-click",
    attempts,
    uncertain: true
  };
}

function getAnswerSelectionState(match) {
  const elements = collectAnswerRelatedElements(match);
  for (const element of elements) {
    if (element instanceof HTMLInputElement && ["radio", "checkbox"].includes(element.type) && element.checked) {
      return { selected: true, method: "input-checked" };
    }
    if (hasSelectedState(element)) {
      return { selected: true, method: "selected-state" };
    }
  }
  return { selected: false, method: "" };
}

function collectAnswerRelatedElements(match) {
  const elements = [];
  const add = (element) => {
    if (element && !elements.includes(element)) {
      elements.push(element);
    }
  };

  add(match.element);
  add(match.sourceElement);
  for (const element of [match.element, match.sourceElement]) {
    if (!element) {
      continue;
    }
    add(element.closest?.(".options-w p[data-a-label], p[ref='answerclick'], [data-a-label]"));
    add(element.closest?.("label"));
    add(element.closest?.("li, .option, [class*='choice' i], [class*='answer' i], [class*='option' i], [role='radio'], [role='checkbox'], [role='option'], button"));
    const nestedInput = element.querySelector?.("input[type='radio'], input[type='checkbox']");
    add(nestedInput);
    if (element instanceof HTMLInputElement) {
      add(findLabelForInput(element));
    }
  }

  const input = elements.find((element) => element instanceof HTMLInputElement);
  if (input) {
    add(findLabelForInput(input));
  }
  return elements.filter(Boolean);
}

function hasSelectedState(element) {
  if (!element) {
    return false;
  }
  const stateText = [
    element.className,
    element.getAttribute?.("aria-checked"),
    element.getAttribute?.("aria-selected"),
    element.getAttribute?.("aria-pressed"),
    element.getAttribute?.("data-checked"),
    element.getAttribute?.("data-selected"),
    element.getAttribute?.("data-active"),
    element.getAttribute?.("data-state"),
    element.getAttribute?.("checked"),
    element.parentElement?.className || ""
  ].join(" ").toLowerCase();
  return /\b(selected|select|checked|active|current|chosen|on|is-active|is-checked|is-selected|success|error|complete|bug)\b/.test(stateText) ||
    /\btrue\b/.test(stateText) ||
    /\bchecked\b/.test(stateText);
}

function getVisibleAnswerClickTarget(match) {
  const elements = collectAnswerRelatedElements(match);
  return elements.find((element) =>
    !(element instanceof HTMLInputElement && element.type === "hidden") &&
    isVisibleAndEnabled(element)
  ) || null;
}

function getAnswerClickTargets(match) {
  const block = getQuestionContextElement(match);
  const targets = [];
  const add = (element) => {
    if (!element || targets.includes(element)) {
      return;
    }
    if (element instanceof HTMLInputElement && element.type === "hidden") {
      return;
    }
    if (isVisibleAndEnabled(element) || element instanceof HTMLInputElement) {
      targets.push(element);
    }
  };

  for (const element of collectAnswerRelatedElements(match)) {
    add(element);
  }
  for (const element of [match.element, match.sourceElement]) {
    if (!element) {
      continue;
    }
    add(element.closest?.("[role='radio'], [role='checkbox'], [role='option']"));
    add(element.closest?.(".options-w p[data-a-label], p[ref='answerclick'], [data-a-label]"));
    add(element.closest?.("label"));
    add(element.closest?.("li"));
    add(element.closest?.(".option, [class*='option' i], [class*='choice' i], [class*='answer' i]"));
    add(element.parentElement);
  }
  if (block) {
    const normalizedMatch = normalizeLooseText(match.text);
    const answerOption = Array.from(block.querySelectorAll(".options-w p[data-a-label], p[ref='answerclick'], [data-a-label], label, li, button, [role='radio'], [role='checkbox'], [role='option'], .option, [class*='option' i], [class*='choice' i], [class*='answer' i]"))
      .find((element) => normalizeLooseText(getElementText(element)).includes(normalizedMatch));
    add(answerOption);
  }
  return targets;
}

async function clickAnswerAtCenterPoint(match, delayMs) {
  const target = getVisibleAnswerClickTarget(match) || match.element;
  if (!target) {
    return false;
  }
  target.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
  await wait(Math.max(80, Number(delayMs) || 80));
  const rect = target.getBoundingClientRect();
  const points = [
    [rect.left + rect.width / 2, rect.top + rect.height / 2],
    [rect.left + Math.min(18, rect.width / 3), rect.top + rect.height / 2],
    [rect.right - Math.min(18, rect.width / 3), rect.top + rect.height / 2]
  ];
  for (const [x, y] of points) {
    const element = document.elementFromPoint(Math.round(x), Math.round(y));
    if (element) {
      await dispatchPointerClick(element, x, y);
    }
  }
  return true;
}

async function keyboardConfirmAnswer(match) {
  const target = getVisibleAnswerClickTarget(match) || match.element;
  if (!target) {
    return false;
  }
  if (typeof target.focus === "function") {
    target.focus({ preventScroll: true });
  }
  for (const key of [" ", "Enter"]) {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    target.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true }));
    await wait(80);
  }
  return true;
}

async function clickLabelInputChain(match) {
  const elements = collectAnswerRelatedElements(match);
  const input = elements.find((element) => element instanceof HTMLInputElement && ["radio", "checkbox"].includes(element.type));
  const label = input ? findLabelForInput(input) : elements.find((element) => element instanceof HTMLLabelElement);
  if (label) {
    await clickElementLikeUser(label, 80);
  }
  if (input) {
    input.checked = true;
    input.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }
  return Boolean(label || input);
}

async function observeAnswerChange(match, action) {
  const before = getSelectionSnapshot(match);
  try {
    await action();
  } catch (_error) {
    // Keep trying the next click strategy.
  }
  await wait(160);
  return before !== getSelectionSnapshot(match);
}

function getSelectionSnapshot(match) {
  const block = getQuestionContextElement(match) || document.body;
  return Array.from(block.querySelectorAll("input[type='radio'], input[type='checkbox'], [aria-checked], [aria-selected], [aria-pressed], .selected, .active, .checked, .success, .error, .complete, .bug, [class*='selected' i], [class*='active' i], [class*='checked' i]"))
    .map((element) => [
      element.tagName,
      element instanceof HTMLInputElement ? element.checked : "",
      element.className,
      element.getAttribute("aria-checked"),
      element.getAttribute("aria-selected"),
      element.getAttribute("aria-pressed"),
      getElementText(element).slice(0, 40)
    ].join(":"))
    .join("|");
}

function hasAnySelectionInCurrentQuestion(match) {
  const block = getQuestionContextElement(match) || document.body;
  return Array.from(block.querySelectorAll("input[type='radio'], input[type='checkbox'], [aria-checked='true'], [aria-selected='true'], [aria-pressed='true'], .selected, .active, .checked, .success, .error, .complete, .bug, [class*='selected' i], [class*='active' i], [class*='checked' i]"))
    .some((element) => {
      if (element instanceof HTMLInputElement && ["radio", "checkbox"].includes(element.type)) {
        return element.checked;
      }
      return hasSelectedState(element);
    });
}

function getQuestionContextElement(match) {
  const elements = collectAnswerRelatedElements(match);
  for (const element of elements) {
    const block = element.closest?.("[class*='question' i], [class*='topic' i], [class*='subject' i], [class*='card' i], [class*='item' i], section, article, li, div");
    if (block && looksLikeQuestionBlock(block, getElementText(block))) {
      return block;
    }
  }
  return getCurrentQuestionBlockByNumber(window.__quizAiLastQuestionNumber) || getCurrentQuestionBlock();
}

function normalizeLooseText(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

async function dispatchPointerClick(element, x, y) {
  const eventOptions = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    button: 0,
    buttons: 1,
    clientX: Math.round(x),
    clientY: Math.round(y)
  };
  for (const eventName of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
    const event = eventName.startsWith("pointer") && typeof PointerEvent !== "undefined"
      ? new PointerEvent(eventName, { ...eventOptions, pointerId: 1, pointerType: "mouse", isPrimary: true })
      : new MouseEvent(eventName, eventOptions);
    element.dispatchEvent(event);
  }
  if (typeof element.click === "function") {
    element.click();
  }
}

function forceNativeAnswerSelection(match) {
  const input = collectAnswerRelatedElements(match)
    .find((element) => element instanceof HTMLInputElement && ["radio", "checkbox"].includes(element.type));
  if (!input) {
    return false;
  }
  setNativeChecked(input, true);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}

function setNativeChecked(input, checked) {
  const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "checked");
  if (descriptor?.set) {
    descriptor.set.call(input, checked);
  } else {
    input.checked = checked;
  }
}

function findLabelForInput(input) {
  if (!(input instanceof HTMLInputElement)) {
    return null;
  }
  if (input.id) {
    const escaped = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(input.id) : input.id.replace(/"/g, '\\"');
    const label = document.querySelector(`label[for="${escaped}"]`);
    if (label) {
      return label;
    }
  }
  return input.closest("label");
}

async function focusFirstQuestion() {
  const questions = collectQuestionBlocks();
  if (questions.length >= 1) {
    const first = questions[0];
    rememberQuestionBlock(first);
    await scrollToQuestionElement(first.element);
    return {
      success: true,
      method: "questionList",
      currentQuestion: first.number,
      totalQuestions: questions.length
    };
  }

  window.scrollTo({ top: 0, behavior: "smooth" });
  await wait(400);
  return { success: true, method: "pageTop", currentQuestion: null, totalQuestions: null };
}

async function focusQuestionByNumber(questionNumber) {
  const number = Number(questionNumber);
  if (!number) {
    return { success: false, error: "题号无效" };
  }

  const questions = collectQuestionBlocks();
  const target = questions.find((question) => question.number === number);
  if (target) {
    rememberQuestionBlock(target);
    await scrollToQuestionElement(target.element);
    return {
      success: true,
      method: "questionList",
      currentQuestion: target.number,
      totalQuestions: questions.length
    };
  }

  await openAnswerCardIfNeeded();
  const items = collectAnswerCardItems();
  const cardTarget = items.find((item) => item.number === number);
  if (!cardTarget) {
    return { success: false, error: `未找到第 ${number} 题入口` };
  }

  await clickElementLikeUser(cardTarget.element, 120);
  await wait(400);
  window.__quizAiLastQuestionNumber = number;
  return {
    success: true,
    method: "answerCard",
    currentQuestion: number,
    totalQuestions: getQuestionTotalFromItems(items)
  };
}

async function focusNextUncompletedQuestion(message = {}) {
  const groupedItems = collectGroupedQuizItems();
  if (groupedItems.length) {
    return focusNextGroupedQuizItem(groupedItems, message);
  }
  const jiakaobaodianRoot = findJiakaobaodianQuestionRoot();
  if (jiakaobaodianRoot) {
    const context = getJiakaobaodianQuestionContext(jiakaobaodianRoot);
    window.__quizAiLastQuestionNumber = context?.number || window.__quizAiLastQuestionNumber || null;
    await scrollToQuestionElement(jiakaobaodianRoot);
    return {
      success: true,
      method: "jiakaobaodian",
      currentQuestion: context?.number || null,
      totalQuestions: context?.total || null
    };
  }

  const completed = new Set((message.completedQuestions || []).map(Number).filter(Boolean));
  const questions = collectQuestionBlocks();
  if (questions.length >= 1) {
    const target = questions.find((question) => !completed.has(question.number));
    if (!target) {
      return {
        success: false,
        complete: true,
        method: "questionList",
        totalQuestions: questions.length,
        error: "所有题目均已处理"
      };
    }

    rememberQuestionBlock(target);
    await scrollToQuestionElement(target.element);
    return {
      success: true,
      method: "questionList",
      currentQuestion: target.number,
      totalQuestions: questions.length
    };
  }

  await openAnswerCardIfNeeded();
  const items = collectAnswerCardItems();
  if (items.length >= 1) {
    const target = items.sort((a, b) => a.number - b.number).find((item) => !completed.has(item.number));
    if (!target) {
      return {
        success: false,
        complete: true,
        method: "answerCard",
        totalQuestions: getQuestionTotalFromItems(items),
        error: "所有题目均已处理"
      };
    }

    await clickElementLikeUser(target.element, 120);
    await wait(450);
    window.__quizAiLastQuestionNumber = target.number;
    return {
      success: true,
      method: "answerCard",
      currentQuestion: target.number,
      totalQuestions: getQuestionTotalFromItems(items)
    };
  }

  window.scrollTo({ top: 0, behavior: "smooth" });
  await wait(350);
  return { success: true, method: "pageTop", currentQuestion: null, totalQuestions: null };
}

// Some exams number each question type separately. Keep the group in the key
// and use the page's answer-card state as the authority for completion.
function collectGroupedQuizItems() {
  const groups = Array.from(document.querySelectorAll(".task-raw"));
  const items = [];
  groups.forEach((group, groupIndex) => {
    const title = group.querySelector(".classify-title .title");
    const groupName = title ? getElementText(title) : "";
    if (!groupName) return;
    for (const element of group.querySelectorAll(".questionNumber")) {
      const number = extractQuestionNumber(getElementText(element));
      if (!number) continue;
      items.push({
        group: groupName,
        groupIndex,
        number,
        key: `task-${groupIndex}-${number}`,
        answered: element.classList.contains("isAnswer"),
        current: element.classList.contains("isChoice"),
        element
      });
    }
  });
  return items.length >= 2 ? items : [];
}

async function focusNextGroupedQuizItem(items, message = {}) {
  const completed = new Set(message.completedQuestions || []);
  const target = items.find((item) => !item.answered);
  if (!target) {
    return { success: false, complete: true, method: "groupedAnswerCard", totalQuestions: items.length, error: "所有题目均已处理" };
  }
  if (completed.has(target.key)) {
    return { success: false, method: "groupedAnswerCard", error: `页面未确认${target.group}第 ${target.number} 题已作答` };
  }
  if (!target.current) {
    await clickElementLikeUser(target.element, 120);
  }
  let selected = false;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const current = collectGroupedQuizItems().find((item) => item.key === target.key);
    const detail = getActiveGroupedQuestionDetail(target.key);
    if (current?.current && !detail?.error) {
      selected = true;
      break;
    }
    await wait(150);
  }
  if (!selected) {
    return { success: false, method: "groupedAnswerCard", error: `无法切换到${target.group}第 ${target.number} 题` };
  }
  window.__quizAiLastQuestionNumber = target.number;
  return {
    success: true,
    method: "groupedAnswerCard",
    currentQuestion: target.number,
    questionKey: target.key,
    totalQuestions: items.length
  };
}

// A selected card can update before the SPA has rendered its question. Check
// the type and local number in the visible detail before capture or clicking.
function getActiveGroupedQuestionDetail(expectedKey) {
  if (!expectedKey) return null;
  const detail = document.querySelector(".task-detail");
  if (!detail) return { error: "未找到当前题目区域" };
  const title = detail.querySelector(".task-title");
  const content = detail.querySelector(".task-content");
  const match = title && getElementText(title).match(/^(.+?)\s*[（(]\s*(\d+)\s*\/\s*\d+\s*[）)]/);
  const active = collectGroupedQuizItems().find((item) => item.current);
  if (!match || !content || !active || active.key !== expectedKey ||
      match[1].trim() !== active.group || Number(match[2]) !== active.number) {
    return { error: "题目页面尚未切换到选中的题目" };
  }
  return { content, currentQuestion: active.number };
}

async function getCurrentQuestionRegion(message = {}) {
  const groupedDetail = getActiveGroupedQuestionDetail(message.currentQuestionKey);
  if (groupedDetail?.error) return { success: false, error: groupedDetail.error };
  if (groupedDetail?.content) {
    await scrollToQuestionElement(groupedDetail.content);
    return {
      success: true,
      method: "groupedAnswerCard",
      currentQuestion: groupedDetail.currentQuestion,
      region: getViewportRegionForElement(groupedDetail.content)
    };
  }
  const jiakaobaodianRoot = findJiakaobaodianQuestionRoot();
  if (jiakaobaodianRoot) {
    const context = getJiakaobaodianQuestionContext(jiakaobaodianRoot);
    window.__quizAiLastQuestionNumber = context?.number || window.__quizAiLastQuestionNumber || null;
    await scrollToQuestionElement(jiakaobaodianRoot);
    return {
      success: true,
      method: "jiakaobaodian",
      currentQuestion: context?.number || null,
      totalQuestions: context?.total || null,
      region: getViewportRegionForElement(jiakaobaodianRoot)
    };
  }

  const questions = collectQuestionBlocks();
  const current = findCurrentQuestionBlock(questions, message);
  if (current?.element) {
    rememberQuestionBlock(current);
    await scrollToQuestionElement(current.element);
    return {
      success: true,
      method: "questionList",
      currentQuestion: current.number,
      totalQuestions: questions.length,
      region: getViewportRegionForElement(current.element)
    };
  }

  const remembered = Number(message.currentQuestionNumber || window.__quizAiLastQuestionNumber);
  const fallbackElement = findVisibleQuestionLikeElement();
  if (fallbackElement) {
    await scrollToQuestionElement(fallbackElement);
    return {
      success: true,
      method: "visibleQuestion",
      currentQuestion: remembered || null,
      totalQuestions: null,
      region: getViewportRegionForElement(fallbackElement)
    };
  }

  return {
    success: true,
    method: "viewport",
    currentQuestion: remembered || null,
    totalQuestions: null,
    region: {
      x: 0,
      y: 0,
      width: window.innerWidth,
      height: window.innerHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight
    }
  };
}

function getQuizProgress() {
  const jiakaobaodianRoot = findJiakaobaodianQuestionRoot();
  if (jiakaobaodianRoot) {
    const context = getJiakaobaodianQuestionContext(jiakaobaodianRoot);
    return {
      success: true,
      method: "jiakaobaodian",
      currentQuestion: context?.number || null,
      totalQuestions: context?.total || null
    };
  }

  const questions = collectQuestionBlocks();
  if (questions.length >= 1) {
    const current = findCurrentQuestionBlock(questions, {});
    return {
      success: true,
      method: "questionList",
      currentQuestion: current?.number || null,
      totalQuestions: questions.length
    };
  }

  const answerCardPlan = findAnswerCardNextPlan();
  return {
    success: true,
    method: answerCardPlan.totalQuestions ? "answerCard" : "unknown",
    currentQuestion: answerCardPlan.currentQuestion || getRememberedQuestionNumber([]) || null,
    totalQuestions: answerCardPlan.totalQuestions || null
  };
}

function rememberQuestionBlock(question) {
  if (!question) {
    return;
  }
  window.__quizAiLastQuestionNumber = question.number;
  window.__quizAiCurrentQuestionElementPath = question.path || elementPath(question.element);
  window.__quizAiCurrentQuestionElement = question.element;
}

function getQuestionTotalFromItems(items) {
  return items.length ? Math.max(...items.map((item) => item.number)) : null;
}

function getViewportRegionForElement(element) {
  const rect = element.getBoundingClientRect();
  const padding = 12;
  const x = Math.max(0, Math.floor(rect.left - padding));
  const y = Math.max(0, Math.floor(rect.top - padding));
  const maxWidth = Math.max(1, window.innerWidth - x);
  const maxHeight = Math.max(1, window.innerHeight - y);
  return {
    x,
    y,
    width: Math.min(maxWidth, Math.ceil(rect.width + padding * 2)),
    height: Math.min(maxHeight, Math.ceil(rect.height + padding * 2)),
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight
  };
}

function findVisibleQuestionLikeElement() {
  const selector = [
    "[class*='question' i]",
    "[class*='topic' i]",
    "[class*='subject' i]",
    "[class*='card' i]",
    "[class*='item' i]",
    "section",
    "article",
    "li",
    "div"
  ].join(",");
  return Array.from(document.querySelectorAll(selector))
    .filter((element) => {
      if (!isVisibleAndEnabled(element)) {
        return false;
      }
      const rect = element.getBoundingClientRect();
      return rect.width >= Math.min(260, window.innerWidth * 0.35) &&
        rect.height >= 100 &&
        rect.bottom > 0 &&
        rect.top < window.innerHeight &&
        looksLikeQuestionBlock(element, getElementText(element));
    })
    .sort((a, b) => {
      const aRect = a.getBoundingClientRect();
      const bRect = b.getBoundingClientRect();
      return Math.abs(aRect.top) - Math.abs(bRect.top);
    })[0] || null;
}

async function handleClickNext(message = {}) {
  const jiakaobaodianRoot = findJiakaobaodianQuestionRoot();
  if (jiakaobaodianRoot) {
    return handleJiakaobaodianClickNext(message, jiakaobaodianRoot);
  }

  const listPlan = findQuestionListNextPlan(message);
  if (listPlan?.target) {
    await scrollToQuestionElement(listPlan.target);
    window.__quizAiLastQuestionNumber = listPlan.nextQuestion;
    window.__quizAiCurrentQuestionElementPath = elementPath(listPlan.target);
    window.__quizAiCurrentQuestionElement = listPlan.target;
    return {
      success: true,
      elementText: listPlan.targetText || getElementText(listPlan.target),
      method: "questionList",
      totalQuestions: listPlan.totalQuestions || null,
      currentQuestion: listPlan.currentQuestion || null,
      nextQuestion: listPlan.nextQuestion || null
    };
  }
  if (listPlan?.error) {
    return {
      success: false,
      error: listPlan.error,
      method: "questionList",
      totalQuestions: listPlan.totalQuestions || null,
      currentQuestion: listPlan.currentQuestion || null
    };
  }

  const plan = await waitForNextClickPlan(message);
  if (!plan?.target) {
    return { success: false, error: plan?.error || "未找到下一题入口" };
  }

  await clickElementLikeUser(plan.target, Number(message.delay) || 300);
  if (plan.method === "answerCard" && plan.nextQuestion) {
    window.__quizAiLastQuestionNumber = plan.nextQuestion;
  }
  return {
    success: true,
    elementText: plan.targetText || getElementText(plan.target),
    method: plan.method,
    totalQuestions: plan.totalQuestions || null,
    currentQuestion: plan.currentQuestion || null,
    nextQuestion: plan.nextQuestion || null
  };
}

async function handleJiakaobaodianClickNext(message = {}, root = findJiakaobaodianQuestionRoot()) {
  const beforeContext = root ? getJiakaobaodianQuestionContext(root) : null;
  if (beforeContext?.total && beforeContext.number >= beforeContext.total) {
    return {
      success: false,
      complete: true,
      error: "已经是最后一题",
      method: "jiakaobaodianNextButton",
      currentQuestion: beforeContext.number,
      totalQuestions: beforeContext.total
    };
  }
  const nextButton = findJiakaobaodianNextButton();
  if (!nextButton) {
    return {
      success: false,
      error: "未找到驾考宝典下一题按钮",
      method: "jiakaobaodianNextButton",
      currentQuestion: beforeContext?.number || null,
      totalQuestions: beforeContext?.total || null
    };
  }

  await clickElementLikeUser(nextButton, Number(message.delay) || 300);
  await wait(700);
  const afterRoot = findJiakaobaodianQuestionRoot();
  const afterContext = afterRoot ? getJiakaobaodianQuestionContext(afterRoot) : null;
  const expectedNext = beforeContext?.number ? beforeContext.number + 1 : null;
  const advanced = !beforeContext?.number ||
    (afterContext?.number && afterContext.number > beforeContext.number) ||
    (expectedNext && afterContext?.number === expectedNext);

  if (!advanced && beforeContext?.total && beforeContext.number < beforeContext.total) {
    const repairButton = findJiakaobaodianNextButton();
    if (repairButton && repairButton !== nextButton) {
      await clickElementLikeUser(repairButton, Math.max(120, Number(message.delay) || 120));
      await wait(700);
    }
  }

  const finalRoot = findJiakaobaodianQuestionRoot();
  const finalContext = finalRoot ? getJiakaobaodianQuestionContext(finalRoot) : afterContext;
  window.__quizAiLastQuestionNumber = finalContext?.number || expectedNext || window.__quizAiLastQuestionNumber || null;
  const finalAdvanced = !beforeContext?.number ||
    (finalContext?.number && finalContext.number > beforeContext.number);

  if (!finalAdvanced && beforeContext?.total && beforeContext.number < beforeContext.total) {
    return {
      success: false,
      error: "已点击下一题，但页面题号未变化",
      method: "jiakaobaodianNextButton",
      totalQuestions: beforeContext.total,
      currentQuestion: beforeContext.number,
      nextQuestion: finalContext?.number || null
    };
  }

  return {
    success: true,
    elementText: getElementText(nextButton),
    method: "jiakaobaodianNextButton",
    totalQuestions: finalContext?.total || beforeContext?.total || null,
    currentQuestion: beforeContext?.number || null,
    nextQuestion: finalContext?.number || expectedNext || null,
    advanced: Boolean(finalAdvanced)
  };
}

function findJiakaobaodianNextButton() {
  const selectors = [
    ".com-mnks-datika .btn-next",
    ".com-mnks-datika .next",
    ".btn-next",
    "[class*='next' i]",
    "button",
    "a",
    "input[type='button']",
    "input[type='submit']",
    "[role='button']"
  ].join(",");
  return Array.from(document.querySelectorAll(selectors))
    .filter(isVisibleAndEnabled)
    .find((element) => normalizeNextText(getElementText(element)) === normalizeNextText("下一题")) ||
    findNextButton({ strict: true });
}

async function scrollToQuestionElement(element) {
  const targetTop = Math.max(0, element.getBoundingClientRect().top + window.scrollY - 16);
  window.scrollTo({ top: targetTop, behavior: "smooth" });
  await wait(350);
  const settledTop = element.getBoundingClientRect().top + window.scrollY - 16;
  if (Math.abs(window.scrollY - settledTop) > 24) {
    window.scrollTo({ top: Math.max(0, settledTop), behavior: "auto" });
    await wait(120);
  }
  await highlightElement(element);
}

function findQuestionListNextPlan(message = {}) {
  const questions = collectQuestionBlocks();
  if (questions.length < 2) {
    return null;
  }

  const current = findCurrentQuestionBlock(questions, message);
  if (!current) {
    return null;
  }

  const next = questions.find((question) => question.number > current.number);
  if (!next) {
    return {
      target: null,
      totalQuestions: questions.length,
      currentQuestion: current.number,
      error: "已经是最后一题"
    };
  }

  return {
    target: next.element,
    targetText: next.text,
    method: "questionList",
    totalQuestions: questions.length,
    currentQuestion: current.number,
    nextQuestion: next.number
  };
}

function collectQuestionBlocks() {
  const selector = [
    "[class*='question' i]",
    "[class*='topic' i]",
    "[class*='subject' i]",
    "[class*='card' i]",
    "[class*='item' i]",
    "section",
    "article",
    "li",
    "div"
  ].join(",");
  const blocks = [];
  const seenNumbers = new Set();

  for (const element of Array.from(document.querySelectorAll(selector))) {
    if (!isVisibleAndEnabled(element)) {
      continue;
    }
    const rect = element.getBoundingClientRect();
    if (rect.height < 80 || rect.width < Math.min(240, window.innerWidth * 0.25)) {
      continue;
    }

    const text = getElementText(element);
    const number = extractQuestionBlockNumber(text);
    if (!number || seenNumbers.has(number)) {
      continue;
    }
    if (!looksLikeQuestionBlock(element, text)) {
      continue;
    }
    seenNumbers.add(number);
    blocks.push({
      number,
      element,
      text: text.slice(0, 80),
      path: elementPath(element),
      top: element.getBoundingClientRect().top + window.scrollY
    });
  }

  return blocks.sort((a, b) => a.number - b.number || a.top - b.top);
}

function extractQuestionBlockNumber(text) {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  const patterns = [
    /^(\d{1,3})\s*\/\s*\d{1,3}/,
    /^(\d{1,3})[\s.、．]/,
    /^第\s*(\d{1,3})\s*[题道]/,
    /(?:^|\s)(\d{1,3})\s*[.、．]\s*(?:单选题|多选题|判断题)/,
    /(?:^|\s)第\s*(\d{1,3})\s*[题道]/
  ];
  for (const pattern of patterns) {
    const match = value.match(pattern);
    if (match) {
      return Number(match[1]);
    }
  }
  return null;
}

function looksLikeQuestionBlock(element, text) {
  const optionCount = element.querySelectorAll("input[type='radio'], input[type='checkbox'], label, .options-w p[data-a-label], p[ref='answerclick'], [data-a-label], [class*='option' i], [class*='answer' i], [class*='choice' i]").length;
  const optionLetterCount = (String(text || "").match(/(^|\s)[A-D][\s.、．]/g) || []).length;
  const chineseOptionCount = (String(text || "").match(/[①②③④⑤⑥]|[ABCD]\s*项|[1-4]\s*项/g) || []).length;
  return optionCount >= 2 || optionLetterCount >= 2 || chineseOptionCount >= 2;
}

function findCurrentQuestionBlock(questions, message = {}) {
  if (message.currentQuestionNumber) {
    return questions.find((question) => question.number === Number(message.currentQuestionNumber)) || null;
  }
  if (message.currentQuestionElementPath) {
    return questions.find((question) => question.path === message.currentQuestionElementPath) || null;
  }
  if (window.__quizAiCurrentQuestionElement) {
    const byElement = questions.find((question) =>
      question.element === window.__quizAiCurrentQuestionElement ||
      question.element.contains(window.__quizAiCurrentQuestionElement)
    );
    if (byElement) {
      return byElement;
    }
  }
  if (window.__quizAiCurrentQuestionElementPath) {
    const byPath = questions.find((question) => question.path === window.__quizAiCurrentQuestionElementPath);
    if (byPath) {
      return byPath;
    }
  }
  const remembered = getRememberedQuestionNumber(questions);
  if (remembered) {
    return questions.find((question) => question.number === remembered) || null;
  }

  return questions
    .filter((question) => question.element.getBoundingClientRect().top >= -20)
    .sort((a, b) => a.element.getBoundingClientRect().top - b.element.getBoundingClientRect().top)[0] || questions[0] || null;
}

function getCurrentQuestionBlock(existingQuestions = null) {
  const questions = existingQuestions || collectQuestionBlocks();
  if (!questions.length) {
    return null;
  }
  if (window.__quizAiCurrentQuestionElement) {
    const byElement = questions.find((question) =>
      question.element === window.__quizAiCurrentQuestionElement ||
      question.element.contains(window.__quizAiCurrentQuestionElement)
    );
    if (byElement) {
      return byElement.element;
    }
  }
  if (window.__quizAiCurrentQuestionElementPath) {
    const byPath = questions.find((question) => question.path === window.__quizAiCurrentQuestionElementPath);
    if (byPath) {
      return byPath.element;
    }
  }
  const current = findCurrentQuestionBlock(questions, {});
  return current?.element || null;
}

function getCurrentQuestionBlockByNumber(questionNumber) {
  const number = Number(questionNumber);
  if (!number) {
    return null;
  }
  const question = collectQuestionBlocks().find((item) => item.number === number);
  return question?.element || null;
}

function getCandidateElementsWithinBlock(matcher, block) {
  const selector = [
    "input[type='radio']",
    "input[type='checkbox']",
    ".options-w p[data-a-label]",
    "p[ref='answerclick']",
    "[data-a-label]",
    "label",
    ".option",
    "[class*='choice' i]",
    "[class*='answer' i]",
    "[class*='option' i]",
    "li",
    "button"
  ].join(",");
  const seen = new Set();
  const candidates = [];
  for (const element of Array.from(block.querySelectorAll(selector))) {
    if (!matcher.isVisible(element)) {
      continue;
    }
    const clickElement = matcher.getClickableElement(element);
    const text = matcher.getVisibleText(element, clickElement);
    if (!text) {
      continue;
    }
    const key = `${text}::${matcher.elementPath(clickElement)}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    candidates.push({
      element: clickElement,
      sourceElement: element,
      text,
      normalizedText: matcher.normalize(text),
      score: 0
    });
  }
  return candidates;
}

function getQuestionContextFromElement(element) {
  const block = element.closest("[class*='question' i], [class*='topic' i], [class*='subject' i], [class*='card' i], [class*='item' i], section, article, li, div");
  if (!block) {
    return null;
  }
  const questions = collectQuestionBlocks();
  const matched = questions.find((question) => question.element === block || question.element.contains(element));
  if (matched) {
    return { number: matched.number, path: matched.path };
  }
  const number = extractQuestionBlockNumber(getElementText(block));
  return number ? { number, path: elementPath(block) } : null;
}

async function waitForNextClickPlan(message = {}) {
  const timeout = Math.max(1200, Number(message.timeout) || 5000);
  const startedAt = Date.now();
  let openedAnswerCard = false;
  let lastError = "";

  while (Date.now() - startedAt < timeout) {
    if (!openedAnswerCard) {
      await openAnswerCardIfNeeded();
      openedAnswerCard = true;
    }

    const answerCardPlan = findAnswerCardNextPlan();
    if (answerCardPlan?.target && isVisibleAndEnabled(answerCardPlan.target)) {
      return { ...answerCardPlan, method: "answerCard" };
    }
    lastError = answerCardPlan?.error || lastError;

    const nextButton = findNextButton({ strict: Boolean(message.strict) });
    if (nextButton && isVisibleAndEnabled(nextButton)) {
      return {
        target: nextButton,
        targetText: getElementText(nextButton),
        method: "nextButton"
      };
    }

    await wait(250);
  }

  return { target: null, error: lastError || "等待下一题入口超时" };
}

async function openAnswerCardIfNeeded() {
  if (findAnswerCardNextPlan({ skipCurrentFallback: true }).totalQuestions >= 2) {
    return;
  }

  const opener = findAnswerCardOpener();
  if (!opener) {
    return;
  }
  await clickElementLikeUser(opener, 100);
  await wait(350);
}

function findAnswerCardOpener() {
  const candidates = Array.from(document.querySelectorAll("button, a, [role='button'], [onclick], input[type='button']"))
    .filter(isVisibleAndEnabled);
  return candidates.find((element) => {
    const normalizedText = normalizeNextText(getElementText(element));
    return ANSWER_CARD_KEYWORDS.some((keyword) => normalizedText.includes(normalizeNextText(keyword)));
  }) || null;
}

function findAnswerCardNextPlan(options = {}) {
  const items = collectAnswerCardItems();
  if (items.length < 2) {
    return { target: null, totalQuestions: items.length, error: "未找到答题卡题号列表" };
  }

  const sortedItems = items.sort((a, b) => a.number - b.number);
  const totalQuestions = sortedItems.at(-1).number;
  const currentItem = sortedItems.find((item) => isCurrentQuestionItem(item.element));
  const currentQuestion = currentItem?.number ||
    getRememberedQuestionNumber(sortedItems) ||
    (!options.skipCurrentFallback ? findCurrentQuestionNumber(sortedItems) : null);

  if (!currentQuestion) {
    const firstUnanswered = sortedItems.find((item) => !isAnsweredQuestionItem(item.element));
    if (firstUnanswered) {
      return {
        target: firstUnanswered.element,
        targetText: firstUnanswered.text,
        totalQuestions,
        currentQuestion: null,
        nextQuestion: firstUnanswered.number
      };
    }
    return {
      target: null,
      totalQuestions,
      currentQuestion: null,
      error: "未判断出当前题号"
    };
  }

  const nextItem = sortedItems.find((item) => item.number > currentQuestion);
  if (!nextItem) {
    return {
      target: null,
      totalQuestions,
      currentQuestion,
      error: "已经是最后一题"
    };
  }

  return {
    target: nextItem.element,
    targetText: nextItem.text,
    totalQuestions,
    currentQuestion,
    nextQuestion: nextItem.number
  };
}

function collectAnswerCardItems() {
  const rawItems = collectQuestionNumberElements();
  if (rawItems.length < 2) {
    return [];
  }

  const grouped = new Map();
  for (const item of rawItems) {
    const container = findAnswerCardContainer(item.element);
    if (!container) {
      continue;
    }
    if (!grouped.has(container)) {
      grouped.set(container, []);
    }
    grouped.get(container).push(item);
  }

  let bestItems = [];
  let bestScore = 0;
  for (const [container, items] of grouped.entries()) {
    const uniqueItems = dedupeQuestionItems(items);
    const score = scoreAnswerCardContainer(container, uniqueItems);
    if (score > bestScore) {
      bestScore = score;
      bestItems = uniqueItems;
    }
  }

  return bestItems.length >= 2 ? bestItems : dedupeQuestionItems(rawItems);
}

function collectQuestionNumberElements() {
  const selector = [
    "button",
    "a",
    "[role='button']",
    "[onclick]",
    "li",
    "span",
    "div",
    "input[type='button']",
    "input[type='submit']"
  ].join(",");
  const seen = new Set();
  const items = [];

  for (const element of Array.from(document.querySelectorAll(selector))) {
    if (!isVisibleAndEnabled(element)) {
      continue;
    }
    const number = extractQuestionNumber(getElementText(element));
    if (!number) {
      continue;
    }
    const clickable = getQuestionNumberClickable(element);
    if (!clickable || !isVisibleAndEnabled(clickable)) {
      continue;
    }
    const key = `${number}:${elementPath(clickable)}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    items.push({
      number,
      element: clickable,
      text: getElementText(clickable) || String(number)
    });
  }
  return items;
}

function getQuestionNumberClickable(element) {
  const clickable = element.closest("button, a, [role='button'], [onclick], li, input[type='button'], input[type='submit'], [tabindex]");
  if (clickable) {
    return clickable;
  }

  const markerText = `${element.className || ""} ${element.id || ""}`.toLowerCase();
  const cursor = window.getComputedStyle(element).cursor;
  if (
    ["pointer", "grab"].includes(cursor) ||
    /(question|ques|topic|nav|card|sheet|num|number|index|item|btn|button)/.test(markerText)
  ) {
    return element;
  }
  return null;
}

function extractQuestionNumber(text) {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  if (!value || value.length > 16) {
    return null;
  }
  const exactNumber = value.match(/^(\d{1,3})$/);
  if (exactNumber) {
    return Number(exactNumber[1]);
  }
  const chineseQuestion = value.match(/^第?\s*(\d{1,3})\s*[题道]?$/);
  if (chineseQuestion) {
    return Number(chineseQuestion[1]);
  }
  const prefixedNumber = value.match(/^(\d{1,3})(?:\s|\.|、|题|道|$)/);
  return prefixedNumber ? Number(prefixedNumber[1]) : null;
}

function findAnswerCardContainer(element) {
  const containerSelector = [
    "[class*='card' i]",
    "[class*='sheet' i]",
    "[class*='answer' i]",
    "[class*='question' i]",
    "[class*='nav' i]",
    "[class*='panel' i]",
    "[class*='list' i]",
    "aside",
    "nav",
    "section",
    "ul",
    "ol",
    "div"
  ].join(",");
  let current = element.closest(containerSelector);
  while (current && current !== document.body) {
    const numbers = Array.from(current.querySelectorAll("button, a, [role='button'], [onclick], li, span, div"))
      .map((candidate) => extractQuestionNumber(getElementText(candidate)))
      .filter(Boolean);
    if (new Set(numbers).size >= 2) {
      return current;
    }
    current = current.parentElement?.closest(containerSelector);
  }
  return null;
}

function scoreAnswerCardContainer(container, items) {
  const text = normalizeNextText(getElementText(container));
  const keywordScore = ANSWER_CARD_KEYWORDS.some((keyword) => text.includes(normalizeNextText(keyword))) ? 20 : 0;
  const countScore = items.length * 2;
  const sequenceScore = hasConsecutiveQuestionNumbers(items) ? 10 : 0;
  return keywordScore + countScore + sequenceScore;
}

function hasConsecutiveQuestionNumbers(items) {
  const numbers = items.map((item) => item.number).sort((a, b) => a - b);
  let run = 1;
  for (let index = 1; index < numbers.length; index += 1) {
    run = numbers[index] === numbers[index - 1] + 1 ? run + 1 : 1;
    if (run >= 2) {
      return true;
    }
  }
  return false;
}

function dedupeQuestionItems(items) {
  const byNumber = new Map();
  for (const item of items) {
    const existing = byNumber.get(item.number);
    if (!existing || isCurrentQuestionItem(item.element)) {
      byNumber.set(item.number, item);
    }
  }
  return Array.from(byNumber.values()).sort((a, b) => a.number - b.number);
}

function isCurrentQuestionItem(element) {
  const stateText = [
    element.className,
    element.id,
    element.getAttribute("aria-current"),
    element.getAttribute("aria-selected"),
    element.getAttribute("data-current"),
    element.getAttribute("data-active"),
    element.parentElement?.className || ""
  ].join(" ").toLowerCase();
  return /\b(active|current|cur|selected|select|on|doing|now|is-active|this)\b/.test(stateText) ||
    element.getAttribute("aria-current") === "page" ||
    element.getAttribute("aria-selected") === "true";
}

function isAnsweredQuestionItem(element) {
  const stateText = [
    element.className,
    element.id,
    element.getAttribute("aria-label"),
    element.getAttribute("title"),
    element.parentElement?.className || ""
  ].join(" ").toLowerCase();
  return /(answered|answerd|done|complete|completed|finish|finished|checked|right|wrong|correct|incorrect|已答|已做|完成|正确|错误)/.test(stateText);
}

function findCurrentQuestionNumber(items) {
  const bodyText = document.body?.innerText || "";
  const patterns = [
    /第\s*(\d{1,3})\s*[题道]/,
    /当前\s*(?:第)?\s*(\d{1,3})\s*[题道]?/,
    /(?:题目|question)\s*(\d{1,3})/i,
    /(\d{1,3})\s*\/\s*\d{1,3}/
  ];
  for (const pattern of patterns) {
    const match = bodyText.match(pattern);
    const number = match ? Number(match[1]) : null;
    if (number && items.some((item) => item.number === number)) {
      return number;
    }
  }

  const urlMatch = location.href.match(/[?&#](?:q|question|questionId|index|num)=(\d{1,3})/i);
  const urlNumber = urlMatch ? Number(urlMatch[1]) : null;
  return urlNumber && items.some((item) => item.number === urlNumber) ? urlNumber : null;
}

function getRememberedQuestionNumber(items) {
  const remembered = Number(window.__quizAiLastQuestionNumber);
  return remembered && items.some((item) => item.number === remembered) ? remembered : null;
}

function findNextButton(options = {}) {
  const strict = Boolean(options.strict);
  const candidates = getNextButtonCandidates();
  const visibleEnabled = candidates.filter(isVisibleAndEnabled);

  const exactMatch = visibleEnabled.find((element) => {
    const normalizedText = normalizeNextText(getElementText(element));
    return NEXT_BUTTON_KEYWORDS.some((keyword) => normalizedText === normalizeNextText(keyword));
  });
  if (exactMatch) {
    return exactMatch;
  }

  const looseMatch = visibleEnabled.find((element) => {
    const normalizedText = normalizeNextText(getElementText(element));
    return NEXT_BUTTON_KEYWORDS.some((keyword) => normalizedText.includes(normalizeNextText(keyword)));
  });
  if (looseMatch) {
    return looseMatch;
  }

  if (!strict) {
    return visibleEnabled
      .map((element) => ({ element, score: scoreNextButtonCandidate(element) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)[0]?.element || null;
  }
  return null;
}

function getNextButtonCandidates() {
  const selector = [
    "button",
    "input[type='button']",
    "input[type='submit']",
    "[role='button']",
    "a"
  ].join(",");
  const seen = new Set();
  return Array.from(document.querySelectorAll(selector)).filter((element) => {
    if (seen.has(element)) {
      return false;
    }
    seen.add(element);
    return true;
  });
}

function scoreNextButtonCandidate(element) {
  const text = normalizeNextText(getElementText(element));
  if (!text || ANSWER_CARD_KEYWORDS.some((keyword) => text.includes(normalizeNextText(keyword)))) {
    return 0;
  }

  let score = 0;
  const markerText = normalizeNextText([
    element.className,
    element.id,
    element.getAttribute("name"),
    element.getAttribute("data-testid"),
    element.getAttribute("aria-label")
  ].join(" "));

  if (NEXT_BUTTON_KEYWORDS.some((keyword) => markerText.includes(normalizeNextText(keyword)))) {
    score += 30;
  }
  if (element.matches("input[type='submit'], button[type='submit']")) {
    score += 12;
  }
  if (element.matches("button, [role='button']")) {
    score += 8;
  }

  const rect = element.getBoundingClientRect();
  if (rect.left > window.innerWidth * 0.5) {
    score += 8;
  }
  if (rect.top > window.innerHeight * 0.45) {
    score += 6;
  }
  if (rect.width >= 40 && rect.height >= 24) {
    score += 4;
  }
  if (/^[a-d]$/i.test(text) || /^([a-d]|选项|答案)/i.test(getElementText(element))) {
    score -= 40;
  }
  return score;
}

function isVisibleAndEnabled(element) {
  const style = window.getComputedStyle(element);
  const rect = element.getBoundingClientRect();
  const disabled = Boolean(
    element.disabled ||
    element.getAttribute("disabled") !== null ||
    element.getAttribute("aria-disabled") === "true"
  );
  return !disabled &&
    style.display !== "none" &&
    style.visibility !== "hidden" &&
    Number(style.opacity) !== 0 &&
    rect.width > 0 &&
    rect.height > 0;
}

function getElementText(element) {
  return String(
    element.innerText ||
    element.textContent ||
    element.value ||
    element.getAttribute("aria-label") ||
    element.getAttribute("title") ||
    ""
  ).replace(/\s+/g, " ").trim();
}

function elementPath(element) {
  const rect = element.getBoundingClientRect();
  return `${element.tagName}:${Math.round(rect.left)}:${Math.round(rect.top)}:${Math.round(rect.width)}:${Math.round(rect.height)}`;
}

function normalizeNextText(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

async function clickElementLikeUser(element, delayMs = 300) {
  element.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
  await highlightElement(element);
  await wait(Math.max(0, Number(delayMs) || 0));

  const target = element;
  if (typeof target.focus === "function") {
    target.focus({ preventScroll: true });
  }

  const rect = target.getBoundingClientRect();
  const clientX = Math.max(0, Math.round(rect.left + rect.width / 2));
  const clientY = Math.max(0, Math.round(rect.top + rect.height / 2));
  const eventOptions = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    button: 0,
    buttons: 1,
    clientX,
    clientY
  };

  for (const eventName of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
    const event = eventName.startsWith("pointer") && typeof PointerEvent !== "undefined"
      ? new PointerEvent(eventName, { ...eventOptions, pointerId: 1, pointerType: "mouse", isPrimary: true })
      : new MouseEvent(eventName, eventOptions);
    target.dispatchEvent(event);
  }

  if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement) {
    target.dispatchEvent(new Event("input", { bubbles: true }));
    target.dispatchEvent(new Event("change", { bubbles: true }));
  }

  const needsNativeClick =
    target instanceof HTMLInputElement ||
    target instanceof HTMLSelectElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLLabelElement;
  if (needsNativeClick && typeof target.click === "function") {
    target.click();
  }
}

function highlightElement(element) {
  return new Promise((resolve) => {
    const previousOutline = element.style.outline;
    const previousBackground = element.style.backgroundColor;
    const previousTransition = element.style.transition;
    element.style.transition = "outline 120ms ease, background-color 120ms ease";
    element.style.outline = "3px solid #16a34a";
    element.style.backgroundColor = "rgba(187, 247, 208, 0.75)";
    setTimeout(() => {
      element.style.outline = previousOutline;
      element.style.backgroundColor = previousBackground;
      element.style.transition = previousTransition;
      resolve();
    }, 500);
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
