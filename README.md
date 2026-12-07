# OpenEazyQ / GampangBot

[![Version](https://img.shields.io/badge/version-1.3.3a-blue.svg)](CHANGELOG.md)
[![Node](https://img.shields.io/badge/node-%3E%3D22.0.0-brightgreen.svg)](package.json)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Telegram Bot](https://img.shields.io/badge/Telegram-%40GampanginBot-2CA5E0.svg?logo=telegram&logoColor=white)](https://t.me/GampanginBot)

> **Open Source Project**  
> Live Telegram Bot: [@GampanginBot](https://t.me/GampanginBot)

This is an open source codebase powering two companion projects: **GampangBot** and **OpenEazyQ** (accessible live on Telegram at [@GampanginBot](https://t.me/GampanginBot)). While designed out-of-the-box as an exam assistant and conceptual tutor, the architecture is modular and versatile: if configured smartly, this project can readily serve as your personal assistant AI agent on Telegram.

It features an embedded standalone web administration panel, a dynamic multi-provider AI fallback engine supporting both OpenAI and Anthropic standards, multi-language internationalization (English & Indonesian), token savings caching, and an automated zero-dependency backup system that encrypts ZIP payloads as `.zip.enc` files.

---

## Key Features

### 1. Telegram Bot Assistant
- **Multi-Language Support (EN & ID):** English default with easy `/language` switching to casual Bahasa Indonesia via inline buttons; all prompts, questions, hints, and explanations strictly adhere to the user's active language.
- **Intelligent Token & Response Caching:** In-memory SHA-256 LRU/TTL cache (`cache.js`) coupled with Anthropic ephemeral cache headers to cut token consumption and latency on repetitive study topics.
- **Interactive Exam Quizzes:** Generates multiple-choice quizzes on demand via `/quiz` or `/quiz <topic>` with strict JSON schema validation and automatic truncation repair.
- **Structured 3-Point Conceptual Tutor:** Delivers concise explanations covering Core Concept, Key Formula/Mechanism, and Quick Tips/Exam Traps.
- **Clean Math Rendering:** Automatically transforms LaTeX mathematical syntax into readable Unicode characters for native Telegram display.
- **Multimodal Visual Inputs:** Accepts exam problem photos and document images directly.
- **Document File Uploads:** Accepts study files and exam blueprints (kisi-kisi) in PDF, DOC, DOCX, XLS, XLSX, XLSB, ODS, CSV, TSV, PPT, PPTX, ODT, ODP, TXT, MD, and RTF (max 10MB). The bot extracts the text itself, so no file-capable AI model is needed; long files are distilled once into a compact topic outline that then powers quizzes and explanations. Files with no readable text (scans) are rejected with guidance to send a photo instead. Document uploads count against the daily file quota.
- **Daily Quotas and Premium Subscriptions:** Enforces daily limits on quizzes, explanations, and file/image uploads for free users (resetting at 00:00 Jakarta WIB). Paid tiers use weekly quiz/explain caps instead: Premium gets 700 quizzes and 1,000 explanations per week, Priority gets 4,700 quizzes and 5,000 explanations per week (resetting Monday 00:00 WIB).
- **Premium Packages and Catalog:** Three premium packages (7, 30, and 90 days) raise the caps (700 quizzes and 1,000 explanations per week, 25 images and 20 files per day); the 90-day package's Priority label raises quiz/explain further to 4,700 and 5,000 per week. The `/catalog` command shows price, duration, and features per package; purchases are handled manually by the owner after the user sends their Telegram ID from `/iduser`.
- **Redeem Codes:** The admin panel can issue redeem codes worth premium days (with optional expiry and max-use limits). Users claim them in chat with `/redeem CODE`, once per user per code, and the days stack.
- **Referral Program:** `/referral` gives every user a personal invite link. Each brand-new user who joins through it earns the inviter 3 days of Premium, for up to 10 invited friends (30 days max); self-referrals and repeat joins earn nothing.
- **Upload Quotas:** Images and document files have separate daily quotas. Free users get 5 of each per day; Premium users get 25 images and 20 files per day. Uploads stay capped for every tier, including Priority.
- **Priority Tier:** The 90-day package flags the account as Priority: a "Premium Priority" status in `/ceklimit`, early access to new features, one extra retry pass across all AI providers when the provider chain is busy, and file uploads extracted ahead of regular users. Admins can also grant or revoke the label manually per user, from the panel's user table or with `/priority <userId> [on|off]`.
- **Changelog Command:** `/changelog` shows curated, user-facing release notes in chat and ends with a link to the full CHANGELOG.md; backend-only changes are not listed there.

### 2. Embedded Admin Panel (Port 5050)
- **Local Web Interface:** Runs on `http://localhost:5050` (or `process.env.PANEL_PORT`) with zero external frontend libraries or heavy frameworks.
- **Password Protection:** Secured with a configurable password (default: `123456`) that can be updated directly from the dashboard.
- **Exposure Warning:** Fresh installs use the known default password, the panel binds to all interfaces, and the app does not enforce HTTPS or the cookie `Secure` attribute. Change the password and restrict port 5050 to trusted networks; see the [operations runbook](docs/operations.md).
- **Trusted Proxy IP Handling:** Leave `TRUST_PROXY` unset unless port 5050 is reachable only through a trusted reverse proxy that overwrites `X-Forwarded-For`; this setting does not replace firewall restrictions or HTTPS. See the [operations runbook](docs/operations.md).
- **Dynamic AI Provider Management:** Add, edit, toggle, and reorder AI model priority chains at runtime.
- **Dual API Protocol Compatibility:** Full support for both OpenAI (`/chat/completions`) and Anthropic (`/messages`) payload formats.
- **Multimodal Vision Filtering:** Detects vision-capable models. Image-based queries are automatically dispatched exclusively to models flagged with vision support.
- **Automated Health Probes and Quarantine:** Performs hourly health probes, quarantining failing providers for 5 minutes, paired with a manual test probe button displaying live round-trip latency in milliseconds.
- **User and Quota Governance:** Inspect all user records, extend premium durations, reset quota counters, or delete accounts.
- **Customizable Quota Limits (1 to Infinity):** Set global free daily limits or per-user overrides for quizzes, conceptual explanations, and image uploads. Values can be set from 1 up to infinity ("unlimited" or -1).
- **Direct Messaging and Throttled Broadcasts:** Send direct messages to specific Telegram IDs or broadcast announcements across all users with an enforced 60ms delay between messages to respect Telegram rate limits.
- **One-Click Encrypted Backup Download:** Exports the application data in an authenticated encrypted `.zip.enc` archive. Backup generation requires a 32-byte `BACKUP_ENCRYPTION_KEY`; see the [operations runbook](docs/operations.md) for key storage, decryption, and restore steps.

### 3. Zero-Dependency Backup Engine
- **Standard ZIP Payload:** Created using Node.js built-in modules (`zlib` and `Buffer`) without third-party ZIP libraries, then encrypted with AES-256-GCM.
- **Daily Automated 05:00 UTC Delivery:** Delivers an encrypted `.zip.enc` archive to the administrator on Telegram every day; the key must be provisioned out of band.
- **Manual Telegram Backup Command:** Allows authorized administrators to trigger an immediate encrypted backup delivery using `/backup`.

---

## System Requirements

- Node.js version 22 or higher
- Telegram Bot Token from @BotFather
- AI API Key from OpenAI, Anthropic, TokenHarbor, OpenRouter, Groq, or any compatible provider

---

## Installation and Setup

1. **Clone the repository and install dependencies:**
   ```bash
   git clone https://github.com/satirrdev/openeazyq.git
   cd openeazyq
   npm ci
   ```

2. **Configure Environment Variables:**
   Create a `.env` file in the root directory:
   ```env
   # Telegram Bot Token from @BotFather
   TELEGRAM_BOT_TOKEN=your_telegram_bot_token_here

   # Telegram Admin User ID (numeric)
   ADMIN_ID=1234567890

   # Initial AI Provider Configuration (Optional, manageable in Admin Panel)
   AI_BASE_URL=https://tokenharbor.ai/v1
   AI_API_KEY=your_ai_api_key_here
   AI_MODEL_NAME=deepseek-v4.1-flash:free
   AI_FALLBACK_MODEL_NAME=mimo-v2.6-flash:free

   # Service Ports
   PORT=3000          # Cloud health check dummy port (Render / Koyeb)
   PANEL_PORT=5050    # OpenEazyQ Web Admin Panel port

   # Optional: only behind a trusted reverse proxy that overwrites X-Forwarded-For
   # TRUST_PROXY=true
   ```

   Encrypted backup generation also requires `BACKUP_ENCRYPTION_KEY` (32 bytes, encoded as 64 hex digits or canonical Base64). Provision it through a secret manager; for local use, keep it only in the ignored `.env` file. Never commit the key or store it beside the archive. See the [operations runbook](docs/operations.md).

3. **Start the Application:**
   ```bash
   npm start
   # or
   node index.js
   ```

---

## Admin Panel Guide

Once the service is running:
1. Open your browser and navigate to `http://localhost:5050`.
2. Enter the administrator password (default: `123456`).
3. Manage system resources across five tabs:
   - **Overview:** System summary displaying total users, active premium subscribers, and provider health.
   - **AI Providers:** Configure fallback sequences, add Anthropic or OpenAI models, toggle vision flags, and test response latencies.
   - **Users:** Search users by Telegram ID, reset daily quotas, or extend premium subscriptions.
   - **Messaging:** Send direct messages to specific chat IDs or broadcast messages to all users with live delivery tracking.
   - **Settings:** Change the login password and download the encrypted `.zip.enc` backup. The route returns an opaque-data MIME type.

---

## Project Structure

```
gampangbot/
├── index.js          # Main entry point, initializes port 3000 and port 5050 servers
├── bot.js            # Telegram router, quiz state machine, sendSmart, and broadcast engine
├── llm.js            # Dynamic AI execution, multi-provider fallback, prompt caching, JSON repair
├── providers.js      # Dynamic provider registry, health probes, and quarantine manager
├── panel.js          # Standalone HTTP web server on port 5050 and admin dashboard UI
├── panel_auth.js     # Token session management and password hashing
├── store.js          # Atomic user quota, language settings, and premium persistence to data/users.json
├── backup.js         # Zero-dependency ZIP generator, encrypted delivery, and 05:00 UTC scheduler
├── secure_storage.js # File protection and versioned AES-256-GCM backup envelope
├── i18n.js           # Multi-language string dictionaries (EN default, ID) and prompt factories
├── cache.js          # In-memory SHA-256 response & prompt cache with TTL and token savings tracking
├── quiz.js           # Multiple-choice quiz generator and conceptual tutor prompts
├── math.js           # Regex pipeline converting LaTeX to clean Telegram Unicode
├── data/
│   ├── users.json        # User quota and subscription records
│   ├── providers.json    # Dynamic AI provider configuration
│   └── panel_config.json # Admin panel password hash and settings
├── tests/            # Legacy scripts, Node tests, and isolated aggregate runner
├── CHANGELOG.md      # Version history and feature release logs
└── README.md         # OpenEazyQ documentation
```

---

## Tests, CI, and Security Notes

Run the suite with `npm test`. The runner gives each legacy script a fresh temporary project/data copy, then runs Node tests at concurrency 1 in a separate sandbox; `.env` and runtime data are not copied. GitHub Actions is defined in [`.github/workflows/ci.yml`](.github/workflows/ci.yml) and runs Node 22, `npm ci`, the test suite, and `npm audit --omit=dev --audit-level=high`.

The latest full `npm test` run (2026-11-25, Node v24.22.1) passed: all 8 legacy scripts passed, including `test_quota_limits.js` at 56/56 and `test_routing_timeout.js` at 67/67; the serial Node-test group passed 57/57. The admin backup route and dashboard label both use `.zip.enc` with an opaque-data MIME type. Four moderate advisories remain in the `request` / `request-promise` dependency chain under `node-telegram-bot-api@0.66.0`; the available remediation requires a major 2.x upgrade and is not forced here. See the [operations runbook](docs/operations.md) for proxy and accepted panel-risk guidance.

---

## License

This project is licensed under the Apache-2.0 License. See the [LICENSE](LICENSE) file for details.
