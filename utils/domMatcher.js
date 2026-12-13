class DOMTextMatcher {
  constructor(options = {}) {
    this.threshold = Number.isFinite(Number(options.threshold)) ? Number(options.threshold) : 0.5;
  }

  getCandidateElements() {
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
    const nodes = Array.from(document.querySelectorAll(selector));
    const seen = new Set();
    const candidates = [];

    for (const element of nodes) {
      if (!this.isVisible(element)) {
        continue;
      }
      const clickElement = this.getClickableElement(element);
      const text = this.getVisibleText(element, clickElement);
      if (!text) {
        continue;
      }
      const key = `${text}::${this.elementPath(clickElement)}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      candidates.push({
        element: clickElement,
        sourceElement: element,
        text,
        normalizedText: this.normalize(text),
        score: 0
      });
    }
    return candidates;
  }

  findBestMatch(answerText, candidates = this.getCandidateElements()) {
    const answers = Array.isArray(answerText) ? answerText : [answerText];
    let best = null;
    for (const answer of answers) {
      const normalizedAnswer = this.normalize(answer);
      if (!normalizedAnswer) {
        continue;
      }
      for (const candidate of candidates) {
        const score = this.scoreCandidate(normalizedAnswer, candidate.normalizedText);
        if (!best || score > best.score) {
          best = { ...candidate, score, answerText: String(answer) };
        }
      }
    }
    return best && best.score >= this.threshold ? best : null;
  }

  async clickAnswer(element, delayMs = 300) {
    const target = this.getClickableElement(element);
    target.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
    await this.wait(Math.max(300, Number(delayMs) || 300));

    const events = ["pointerdown", "mousedown", "pointerup", "mouseup", "click"];
    const rect = target.getBoundingClientRect();
    const eventOptions = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      button: 0,
      buttons: 1,
      clientX: Math.round(rect.left + rect.width / 2),
      clientY: Math.round(rect.top + rect.height / 2)
    };
    for (const eventName of events) {
      const event = eventName.startsWith("pointer") && typeof PointerEvent !== "undefined"
        ? new PointerEvent(eventName, { ...eventOptions, pointerId: 1, pointerType: "mouse", isPrimary: true })
        : new MouseEvent(eventName, eventOptions);
      target.dispatchEvent(event);
    }
    const needsNativeClick =
      target instanceof HTMLInputElement ||
      target instanceof HTMLSelectElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLLabelElement;
    if (needsNativeClick && typeof target.click === "function") {
      target.click();
    }

    const input = this.findRelatedInput(target);
    if (input) {
      if (input.type === "checkbox" || input.type === "radio") {
        this.setNativeChecked(input, true);
      }
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }
    target.dispatchEvent(new Event("change", { bubbles: true }));
  }

  scoreCandidate(answer, candidate) {
    if (!answer || !candidate) {
      return 0;
    }
    if (answer === candidate) {
      return 1;
    }
    if (candidate.startsWith(answer) || answer.startsWith(candidate)) {
      return 0.92;
    }
    if (candidate.includes(answer) || answer.includes(candidate)) {
      const shorter = Math.min(answer.length, candidate.length);
      const longer = Math.max(answer.length, candidate.length);
      return Math.max(0.72, shorter / Math.max(longer, 1));
    }
    return this.levenshteinSimilarity(answer, candidate);
  }

  levenshteinSimilarity(a, b) {
    const distance = this.levenshteinDistance(a, b);
    const maxLength = Math.max(a.length, b.length, 1);
    return 1 - distance / maxLength;
  }

  levenshteinDistance(a, b) {
    const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
    for (let i = 1; i <= a.length; i += 1) {
      const current = [i];
      for (let j = 1; j <= b.length; j += 1) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        current[j] = Math.min(
          current[j - 1] + 1,
          previous[j] + 1,
          previous[j - 1] + cost
        );
      }
      previous.splice(0, previous.length, ...current);
    }
    return previous[b.length];
  }

  normalize(text) {
    return String(text || "")
      .toLowerCase()
      .replace(/[\s\p{P}\p{S}]+/gu, "");
  }

  getVisibleText(element, clickElement) {
    if (element instanceof HTMLInputElement) {
      const label = this.findAssociatedLabel(element);
      const aria = element.getAttribute("aria-label") || element.getAttribute("title") || "";
      const parentText = element.closest("label, li, .option, [class*='choice' i], [class*='answer' i]")?.innerText || "";
      return this.cleanText(label?.innerText || parentText || aria || element.value || clickElement?.innerText || "");
    }
    return this.cleanText(
      element.innerText ||
      element.textContent ||
      element.getAttribute("aria-label") ||
      element.getAttribute("title") ||
      ""
    );
  }

  getClickableElement(element) {
    const answerLabelElement = element.closest?.(".options-w p[data-a-label], p[ref='answerclick']");
    if (answerLabelElement) {
      return answerLabelElement;
    }
    if (element instanceof HTMLInputElement && ["radio", "checkbox"].includes(element.type)) {
      return this.isVisible(element) ? element : this.findAssociatedLabel(element) || element;
    }
    const input = element.querySelector?.("input[type='radio'], input[type='checkbox']");
    if (input) {
      return this.isVisible(input) ? input : input.closest("label") || element;
    }
    return element.closest("button, label, li, .option, [class*='choice' i], [class*='answer' i]") || element;
  }

  findRelatedInput(element) {
    if (element instanceof HTMLInputElement && ["radio", "checkbox"].includes(element.type)) {
      return element;
    }
    const nested = element.querySelector?.("input[type='radio'], input[type='checkbox']");
    if (nested) {
      return nested;
    }
    if (element instanceof HTMLLabelElement && element.htmlFor) {
      const escaped = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(element.htmlFor) : element.htmlFor.replace(/"/g, '\\"');
      return document.getElementById(element.htmlFor) || document.querySelector(`input[id="${escaped}"]`);
    }
    return null;
  }

  setNativeChecked(input, checked) {
    const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "checked");
    if (descriptor?.set) {
      descriptor.set.call(input, checked);
    } else {
      input.checked = checked;
    }
  }

  findAssociatedLabel(input) {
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

  isVisible(element) {
    const style = window.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.visibility !== "hidden" &&
      style.display !== "none" &&
      Number(style.opacity) !== 0 &&
      rect.width > 0 &&
      rect.height > 0;
  }

  cleanText(text) {
    return String(text || "").replace(/\s+/g, " ").trim();
  }

  elementPath(element) {
    const rect = element.getBoundingClientRect();
    return `${element.tagName}:${Math.round(rect.left)}:${Math.round(rect.top)}:${Math.round(rect.width)}:${Math.round(rect.height)}`;
  }

  wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
