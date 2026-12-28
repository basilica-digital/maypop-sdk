class FakeStyle {
  #rules = new Map();
  constructor(onChange) {
    this.onChange = onChange;
  }
  setProperty(name, value, priority = "") {
    this.#rules.set(name, `${value}${priority ? ` !${priority}` : ""}`);
    this.onChange();
  }
  get cssText() {
    return [...this.#rules]
      .map(([name, value]) => `${name}: ${value};`)
      .join(" ");
  }
  set cssText(text) {
    this.#rules.clear();
    for (const rule of text.split(";")) {
      const at = rule.indexOf(":");
      if (at > 0)
        this.#rules.set(rule.slice(0, at).trim(), rule.slice(at + 1).trim());
    }
    this.onChange();
  }
}

class FakeNode {
  constructor(document, tag) {
    this.ownerDocument = document;
    this.tagName = tag;
    this.parentNode = null;
    this.childNodes = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.textContent = "";
    this.dataset = {};
    this.style = new FakeStyle(() => this.isConnected && document.mutated());
  }
  get isConnected() {
    let node = this;
    while (node.parentNode) node = node.parentNode;
    return node === this.ownerDocument.documentElement;
  }
  get hidden() {
    return this.attributes.has("hidden");
  }
  set hidden(value) {
    if (value) this.setAttribute("hidden", "");
    else this.removeAttribute("hidden");
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    this.ownerDocument.mutated();
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  hasAttribute(name) {
    return this.attributes.has(name);
  }
  removeAttribute(name) {
    if (this.attributes.delete(name)) this.ownerDocument.mutated();
  }
  append(...children) {
    for (const child of children) {
      child.remove();
      child.parentNode = this;
      this.childNodes.push(child);
    }
    this.ownerDocument.mutated();
  }
  remove() {
    if (!this.parentNode) return;
    const siblings = this.parentNode.childNodes;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentNode = null;
    this.ownerDocument.mutated();
  }
  attachShadow({ mode }) {
    this.shadowMode = mode;
    this.shadow = new FakeNode(this.ownerDocument, "#shadow-root");
    this.shadow.adoptedStyleSheets = [];
    return this.shadow;
  }
  addEventListener(type, listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  dispatch(type, event = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  click(event = {}) {
    this.dispatch("click", event);
  }
  find(predicate) {
    for (const child of this.childNodes) {
      if (predicate(child)) return child;
      const found = child.find(predicate);
      if (found) return found;
    }
    return null;
  }
  get allText() {
    return [this.textContent, ...this.childNodes.map((c) => c.allText)]
      .filter(Boolean)
      .join(" ");
  }
}

export function fakePage({ withBody = true } = {}) {
  const observers = new Set();
  let pending = false;
  const document = {
    mutated() {
      pending = true;
    },
    createElement: (tag) => new FakeNode(document, tag),
    createElementNS: (_ns, tag) => new FakeNode(document, tag),
    addEventListener(type, listener) {
      if (type === "DOMContentLoaded") document.ready = listener;
    },
    currentScript: null,
  };
  document.documentElement = new FakeNode(document, "html");
  if (withBody) {
    document.body = new FakeNode(document, "body");
    document.documentElement.append(document.body);
  }
  class MutationObserver {
    constructor(callback) {
      this.callback = callback;
    }
    observe() {
      observers.add(this);
    }
    disconnect() {
      observers.delete(this);
    }
  }
  return {
    document,
    MutationObserver,
    flush() {
      for (let round = 0; pending && round < 10; round++) {
        pending = false;
        for (const observer of [...observers]) observer.callback([]);
      }
    },
    badge: () =>
      document.documentElement.find((node) => node.tagName === "maypop-badge"),
  };
}

export class FakeStyleSheet {
  replaceSync(text) {
    this.text = text;
  }
}

export function badgeParts(host) {
  return {
    mark: host.shadow.find((node) => node.tagName === "svg"),
    link: host.shadow.find((node) => node.tagName === "a"),
    close: host.shadow.find((node) => node.tagName === "button"),
    pill: host.shadow.find((node) => node.className?.startsWith("pill")),
    frame: host.shadow.find((node) => node.className?.startsWith("frame")),
  };
}
