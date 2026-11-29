'use strict';

// Telegram Rich Messages (Bot API 10.1+, method sendRichMessage).
//
// The bot's canonical text format stays legacy Telegram Markdown
// (*bold*, _italic_, `code`), which every existing string and the AI
// prompts already produce. This module upgrades that text to Rich
// Markdown (GitHub-flavored: **bold**, ## headings, tables, quotes,
// spoilers) for the rich send attempt, and degrades Rich Markdown back
// to legacy when a message was authored rich-first (catalog, changelog,
// referral templates). If the rich send is unavailable for any reason,
// callers fall back to the exact legacy behaviour, so nothing can break
// that does not already break today.
//
// Kill switch: set RICH_MESSAGES=off in the environment to disable the
// rich path entirely without a code change.

const RICH_MAX_CHARS = 32768;

// Latched off permanently for the process lifetime when Telegram says
// the method or the token is the problem (404 / 401 / "not found"), so
// a broken rich path costs one failed request, not one per message.
let richSupported = true;
let transportOverride = null;

function isRichEnabled() {
  return process.env.RICH_MESSAGES !== 'off';
}

// Split text into code / non-code segments so converters never touch
// fenced code blocks or inline code spans.
function splitCodeSegments(text) {
  const segments = [];
  const re = /(```[\s\S]*?(?:```|$)|`[^`\n]+`)/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) segments.push({ code: false, text: text.slice(last, m.index) });
    segments.push({ code: true, text: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) segments.push({ code: false, text: text.slice(last) });
  return segments;
}

// Legacy Markdown -> Rich Markdown.
// - *bold* becomes **bold** (in rich markdown a single * is italic).
// - A line that is only an optional symbol/emoji prefix plus a *Title*
//   becomes a ## heading, which is where the visual "color" comes from.
// - '• ' and '* ' bullets become '- ' list items.
// - _italic_, `code`, [links](url), tables, and quotes pass through.
function toRichMarkdown(legacyText) {
  if (typeof legacyText !== 'string') return '';
  return splitCodeSegments(legacyText)
    .map((seg) => {
      if (seg.code) return seg.text;
      const lines = seg.text.split('\n').map((line) => {
        const heading = /^(\S+ )?(\*[^*\n]+\*)\s*$/.exec(line);
        if (heading && (!heading[1] || !/[A-Za-z0-9]/.test(heading[1]))) {
          const prefix = heading[1] ? heading[1] : '';
          return `## ${prefix}${heading[2].slice(1, -1)}`;
        }
        if (/^•\s+/.test(line)) return line.replace(/^•\s+/, '- ');
        if (/^\*\s+/.test(line)) return line.replace(/^\*\s+/, '- ');
        return line;
      });
      return lines
        .join('\n')
        .replace(/\*([^*\n]+?)\*/g, (whole, inner) => {
          if (!inner.trim() || inner !== inner.trim()) return whole;
          return `**${inner}**`;
        });
    })
    .join('');
}

// Rich Markdown -> Legacy Markdown (fallback rendering).
// Bold becomes *bold*, headings become *Title* lines, spoilers/marks/
// strikethrough unwrap to plain text, tables flatten to bullet lines,
// <details> keeps its summary as a bold line, formulas unwrap.
function toLegacyMarkdown(richText) {
  if (typeof richText !== 'string') return '';
  return splitCodeSegments(richText)
    .map((seg) => {
      if (seg.code) return seg.text;
      let s = seg.text;
      // Tables: drop the alignment separator row, flatten other rows.
      s = s
        .split('\n')
        .filter((line) => !/^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(line) || !line.includes('-'))
        .map((line) => {
          if (/^\s*\|.*\|\s*$/.test(line)) {
            const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()).filter(Boolean);
            if (cells.length) return `• ${cells.join(' — ')}`;
          }
          return line;
        })
        .join('\n');
      // Legacy bold produced below is parked between \u0001/\u0002 markers
      // so the later italic conversion cannot clobber it, then restored.
      const bold = (inner) => `\u0001${inner}\u0002`;
      // Details blocks: keep the summary as a bold line, drop the tags.
      s = s.replace(/<details[^>]*>/gi, '').replace(/<\/details>/gi, '');
      s = s.replace(/<summary>([\s\S]*?)<\/summary>/gi, (m, inner) => bold(inner));
      s = s.replace(/<tg-spoiler>([\s\S]*?)<\/tg-spoiler>/gi, '$1');
      s = s.replace(/<\/?(?:u|ins|sub|sup)>/gi, '');
      // Headings become bold lines.
      s = s.replace(/^#{1,6}\s+(.+)$/gm, (m, inner) => bold(inner));
      // Bold (** or __) becomes legacy *bold*.
      s = s.replace(/\*\*([^*\n]+?)\*\*/g, (m, inner) => bold(inner));
      s = s.replace(/__([^_\n]+?)__/g, (m, inner) => bold(inner));
      // Rich-only inline styles unwrap to plain text.
      s = s.replace(/\|\|([^|\n]+?)\|\|/g, '$1');
      s = s.replace(/==([^=\n]+?)==/g, '$1');
      s = s.replace(/~~([^~\n]+?)~~/g, '$1');
      // Remaining single-* pairs are rich italics; legacy uses _italic_.
      s = s.replace(/\*([^*\n]+?)\*/g, '_$1_');
      // Restore the parked legacy bold.
      s = s.replace(/\u0001/g, '*').replace(/\u0002/g, '*');
      // Formulas unwrap (the bot's content uses Unicode math anyway).
      s = s.replace(/\$\$([^$]+?)\$\$/g, '$1').replace(/\$([^$\n]+?)\$/g, '$1');
      // Blockquote markers and task-list checkboxes flatten.
      s = s.replace(/^>\s?/gm, '');
      s = s.replace(/^-\s+\[\s\]\s+/gm, '• ');
      s = s.replace(/^-\s+\[[xX]\]\s+/gm, '✅ ');
      return s;
    })
    .join('');
}

async function defaultTransport(token, payload) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendRichMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    let body = null;
    try {
      body = await res.json();
    } catch (_) {
      /* non-JSON response */
    }
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

// Attempt a rich send. Returns the sent Message on success, or null when
// rich is disabled, unsupported, oversized, unconfigured, or rejected —
// the caller then falls back to the legacy send. Never throws.
async function trySendRich(bot, chatId, richMarkdown, opts = {}) {
  if (!isRichEnabled() || !richSupported) return null;
  if (typeof richMarkdown !== 'string' || !richMarkdown.trim()) return null;
  if (richMarkdown.length > RICH_MAX_CHARS) return null;

  const token = (bot && bot.token) || process.env.TELEGRAM_BOT_TOKEN || '';
  const send = transportOverride || defaultTransport;
  // Without an injected transport (tests) a plausible real token is
  // required; otherwise skip the network attempt entirely.
  if (!transportOverride && !/^\d{5,}:[\w-]{20,}$/.test(token)) return null;

  const payload = { chat_id: chatId, rich_message: { markdown: richMarkdown } };
  if (opts.reply_markup) payload.reply_markup = opts.reply_markup;
  if (opts.disable_notification) payload.disable_notification = true;

  let result;
  try {
    result = await send(token, payload);
  } catch (e) {
    return null;
  }
  if (result && result.body && result.body.ok && result.body.result) {
    return result.body.result;
  }
  const description = (result && result.body && result.body.description) || '';
  if (
    (result && (result.status === 404 || result.status === 401)) ||
    /not found/i.test(description)
  ) {
    richSupported = false;
    console.error(
      'Rich messages unavailable (latching off, legacy Markdown stays active):',
      description || `HTTP ${result && result.status}`
    );
  }
  return null;
}

// Send a rich-authored message: rich first, legacy Markdown fallback.
// opts.legacyText overrides the automatic degradation when the caller
// already holds the legacy rendering (e.g. an assembled legacy string
// that was upgraded with toRichMarkdown just for the rich attempt).
async function sendRichOrLegacy(bot, chatId, richText, opts = {}) {
  const sent = await trySendRich(bot, chatId, richText, opts);
  if (sent) return sent;
  const legacy = typeof opts.legacyText === 'string' ? opts.legacyText : toLegacyMarkdown(richText);
  const { legacyText, ...sendOpts } = opts;
  try {
    return await bot.sendMessage(chatId, legacy, { ...sendOpts, parse_mode: 'Markdown' });
  } catch (e) {
    const description = (e && e.response && e.response.body && e.response.body.description) || '';
    if (/parse/i.test(description)) {
      return bot.sendMessage(chatId, legacy.replace(/[*_`]/g, ''), sendOpts);
    }
    throw e;
  }
}

// Test hooks.
function _setTransport(fn) {
  transportOverride = fn;
}
function _resetRichSupport() {
  richSupported = true;
}

module.exports = {
  RICH_MAX_CHARS,
  isRichEnabled,
  toRichMarkdown,
  toLegacyMarkdown,
  trySendRich,
  sendRichOrLegacy,
  _setTransport,
  _resetRichSupport,
};
