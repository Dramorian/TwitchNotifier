// Twitch channel-page button: track/untrack the current streamer with
// TwitchNotifier without opening the popup. Injected into the same row as
// Follow / notification bell / Bits / Gift / Subscribe
// ([data-target="channel-header-right"]) and styled natively by cloning a
// neighbouring ScCoreButton (Bits/Gift) so height, padding, font, colours,
// hover/focus and dark/light theme all match Twitch's own controls.
//
// Clicking toggles the channel in chrome.storage.sync `twitchStreams` — the
// same list the popup edits — so the background service worker picks it up
// via its existing storage.onChanged listener (subscribe + badge) with no
// extra messaging. The button reflects tracked state ("Notify" / "Tracking")
// and stays in sync when the list changes elsewhere (e.g. the popup).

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

const removeInjectedControls = () => {
  document.querySelectorAll(WRAPPER_SELECTOR).forEach((wrapper) => {
    wrapper.remove();
  });
  document.querySelectorAll(BUTTON_SELECTOR).forEach((button) => {
    button.remove();
  });
};

// Material bell / check (24x24, filled) — same filled-icon language as
// Twitch's own header icons, distinct from Twitch's bell+chevron so the
// button isn't confused with native notification preferences.
const ICON_BELL =
  'M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.07-1.63-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.64 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z';
const ICON_CHECK = 'M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z';

let currentLogin = null;
let ensureTimer = null;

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

// Walk from a descendant up to the element that is a direct child of the
// header row (the unit Twitch lays out with flex spacing). Returns null when
// the descendant isn't inside the header row.
const getDirectChildAncestor = (headerRight, descendant) => {
  let node = descendant;

  while (node && node.parentElement && node.parentElement !== headerRight) {
    node = node.parentElement;
  }

  return node && node.parentElement === headerRight ? node : null;
};

// Prefer a secondary (grey) button with icon+text as the style template —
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

const getLabelTextTarget = (button) => {
  const marked = button.querySelector('[data-twitchnotifier-label]');
  if (marked) {
    return marked;
  }

  const label = button.querySelector(
    '[data-a-target="tw-core-button-label-text"]'
  );
  if (!label) {
    return null;
  }

  // Bits nests its text in a Layout div, while Gift puts the text directly
  // on the label. Find a leaf with text rather than assuming a particular
  // Twitch layout: icon-only buttons have no such leaf and need a new label.
  let target = null;
  const visit = (element) => {
    for (const child of Array.from(element.children || [])) {
      visit(child);
    }
    if (
      !target &&
      element.children.length === 0 &&
      !element.querySelector('svg') &&
      String(element.textContent || '').trim()
    ) {
      target = element;
    }
  };
  visit(label);
  return target;
};

const setButtonIcon = (button, tracked) => {
  const svg = button.querySelector('svg');
  if (!svg) {
    return;
  }

  const pathD = tracked ? ICON_CHECK : ICON_BELL;
  if (typeof svg.innerHTML === 'string') {
    svg.innerHTML = `<path d="${pathD}"></path>`;
  } else if (svg.firstElementChild) {
    svg.firstElementChild.setAttribute('d', pathD);
  }
};

const setButtonLabel = (button, tracked, login) => {
  const target = getLabelTextTarget(button);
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

// Turn a cloned Twitch button into ours: drop Twitch identity attributes
// (so its handlers/delegation can't fire), keep every styling class, drop
// any trailing chevron, and ensure a text label exists.
const cleanClonedButton = (button) => {
  button.removeAttribute('data-a-target');
  button.removeAttribute('data-test-selector');
  button.removeAttribute('aria-expanded');
  button.removeAttribute('aria-disabled');
  button.removeAttribute('disabled');
  button.removeAttribute('onclick');
  button.removeAttribute('id');
  button.setAttribute('type', 'button');
  button.setAttribute('data-twitchnotifier-button', 'true');

  const label = button.querySelector(
    '[data-a-target="tw-core-button-label-text"]'
  );
  if (label && label.parentElement) {
    const siblings = Array.from(label.parentElement.children);
    const labelIndex = siblings.indexOf(label);
    // Anything after the label is a trailing chevron — remove it.
    siblings.slice(labelIndex + 1).forEach((element) => element.remove());
  }

  // Keep the native icon and text layout, but give our script a stable way
  // to update the label. Icon-only templates get a plain span that inherits
  // the button's native typography instead of a hard-coded Twitch class.
  let textTarget = getLabelTextTarget(button);
  if (!textTarget) {
    textTarget = document.createElement('span');
    textTarget.setAttribute('data-twitchnotifier-label', 'true');
    textTarget.textContent = 'Notify';
    (
      label ||
      button.querySelector('[class*="ScCoreButtonLabel"]') ||
      button
    ).appendChild(textTarget);
  } else {
    textTarget.setAttribute('data-twitchnotifier-label', 'true');
  }

  // A native button can have a second, chevron icon. It is not needed for
  // our toggle and can otherwise look like a dropdown.
  button.querySelectorAll('svg').forEach((icon, index) => {
    if (index > 0) {
      icon.remove();
    }
  });

  return button;
};

// Last-resort fallback for a header with no button to clone. Twitch's
// hashed classes can change between releases, so use a small self-contained
// secondary-button style here instead of copying unstable class names.
const createButtonFromScratch = () => {
  const button = document.createElement('button');
  button.setAttribute('type', 'button');
  button.setAttribute('data-twitchnotifier-button', 'true');
  button.setAttribute(
    'style',
    'display:inline-flex;align-items:center;justify-content:center;' +
      'min-height:32px;padding:0 12px;border:0;border-radius:4px;' +
      'background:#3a3d42;color:#efeff1;font:inherit;cursor:pointer;'
  );
  const label = document.createElement('span');
  label.setAttribute('data-twitchnotifier-label', 'true');
  label.textContent = 'Notify';
  button.appendChild(label);
  return button;
};

const createButtonWrapper = (headerRight, templateButton) => {
  const buttonClone = cleanClonedButton(templateButton.cloneNode(true));
  const topAncestor = getDirectChildAncestor(headerRight, templateButton);

  // Clone the whole header-row group when it holds exactly one button
  // (Bits) — that carries Twitch's own flex spacing for this row.
  if (
    topAncestor &&
    topAncestor !== templateButton &&
    topAncestor.querySelectorAll('button').length === 1
  ) {
    const wrapperClone = topAncestor.cloneNode(true);
    const clonedButton = wrapperClone.querySelector('button');
    if (clonedButton) {
      clonedButton.replaceWith(buttonClone);
    } else {
      wrapperClone.appendChild(buttonClone);
    }
    wrapperClone.setAttribute('data-twitchnotifier-wrapper', 'true');
    return wrapperClone;
  }

  // Otherwise (Gift/Subscribe share a group, or the button is a direct
  // child) wrap the button in a div copying the group's layout classes.
  const wrapper = document.createElement('div');
  if (topAncestor && topAncestor !== templateButton && topAncestor.className) {
    wrapper.className = topAncestor.className;
  }
  wrapper.setAttribute('data-twitchnotifier-wrapper', 'true');
  wrapper.appendChild(buttonClone);
  return wrapper;
};

// Insert in the header row just before the Gift/Subscribe group so
// Subscribe stays the last (primary) control: Follow, Bell, Bits, Notify,
// Gift, Subscribe.
const insertWrapper = (headerRight, wrapper) => {
  const subscribeButton = headerRight.querySelector(
    '[data-a-target="subscribe-button"]'
  );
  const anchor = subscribeButton
    ? getDirectChildAncestor(headerRight, subscribeButton)
    : null;

  if (anchor) {
    headerRight.insertBefore(wrapper, anchor);
  } else {
    headerRight.appendChild(wrapper);
  }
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

const toggleTracking = (login) => {
  chrome.storage.sync.get('twitchStreams', (result) => {
    const list = normalizeTrackedList(result && result.twitchStreams);
    const index = list.indexOf(login);

    if (index >= 0) {
      list.splice(index, 1);
    } else {
      list.push(login);
    }

    chrome.storage.sync.set({ twitchStreams: list }, () => {
      // The storage.onChanged listener also refreshes the button; update
      // immediately so the click feels instant.
      const button = document.querySelector(BUTTON_SELECTOR);
      if (button) {
        updateButtonState(button, login, list);
      }
    });
  });
};

const onButtonClick = (event) => {
  event.preventDefault();
  event.stopPropagation();

  // Read the login at click time: Twitch navigates client-side, so a
  // login captured at injection time could be stale.
  const login = getChannelLogin();
  if (login) {
    toggleTracking(login);
  }
};

const ensureButton = () => {
  const login = getChannelLogin();
  const headerRight = findHeaderRight();
  const existingWrapper = headerRight
    ? headerRight.querySelector(WRAPPER_SELECTOR)
    : null;
  const existingButton = existingWrapper
    ? existingWrapper.querySelector(BUTTON_SELECTOR)
    : headerRight
      ? headerRight.querySelector(BUTTON_SELECTOR)
      : null;
  const previousLogin = currentLogin;
  const injectedWrappers = document.querySelectorAll(WRAPPER_SELECTOR);
  const injectedButtons = document.querySelectorAll(BUTTON_SELECTOR);

  if (!login || !headerRight) {
    removeInjectedControls();
    currentLogin = login;
    return;
  }

  // Already injected and still in the header: only refresh state when the
  // channel changed (storage changes arrive via onChanged). Re-insert if
  // Twitch moved the wrapper out of the row. Remove any duplicate controls
  // left behind if Twitch cloned the header while re-rendering it.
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
    if (existingWrapper.parentElement !== headerRight) {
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
  let wrapper;
  if (templateButton) {
    wrapper = createButtonWrapper(headerRight, templateButton);
  } else {
    wrapper = document.createElement('div');
    wrapper.setAttribute('data-twitchnotifier-wrapper', 'true');
    wrapper.appendChild(createButtonFromScratch());
  }

  const button =
    wrapper.querySelector(BUTTON_SELECTOR) || wrapper.querySelector('button');
  if (!button) {
    return;
  }

  button.setAttribute('data-twitchnotifier-button', 'true');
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
