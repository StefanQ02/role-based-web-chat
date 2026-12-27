import { $, api, showError } from './common.js';

const timeOnly = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
const dateAndTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function formatTime(timestamp) {
  const date = new Date(timestamp);
  const isToday = date.toDateString() === new Date().toDateString();
  return (isToday ? timeOnly : dateAndTime).format(date);
}

/**
 * The conversation panel, shared by the Admin and User pages.
 * onRead(peerId) runs when new messages have actually been on screen.
 */
export function createThread({ socket, meId, onRead }) {
  const root = $('#thread');
  const log = $('.messages', root);
  const form = $('.composer', root);
  const input = $('textarea', form);
  const jump = $('.jump', root);
  const error = $('.composer-error', root);
  const drafts = new Map(); // unsent text per person

  let peerId = null;
  let url = null;
  let oldestId = null;
  let newestId = 0;
  let hasMore = false;
  let loadingOlder = false;
  let hasUnread = false;
  let atBottom = true;
  let version = 0; // increases on every open, so late responses are ignored
  let queue = null; // live messages that arrive while history is loading

  function render(messages) {
    const fragment = document.createDocumentFragment();
    for (const message of messages) {
      const bubble = document.createElement('div');
      bubble.className = message.senderId === meId ? 'message mine' : 'message';
      const content = document.createElement('p');
      content.textContent = message.content; // never innerHTML: prevents XSS
      const time = document.createElement('time');
      time.dateTime = new Date(message.createdAt).toISOString();
      time.textContent = formatTime(message.createdAt);
      bubble.append(content, time);
      fragment.append(bubble);
    }
    return fragment;
  }

  const distanceFromBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight;

  function showJump(label) {
    if (label) jump.textContent = label;
    jump.hidden = !label;
  }

  function scrollToBottom() {
    log.scrollTop = log.scrollHeight;
    atBottom = true;
    showJump(null);
  }

  function onScroll() {
    if (log.scrollTop < 120) loadOlder();
    const distance = distanceFromBottom();
    atBottom = distance < 80;
    if (atBottom) showJump(null);
    else if (distance > 400 && jump.hidden) showJump('Latest messages');
  }

  function markRead() {
    if (!hasUnread || document.visibilityState !== 'visible' || !socket.connected) return;
    hasUnread = false;
    onRead?.(peerId);
  }

  async function load() {
    const current = ++version;
    queue = [];
    hasMore = false;
    loadingOlder = false;
    hasUnread = false;
    try {
      const page = await api(url);
      if (current !== version) return;
      const lastId = page.messages.at(-1)?.id ?? 0;
      const messages = [...page.messages, ...queue.filter((message) => message.id > lastId)];
      log.dataset.empty = 'No messages yet.';
      log.replaceChildren(render(messages));
      oldestId = messages[0]?.id ?? null;
      newestId = messages.at(-1)?.id ?? 0;
      hasMore = page.hasMore;
      queue = null;
      hasUnread = true;
      scrollToBottom();
      markRead();
    } catch (problem) {
      if (current !== version) return;
      queue = null;
      if (!log.childElementCount) log.dataset.empty = 'Could not load messages.';
      showError(error, problem.message);
    }
  }

  async function loadOlder() {
    if (!hasMore || loadingOlder) return;
    loadingOlder = true;
    const current = version;
    try {
      const page = await api(`${url}?before=${oldestId}`);
      if (current !== version) return;
      const heightBefore = log.scrollHeight;
      const topBefore = log.scrollTop;
      log.prepend(render(page.messages));
      log.scrollTop = topBefore + log.scrollHeight - heightBefore;
      oldestId = page.messages[0]?.id ?? oldestId;
      hasMore = page.hasMore;
    } catch (problem) {
      if (current === version) showError(error, problem.message);
    } finally {
      if (current === version) loadingOlder = false;
    }
  }

  async function send() {
    const content = input.value.trim();
    if (!content || !url) return;
    if (!socket.connected) return showError(error, 'Not connected. Your message was not sent.');

    const to = peerId;
    input.value = '';
    showError(error);
    let problem;
    try {
      const reply = await socket.timeout(8000).emitWithAck('message:send', { to, content });
      if (!reply.ok) problem = reply.error;
    } catch {
      problem = 'No reply from the server. Check whether your message appears before resending.';
    }
    if (!problem) return;

    // Give the text back, to the conversation it was written for.
    if (to !== peerId) {
      drafts.set(to, [content, drafts.get(to)].filter(Boolean).join('\n'));
    } else {
      input.value = [content, input.value].filter(Boolean).join('\n');
      showError(error, problem);
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    send();
    input.focus();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    send();
  });
  log.addEventListener('scroll', onScroll, { passive: true });
  // Keeps the newest message visible when a phone keyboard shrinks the page.
  new ResizeObserver(() => { if (atBottom) scrollToBottom(); }).observe(log);
  jump.addEventListener('click', scrollToBottom);
  document.addEventListener('visibilitychange', markRead);

  return {
    get peerId() { return peerId; },

    open(nextPeerId, nextUrl) {
      if (peerId !== null) drafts.set(peerId, input.value);
      peerId = nextPeerId;
      url = nextUrl;
      input.value = drafts.get(peerId) ?? '';
      showError(error);
      showJump(null);
      log.dataset.empty = 'Loading…';
      log.replaceChildren();
      input.focus();
      return load();
    },

    close() {
      if (peerId !== null) drafts.set(peerId, input.value);
      version++;
      hasUnread = false;
      peerId = url = queue = null;
    },

    /** Fetches anything missed while disconnected. */
    refresh() {
      if (url) load();
    },

    /** Adds a live message that belongs to this conversation. */
    receive(message) {
      if (queue) return queue.push(message);
      if (message.id <= newestId) return;
      const isMine = message.senderId === meId;
      const wasAtBottom = distanceFromBottom() < 80;
      log.append(render([message]));
      newestId = message.id;
      oldestId ??= message.id;
      if (isMine || wasAtBottom) scrollToBottom();
      else showJump('New messages');
      if (!isMine) {
        hasUnread = true;
        markRead();
      }
    },
  };
}
