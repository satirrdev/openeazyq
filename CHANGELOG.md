# Changelog

All notable changes to GampangBot are documented in this file.
Current package metadata uses SemVer; historical labels `v1.0.0a`–`v1.0.0d` are legacy labels and do not conform to strict SemVer.

## [Unreleased]

### Added
- **Redeem code administration from Telegram:** promo codes no longer need a trip to the web panel. The admin can now run `/buatkode <KODE> <hari> [maks]` to create a code (optional max users, absent means unlimited), `/listkode` to list codes with usage counts and expiry, and `/hapuskode <KODE>` to delete one. Admin-only via `ADMIN_ID`, deliberately absent from the public command menu like `/upgrade` and `/backup`; expiry dates stay a panel-only option. Store validation errors (duplicate code, bad characters) are relayed as-is.
- **App version in `/health` payloads:** both health endpoints (bot `:5007`, panel `:5016`) now answer `{"status":"ok","version":"<app version>"}` with the version read from `package.json`, so monitoring and the daily audit can verify which bundle is actually live instead of guessing from restart timing. No other state is exposed.

### Fixed
- **Zip-bomb guard for PPTX/ODF uploads:** the declared uncompressed size of each zip entry is now checked before adm-zip inflates anything (8MB per entry, 32MB total per document), so a small crafted upload can no longer expand into hundreds of MB of RAM on the 512MB host. Oversized documents are refused with the existing "file too large" message. This mitigates the adm-zip exposure (CVE-2026-116137) while no fixed adm-zip release exists upstream.
- **Unknown paths on the bot health port returned a masked 200:** the `:5007` liveness handler answered `200 {"status":"ok"}` for every path, so probes for `/data/users.json` or `/.env` looked like healthy routes and monitoring could not tell routes apart. Only `/` and `/health` answer 200 now; everything else is a real `404 {"status":"not_found",...}` with the same security headers.
- **Panel version badge was hardcoded `v1.0.0`:** the login and dashboard badges now show the real app version from `package.json`.

## [1.3.3b] - 2026-12-09

### Fixed
- **Stale instance lock blocked every restart (reported 9 Dec 2026):** when the bot process was hard-killed (container stop, crash), `data/.instance.lock` stayed behind and every later start crashed with "Another bot instance already holds ... (PID 28)", leaving the bot down until the file was deleted by hand. The lock now heals itself: on startup an existing lock is judged stale when its owner is gone (dead PID, corrupt contents, or a reused PID that is not this bot) and is removed before acquiring, with a console warning. A lock held by a live bot process still refuses a second instance, and a second acquire inside the same process still fails fast.

## [1.3.3a] - 2026-12-08

### Fixed
- **Quiz TKA ignored the requested strand (reported 8 Dec 2026):** `/quiz bangun ruang numerasi` could come back labelled Literasi, because the strand was picked at random and the user's word "numerasi" was never read — and the model then wrote a surface-area question under a Literasi header. The generator now detects an explicit strand word in the user's text (`detectTkaStrandFromText`, last mention wins) and it overrides the random pick, so a numerasi request always produces a Numerasi question with a Numerasi header.
- **Irrelevant details in the Numerasi stimulus (reported 8 Dec 2026):** the model padded story stimuli with decorative details the math never used ("kubus yang rusak", "cat yang mengelupas"), which only confused students and acted as unfair distractors. The quiz prompt now requires every sentence and every number in the stimulus to be needed to answer the question, and forbids details that do not change the answer. The Literasi strand is pinned down too: a Literasi question must be answerable only by understanding the text, never by calculation.
- **Random topic seed competed with user material:** a random everyday topic seed was always injected into the generation prompt, even when the user had already given a topic (e.g. "bangun ruang"). The seed is now used only when there is no material and no image; with an anchor, the anchor is the topic.

## [1.3.3] - 2026-12-08

### Added
- **Panel `/health` endpoint:** The admin panel server (`:5016`) now answers an unauthenticated `GET /health` with `{"status":"ok"}`, mirroring the bot's liveness probe on `:5007`, so monitoring can tell "panel down" apart from "panel up, login required". It exposes no state beyond liveness and carries the panel's usual security headers.
- **`learn.json` included in encrypted backups:** `createBackupArchive()` now serializes the learning-loop store (Bank Contoh records and settings) into the backup archive alongside `users.json`, `providers.json`, and `panel_config.json`, and the metadata gains `learnRecordCount` / `learnApprovedCount`. A missing `learn.json` backs up as the empty store; a present but invalid one aborts the backup like the other data files.
- **Quiz TKA SMP (Literasi & Numerasi):** The Quiz session is now Quiz TKA. The generator creates one story-based TKA SMP question at a time (Literasi or Numerasi, picked at random unless requested): a short stimulus of 2–4 sentences from everyday life comes first, then a question that can only be answered by understanding it. Distractors are plausible (common mistakes, near-miss calculations), the correct answer never stands out (similar length and style, position shuffled after generation), and the explanation is capped at 2 short sentences and shown immediately when the user picks an answer. `/quiz` no longer needs material: with no input it invents a fresh story question on a random everyday topic; with material, the material only anchors the story's topic. The choice button, `/start` text, and command description now say Quiz TKA.

### Changed
- **Explain answers go straight to the point:** The explain system prompt now forbids any pleasantries — no greeting, no "Tentu saja" / "Pertanyaan yang bagus" / "Berikut penjelasannya" openings, no "Semoga membantu" closings. The first sentence must be the direct answer or the core point; detail and examples follow only as needed. Length still follows the user's request.

## [1.3.2] - 2026-12-01

### Fixed
- **Quiz answer options squeezed into one paragraph (reported 4 Dec 2026):** `buildQuestionText` separated options A–D with single newlines, which Telegram's rich rendering collapses into spaces, so all four options flowed together in one block. Each option is now its own paragraph. The same single-newline collapse is fixed in `/ceklimit` (both branches) and the redeem-success message.
- **Admin panel buttons and tabs completely unresponsive (found 3 Dec 2026):** the Bank Contoh action buttons were built with an escaped quote (`learnAction(this.dataset.id, 'approve')`) inside panel.js's template literal; the escape collapsed when the page was rendered, so the served dashboard contained a JavaScript SyntaxError. One syntax error disables the entire inline script, which left every nav tab and button dead while login (a separate page) kept working. The buttons now pass the action through `data-action` (`this.dataset.action`) with no nested string literals, and a new regression test renders the real dashboard and login HTML and asserts every inline script block parses.

### Changed
- **Premium/Priority quiz & explain limits are now weekly caps (user decisions, 2 Dec 2026):** no tier is unlimited anymore. Premium accounts get 700 quizzes and 1,000 explanations per week; Priority accounts (90-day package or manual label) get 4,700 quizzes and 5,000 explanations per week. Free users keep their daily limits, and upload caps are unchanged (Premium 25 images / 20 files per day; uploads stay capped for every tier). Enforcement lives in `store.js`: weekly counters (`quizWeekCount` / `explainWeekCount`, reset when the ISO week key in WIB changes, Monday start) feed tier-aware `quizAllowance` / `explainAllowance` used by `canTakeQuiz` / `canExplain`, reservations, and `getUserQuota`. `/ceklimit` shows paid users their remaining weekly quiz/explain counts and the Monday reset; the catalog and redeem-success texts state the real caps; Premium users who hit a cap get a premium exhausted message (Monday reset plus the Priority upsell) and Priority users a priority one, instead of the free daily upsell.

### Added
- **Downvote reasons (learning loop Phase 2):** After a 👎, the feedback keyboard swaps in one-tap reason chips (too short, hard to follow, not quite right, other); the chosen reason is stored on the flagged record and shown in the panel so recurring complaints form a visible pattern.
- **User contributions (learning loop Phase 2):** The new `/kontribusi` command runs a two-step draft (question, then the user's own explanation) and files the result as a candidate with source `contribution`. After a downvote, a "write your version" button starts the same draft with the question prefilled. Drafts live only in private chats, any other command cancels them, and admin curation still decides whether a contribution is ever used.
- **Learning loop (`learn.js`):** Every explanation now carries 👍 / 👎 feedback buttons. A helpful rating stores the question-and-explanation pair as a candidate example; an unhelpful rating flags it for review and it is never used. Nothing reaches the model without admin curation: the panel gains a "Bank Contoh" section (in the Users tab, next to Redeem Codes) where candidates can be approved, edited, rejected, promoted, or deleted, plus a manual-example form that seeds the bank with hand-picked answers and a toggle for the injection itself. Approved examples are anonymous (voter ids and the owner id are discarded at approval).
- **Two-stage example matching:** When a new explain request arrives, approved examples are pre-filtered by keyword overlap and same language (stage 1, no model cost, at most 3 candidates). The candidates are appended to the explain system prompt inside a block that explicitly instructs the model to judge topic and concept fit itself and to ignore anything that does not truly match (stage 2), so a keyword false positive (e.g. "sel" in biology vs. electrochemistry) cannot contaminate an answer. The block is capped at 1,500 characters.
- **Guardrails:** Only the user who received an explanation may rate it (one vote per user per record; tapping the other button moves the vote), at most 20 votes per user per day, at most 300 approved and 1,000 total records, answers containing links are flagged in the panel, `LEARN_EXAMPLES=off` disables the whole loop, and a corrupt `learn.json` disables the feature instead of resetting data or crashing the bot.

## [1.3.1] - 2026-11-29

### Added
- **Telegram Rich Messages (`rich.js`):** The bot now sends its main content through `sendRichMessage` (Bot API 10.1, June 2026), which renders GitHub-flavored Rich Markdown natively in Telegram: section headings, tables, block quotes, spoilers, and collapsible sections, with a 32,768-character limit instead of the classic 4,096. Covered messages: explanations, follow-up answers, quiz questions, quiz feedback, /ceklimit, /start, /catalog, /changelog, and /referral. The integration is defensive by design: the bot's canonical text stays legacy Markdown, a converter upgrades it for the rich attempt (`*bold*` → `**bold**`, standalone bold titles → `##` headings, `•` bullets → lists), rich-authored templates degrade back through the reverse converter, any failure falls back to the exact previous chunked legacy send, a 404/401 latches the rich path off for the process lifetime, and `RICH_MESSAGES=off` disables it entirely without a code change. Because node-telegram-bot-api 0.66 has no sendRichMessage, the call goes directly to the Bot API over HTTPS with the bot token.

### Changed
- **More colorful templates:** /catalog is now a real price table (and the English catalog is finally in English; both language blocks previously carried the Indonesian text), /referral and /changelog use headings, bold highlights, and quote blocks, and /start plus /ceklimit render their titles as rich headings. The explain prompts now encourage standalone bold section titles, lists, and comparison tables so AI answers use the rich rendering too.
- **LaTeX formulas:** the explain, quiz, and hint prompts now write formulas in LaTeX ($...$ inline, $$...$$ display) instead of plain Unicode, rendered as real math in rich messages. The rich send path now passes the source text through untouched so formulas survive; the legacy fallback still converts LaTeX to Unicode first, so formulas stay readable in classic messages and older clients.

## [1.3.0] - 2026-11-29

### Added
- **Document file uploads (`extract.js`):** Users can send study files and exam blueprints (kisi-kisi) as Telegram documents. Supported formats: PDF, DOC, DOCX, XLS, XLSX, XLSB, ODS, CSV, TSV, PPT, PPTX, ODT, ODP, TXT, MD, RTF (max 10MB per file). The bot extracts the text on the server with pure-JavaScript parsers (pdfjs-dist, mammoth, word-extractor, SheetJS, plus hand-written extractors for legacy PPT binaries, ODF, PPTX, and RTF), so the text-only AI models never need file/multimodal support. Long files are distilled once at upload time into a compact topic outline (max 1500 chars) that feeds the existing quiz and explain flows; the full extracted text (capped at 20,000 chars) is kept in the session. Files whose text cannot be read (scanned/image-only documents) are rejected without charge, with guidance to send a photo instead. New user-facing strings in both languages cover reading progress, success, too-large, unsupported-format, no-text, and failure cases.

- **Referral program (`/referral`):** Every user gets a personal invite link (`t.me/gampanginbot?start=ref_<userId>`). When a brand-new user first opens the bot through the link in a private chat, the inviter earns 3 days of Premium (stacking, one reward per invited user, maximum 10 invited friends = up to 30 free days) and both sides get a notification. Self-referrals, unknown inviters, existing users, and group chats earn nothing.

- **Manual Priority label:** Admins can grant or revoke the Prioritas label for any user, independent of Premium: a PRIORITY badge and a Priority toggle button in the panel's user table (`POST /api/users/:id/priority`), or the admin-only Telegram command `/priority <userId> [on|off]` (no mode toggles; the user is notified when granted). Manual Priority drives the same perks as package Priority (extraction queue first, one extra AI retry, the label) and turning it off never cancels package-granted priority.

- **`/changelog` command:** Shows curated release notes in chat, in both languages, limited to the latest version and to changes that affect users (features, quotas, packages), ending with a link to this full changelog. Backend-only changes and older versions are deliberately not shown there.

### Changed
- **Separate image and file upload quotas:** Photos and document files no longer share one quota. Free users get 5 images/day and 5 files/day (both configurable globally and per user in the admin panel, which gained a File column and a file limit field). Premium users keep unlimited quiz and explanations, but their uploads are now capped at 25 images/day and 20 files/day; `/ceklimit` shows premium users their remaining upload allowances, and hitting a premium upload cap shows a reset-time notice instead of the upgrade upsell. `/catalog` copy now states the premium upload caps.
- **Extraction concurrency cap:** At most 3 files are parsed at the same time; further uploads wait in a FIFO queue. Load testing (2,000+ simulated uploads) showed parsing is fast (about 20ms average per file, no slowdown as the user base grows) but a simultaneous burst of large PDFs could spike memory past a 512MB container; the cap cut the 50-file burst peak from about 623MB to about 423MB at the same throughput.
- **Per-page PDF cleanup:** Each PDF page's parsed structures are released (`page.cleanup()`) as soon as its text is extracted instead of accumulating until the document is destroyed. A/B measurement on a 35-page PDF showed identical output and no regression; the peak stays dominated by the one-time pdf.js engine cost (about 200MB), so this is hygiene for graphically heavy PDFs rather than a footprint fix.
- **Extraction queue cap and Priority ordering:** The extraction waiting queue is capped at 20 uploads; beyond that, uploads are refused with a "reader is fully booked, send again in a moment" message (quota reservation released, nothing downloaded again) instead of piling file buffers into RAM. Priority users' uploads are inserted ahead of regular waiters in the queue.
- **Security headers:** The admin panel and the health endpoint now send Content-Security-Policy, X-Content-Type-Options (nosniff), X-Frame-Options (DENY), Referrer-Policy (no-referrer), and Permissions-Policy on every response (API responses get a deny-all CSP). The session cookie gains the Secure flag and HSTS is sent only when a request actually arrives over HTTPS, so both activate automatically once the panel is behind TLS. `npm start` also runs Node with a 256MB old-space guardrail.
- **Vendored SheetJS:** The `xlsx` dependency (same 0.20.3 CDN build as before) is now vendored at `vendor/xlsx-0.20.3.tgz` and referenced with a `file:` dependency, because hosts that disable npm remote tarball fetching refused the install with EALLOWREMOTE and left the new document parsers uninstalled.

### Fixed
- **`/referral` crashed the whole bot:** The invite link inside the /referral reply contains an underscore (`ref_<userId>`) that Telegram's legacy Markdown parser reads as the start of an italic entity that never closes, so Telegram rejected the reply with a 400 (entity at byte offset 263, the exact position of the underscore) and the unhandled rejection shut the process down on the first live /referral call. The link is now rendered inside a code span (literal, and tap-to-copy), and the /referral, /catalog, and /changelog handlers catch send failures so a rejected message can never take the bot down again.
- **The AI could not see the conversation:** Explanations were generated without any conversation history, and quiz questions/answers were never recorded, so follow-ups like "why is the answer not B?" reached the model with no context. Explanations now receive the chat history, answered quizzes are appended to it (question, the user's answer, the correct answer, and the explanation), and both explain prompts instruct the model to use that context.
- **Explanations were too short and rigid:** Both explain system prompts hard-capped answers at 300 words in a fixed 3-bullet structure, so even explicit requests for longer answers were refused by the format. The cap and the fixed structure are removed: length now follows the material and the user's request (ask for longer/more detailed and you get it), the structure is free, and the token budget for standard explanations rose from 2500 to 3000.
- **Quizzes drifting off the material:** Quiz generation now (a) uses the uploaded file's full extracted text instead of the distilled outline when a file is in the session, (b) accepts up to 4000 characters of material instead of 1500, and (c) both quiz system prompts carry an explicit grounding rule: the question, all options, and the correct answer must be directly supported by the provided material, with no outside facts, terms, or examples.

## [1.2.0] - 2026-11-28

### Added
- **Redeem Codes:** Admins create redeem codes in the web panel (reward in premium days, optional expiry, optional max uses). Users claim a code with `/redeem CODE`; each code can be claimed once per user and the premium days stack on top of any existing premium.
- **Premium Catalog Command:** New `/catalog` command lists the premium packages with price, duration, and features per package, plus how to buy (send your Telegram ID from `/iduser` to the owner, pay as instructed, get upgraded).
- **Priority Tier (90-day package):** A single premium grant of 90 days or more flags the account as Priority. Priority users see a "Premium Priority" status in `/ceklimit`, get early access to new features, and their AI requests receive one extra full retry pass across all configured providers when the whole provider chain is busy, before the bot replies that the server is busy.

### Changed
- **Premium pricing and upsell copy:** Limit-reached messages (quiz, explanation, image) now list three packages in both languages: 7 days Rp10,000, 30 days Rp29,000, and 90 days Rp59,000, with manual purchase via the owner (@satirvx).

## [1.1.0] - 2026-11-26

### Added
- Added the isolated `npm test` runner: every legacy script gets a fresh temporary project/data copy, followed by serial Node tests in a separate sandbox. A regression test verifies the isolation.
- Added a Node.js 22 GitHub Actions quality workflow using `npm ci`, the test suite, and a production audit gate for high-or-higher findings.
- Added an operations runbook covering backup key provisioning, safe decryption and restore, panel exposure, and dependency advisory follow-up.
- Documented safe `TRUST_PROXY` use for deployments behind a trusted reverse proxy.

### Changed
- Raised the supported Node.js minimum to 22 to match the locked SDK requirements and documented the standard test command.
- Documented the AES-256-GCM backup envelope: `BACKUP_ENCRYPTION_KEY` must decode to 32 bytes, and generated archives use the `.zip.enc` extension.

### Security and Follow-up
- The accepted panel exposure risk remains unchanged: the fresh-install password, all-interface binding, and lack of enforced HTTPS / cookie `Secure` protections were not changed.
- Palner updated the admin download route to return encrypted `.zip.enc` bytes as `application/octet-stream` and aligned the dashboard label to `.zip.enc`. The latest full `npm test` run (2026-11-26, Node v24.22.1) passed: all 8 legacy scripts passed, including quota tests 56/56 and routing tests 67/67, and the serial Node-test group passed 57/57.
- Four moderate advisories remain in the `request` / `request-promise` chain under `node-telegram-bot-api@0.66.0`; the available remediation requires a major 2.x upgrade and was not forced.

## [v1.0.0d] - 2026-11-08

### Security & Hardening
- **Admin Panel Header Spoofing Fix:** Hardened `getClientIp` in `panel.js` to only trust `X-Forwarded-For` under explicit proxy flags (`TRUST_PROXY=true`), test environments, or loopback interfaces, preventing IP-spoofing brute-force rate limit bypasses.
- **LLM Token Drain Protection:** Enforced `MAX_HINTS_PER_QUIZ = 2` cap and input truncation (500 chars) on `handleHint` in `bot.js`, with in-flight concurrency locks to prevent API token exhaustion attacks.
- **Group Chat State Isolation & Anti-Hijacking:** Attached `quizUserId` to active quizzes; blocked other group members from hijacking answer buttons (`ANS_*`) and silenced unsolicited background group chatter from invoking LLM hint calls.
- **SSRF DNS Rebinding Prevention:** Added asynchronous pre-flight DNS resolution checks via `dns.lookup` in `providers.js` and blocked dangerous DNS rebinding domains (`.nip.io`, `.sslip.io`, `.local`, `.internal`) prior to provider probe calls.
- **Image Download OOM Guard:** Set a strict 5MB payload ceiling (`MAX_IMAGE_BYTES`) on `downloadTelegramImageAsBase64` via `Content-Length` inspection and buffer size checks to eliminate Out-Of-Memory denial-of-service risks.
- **TOCTOU Quota Reservation:** Introduced in-flight quota reservations (`reserveQuota`, `releaseQuota`) in `store.js` across quiz, explain, and image operations to prevent concurrent quota bypassing.

## [v1.0.0c] - 2026-11-08

### Added
- **Multi-Language Support (i18n):**
  - Full bilingual support with English set as default (`'en'`) and optional casual Bahasa Indonesia (`'id'`).
  - `/language` interactive command with inline buttons (`[ 🇬🇧 English ]` and `[ 🇮🇩 Bahasa Indonesia ]`).
  - Registered `/language` command in Telegram bot command menu shortcuts (`setMyCommands`).
  - Central `i18n.js` dictionary and prompt generators ensuring all UI feedback and LLM outputs (quizzes, explanations, clues) follow the user's active language.
  - Per-user language persistence stored in `data/users.json` via `store.js` (`getUserLanguage`, `setUserLanguage`).
- **Token & Response Caching:**
  - Zero-dependency in-memory LRU/TTL cache (`cache.js`) with SHA-256 content hashing to avoid redundant LLM calls and reduce API costs.
  - Upstream prompt caching support in `llm.js` (Anthropic ephemeral cache headers, static prefix structure, and completion cached token usage metrics).
  - Estimated token savings metrics tracked live in cache stats.

## [v1.0.0b] - 2026-11-06

### Security & Hardening
- Async scrypt password verification and brute-force IP rate limiting (Issue 3).
- SSRF protection on AI provider base URLs with private IP & cloud metadata blocking (Issue 4).
- DOM XSS remediation across dashboard action buttons using data attributes and HTML entity escaping (Issue 5).

## [v1.0.0a] - 2026-11-06

### Fixed
- Quota accounting across explanation requests: mapped accounting directly to user ID rather than chat ID.
- Telegram explanation routing: added `/explain`, `/jelasin`, and `/jelaskan` commands alongside prefix pattern matching for direct conceptual tutor queries.
- Users & Quota panel governance: implemented Premium subscription revocation, custom daily limit clearing back to defaults, zero-quota support, and live quota resets with UI toast notifications.
- Multi-process persistence sync: added file modification time tracking in store to sync live disk state seamlessly across concurrent processes.

## [v1.0.0] - 2026-11-04

### Highlights
- Embedded local Admin Panel (`localhost:5050`) with password authentication.
- Dynamic AI multi-provider fallback engine with automatic quarantine and health checks.
- Dual compatibility with OpenAI and Anthropic API protocols.
- Multimodal AI vision capability filtering.
- Direct user messaging and throttled Telegram broadcast engine.
- Zero-dependency PKZIP backup download and automated scheduling.

### Labels & Features

#### [Added] - Admin Panel & Authentication
- Embedded HTTP web server on port 5050 (`process.env.PANEL_PORT || 5050`) using Node.js built-in `http` module.
- Password protection with a strong default `123456` on fresh install, changeable directly from the admin dashboard.
- Cryptographically secure session management with token-based cookie authentication.
- Responsive, high-contrast dark slate dashboard UI compliant with WCAG AA accessibility standards.
- Full keyboard navigation and clean semantic structure with zero external frontend libraries.

#### [Added] - Dynamic AI Provider Management & Fallback
- Dynamic provider configuration stored in `data/providers.json`, auto-seeded from environment variables.
- Priority-based fallback execution chain: Provider 1 -> Provider 2 -> Provider 3.
- Full support for both OpenAI-compatible endpoints (`/chat/completions`) and Anthropic-compatible endpoints (`/messages`).
- Multimodal vision support indicator (`supportsVision`): automatic routing of image requests only to vision-capable models.
- Automated hourly health check probes with a 1-hour quarantine (`disabledUntil`) for failing APIs.
- Manual test probe button in the admin interface providing real-time latency feedback in milliseconds.

#### [Added] - User & Quota Governance
- User overview table with search and filtering by Telegram User ID.
- Customizable daily quota limits from 1 to infinity for both global defaults and per-user custom overrides.
- Quota management allowing atomic resets for quiz, explanation, or image upload limits.
- Premium subscription management with duration extensions and Jakarta time zone expiration display.
- Safe user record deletion with atomic persistence to `data/users.json`.

#### [Added] - Messaging & Broadcast System
- Direct messaging utility to send custom formatted notifications to individual Telegram users.
- Broadcast engine to dispatch announcements to all registered users with an enforced 60ms inter-message delay to adhere to Telegram rate limits.
- Fault-tolerant broadcasting that catches blocked or inactive user errors without halting the transmission queue.

#### [Added] - Zero-Dependency Backup & Recovery
- One-click binary `.zip` archive download via `GET /api/backup/download`.
- PKZIP generator bundling `users.json`, `providers.json`, `panel_config.json`, and dynamic `metadata.json`.
- Scheduled daily backup at 05:00 UTC with automated delivery to the administrator's Telegram chat.
- Manual `/backup` Telegram bot command for authorized administrators.

#### [Changed] - Core Architecture & System Resilience
- Decoupled `llm.js` from single-provider static configuration into dynamic fallback runner.
- Retained JSON self-repair pipelines and truncation recovery mechanisms.
- 30-minute idle memory cleanup for chat states and visual buffers.
- Dual-port architecture: port 3000 for cloud health checks and port 5050 for administration.
