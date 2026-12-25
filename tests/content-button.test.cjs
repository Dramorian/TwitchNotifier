const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const flush = () => new Promise((resolve) => setImmediate(resolve));
const quietConsole = { log() {}, warn() {}, error() {} };

class Clock {
  now = 0;
  nextId = 0;
  timers = new Map();

  setTimeout = (callback, delay) => {
    const id = ++this.nextId;
    this.timers.set(id, { callback, at: this.now + delay });
    return id;
  };

  clearTimeout = (id) => this.timers.delete(id);

  async advance(milliseconds) {
    const target = this.now + milliseconds;
    await flush();
    for (;;) {
      const next = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, timer] = next;
      this.now = timer.at;
      this.timers.delete(id);
      timer.callback();
      await flush();
    }
    this.now = target;
    await flush();
  }
}

// Minimal content-script harness: a header row with a Bits template button
// and a Subscribe button, plus callback-style chrome.storage. The fake
// elements implement just the DOM surface content.js uses.
function contentScript({
  pathname = '/bysammi',
  tracked = [],
  bitsLabelText = 'Bits: 29% off',
} = {}) {
  const clock = new Clock();
  let stored = { twitchStreams: [...tracked] };
  const storageSets = [];
  let activeElement = null;

  function element(tag) {
    const el = {
      tagName: String(tag).toUpperCase(),
      children: [],
      parentElement: null,
      attributes: {},
      className: '',
      textContent: '',
      innerHTML: '',
      firstElementChild: null,
      listeners: {},
      setAttribute(name, value) {
        this.attributes[name] = String(value);
      },
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this.attributes, name)
          ? this.attributes[name]
          : null;
      },
      removeAttribute(name) {
        delete this.attributes[name];
      },
      appendChild(child) {
        child.parentElement = this;
        this.children.push(child);
        this.firstElementChild = this.children[0] || null;
        return child;
      },
      insertBefore(child, anchor) {
        child.parentElement = this;
        const index = anchor ? this.children.indexOf(anchor) : -1;
        if (index >= 0) {
          this.children.splice(index, 0, child);
        } else {
          this.children.push(child);
        }
        this.firstElementChild = this.children[0] || null;
        return child;
      },
      replaceWith(node) {
        const parent = this.parentElement;
        if (!parent) return;
        const index = parent.children.indexOf(this);
        node.parentElement = parent;
        parent.children.splice(index, 1, node);
        parent.firstElementChild = parent.children[0] || null;
        this.parentElement = null;
      },
      remove() {
        const parent = this.parentElement;
        if (!parent) return;
        const index = parent.children.indexOf(this);
        if (index >= 0) parent.children.splice(index, 1);
        parent.firstElementChild = parent.children[0] || null;
        this.parentElement = null;
      },
      contains(node) {
        if (node === this) return true;
        return this.children.some((child) => child.contains(node));
      },
      addEventListener(name, fn) {
        (this.listeners[name] = this.listeners[name] || []).push(fn);
      },
      focus() {
        activeElement = this;
      },
      querySelector(selector) {
        return query(this, selector, false);
      },
      querySelectorAll(selector) {
        const found = [];
        collect(this, selector, found);
        return found;
      },
      cloneNode(deep = true) {
        const copy = element(this.tagName.toLowerCase());
        copy.attributes = { ...this.attributes };
        copy.className = this.className;
        copy.textContent = this.textContent;
        copy.innerHTML = this.innerHTML;
        if (deep) {
          for (const child of this.children) {
            copy.appendChild(child.cloneNode(true));
          }
        }
        return copy;
      },
    };
    return el;
  }

  function matches(el, selector) {
    if (selector.startsWith('[data-a-target="')) {
      return (
        el.getAttribute('data-a-target') ===
        selector.slice('[data-a-target="'.length, -2)
      );
    }
    if (selector.startsWith('[data-target="')) {
      return (
        el.getAttribute('data-target') ===
        selector.slice('[data-target="'.length, -2)
      );
    }
    if (selector === '[data-twitchnotifier-wrapper]') {
      return el.getAttribute('data-twitchnotifier-wrapper') === 'true';
    }
    if (selector === '[data-twitchnotifier-button]') {
      return el.getAttribute('data-twitchnotifier-button') === 'true';
    }
    if (selector === '[data-twitchnotifier-label]') {
      return el.getAttribute('data-twitchnotifier-label') === 'true';
    }
    if (selector === '[data-twitchnotifier-dialog]') {
      return el.getAttribute('data-twitchnotifier-dialog') === 'true';
    }
    if (selector === '[role="dialog"]') {
      return el.getAttribute('role') === 'dialog';
    }
    if (selector === '[data-twitchnotifier-dialog-cancel]') {
      return el.getAttribute('data-twitchnotifier-dialog-cancel') === 'true';
    }
    if (selector === '[data-twitchnotifier-dialog-confirm]') {
      return el.getAttribute('data-twitchnotifier-dialog-confirm') === 'true';
    }
    if (selector === '[data-a-target="tw-core-button-label-text"]') {
      return el.getAttribute('data-a-target') === 'tw-core-button-label-text';
    }
    if (selector === 'button') {
      return el.tagName === 'BUTTON';
    }
    if (selector === 'svg') {
      return el.tagName === 'SVG';
    }
    if (selector === 'path') {
      return el.tagName === 'PATH';
    }
    if (selector === '[class*="ScCoreButtonLabel"]') {
      return String(el.className).includes('ScCoreButtonLabel');
    }
    if (selector === '[class*="Layout"]') {
      return String(el.className).includes('Layout');
    }
    return false;
  }

  function collect(el, selector, found) {
    for (const child of el.children) {
      if (matches(child, selector)) found.push(child);
      collect(child, selector, found);
    }
  }

  function query(el, selector, includeSelf) {
    if (includeSelf && matches(el, selector)) return el;
    for (const child of el.children) {
      if (matches(child, selector)) return child;
      const nested = query(child, selector, false);
      if (nested) return nested;
    }
    return null;
  }

  function makeButton({ target, labelText, withChevron = false }) {
    const button = element('button');
    button.className = 'ScCoreButton-sc-ocjdkq-0 jRpFkX';
    button.setAttribute('data-a-target', target);
    const labelWrap = element('div');
    labelWrap.className = 'ScCoreButtonLabel-sc-s7h2b7-0 bfhate';
    const iconWrap = element('div');
    iconWrap.className = 'Layout-sc-1xcs6mc-0 bPLZqY';
    const svg = element('svg');
    svg.innerHTML = '<path d="original"></path>';
    iconWrap.appendChild(svg);
    labelWrap.appendChild(iconWrap);
    if (labelText !== null) {
      const label = element('div');
      label.setAttribute('data-a-target', 'tw-core-button-label-text');
      label.className = 'Layout-sc-1xcs6mc-0 zdujK';
      const inner = element('div');
      inner.className = 'Layout-sc-1xcs6mc-0 cosYiS';
      inner.textContent = labelText;
      label.appendChild(inner);
      labelWrap.appendChild(label);
    }
    if (withChevron) {
      const chevron = element('div');
      chevron.className = 'Layout-sc-1xcs6mc-0 bPLZqY';
      chevron.appendChild(element('svg'));
      labelWrap.appendChild(chevron);
    }
    button.appendChild(labelWrap);
    return button;
  }

  // Header row: [Bits group] [Gift+Subscribe group], mirroring the live
  // channel-header-right structure.
  const headerRight = element('div');
  headerRight.setAttribute('data-target', 'channel-header-right');

  const bitsGroup = element('div');
  bitsGroup.className = 'Layout-sc-1xcs6mc-0 hcTowp';
  const bitsButton = makeButton({
    target: 'top-nav-get-bits-button',
    labelText: bitsLabelText,
  });
  bitsGroup.appendChild(bitsButton);

  const subGroup = element('div');
  subGroup.className = 'Layout-sc-1xcs6mc-0 dbwBNW';
  const giftButton = makeButton({
    target: 'gift-button',
    labelText: '35% off Gift Subs',
    withChevron: true,
  });
  const subscribeButton = makeButton({
    target: 'subscribe-button',
    labelText: 'Subscribe',
    withChevron: true,
  });
  subGroup.appendChild(giftButton);
  subGroup.appendChild(subscribeButton);

  headerRight.appendChild(bitsGroup);
  headerRight.appendChild(subGroup);

  const documentRoot = element('html');
  const body = element('body');
  documentRoot.appendChild(body);
  body.appendChild(headerRight);

  const documentStub = {
    documentElement: documentRoot,
    body,
    get activeElement() {
      return activeElement;
    },
    set activeElement(value) {
      activeElement = value;
    },
    querySelector: (selector) => query(documentRoot, selector, false),
    querySelectorAll: (selector) => documentRoot.querySelectorAll(selector),
    createElement: (tag) => element(tag),
    createElementNS: (namespace, tag) => element(tag),
    contains: (node) => documentRoot.contains(node),
  };

  const chrome = {
    storage: {
      sync: {
        get: (key, callback) => callback({ ...stored }),
        set: (data, callback) => {
          storageSets.push(JSON.parse(JSON.stringify(data)));
          stored = { ...stored, ...data };
          if (callback) callback();
        },
      },
      onChanged: { addListener() {} },
    },
  };

  const context = vm.createContext({
    console: quietConsole,
    document: documentStub,
    chrome,
    location: { pathname },
    alert() {
      throw new Error('native alert must not be used');
    },
    confirm() {
      throw new Error('native confirm must not be used');
    },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: () => 1,
    clearInterval() {},
  });
  vm.runInContext(
    fs.readFileSync(path.join(root, 'extension/scripts/content.js'), 'utf8'),
    context
  );

  const injectedButton = () =>
    documentStub.querySelector('[data-twitchnotifier-button]');
  const injectedWrapper = () =>
    documentStub.querySelector('[data-twitchnotifier-wrapper]');
  const labelTextOf = (button) => {
    const marked = button.querySelector('[data-twitchnotifier-label]');
    if (marked) return marked.textContent;
    const label = button.querySelector(
      '[data-a-target="tw-core-button-label-text"]'
    );
    return label ? label.children[0].textContent : null;
  };
  const injectedDialog = () =>
    documentStub.querySelector('[data-twitchnotifier-dialog]');
  const dialogCancel = () =>
    documentStub.querySelector('[data-twitchnotifier-dialog-cancel]');
  const dialogConfirm = () =>
    documentStub.querySelector('[data-twitchnotifier-dialog-confirm]');
  const click = (target) =>
    target.listeners.click[0]({
      preventDefault() {},
      stopPropagation() {},
    });

  return {
    context,
    clock,
    document: documentStub,
    headerRight,
    bitsGroup,
    subGroup,
    injectedButton,
    injectedWrapper,
    injectedDialog,
    dialogCancel,
    dialogConfirm,
    click,
    labelTextOf,
    storageSets,
    getStored: () => stored,
    setPathname: (next) => {
      context.location.pathname = next;
    },
  };
}

test('channel login is taken from the first path segment only', () => {
  const app = contentScript({ pathname: '/bysammi' });
  const login = vm.runInContext('getChannelLogin()', app.context);
  assert.equal(login, 'bysammi');
});

test('channel login works on live/about sub-paths and is lowercased', () => {
  const app = contentScript({ pathname: '/BySammi/live' });
  assert.equal(vm.runInContext('getChannelLogin()', app.context), 'bysammi');
  app.setPathname('/BySammi/about');
  assert.equal(vm.runInContext('getChannelLogin()', app.context), 'bysammi');
});

test('non-channel routes and invalid logins yield no button target', () => {
  const app = contentScript({ pathname: '/directory' });
  assert.equal(vm.runInContext('getChannelLogin()', app.context), null);
  app.setPathname('/');
  assert.equal(vm.runInContext('getChannelLogin()', app.context), null);
  app.setPathname('/not a login!');
  assert.equal(vm.runInContext('getChannelLogin()', app.context), null);
  app.setPathname('/_leading_underscore');
  assert.equal(vm.runInContext('getChannelLogin()', app.context), null);
});

test('button is the first item in the native header row', () => {
  const app = contentScript({ pathname: '/bysammi' });
  const button = app.injectedButton();
  assert.ok(button, 'expected an injected button');
  assert.equal(button.getAttribute('data-a-target'), null);
  assert.match(button.className, /ScCoreButton-sc-ocjdkq-0/);
  assert.match(button.className, /twitchnotifier-button/);
  assert.equal(app.labelTextOf(button), 'Notify');
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  assert.match(button.getAttribute('aria-label'), /bysammi/);

  // Same row: the extension control is the direct first child, before Follow,
  // Bits, Gift, and Subscribe.
  const wrapper = app.injectedWrapper();
  assert.ok(wrapper, 'expected an injected wrapper');
  assert.equal(wrapper.parentElement, app.headerRight);
  assert.equal(app.headerRight.children[0], wrapper);
  assert.ok(
    app.headerRight.children.indexOf(wrapper) <
      app.headerRight.children.indexOf(app.bitsGroup)
  );
});

test('injection is idempotent and does not duplicate on re-ensure', () => {
  const app = contentScript({ pathname: '/bysammi' });
  vm.runInContext('ensureButton()', app.context);
  vm.runInContext('ensureButton()', app.context);
  const wrappers = app.headerRight.querySelectorAll(
    '[data-twitchnotifier-wrapper]'
  );
  assert.equal(wrappers.length, 1);
});

test('tracked channels render as Tracking with the check icon', () => {
  const app = contentScript({ pathname: '/bysammi', tracked: ['bysammi'] });
  const button = app.injectedButton();
  assert.equal(app.labelTextOf(button), 'Tracking');
  assert.equal(button.getAttribute('aria-pressed'), 'true');
  const path = button.querySelector('path');
  assert.match(path.getAttribute('d'), /M9 16\.17/);
});

test('an icon-only native template keeps its icon and gains a label', () => {
  const app = contentScript({ bitsLabelText: null });
  const button = app.injectedButton();
  assert.ok(button);
  assert.equal(app.labelTextOf(button), 'Notify');
  assert.ok(button.querySelector('svg'));

  app.click(button);
  assert.equal(app.labelTextOf(button), 'Tracking');
  assert.match(button.querySelector('path').getAttribute('d'), /M9 16\.17/);
});

test('a cloned header cannot leave duplicate injected controls', () => {
  const app = contentScript();
  const original = app.injectedWrapper();
  const duplicate = original.cloneNode(true);
  app.headerRight.appendChild(duplicate);

  vm.runInContext('ensureButton()', app.context);

  assert.equal(
    app.headerRight.querySelectorAll('[data-twitchnotifier-wrapper]').length,
    1
  );
  assert.equal(
    app.headerRight.querySelectorAll('[data-twitchnotifier-button]').length,
    1
  );
  assert.equal(app.injectedWrapper(), original);
});

test('a stale channel state update cannot overwrite the current channel', () => {
  const app = contentScript();
  app.setPathname('/lirik');
  vm.runInContext('ensureButton()', app.context);
  const button = app.injectedButton();
  assert.equal(app.labelTextOf(button), 'Notify');

  vm.runInContext(
    `updateButtonState(document.querySelector('[data-twitchnotifier-button]'), 'bysammi', ['bysammi'])`,
    app.context
  );
  assert.equal(app.labelTextOf(button), 'Notify');
  assert.match(button.getAttribute('aria-label'), /lirik/);
});

test('adding tracks immediately and removing uses a custom confirmation', () => {
  const app = contentScript({ pathname: '/bysammi' });
  const button = app.injectedButton();
  assert.equal(app.labelTextOf(button), 'Notify');

  app.click(button);
  assert.deepEqual(Array.from(app.getStored().twitchStreams), ['bysammi']);
  assert.equal(app.labelTextOf(button), 'Tracking');
  assert.equal(app.injectedDialog(), null);

  app.click(button);
  assert.deepEqual(Array.from(app.getStored().twitchStreams), ['bysammi']);
  assert.ok(app.injectedDialog());
  assert.equal(
    app
      .injectedDialog()
      .querySelector('[role="dialog"]')
      .getAttribute('aria-modal'),
    'true'
  );
  assert.equal(app.dialogCancel().textContent, 'Cancel');
  assert.equal(app.dialogConfirm().textContent, 'Remove');

  app.click(app.dialogCancel());
  assert.equal(app.injectedDialog(), null);
  assert.deepEqual(Array.from(app.getStored().twitchStreams), ['bysammi']);
  assert.equal(app.labelTextOf(button), 'Tracking');

  app.click(button);
  app.click(app.dialogConfirm());
  assert.equal(app.injectedDialog(), null);
  assert.deepEqual(Array.from(app.getStored().twitchStreams), []);
  assert.equal(app.labelTextOf(button), 'Notify');
});

test('confirming removal untracks only the current channel', () => {
  const app = contentScript({
    pathname: '/bysammi',
    tracked: ['bysammi', 'lirik'],
  });
  const button = app.injectedButton();
  app.click(button);
  assert.deepEqual(Array.from(app.getStored().twitchStreams), [
    'bysammi',
    'lirik',
  ]);

  app.click(app.dialogConfirm());
  assert.deepEqual(Array.from(app.getStored().twitchStreams), ['lirik']);
});

test('no button is injected on non-channel pages', () => {
  const app = contentScript({ pathname: '/directory' });
  assert.equal(app.injectedButton(), null);
});

test('navigating to another channel re-targets the same button', () => {
  const app = contentScript({ pathname: '/bysammi', tracked: ['lirik'] });
  const before = app.injectedButton();
  assert.equal(app.labelTextOf(before), 'Notify');

  app.setPathname('/lirik');
  vm.runInContext('ensureButton()', app.context);

  const after = app.injectedButton();
  assert.equal(after, before);
  assert.equal(app.labelTextOf(after), 'Tracking');
  assert.match(after.getAttribute('aria-label'), /lirik/);
});

test('manifest registers the content script for twitch channel pages', () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(root, 'extension/manifest.json'), 'utf8')
  );
  assert.ok(Array.isArray(manifest.content_scripts));
  assert.equal(manifest.content_scripts.length, 1);
  const [entry] = manifest.content_scripts;
  assert.ok(entry.matches.some((m) => m.includes('twitch.tv')));
  assert.deepEqual(entry.js, ['scripts/content.js']);
  assert.deepEqual(entry.css, ['styles/content.css']);
  assert.ok(fs.existsSync(path.join(root, 'extension/scripts/content.js')));
  assert.ok(fs.existsSync(path.join(root, 'extension/styles/content.css')));
});
