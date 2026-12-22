import { useEffect } from 'react';

type Attribution = { source?: string; medium?: string; campaign?: string };

const KEYS = {
  pinged: 'pinged',
  session: 'hd_session',
  attribution: 'hd_attr',
  clicked: 'hd_clicked',
};

// sessionStorage can throw (private mode, blocked site data), so every access is guarded.
function store(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function read(key: string): string | null {
  try {
    return store()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  try {
    store()?.setItem(key, value);
  } catch {
    /* ignore */
  }
}

// Short random id shown on every Discord alert so clicks can be matched to their visit.
function sessionId(): string {
  let id = read(KEYS.session);
  if (!id) {
    id = Math.random().toString(36).slice(2, 8);
    write(KEYS.session, id);
  }
  return id;
}

// Captured from the landing URL once, then reused so later click events keep the source.
function attribution(): Attribution {
  const saved = read(KEYS.attribution);
  if (saved) {
    try {
      return JSON.parse(saved);
    } catch {
      /* fall through and recapture */
    }
  }
  const p = new URLSearchParams(window.location.search);
  const attr: Attribution = {
    source: p.get('source') || p.get('utm_source') || undefined,
    medium: p.get('medium') || p.get('utm_medium') || undefined,
    campaign: p.get('campaign') || p.get('utm_campaign') || undefined,
  };
  write(KEYS.attribution, JSON.stringify(attr));
  return attr;
}

function send(payload: Record<string, unknown>) {
  const body = { ...payload, session: sessionId(), utm: attribution() };
  if (!import.meta.env.PROD) {
    console.info('[ping] (dev only, not sent)', body);
    return;
  }
  fetch('/api/ping', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    keepalive: true,
  }).catch(() => {});
}

// One alert per label per session, so repeat clicks don't spam Discord.
function trackOnce(label: string) {
  let seen: string[] = [];
  try {
    seen = JSON.parse(read(KEYS.clicked) || '[]');
  } catch {
    /* reset */
  }
  if (seen.includes(label)) return;
  write(KEYS.clicked, JSON.stringify([...seen, label]));
  send({ type: 'click', label });
}

// An explicit data-track attribute wins; otherwise the label is inferred from the link.
function labelFor(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;

  const tagged = target.closest<HTMLElement>('[data-track]');
  if (tagged?.dataset.track) return tagged.dataset.track;

  const link = target.closest<HTMLAnchorElement>('a[href]');
  if (!link) return null;

  let url: URL;
  try {
    url = new URL(link.href, window.location.href);
  } catch {
    return null;
  }

  if (url.origin === window.location.origin) {
    if (!url.pathname.toLowerCase().endsWith('.pdf')) return null; // in-page #section links
    const file = decodeURIComponent(url.pathname.split('/').pop() || 'PDF');
    return /resume/i.test(file) ? 'Opened resume' : `Opened ${file}`;
  }

  const host = url.hostname.replace(/^www\./, '');
  if (host === 'credly.com') {
    const cert = link.querySelector('h3')?.textContent?.trim();
    return `Credly: ${cert || 'badge'}`;
  }
  if (host === 'linkedin.com') return 'LinkedIn';
  if (host === 'github.com') {
    const repo = url.pathname.split('/').filter(Boolean)[1];
    return repo ? `GitHub: ${repo}` : 'GitHub profile';
  }
  return `Link: ${host}`;
}

// Signs of a real person. 'scroll' is left out on purpose: the browser scrolls by itself
// when a page loads with a #hash or restores its scroll position.
const HUMAN_EVENTS = ['pointermove', 'pointerdown', 'wheel', 'touchstart', 'keydown'] as const;
// Fallback for someone who just reads without touching anything.
const DWELL_MS = 10_000;

export function usePing() {
  useEffect(() => {
    // Puppeteer, Playwright and Selenium set this by default. Skip all tracking for them.
    if (navigator.webdriver) return;

    // Captured on load, before any in-page navigation changes the URL.
    const landing = {
      path: window.location.pathname + window.location.hash,
      referrer: document.referrer || 'direct',
      screen: `${window.screen.width}x${window.screen.height}`,
      language: navigator.language,
    };
    attribution();

    // The visit alert waits for the first interaction, or 10 seconds with the tab visible.
    // Bots usually load the page and leave without doing either.
    let timer: number | undefined;

    function stopWaiting() {
      window.clearTimeout(timer);
      HUMAN_EVENTS.forEach((type) => window.removeEventListener(type, onHuman, true));
      document.removeEventListener('visibilitychange', armTimer);
    }

    function sendVisit() {
      stopWaiting();
      if (read(KEYS.pinged)) return;
      write(KEYS.pinged, '1');
      send({ type: 'visit', ...landing });
    }

    function onHuman(e: Event) {
      if (e.isTrusted) sendVisit();
    }

    // The timer only runs while the tab is visible, and restarts if they switch away.
    function armTimer() {
      window.clearTimeout(timer);
      if (document.visibilityState === 'visible') timer = window.setTimeout(sendVisit, DWELL_MS);
    }

    if (!read(KEYS.pinged)) {
      HUMAN_EVENTS.forEach((type) =>
        window.addEventListener(type, onHuman, { capture: true, passive: true }),
      );
      document.addEventListener('visibilitychange', armTimer);
      armTimer();
    }

    const onClick = (e: MouseEvent) => {
      if (e.type === 'auxclick' && e.button !== 1) return; // middle-click = open in new tab
      const label = labelFor(e.target);
      if (label) trackOnce(label);
    };

    const onSubmit = (e: SubmitEvent) => {
      const form = e.target;
      if (form instanceof HTMLFormElement) trackOnce(form.dataset.trackSubmit || 'Submitted a form');
    };

    document.addEventListener('click', onClick, true);
    document.addEventListener('auxclick', onClick, true);
    document.addEventListener('submit', onSubmit, true);
    return () => {
      stopWaiting();
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('auxclick', onClick, true);
      document.removeEventListener('submit', onSubmit, true);
    };
  }, []);
}
