const DEFAULT_OPTIONS = {
  autoNext: true,
  clickDelay: 800,
  nextDelay: 1000,
  matchThreshold: 0.5,
  qwenBackend: "compatible",
  localBaseUrl: "http://127.0.0.1:1234/v1",
  localModel: "qwen/qwen3.5-9b",
  enabledProviders: {
    local: true,
    qwen: true
  },
  apiKeys: {
    local: "",
    qwen: ""
  }
};

const providerCards = Array.from(document.querySelectorAll(".provider-card"));
const autoNext = document.getElementById("autoNext");
const clickDelay = document.getElementById("clickDelay");
const nextDelay = document.getElementById("nextDelay");
const matchThreshold = document.getElementById("matchThreshold");
const qwenBackend = document.getElementById("qwenBackend");
const localBaseUrl = document.getElementById("localBaseUrl");
const localModel = document.getElementById("localModel");
const saveButton = document.getElementById("save");
const saveStatus = document.getElementById("saveStatus");

initOptions();

async function initOptions() {
  const settings = await chrome.storage.sync.get(DEFAULT_OPTIONS);
  autoNext.checked = Boolean(settings.autoNext);
  clickDelay.value = settings.clickDelay;
  nextDelay.value = settings.nextDelay;
  matchThreshold.value = settings.matchThreshold;
  qwenBackend.value = settings.qwenBackend === "dashscope" ? "dashscope" : "compatible";
  localBaseUrl.value = settings.localBaseUrl;
  localModel.value = settings.localModel || DEFAULT_OPTIONS.localModel;
  for (const card of providerCards) {
    const provider = card.dataset.provider;
    card.querySelector(".enabled").checked = Boolean(settings.enabledProviders?.[provider] ?? DEFAULT_OPTIONS.enabledProviders[provider]);
    card.querySelector(".api-key").value = settings.apiKeys?.[provider] || "";
    card.querySelector(".test").addEventListener("click", () => testProvider(card));
  }
  saveButton.addEventListener("click", saveOptions);
}

async function saveOptions() {
  saveButton.disabled = true;
  saveStatus.textContent = "";
  try {
    const settings = collectSettings();
    await chrome.storage.sync.set(settings);
    saveStatus.textContent = "保存成功";
    setTimeout(() => {
      saveStatus.textContent = "";
    }, 1800);
  } finally {
    saveButton.disabled = false;
  }
}

async function testProvider(card) {
  const provider = card.dataset.provider;
  const button = card.querySelector(".test");
  const status = card.querySelector(".test-status");
  await saveOptions();
  button.disabled = true;
  status.className = "test-status";
  status.textContent = "测试中...";
  try {
    const response = await chrome.runtime.sendMessage({ action: "testProvider", provider });
    if (!response?.success) {
      throw new Error(response?.error || "测试失败");
    }
    status.textContent = response.message || "测试成功";
    status.className = "test-status ok";
  } catch (error) {
    status.textContent = error.message || "测试失败";
    status.className = "test-status error";
  } finally {
    button.disabled = false;
  }
}

function collectSettings() {
  const enabledProviders = {};
  const apiKeys = {};
  for (const card of providerCards) {
    const provider = card.dataset.provider;
    enabledProviders[provider] = card.querySelector(".enabled").checked;
    apiKeys[provider] = card.querySelector(".api-key").value.trim();
  }
  return {
    autoNext: autoNext.checked,
    clickDelay: clampNumber(clickDelay.value, 800, 300, 10000),
    nextDelay: clampNumber(nextDelay.value, 1000, 500, 10000),
    matchThreshold: clampNumber(matchThreshold.value, 0.5, 0, 1),
    qwenBackend: qwenBackend.value,
    localBaseUrl: localBaseUrl.value.trim(),
    localModel: localModel.value.trim(),
    enabledProviders,
    apiKeys
  };
}

function clampNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, number));
}
