importScripts("utils/aiProviders.js", "utils/screenshot.js");

const DEFAULT_SETTINGS = {
  provider: "qwen",
  autoNext: true,
  clickDelay: 800,
  nextDelay: 1000,
  matchThreshold: 0.5,
  qwenBackend: "compatible",
  localBaseUrl: "http://127.0.0.1:1234/v1",
  localModel: "qwen/qwen3.5-9b",
  enabledProviders: {
    qwen: true,
    local: true
  },
  apiKeys: {
    qwen: "",
    local: ""
  }
};

let lastResult = null;
const aiClient = new AIProviderClient();
const automationStates = new Map();
const keepAlivePorts = new Map();
const AUTO_STEP_RETRY_COUNT = 3;
const AUTO_STEP_RETRY_DELAY = 700;
const ACTIVE_AUTOMATIONS_STORAGE_KEY = "activeAutoQuizStates";
const AUTO_QUIZ_WATCHDOG_ALARM = "autoQuizWatchdog";

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then((result) => sendResponse({ success: true, ...result }))
    .catch((error) => sendResponse({ success: false, error: friendlyError(error) }));
  return true;
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "autoQuizKeepAlive") {
    return;
  }
  const tabId = port.sender?.tab?.id;
  if (tabId) {
    keepAlivePorts.set(tabId, port);
  }
  port.onMessage.addListener(() => {
    const state = tabId ? automationStates.get(tabId) : null;
    if (state?.running) {
      state.updatedAt = Date.now();
    }
  });
  port.onDisconnect.addListener(() => {
    if (tabId && keepAlivePorts.get(tabId) === port) {
      keepAlivePorts.delete(tabId);
    }
  });
});

if (chrome.alarms) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === AUTO_QUIZ_WATCHDOG_ALARM) {
      resumePersistedAutomations();
    }
  });
}

async function handleMessage(message, sender = {}) {
  switch (message?.action) {
    case "automationHeartbeat":
      return handleAutomationHeartbeat(sender);
    case "clickAnswer":
      return clickAnswer(message.answerText, message.tabId, message.autoNext);
    case "clickNext":
      return clickNext(message.tabId);
    case "startAutoQuiz":
      return startAutoQuiz(message.provider, message.tabId);
    case "stopAutoQuiz":
      return stopAutoQuiz(message.tabId);
    case "getAutomationStatus":
      return getAutomationStatus(message.tabId);
    case "testProvider":
      return testProvider(message.provider);
    case "getLastResult":
      return { result: lastResult };
    default:
      throw new Error("未知操作");
  }
}

async function handleAutomationHeartbeat(sender) {
  const tabId = sender?.tab?.id;
  const state = tabId ? (automationStates.get(tabId) || await resumeAutomationIfNeeded(tabId)) : null;
  if (state?.running) {
    state.updatedAt = Date.now();
    persistAutomationState(state);
  }
  return { alive: true };
}

async function startAutoQuiz(providerKey, tabId) {
  const tab = tabId ? { id: tabId } : await getActiveTab();
  const settings = await getSettings();
  const provider = providerKey || settings.provider;
  ensureProviderReady(settings, provider);

  const existing = automationStates.get(tab.id) || await resumeAutomationIfNeeded(tab.id);
  if (existing?.running) {
    return { automation: publicAutomationState(existing) };
  }

  const state = {
    tabId: tab.id,
    provider,
    running: true,
    stopRequested: false,
    status: "starting",
    message: "正在定位第一题...",
    currentQuestion: null,
    totalQuestions: null,
    answeredCount: 0,
    completedQuestions: [],
    lastAnswer: "",
    lastConfidence: null,
    lastError: "",
    startedAt: Date.now(),
    updatedAt: Date.now()
  };
  automationStates.set(tab.id, state);
  await persistAutomationState(state);
  ensureAutomationWatchdog();
  runAutoQuizLoop(state).catch((error) => {
    finishAutomation(state, "error", friendlyError(error));
  });
  return { automation: publicAutomationState(state) };
}

async function stopAutoQuiz(tabId) {
  const tab = tabId ? { id: tabId } : await getActiveTab();
  const runtimeState = automationStates.get(tab.id);
  const state = runtimeState || await getPersistedAutomationState(tab.id);
  if (!state) {
    await clearPersistedAutomationState(tab.id);
    stopAutomationKeepAlive(tab.id);
    return { automation: { running: false, status: "idle", message: "未在答题" } };
  }
  const stoppedState = runtimeState || { ...state, tabId: tab.id };
  stoppedState.stopRequested = true;
  markAutomationStopped(stoppedState);
  automationStates.set(tab.id, stoppedState);
  return { automation: publicAutomationState(stoppedState) };
}

async function getAutomationStatus(tabId) {
  const tab = tabId ? { id: tabId } : await getActiveTab();
  const state = automationStates.get(tab.id) || await resumeAutomationIfNeeded(tab.id);
  return { automation: state ? publicAutomationState(state) : { running: false, status: "idle", message: "空闲" } };
}

async function runAutoQuizLoop(state) {
  const loopId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  state.loopId = loopId;
  const resumeFromPersisted = Boolean(state.resumeFromPersisted);
  delete state.resumeFromPersisted;
  const settings = await getSettings();
  await ensureContentScripts(state.tabId);
  await startAutomationKeepAlive(state.tabId);

  if (!resumeFromPersisted) {
    state.completedQuestions = [];
  } else if (!Array.isArray(state.completedQuestions)) {
    state.completedQuestions = [];
  }
  state.status = "running";
  state.message = resumeFromPersisted ? "已恢复自动答题..." : "开始自动答题...";
  state.updatedAt = Date.now();
  await persistAutomationState(state);

  const firstFocus = await retryAutoStep(state, "定位第一题", () => focusNextQuestionForState(state));
  if (!firstFocus?.success) {
    finishAutomation(state, firstFocus?.complete ? "complete" : "error", firstFocus?.error || "未找到可答题目");
    return;
  }

  // A paged quiz can initially expose only one question. Keep going until
  // the page confirms completion, the user stops, or a step fails.
  for (let turn = 0; ; turn += 1) {
    if (state.loopId !== loopId) {
      return;
    }
    if (state.stopRequested) {
      markAutomationStopped(state);
      return;
    }

    const focusResponse = turn === 0 && state.currentQuestion
      ? firstFocus
      : await retryAutoStep(state, "定位下一题", () => focusNextQuestionForState(state));
    if (!focusResponse?.success) {
      if (shouldRecoverFromPrematureComplete(state, focusResponse)) {
        state.lastError = "页面误判已完成，正在改用下一题按钮继续";
        state.updatedAt = Date.now();
        persistAutomationState(state);
        const nextResponse = await retryAutoStep(state, "继续下一题", () => clickNextAfterAnswer(state, settings));
        if (nextResponse?.success) {
          await bgWait(Math.max(600, Number(settings.nextDelay) || 1000));
          continue;
        }
      }
      const prematureComplete = shouldRecoverFromPrematureComplete(state, focusResponse);
      finishAutomation(
        state,
        focusResponse?.complete && !prematureComplete ? "complete" : "error",
        focusResponse?.complete && !prematureComplete
          ? `答题完成，共处理 ${state.answeredCount} 题`
          : focusResponse?.error || "未找到下一道未完成题"
      );
      return;
    }

    state.message = state.currentQuestion
      ? `正在识别第 ${state.currentQuestion} 题...`
      : "正在识别当前题...";
    state.updatedAt = Date.now();
    persistAutomationState(state);
    await bgWait(250);

    const recognizeResponse = await retryAutoStep(state, "识别答案", async () => {
      const image = await captureCurrentQuestionImage(state);
      const result = await aiClient.query(state.provider, image, settings.apiKeys[state.provider], undefined, providerOptions(settings));
      if (!result?.answer || (Array.isArray(result.answer) && result.answer.length === 0)) {
        throw new Error("AI 未返回可点击答案");
      }
      return { success: true, result };
    });
    if (!recognizeResponse?.success) {
      finishAutomation(state, "error", recognizeResponse?.error || "识别答案失败");
      return;
    }
    const result = recognizeResponse.result;
    lastResult = { result, provider: state.provider, createdAt: Date.now(), lowConfidence: result.confidence < 0.7 };

    if (state.stopRequested) {
      markAutomationStopped(state);
      return;
    }

    state.lastAnswer = formatAutomationAnswer(result.answer);
    state.lastConfidence = result.confidence;
    state.message = `第 ${state.currentQuestion || turn + 1} 题识别为：${state.lastAnswer}，正在点击...`;
    state.updatedAt = Date.now();
    persistAutomationState(state);

    const clickResponse = await retryAutoStep(state, "点击答案", () =>
      sendTabMessage(state.tabId, {
        action: "clickAnswer",
        answerText: result.answer,
        threshold: settings.matchThreshold,
        delay: settings.clickDelay,
        autoNext: false,
        restrictToCurrentQuestion: true,
        currentQuestionNumber: state.currentQuestion,
        currentQuestionKey: focusResponse.questionKey || null
      })
    );

    if (!clickResponse?.success) {
      finishAutomation(state, "error", clickResponse?.error || "未找到匹配答案");
      return;
    }
    if (!clickResponse.verified) {
      state.lastError = "未检测到页面选中状态，已启用修正点击策略并继续";
    } else {
      state.lastError = "";
    }

    const advanceByNextButton = shouldClickNextAfterAnswer(focusResponse);
    const completedKey = shouldTrackCompletedQuestion(focusResponse)
      ? focusResponse.questionKey || state.currentQuestion || clickResponse.questionNumber || turn + 1
      : `page-${turn + 1}`;
    addCompletedQuestion(state, completedKey);
    state.answeredCount = state.completedQuestions.length;
    state.message = `第 ${state.currentQuestion || turn + 1} 题已确认选中，准备下一题...`;
    state.updatedAt = Date.now();
    persistAutomationState(state);

    if (advanceByNextButton) {
      state.message = `第 ${state.currentQuestion || turn + 1} 题已确认选中，正在进入下一题...`;
      state.updatedAt = Date.now();
      persistAutomationState(state);
      const nextResponse = await retryAutoStep(state, "进入下一题", () => clickNextAfterAnswer(state, settings));
      if (!nextResponse?.success) {
        if (nextResponse?.complete) {
          finishAutomation(state, "complete", `答题完成，共处理 ${state.answeredCount} 题`);
          return;
        }
        const previousQuestion = state.currentQuestion;
        const refocusResponse = await retryAutoStep(state, "重新定位下一题", () => focusNextQuestionForState(state));
        if (refocusResponse?.success && refocusResponse.currentQuestion &&
            refocusResponse.currentQuestion !== previousQuestion) {
          await bgWait(Math.max(600, Number(settings.nextDelay) || 1000));
          continue;
        }
        const prematureComplete = shouldRecoverFromPrematureComplete(state, refocusResponse);
        const status = refocusResponse?.complete && !prematureComplete ? "complete" : "error";
        finishAutomation(
          state,
          status,
          status === "error"
            ? nextResponse?.error || refocusResponse?.error || "已完成当前题，但未找到下一题入口"
            : `答题完成，共处理 ${state.answeredCount} 题`
        );
        return;
      }
      await bgWait(Math.max(600, Number(settings.nextDelay) || 1000));
      continue;
    }

    await bgWait(Math.max(500, Number(settings.nextDelay) || 1000));
  }

}

async function focusNextQuestionForState(state) {
  await ensureContentScripts(state.tabId);
  const response = await sendTabMessage(state.tabId, {
    action: "focusNextUncompletedQuestion",
    completedQuestions: state.completedQuestions
  });
  if (response?.success) {
    state.currentQuestion = response.currentQuestion || state.currentQuestion;
    state.currentQuestionKey = response.questionKey || null;
    updateTotalQuestions(state, response.totalQuestions);
  }
  return response;
}

async function captureCurrentQuestionImage(state) {
  await ensureContentScripts(state.tabId);
  const tab = await chrome.tabs.get(state.tabId);
  const regionResponse = await sendTabMessage(state.tabId, {
    action: "getCurrentQuestionRegion",
    currentQuestionNumber: state.currentQuestion,
    currentQuestionKey: state.currentQuestionKey || null
  });
  if (!regionResponse?.success) {
    throw new Error(regionResponse?.error || "无法截取当前题区域");
  }
  state.currentQuestion = regionResponse.currentQuestion || state.currentQuestion;
  updateTotalQuestions(state, regionResponse.totalQuestions);

  const visibleImage = await captureVisibleTabDataUrl(tab.windowId);
  return regionResponse.region
    ? cropScreenshot(visibleImage, regionResponse.region)
    : stripScreenshotDataUrl(visibleImage);
}

function shouldClickNextAfterAnswer(focusResponse) {
  if (focusResponse?.method === "groupedAnswerCard") return false;
  return focusResponse?.method !== "questionList" || Number(focusResponse?.totalQuestions || 0) <= 1;
}

function shouldTrackCompletedQuestion(focusResponse) {
  return focusResponse?.method === "groupedAnswerCard" ||
    focusResponse?.method === "answerCard" ||
    focusResponse?.method === "jiakaobaodian" ||
    (focusResponse?.method === "questionList" && Number(focusResponse?.totalQuestions || 0) > 1);
}

function shouldRecoverFromPrematureComplete(state, response) {
  if (!response?.complete) {
    return false;
  }
  if (response.method === "groupedAnswerCard") return false;
  const total = Math.max(Number(response.totalQuestions) || 0, Number(state.totalQuestions) || 0);
  return total > 0 && Number(state.answeredCount || 0) < total;
}

async function clickNextAfterAnswer(state, settings) {
  try {
    await ensureContentScripts(state.tabId);
    const response = await sendTabMessage(state.tabId, {
      action: "clickNext",
      delay: settings.clickDelay,
      strict: false,
      currentQuestionNumber: state.currentQuestion
    });
    if (response?.success) {
      state.currentQuestion = response.nextQuestion || response.currentQuestion || null;
      updateTotalQuestions(state, response.totalQuestions);
    }
    return response;
  } catch (error) {
    return { success: false, error: friendlyError(error) };
  }
}

function updateTotalQuestions(state, total) {
  const observed = Number(total) || 0;
  if (observed > (Number(state.totalQuestions) || 0)) {
    state.totalQuestions = observed;
  }
}

async function retryAutoStep(state, label, action) {
  let lastResponse = null;
  let lastError = null;
  for (let attempt = 1; attempt <= AUTO_STEP_RETRY_COUNT; attempt += 1) {
    if (state.stopRequested) {
      return { success: false, error: "已停止答题" };
    }
    try {
      const response = await action();
      if (response?.success) {
        return response;
      }
      if (response?.complete) {
        return response;
      }
      lastResponse = response || null;
      lastError = new Error(response?.error || `${label}失败`);
    } catch (error) {
      lastError = error;
    }

    if (attempt < AUTO_STEP_RETRY_COUNT) {
      state.lastError = `${label}失败，正在重试 ${attempt + 1}/${AUTO_STEP_RETRY_COUNT}：${friendlyError(lastError)}`;
      state.updatedAt = Date.now();
      persistAutomationState(state);
      await bgWait(AUTO_STEP_RETRY_DELAY * attempt);
    }
  }
  return lastResponse || { success: false, error: friendlyError(lastError) };
}

function addCompletedQuestion(state, questionNumber) {
  const number = Number(questionNumber);
  const value = number || (typeof questionNumber === "string" && questionNumber.startsWith("task-")
    ? questionNumber : `unknown-${state.completedQuestions.length + 1}`);
  if (!state.completedQuestions.includes(value)) {
    state.completedQuestions.push(value);
  }
}

function finishAutomation(state, status, message) {
  state.running = false;
  state.status = status;
  state.message = message;
  state.lastError = status === "error" ? message : "";
  state.updatedAt = Date.now();
  clearPersistedAutomationState(state.tabId);
  stopAutomationKeepAlive(state.tabId);
}

function publicAutomationState(state) {
  return {
    running: Boolean(state.running),
    status: state.status,
    message: state.message,
    currentQuestion: state.currentQuestion,
    totalQuestions: state.totalQuestions,
    answeredCount: state.answeredCount,
    lastAnswer: state.lastAnswer,
    lastConfidence: state.lastConfidence,
    lastError: state.lastError,
    provider: state.provider,
    updatedAt: state.updatedAt
  };
}

function markAutomationStopped(state) {
  state.running = false;
  state.status = "stopped";
  state.message = "已停止答题";
  state.updatedAt = Date.now();
  clearPersistedAutomationState(state.tabId);
  stopAutomationKeepAlive(state.tabId);
}

function formatAutomationAnswer(answer) {
  return Array.isArray(answer) ? answer.join("、") : String(answer || "");
}

async function startAutomationKeepAlive(tabId) {
  try {
    await sendTabMessage(tabId, { action: "startAutomationKeepAlive" });
  } catch (_error) {
    // Keep answering even if the page cannot open a keep-alive port.
  }
}

function stopAutomationKeepAlive(tabId) {
  const port = keepAlivePorts.get(tabId);
  if (port) {
    try {
      port.disconnect();
    } catch (_error) {
      // The page may have navigated or the worker may have already restarted.
    }
    keepAlivePorts.delete(tabId);
  }
  chrome.tabs.sendMessage(tabId, { action: "stopAutomationKeepAlive" }, () => {
    chrome.runtime.lastError;
  });
}

async function resumeAutomationIfNeeded(tabId) {
  const existing = automationStates.get(tabId);
  if (existing?.running) {
    return existing;
  }

  const stored = await getPersistedAutomationState(tabId);
  if (!stored?.running) {
    return existing || null;
  }

  try {
    await chrome.tabs.get(tabId);
  } catch (_error) {
    await clearPersistedAutomationState(tabId);
    return null;
  }

  const state = {
    ...stored,
    tabId,
    running: true,
    stopRequested: false,
    status: "running",
    message: stored.message || "正在恢复自动答题...",
    updatedAt: Date.now(),
    resumeFromPersisted: true
  };
  automationStates.set(tabId, state);
  persistAutomationState(state);
  ensureAutomationWatchdog();
  runAutoQuizLoop(state).catch((error) => {
    finishAutomation(state, "error", friendlyError(error));
  });
  return state;
}

async function resumePersistedAutomations() {
  try {
    const all = await chrome.storage.local.get(ACTIVE_AUTOMATIONS_STORAGE_KEY);
    const states = all[ACTIVE_AUTOMATIONS_STORAGE_KEY] || {};
    await Promise.all(Object.keys(states).map((tabId) => resumeAutomationIfNeeded(Number(tabId))));
  } catch (_error) {
    // Watchdog is best-effort.
  }
}

function ensureAutomationWatchdog() {
  if (!chrome.alarms) {
    return;
  }
  chrome.alarms.create(AUTO_QUIZ_WATCHDOG_ALARM, { periodInMinutes: 0.5 });
}

async function getPersistedAutomationState(tabId) {
  const all = await chrome.storage.local.get(ACTIVE_AUTOMATIONS_STORAGE_KEY);
  return all[ACTIVE_AUTOMATIONS_STORAGE_KEY]?.[String(tabId)] || null;
}

async function persistAutomationState(state) {
  if (!state?.tabId || !state.running) {
    return;
  }
  try {
    const all = await chrome.storage.local.get(ACTIVE_AUTOMATIONS_STORAGE_KEY);
    const states = all[ACTIVE_AUTOMATIONS_STORAGE_KEY] || {};
    states[String(state.tabId)] = serializeAutomationState(state);
    await chrome.storage.local.set({ [ACTIVE_AUTOMATIONS_STORAGE_KEY]: states });
  } catch (_error) {
    // Persistence is a recovery aid; the foreground loop should continue even if it fails.
  }
}

async function clearPersistedAutomationState(tabId) {
  if (!tabId) {
    return;
  }
  try {
    const all = await chrome.storage.local.get(ACTIVE_AUTOMATIONS_STORAGE_KEY);
    const states = all[ACTIVE_AUTOMATIONS_STORAGE_KEY] || {};
    delete states[String(tabId)];
    await chrome.storage.local.set({ [ACTIVE_AUTOMATIONS_STORAGE_KEY]: states });
    if (Object.keys(states).length === 0 && chrome.alarms) {
      chrome.alarms.clear(AUTO_QUIZ_WATCHDOG_ALARM);
    }
  } catch (_error) {
    // Ignore cleanup failures.
  }
}

function serializeAutomationState(state) {
  return {
    tabId: state.tabId,
    provider: state.provider,
    running: Boolean(state.running),
    stopRequested: false,
    status: state.status,
    message: state.message,
    currentQuestion: state.currentQuestion || null,
    totalQuestions: state.totalQuestions || null,
    answeredCount: Number(state.answeredCount || 0),
    completedQuestions: Array.isArray(state.completedQuestions) ? state.completedQuestions : [],
    lastAnswer: state.lastAnswer || "",
    lastConfidence: state.lastConfidence ?? null,
    lastError: state.lastError || "",
    startedAt: state.startedAt || Date.now(),
    updatedAt: state.updatedAt || Date.now()
  };
}

function bgWait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function clickAnswer(answerText, tabId, autoNext) {
  const tab = tabId ? { id: tabId } : await getActiveTab();
  const settings = await getSettings();
  await ensureContentScripts(tab.id);
  const response = await sendTabMessage(tab.id, {
    action: "clickAnswer",
    answerText,
    threshold: settings.matchThreshold,
    delay: settings.clickDelay,
    autoNext: Boolean(autoNext),
    nextDelay: settings.nextDelay
  });
  if (!response?.success) {
    return {
      clicked: false,
      error: response?.error || "没有找到匹配答案",
      candidates: response?.candidates || []
    };
  }
  return {
    clicked: true,
    verified: Boolean(response.verified),
    bestEffort: Boolean(response.bestEffort),
    verificationMethod: response.verificationMethod || "",
    elementText: response.elementText,
    matchScore: response.matchScore,
    nextResult: response.nextResult || null
  };
}

async function clickNext(tabId) {
  const tab = tabId ? { id: tabId } : await getActiveTab();
  const settings = await getSettings();
  await ensureContentScripts(tab.id);
  const response = await sendTabMessage(tab.id, {
    action: "clickNext",
    delay: settings.clickDelay
  });
  if (!response?.success) {
    return {
      clicked: false,
      error: response?.error || "未找到下一题按钮"
    };
  }
  return {
    clicked: true,
    elementText: response.elementText,
    method: response.method,
    currentQuestion: response.currentQuestion || null,
    nextQuestion: response.nextQuestion || null,
    totalQuestions: response.totalQuestions || null
  };
}

async function testProvider(provider) {
  const settings = await getSettings();
  ensureProviderReady(settings, provider);
  // Some vision models reject images smaller than 11 pixels in either dimension.
  const testImage = "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAAtSURBVFhH7c6hAQAACMOw/f80+B0AJpVVyTyXHtcBAAAAAAAAAAAAAAAAAAAsl/rw4k5bXakAAAAASUVORK5CYII=";
  await aiClient.query(provider, testImage, settings.apiKeys[provider], "Return ONLY this JSON object: {\"question\":\"test\",\"options\":[\"A. test\"],\"answer\":\"A. test\",\"reasoning\":\"test\",\"confidence\":1}", providerOptions(settings));
  return { message: "测试成功" };
}

function providerOptions(settings) {
  return {
    qwenBackend: settings.qwenBackend,
    localBaseUrl: settings.localBaseUrl,
    localModel: settings.localModel
  };
}

async function ensureContentScripts(tabId) {
  try {
    await sendTabMessage(tabId, { action: "ping" });
  } catch (_error) {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["utils/domMatcher.js", "content.js"]
    });
  }
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) {
    throw new Error("未找到当前标签页");
  }
  return tab;
}

async function getSettings() {
  const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    provider: ["qwen", "local"].includes(stored.provider) ? stored.provider : DEFAULT_SETTINGS.provider,
    enabledProviders: { ...DEFAULT_SETTINGS.enabledProviders, ...(stored.enabledProviders || {}) },
    apiKeys: { ...DEFAULT_SETTINGS.apiKeys, ...(stored.apiKeys || {}) }
  };
}

function ensureProviderReady(settings, provider) {
  if (!["qwen", "local"].includes(provider) || !AI_PROVIDERS[provider]) {
    throw new Error("未知 AI 服务商");
  }
  if (!settings.enabledProviders?.[provider]) {
    throw new Error("该 AI 服务商已被禁用");
  }
  if (provider !== "local" && !settings.apiKeys?.[provider]) {
    throw new Error("请在设置页面配置 API Key");
  }
}

function sendTabMessage(tabId, message) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }
      resolve(response);
    });
  });
}

function friendlyError(error) {
  const message = String(error?.message || "发生未知错误");
  if (message.includes("429") || message.includes("rate")) {
    return "请求频繁，请稍后再试";
  }
  if (message.includes("Failed to fetch") || message.includes("network")) {
    return "网络错误，请稍后重试";
  }
  return message;
}
