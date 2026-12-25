// Twitch channel-page button: track/untrack the current streamer with
// TwitchNotifier without opening the popup. The control is inserted as the
// first item in [data-target="channel-header-right"]. It shallow-clones a
// native secondary button for Twitch's visual classes, then uses a small,
// clean content tree and extension CSS so Twitch's React layout cannot
// squeeze or clip it.
//
// Adding a channel happens immediately. Removing a tracked channel opens an
// in-page confirmation dialog instead of using alert()/confirm(). The list is
// stored in chrome.storage.sync `twitchStreams`, which the background worker
// already watches through its storage.onChanged listener.

const TWITCH_LOGIN = /^[a-z0-9][a-z0-9_]{0,24}$/;
const isValidTwitchLogin = (value) =>
  typeof value === 'string' && TWITCH_LOGIN.test(value.trim().toLowerCase());

// First path segments that are Twitch routes, not channel logins. The
// presence of [data-target="channel-header-right"] is the primary guard
// (non-channel pages don't render it); this list is belt-and-braces so a
// route can never be mistaken for a channel.
const RESERVED_CHANNELS = new Set([
  'about',
  'admin',
  'ads',
  'advertise',
  'api',
  'apps',
  'bits',
  'blog',
  'brand',
  'brands',
  'browse',
  'business',
  'campaign',
  'campaigns',
  'careers',
  'career',
  'category',
  'channel',
  'channelpoints',
  'checkout',
  'clips',
  'collections',
  'community',
  'contact',
  'copyright',
  'create',
  'creator',
  'creators',
  'dashboard',
  'dev',
  'developers',
  'directory',
  'dmca',
  'download',
  'drops',
  'edit',
  'esports',
  'events',
  'extensions',
  'feedback',
  'following',
  'friends',
  'game',
  'games',
  'gift',
  'gifts',
  'go',
  'guidelines',
  'help',
  'highlights',
  'hiring',
  'host',
  'hosts',
  'inventory',
  'jobs',
  'legal',
  'live',
  'login',
  'loot',
  'merch',
  'messages',
  'mobile',
  'mod',
  'mods',
  'moderation',
  'music',
  'notifications',
  'partner',
  'payouts',
  'poll',
  'polls',
  'prediction',
  'predictions',
  'press',
  'prime',
  'privacy',
  'profile',
  'raid',
  'raids',
  'redeem',
  'redeemable',
  'rewards',
  'safety',
  'search',
  'security',
  'settings',
  'shop',
  'signup',
  'sponsored',
  'squad',
  'status',
  'store',
  'streamer',
  'streamers',
  'subscriptions',
  'support',
  'survey',
  'system',
  'team',
  'teams',
  'terms',
  'turbo',
  'user',
  'users',
  'videos',
  'vod',
  'vods',
  'wallet',
  'watch',
]);

const HEADER_SELECTOR = '[data-target="channel-header-right"]';
const WRAPPER_SELECTOR = '[data-twitchnotifier-wrapper]';
const BUTTON_SELECTOR = '[data-twitchnotifier-button]';
const DIALOG_SELECTOR = '[data-twitchnotifier-dialog]';
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

const removeInjectedControls = () => {
  document.querySelectorAll(WRAPPER_SELECTOR).forEach((wrapper) => {
    wrapper.remove();
  });
  document.querySelectorAll(BUTTON_SELECTOR).forEach((button) => {
    button.remove();
  });
};

// Filled 24x24 icons match the visual language of Twitch's own header icons.
const ICON_BELL =
  'M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.07-1.63-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.64 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z';
const ICON_CHECK = 'M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z';

let currentLogin = null;
let ensureTimer = null;
let activeDialog = null;

const getChannelLogin = (pathname) => {
  const path =
    typeof pathname === 'string'
      ? pathname
      : typeof location !== 'undefined' && location.pathname
        ? location.pathname
        : '';
  const segments = String(path).split('/').filter(Boolean);
  if (segments.length === 0) {
    return null;
  }

  const candidate = segments[0].trim().toLowerCase();
  if (!isValidTwitchLogin(candidate) || RESERVED_CHANNELS.has(candidate)) {
    return null;
  }

  return candidate;
};

const normalizeTrackedList = (stored) => {
  if (!Array.isArray(stored)) {
    return [];
  }

  return Array.from(
    new Set(
      stored
        .filter(isValidTwitchLogin)
        .map((value) => value.trim().toLowerCase())
    )
  );
};

const findHeaderRight = () => {
  if (typeof document === 'undefined' || !document.querySelector) {
    return null;
  }

  return document.querySelector(HEADER_SELECTOR);
};

// Prefer a secondary (grey) button with icon+text as the visual template —
// Bits first (no trailing chevron), then Gift. Never clone Subscribe: it's
// the primary purple button and our control must not compete with it.
const findTemplateButton = (headerRight) => {
  const preferred = [
    '[data-a-target="top-nav-get-bits-button"]',
    '[data-a-target="gift-button"]',
  ];

  for (const selector of preferred) {
    const button = headerRight.querySelector(selector);
    if (button) {
      return button;
    }
  }

  const buttons = headerRight.querySelectorAll('button');
  for (const button of buttons) {
    if (
      button.getAttribute('data-a-target') !== 'subscribe-button' &&
      button.querySelector('[data-a-target="tw-core-button-label-text"]')
    ) {
      return button;
    }
  }

  for (const button of buttons) {
    if (button.getAttribute('data-a-target') !== 'subscribe-button') {
      return button;
    }
  }

  return null;
};

const createSvgIcon = (pathD) => {
  const svg = document.createElementNS(SVG_NAMESPACE, 'svg');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');

  const path = document.createElementNS(SVG_NAMESPACE, 'path');
  path.setAttribute('d', pathD);
  svg.appendChild(path);
  return svg;
};

// Shallow-cloning keeps Twitch's native button classes (including its theme
// colors) without copying Twitch's nested layout or React identity attributes.
// The replacement content tree is intentionally small and extension-owned.
const createButton = (templateButton) => {
  const button = templateButton
    ? templateButton.cloneNode(false)
    : document.createElement('button');
  const nativeClasses = String(button.className || '')
    .split(/\s+/)
    .filter((className) => className && !className.startsWith('InjectLayout-'));
  button.className = nativeClasses
    .concat(
      'twitchnotifier-button',
      templateButton ? '' : 'twitchnotifier-fallback-button'
    )
    .filter(Boolean)
    .join(' ');

  [
    'data-a-target',
    'data-test-selector',
    'data-a-selector',
    'aria-expanded',
    'aria-controls',
    'aria-haspopup',
    'aria-disabled',
    'disabled',
    'onclick',
    'id',
    'name',
    'form',
    'popovertarget',
    'popovertargetaction',
  ].forEach((attribute) => button.removeAttribute(attribute));
  button.removeAttribute('style');
  button.setAttribute('type', 'button');
  button.setAttribute('data-twitchnotifier-button', 'true');

  const content = document.createElement('span');
  content.className = 'twitchnotifier-button-content';

  const icon = document.createElement('span');
  icon.className = 'twitchnotifier-icon';
  icon.appendChild(createSvgIcon(ICON_BELL));

  const label = document.createElement('span');
  label.className = 'twitchnotifier-label';
  label.setAttribute('data-twitchnotifier-label', 'true');
  label.textContent = 'Notify';

  content.appendChild(icon);
  content.appendChild(label);
  button.appendChild(content);
  return button;
};

const createButtonWrapper = (templateButton) => {
  const wrapper = document.createElement('div');
  wrapper.className = 'twitchnotifier-wrapper';
  wrapper.setAttribute('data-twitchnotifier-wrapper', 'true');
  wrapper.appendChild(createButton(templateButton));
  return wrapper;
};

// Always put the extension control first. In particular, do not clone a
// Twitch Layout group: those groups can have flex-grow/width rules that made
// the old injected control shrink between Bits and Gift.
const insertWrapper = (headerRight, wrapper) => {
  const firstChild = headerRight.firstElementChild;
  if (firstChild && firstChild !== wrapper) {
    headerRight.insertBefore(wrapper, firstChild);
  } else if (!firstChild) {
    headerRight.appendChild(wrapper);
  }
};

const setButtonIcon = (button, tracked) => {
  const pathD = tracked ? ICON_CHECK : ICON_BELL;
  const path = button.querySelector('path');
  if (path) {
    path.setAttribute('d', pathD);
    return;
  }

  // This is only a fallback for an unexpected template without a path.
  const svg = button.querySelector('svg');
  if (svg) {
    svg.innerHTML = `<path d="${pathD}"></path>`;
  }
};

const setButtonLabel = (button, tracked, login) => {
  const target =
    button.querySelector('[data-twitchnotifier-label]') ||
    button.querySelector('[data-a-target="tw-core-button-label-text"]');
  if (target) {
    target.textContent = tracked ? 'Tracking' : 'Notify';
  }

  button.setAttribute('aria-pressed', tracked ? 'true' : 'false');
  button.setAttribute(
    'aria-label',
    tracked
      ? `Stop notifying me when ${login} goes live (TwitchNotifier)`
      : `Notify me when ${login} goes live (TwitchNotifier)`
  );
  button.setAttribute(
    'title',
    tracked
      ? `Stop tracking ${login} with TwitchNotifier`
      : `Track ${login} with TwitchNotifier`
  );
};

const updateButtonState = (button, login, knownList) => {
  const apply = (list) => {
    // The header may have been re-rendered or the SPA may have navigated
    // while storage was read. Never apply a previous channel's state to the
    // button now representing a different channel.
    if (
      login !== getChannelLogin() ||
      (typeof document !== 'undefined' &&
        document.contains &&
        !document.contains(button))
    ) {
      return;
    }

    const tracked = normalizeTrackedList(list).includes(login);
    setButtonLabel(button, tracked, login);
    setButtonIcon(button, tracked);
  };

  if (Array.isArray(knownList)) {
    apply(knownList);
    return;
  }

  chrome.storage.sync.get('twitchStreams', (result) => {
    apply(result && result.twitchStreams);
  });
};

const saveTrackedList = (login, list) => {
  chrome.storage.sync.set({ twitchStreams: list }, () => {
    // The storage.onChanged listener also refreshes the button; update
    // immediately so the click feels instant.
    const button = document.querySelector(BUTTON_SELECTOR);
    if (button) {
      updateButtonState(button, login, list);
    }
  });
};

const addTracking = (login) => {
  chrome.storage.sync.get('twitchStreams', (result) => {
    const list = normalizeTrackedList(result && result.twitchStreams);
    if (!list.includes(login)) {
      list.push(login);
    }
    saveTrackedList(login, list);
  });
};

const removeTracking = (login) => {
  chrome.storage.sync.get('twitchStreams', (result) => {
    const list = normalizeTrackedList(result && result.twitchStreams).filter(
      (stream) => stream !== login
    );
    saveTrackedList(login, list);
  });
};

const closeConfirmationDialog = () => {
  if (!activeDialog) {
    return;
  }

  const dialog = activeDialog;
  activeDialog = null;
  dialog.overlay.remove();

  if (
    dialog.previouslyFocused &&
    typeof dialog.previouslyFocused.focus === 'function' &&
    (!document.contains || document.contains(dialog.previouslyFocused))
  ) {
    dialog.previouslyFocused.focus();
  }
};

// A custom, accessible modal keeps removal confirmation inside Twitch's page
// and avoids the browser's blocking alert()/confirm() windows entirely.
const showRemoveConfirmation = (login) => {
  closeConfirmationDialog();

  const overlay = document.createElement('div');
  overlay.className = 'twitchnotifier-dialog-overlay';
  overlay.setAttribute('data-twitchnotifier-dialog', 'true');

  const panel = document.createElement('div');
  panel.className = 'twitchnotifier-dialog';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-labelledby', 'twitchnotifier-dialog-title');
  panel.setAttribute('aria-describedby', 'twitchnotifier-dialog-description');
  panel.setAttribute('tabindex', '-1');

  const title = document.createElement('h2');
  title.id = 'twitchnotifier-dialog-title';
  title.textContent = 'Remove streamer?';

  const description = document.createElement('p');
  description.id = 'twitchnotifier-dialog-description';
  description.textContent = `Are you sure you want to remove ${login} from TwitchNotifier? You will no longer receive notifications when they go live.`;

  const actions = document.createElement('div');
  actions.className = 'twitchnotifier-dialog-actions';

  const cancel = document.createElement('button');
  cancel.className =
    'twitchnotifier-dialog-button twitchnotifier-dialog-cancel';
  cancel.setAttribute('type', 'button');
  cancel.setAttribute('data-twitchnotifier-dialog-cancel', 'true');
  cancel.textContent = 'Cancel';

  const confirm = document.createElement('button');
  confirm.className =
    'twitchnotifier-dialog-button twitchnotifier-dialog-confirm';
  confirm.setAttribute('type', 'button');
  confirm.setAttribute('data-twitchnotifier-dialog-confirm', 'true');
  confirm.textContent = 'Remove';

  cancel.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    closeConfirmationDialog();
  });
  confirm.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    closeConfirmationDialog();
    removeTracking(login);
  });

  overlay.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeConfirmationDialog();
      return;
    }

    if (event.key === 'Tab') {
      // Keep keyboard focus inside the two dialog actions.
      if (
        event.shiftKey &&
        document.activeElement === cancel &&
        typeof confirm.focus === 'function'
      ) {
        event.preventDefault();
        confirm.focus();
      } else if (
        !event.shiftKey &&
        document.activeElement === confirm &&
        typeof cancel.focus === 'function'
      ) {
        event.preventDefault();
        cancel.focus();
      }
    }
  });
  overlay.addEventListener('click', (event) => {
    event.stopPropagation();
    if (event.target === overlay) {
      closeConfirmationDialog();
    }
  });

  actions.appendChild(cancel);
  actions.appendChild(confirm);
  panel.appendChild(title);
  panel.appendChild(description);
  panel.appendChild(actions);
  overlay.appendChild(panel);
  (document.body || document.documentElement).appendChild(overlay);

  activeDialog = {
    overlay,
    login,
    previouslyFocused: document.activeElement,
  };
  if (typeof cancel.focus === 'function') {
    cancel.focus();
  }
};

const onButtonClick = (event) => {
  event.preventDefault();
  event.stopPropagation();

  // Read the login at click time: Twitch navigates client-side, so a login
  // captured at injection time could be stale.
  const login = getChannelLogin();
  if (!login) {
    return;
  }

  chrome.storage.sync.get('twitchStreams', (result) => {
    if (login !== getChannelLogin()) {
      return;
    }

    const list = normalizeTrackedList(result && result.twitchStreams);
    if (list.includes(login)) {
      showRemoveConfirmation(login);
    } else {
      addTracking(login);
    }
  });
};

const ensureButton = () => {
  const login = getChannelLogin();
  const headerRight = findHeaderRight();

  if (activeDialog && activeDialog.login !== login) {
    closeConfirmationDialog();
  }

  const existingWrapper = headerRight
    ? headerRight.querySelector(WRAPPER_SELECTOR)
    : null;
  const existingButton = existingWrapper
    ? existingWrapper.querySelector(BUTTON_SELECTOR)
    : null;
  const previousLogin = currentLogin;
  const injectedWrappers = document.querySelectorAll(WRAPPER_SELECTOR);
  const injectedButtons = document.querySelectorAll(BUTTON_SELECTOR);

  if (!login || !headerRight) {
    closeConfirmationDialog();
    removeInjectedControls();
    currentLogin = login;
    return;
  }

  // Already injected and still in the header: only refresh state when the
  // channel changed (storage changes arrive via onChanged). Keep it first and
  // remove duplicates left behind if Twitch cloned the header while rendering.
  if (existingWrapper && existingButton) {
    injectedWrappers.forEach((wrapper) => {
      if (wrapper !== existingWrapper) {
        wrapper.remove();
      }
    });
    injectedButtons.forEach((button) => {
      if (button !== existingButton) {
        button.remove();
      }
    });
    if (
      existingWrapper.parentElement !== headerRight ||
      headerRight.firstElementChild !== existingWrapper
    ) {
      insertWrapper(headerRight, existingWrapper);
    }
    currentLogin = login;
    if (login !== previousLogin) {
      updateButtonState(existingButton, login);
    }
    return;
  }

  removeInjectedControls();

  const templateButton = findTemplateButton(headerRight);
  const wrapper = createButtonWrapper(templateButton);
  const button = wrapper.querySelector(BUTTON_SELECTOR);
  if (!button) {
    return;
  }

  button.addEventListener('click', onButtonClick);
  insertWrapper(headerRight, wrapper);
  currentLogin = login;
  updateButtonState(button, login);
};

const scheduleEnsure = () => {
  if (ensureTimer) {
    return;
  }

  if (typeof setTimeout !== 'function') {
    ensureButton();
    return;
  }

  ensureTimer = setTimeout(() => {
    ensureTimer = null;
    ensureButton();
  }, 200);
};

const initContentScript = () => {
  ensureButton();

  // Twitch is a React SPA: the header re-renders on navigation and state
  // changes, which can wipe our node. Re-inject whenever the DOM mutates.
  if (
    typeof MutationObserver !== 'undefined' &&
    typeof document !== 'undefined' &&
    document.documentElement
  ) {
    const observer = new MutationObserver(() => scheduleEnsure());
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
  }

  // Keep the button in sync when the list is edited elsewhere (popup).
  if (
    typeof chrome !== 'undefined' &&
    chrome.storage &&
    chrome.storage.onChanged
  ) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'sync' && changes.twitchStreams) {
        const login = getChannelLogin();
        if (activeDialog && activeDialog.login !== login) {
          closeConfirmationDialog();
        }
        const button = document.querySelector(BUTTON_SELECTOR);
        if (button && login) {
          updateButtonState(button, login);
        }
      }
    });
  }

  // Safety net for client-side navigations / missed mutations.
  if (typeof setInterval === 'function') {
    setInterval(() => {
      const login = getChannelLogin();
      const button = document.querySelector(BUTTON_SELECTOR);
      if (login !== currentLogin || !button) {
        ensureButton();
      }
    }, 1000);
  }
};

initContentScript();
