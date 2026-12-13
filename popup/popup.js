const DEFAULT_POPUP_SETTINGS = {
  provider: "qwen"
};

const elements = {
  providerSelect: document.getElementById("providerSelect"),
  providerHint: document.getElementById("providerHint"),
  autoQuizToggle: document.getElementById("autoQuizToggle"),
  status: document.getElementById("status"),
  progressText: document.getElementById("progressText"),
  answerText: document.getElementById("answerText"),
  confidenceText: document.getElementById("confidenceText"),
  warningText: document.getElementById("warningText"),
  openOptions: document.getElementById("openOptions")
};

let currentTabId = null;
let pollTimer = null;
let isRunning = false;

initPopup();

async function initPopup() {
  const settings = await chrome.storage.sync.get(DEFAULT_POPUP_SETTINGS);
  elements.providerSelect.value = ["local", "qwen"].includes(settings.provider) ? settings.provider : "qwen";
  setProviderHint();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTabId = tab?.id || null;

  elements.providerSelect.addEventListener("change", saveProvider);
  elements.autoQuizToggle.addEventListener("click", toggleAutoQuiz);
  elements.openOptions.addEventListener("click", () => chrome.runtime.openOptionsPage());

  await refreshAutomationStatus();
  startPolling();
}

async function toggleAutoQuiz() {
  if (!currentTabId) {
    setStatus("未找到当前标签页", "error");
    return;
  }

  elements.autoQuizToggle.disabled = true;
  try {
    if (isRunning) {
      const response = await chrome.runtime.sendMessage({
        action: "stopAutoQuiz",
        tabId: currentTabId
      });
      renderAutomation(response.automation);
    } else {
      await saveProvider();
      resetInfo();
      setStatus("正在启动自动答题...", "loading");
      const response = await chrome.runtime.sendMessage({
        action: "startAutoQuiz",
        provider: elements.providerSelect.value,
        tabId: currentTabId
      });
      renderAutomation(response.automation);
    }
  } catch (error) {
    setStatus(error.message || "操作失败", "error");
  } finally {
    elements.autoQuizToggle.disabled = false;
  }
}

async function refreshAutomationStatus() {
  if (!currentTabId) {
    return;
  }
  try {
    const response = await chrome.runtime.sendMessage({
      action: "getAutomationStatus",
      tabId: currentTabId
    });
    renderAutomation(response.automation);
  } catch (_error) {
    // Keep the popup usable while the background worker wakes up.
  }
}

function startPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
  }
  pollTimer = setInterval(refreshAutomationStatus, 1000);
}

async function saveProvider() {
  await chrome.storage.sync.set({ provider: elements.providerSelect.value });
  setProviderHint();
}

function renderAutomation(automation = {}) {
  isRunning = Boolean(automation.running);
  elements.autoQuizToggle.textContent = isRunning ? "停止答题" : "开始答题";
  elements.autoQuizToggle.classList.toggle("danger", isRunning);
  elements.providerSelect.disabled = isRunning;

  const statusType = statusTypeFromAutomation(automation.status);
  setStatus(automation.message || "空闲", statusType);

  const answered = Number(automation.answeredCount || 0);
  const current = automation.currentQuestion ? `当前第 ${automation.currentQuestion} 题` : "当前题未知";
  const total = automation.totalQuestions ? `共 ${automation.totalQuestions} 题` : "总题数未知";
  elements.progressText.textContent = `${current}，${total}，已处理 ${answered} 题`;
  elements.answerText.textContent = automation.lastAnswer || "-";
  elements.confidenceText.textContent = automation.lastConfidence == null
    ? ""
    : `置信度 ${toPercent(automation.lastConfidence)}%`;
  elements.warningText.textContent = automation.lastError || "";
}

function statusTypeFromAutomation(status) {
  if (status === "running" || status === "starting") {
    return "loading";
  }
  if (status === "complete") {
    return "success";
  }
  if (status === "error") {
    return "error";
  }
  if (status === "stopped") {
    return "warning";
  }
  return "idle";
}

function resetInfo() {
  elements.progressText.textContent = "准备中";
  elements.answerText.textContent = "-";
  elements.confidenceText.textContent = "";
  elements.warningText.textContent = "";
}

function setProviderHint() {
  const label = elements.providerSelect.selectedOptions[0]?.textContent || "AI 服务商";
  elements.providerHint.textContent = `当前服务商：${label}`;
}

function setStatus(text, type) {
  elements.status.textContent = text;
  elements.status.className = `status ${type || "idle"}`;
}

function toPercent(confidence) {
  return Math.round(Number(confidence || 0) * 100);
}
