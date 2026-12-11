<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logos/openinbox-lockup-dark.png">
  <img src="assets/logos/openinbox-lockup-light.png" width="320" alt="OpenInbox">
</picture>

### Free, unlimited business email on your own domains

Unlimited users, mailboxes, aliases and domains, hosted entirely in your own free Cloudflare account.<br>
No per-seat fees, no servers to run, no vendor holding your mail.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/aibestfriend3-ops/Oinbox)

[![License: MIT](https://img.shields.io/badge/license-MIT-6366f1.svg)](LICENSE)
![Runs on Cloudflare Workers](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-f38020?logo=cloudflare&logoColor=white)
![Status: beta](https://img.shields.io/badge/status-beta-yellow.svg)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](#contributing)

[Features](#features) · [Screenshots](#screenshots) · [Deploy](#deploy) · [Roadmap](#roadmap) · [Contributing](#contributing)

</div>

![OpenInbox: unlimited business email, forever free](assets/openinbox-social-preview-1280x640.png)

> [!WARNING]
> **OpenInbox is in beta.** It may have bugs and needs extensive testing. Try it on a spare domain before you rely on it for important mail. See [Project status](#project-status).

## Contents

- [Why OpenInbox](#why-openinbox)
- [Who it's for](#who-its-for)
- [Features](#features)
- [AI Assistant](#ai-assistant)
- [Calendar & Booking](#calendar--booking)
- [Contracts & E-Sign](#contracts--e-sign)
- [Activity Center & Proactive Follow-Ups](#activity-center--proactive-follow-ups)
- [Multi-Business CRM & AI Knowledge Base](#multi-business-crm--ai-knowledge-base)
- [Custom Folders & Auto-Routing Rules](#custom-folders--auto-routing-rules)
- [Screenshots](#screenshots)
- [How it works](#how-it-works)
- [Deploy](#deploy)
- [Free-tier limits](#free-tier-limits)
- [Use it responsibly](#use-it-responsibly)
- [Updating](#updating)
- [Troubleshooting](#troubleshooting)
- [Roadmap](#roadmap)
- [Project status](#project-status)
- [Contributing](#contributing)
- [License](#license)

## Why OpenInbox

Business email usually costs a few dollars per user per month, every month. OpenInbox gives you the same thing for free: one Cloudflare Worker and one D1 database, deployed into **your** Cloudflare account with a single click. You own the data and the domains, and adding the tenth or the hundredth user costs nothing.

| | Typical hosted email | OpenInbox |
| --- | --- | --- |
| **Price** | Per user, per month | Free on Cloudflare's free plan |
| **Users and mailboxes** | Paid seats | Unlimited |
| **Domains and aliases** | Often capped | Unlimited |
| **Where your mail lives** | The vendor's servers | Your own Cloudflare account |
| **Source code** | Closed | Open source (MIT) |

## Who it's for

| Who | What OpenInbox gives them |
| --- | --- |
| **Solo and indie developers** | `you@yourproduct.com` for every side project, without paying for each one |
| **Small businesses and startups** | Shared `support@`, `sales@` and `billing@` for a growing team, with no per-seat bill |
| **Freelancers, agencies and consultants** | Mail for several brands or client domains, managed from one place |
| **Open-source projects, nonprofits and communities** | Role addresses and shared inboxes on a zero budget |
| **Families and personal domains** | A mailbox for everyone on `yourname.com` |
| **Privacy-minded people and self-hosters** | Mail in your own account, running code you can read |

OpenInbox is built for everyday conversations. It is not a bulk or marketing sender (see [Use it responsibly](#use-it-responsibly)).

## Features

**Mail**
- Receive on any domain in your Cloudflare account. Email Routing is set up for you.
- Send through Resend, Brevo, Mailjet, Cloudflare Email Sending or any SMTP server. When one provider hits its free limit, mail falls back to another.
- Threads, All Mail, unified **All Businesses / All Unread** view, full active mailbox address headers (`Inbox · user@domain.com`), search (`from:` `has:attachment` `before:`), custom folders, zero-neuron auto-routing rules, labels, filters, snooze, scheduled and undo send.
- Forwarding: keep the mail here and forward a copy to Gmail or any other address. Cloudflare does the forwarding, so it doesn't use your sending quota.
- Command palette and keyboard shortcuts, dark mode, mobile layout.

**Teams**
- Unlimited users, with personal and shared inboxes.
- Aliases, `you+tag@` addressing and catch-all.

**Admin & Per-Domain Branding**
- Dashboard with traffic, free-tier usage and delivery and audit logs.
- Domain health checks with one-click repair. DNS records (SPF, DKIM, DMARC) are written for you.
- **Per-Domain Company Logo & Branding:** Upload a PNG/JPEG company logo and display name per domain—automatically rendered on public Booking pages, confirmation & invite emails, E-Sign portals, Starter NDA PDFs, and sealed Audit Certificates—plus optional one-click Cloudflare path-only Worker Routes for direct-domain `/book/*` & `/sign/*` links.
- A sender logo per domain ([BIMI](https://bimigroup.org/)): upload a square SVG and OpenInbox hosts it and writes the `default._bimi` record.

**AI Assistant (Workers AI + Multi-Provider)**
- Collapsible AI side panel to summarize threads, search your own mailboxes, check calendar availability/booking links, draft NDA signing links, and generate or refine reply drafts.
- Built-in Cloudflare Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) plus OpenAI, Anthropic, Google Gemini, OpenRouter, or any custom OpenAI-compatible API with preset model dropdowns, fallback ordering, and usage meters.
- Optional per-mailbox inbound auto-drafting (`off` by default) with custom per-mailbox AI instructions and neuron-safe per-business Knowledge Snippet + CRM contact note grounding.
- Draft-only by design: replies are saved into **Drafts** for human review and never sent automatically.
- Prompt-injection scanning on inbound mail and strict multi-tenant isolation across users and mailboxes.

**Calendar & Booking (Cal.com-style)**
- Native serverless scheduling tab (**Calendar & Booking**) to configure weekly working hours, IANA timezone, and Event Types tied to your business mailboxes.
- **Automatic `bookings.<domain>` Subdomains:** Auto-provisions Cloudflare Custom Domains for `bookings.<domain>` (with live status & one-click **Activate on Cloudflare**) to serve a branded public Booking Directory at `/`, clean `https://bookings.<domain>/<slug>` links, and `/cancel/:token` pages without login (with legacy `/book/:username/:slug` fallback).
- **Multi-Guest Bookings & Host "Send Booking / Invite":** Public **+ Add Guests** support plus a host modal to email a booking link OR book & dispatch multi-attendee RFC 5545 `.ics` invites immediately to up to 20 recipients.
- **Personalized Greetings & CRM Auto-Lookup:** Greets every recipient by Full Name (`"Hi John Doe,"`) using explicit names or automatic `crm_contacts` lookup (falling back cleanly to `"Hi,"`), while always attributing invites to the specific mailbox's display name.
- **Send as User vs. Send as Company Identity:** Send invites from the host's personal mailbox or an automated company address (`booking+invite@<domain>` with customizable prefix), clean company `From` / `.ics` `ORGANIZER` name, `Reply-To` routed back to the host mailbox, and the host preserved in `.ics` `ATTENDEE`.
- Rich Text & Raw HTML Event Type description editor, static Confirmation Email Attachments (up to 3 files / 5 MB in R2 `DOCS_BUCKET` with `<1 MB` D1 fallback), and optional **Auto-Generate E-Signature Link on Booking**.

**Contracts & E-Sign (DocuSeal-style)**
- Native **Contracts & E-Sign** tab with a browser-based `pdfjs-dist` visual PDF field editor (click and drag **Signature**, **Initials**, **Date**, and **Text** fields assigned to **Party B** or **Party A** countersigners).
- Public mobile-friendly `/sign/:signing_token` portal branded with each domain's company logo, draw/type signature pad, `viewed` IP/User-Agent tracking, **"Adopt & Sign"** sealing, post-signing custom packets (`separate_attachment` or `merge_into_pdf`), and **Chain-to-Booking** CTA links.
- **Automatic Signed PDF BCC Delivery:** Configure a per-mailbox **Default E-Sign Document BCC** (legal/archive) plus per-request **BCC Recipients (optional)** overrides so finalized sealed PDFs are automatically BCC'd across all sending providers.
- One-click **Resend Email** on pending/viewed requests plus explicit provider delivery-failure warning banners and `email_failed` audit trail events.
- Server-side `pdf-lib` coordinate stamping, branded **Certificate of Completion & Audit Trail** page, finalized **SHA-256** digest via Web Crypto, R2 `DOCS_BUCKET` storage (with automatic ≤1.5 MB D1 fallback), and automatic sealed PDF emails to all parties.

**Activity Center & Proactive Follow-Ups**
- Top-bar **Activity Bell (`🔔`)** with unread badge and slide-over **Activity Center** drawer unifying AI auto-drafts, bookings, e-signature views/completions, and follow-up nudges across your mailboxes, with type filters, click-to-jump navigation, **Mark all as read**, per-item **`×` Dismiss**, and **Clear all**.
- Visibility-aware live polling (pauses automatically when the browser tab is hidden) with dismissible pop-up notification banners and an optional **Browser Desktop Notifications** toggle.
- Neuron-safe Proactive Follow-Up Reminders running via daily Cloudflare Cron (`"0 14 * * *"`) or manual trigger: 0-neuron alerts for contracts unsigned > 48h, plus opt-in per-mailbox follow-up drafts for unanswered sent threads > 72h (capped at 3 lightweight Workers AI drafts per run, saved strictly as Drafts).

**Multi-Business CRM & AI Knowledge Base**
- Custom per-mailbox **Business Label** and **Badge Color** shown contextually in **All Businesses / All Unread**, the Email Composer (**Sending as…**), and the **Activity Center** (and hidden in single-mailbox views to keep inboxes clutter-free).
- Collapsible **Contact & CRM Card** on every open thread with editable contact details, tags, debounced auto-saving **Private Notes**, and 360° interaction history across past email threads, Bookings, and E-Sign documents.
- Per-mailbox **Knowledge Base** FAQ/pricing/policy snippets with top-3 keyword matching and CRM note injection into both inbound auto-drafting and the AI side panel.

**Custom Folders & Auto-Routing Rules**
- Dedicated **Folders** section in the left sidebar (above **Labels**) with color-coded folders, unread counts, **Move to Folder** / **Move to Inbox** actions (single & bulk), and safe thread-preserving folder deletion.
- Zero-neuron deterministic **Folder Rules** (priority-ordered matching on sender email, sender domain, subject, or subject/body + optional auto mark-as-read) with one-click **Run Rules Now** for existing Inbox threads.
- One-click **"Always move from [sender]…"** (`⚡`) quick-rule popover inside any open thread to match an exact email or entire domain, pick or create a folder inline, save the rule, and move matching Inbox threads right away.

**Security**
- HTML mail is sanitized and sandboxed, and remote images are blocked until you allow them.
- Mail that fails SPF, DKIM or DMARC goes to Spam.
- Optional senders' logos ([BIMI](https://bimigroup.org/)) next to mail that passes DMARC, fetched by the server so senders can't tell when you read their mail.
- Optional two-factor sign-in. Stored credentials are encrypted.

## Screenshots

<sub>Click any screenshot to open it full size.</sub>

**Mail**

<table>
  <tr>
    <td width="25%" align="center"><a href="assets/screens/mail-light.png"><img src="assets/screens/mail-light.png" alt="Mail client, light mode"></a><br><sub>Inbox, light</sub></td>
    <td width="25%" align="center"><a href="assets/screens/mail-dark.png"><img src="assets/screens/mail-dark.png" alt="Mail client, dark mode"></a><br><sub>Inbox, dark</sub></td>
    <td width="25%" align="center"><a href="assets/screens/mail-composer.png"><img src="assets/screens/mail-composer.png" alt="Composer"></a><br><sub>Composer</sub></td>
    <td width="25%" align="center"><a href="assets/screens/mail-command-palette.png"><img src="assets/screens/mail-command-palette.png" alt="Command palette"></a><br><sub>Command palette</sub></td>
  </tr>
</table>

**Admin**

<table>
  <tr>
    <td width="33%" align="center"><a href="assets/screens/admin-overview-light.png"><img src="assets/screens/admin-overview-light.png" alt="Admin overview, light mode"></a><br><sub>Overview, light</sub></td>
    <td width="33%" align="center"><a href="assets/screens/admin-overview-dark.png"><img src="assets/screens/admin-overview-dark.png" alt="Admin overview, dark mode"></a><br><sub>Overview, dark</sub></td>
    <td width="33%" align="center"><a href="assets/screens/admin-mail-flow-dark.png"><img src="assets/screens/admin-mail-flow-dark.png" alt="Mail flow log"></a><br><sub>Mail flow</sub></td>
  </tr>
  <tr>
    <td width="33%" align="center"><a href="assets/screens/admin-users.png"><img src="assets/screens/admin-users.png" alt="Users"></a><br><sub>Users</sub></td>
    <td width="33%" align="center"><a href="assets/screens/admin-domains.png"><img src="assets/screens/admin-domains.png" alt="Domains"></a><br><sub>Domains</sub></td>
    <td width="33%" align="center"><a href="assets/screens/admin-integrations.png"><img src="assets/screens/admin-integrations.png" alt="Integrations"></a><br><sub>Integrations</sub></td>
  </tr>
</table>

## How it works

Everything runs inside your own Cloudflare account. There is no OpenInbox server in between.

| Part | What it does |
| --- | --- |
| **Cloudflare Email Routing** | Receives mail for your domains and hands it to the Worker |
| **One Worker** | Runs the web app, mail/CRM/knowledge/folder/booking/e-sign/activity APIs, inbound mail handling & zero-neuron folder routing, `pdf-lib` PDF sealing, and scheduled jobs (including daily proactive follow-ups) |
| **One D1 database** | Stores mailboxes, messages, custom folders & routing rules, CRM contacts, AI knowledge snippets, users, availability/bookings, contract templates/audit trails, activity logs, and settings (self-initializing on first request) |
| **Cloudflare Workers AI** | Powers the collapsible AI side panel, optional per-mailbox inbound auto-drafting grounded in per-business knowledge snippets & CRM notes, and capped proactive follow-up drafts (with optional external AI providers) |
| **A sending provider** | Delivers outgoing mail, `.ics` booking confirmations (with attachments & e-sign links), and sealed PDF contracts (Resend, Brevo, Mailjet, Cloudflare or SMTP), with fallback between them |
| **R2 (`DOCS_BUCKET` / optional)** | Stores PDF contract templates, sealed e-signatures, and booking confirmation attachments (with automatic D1 chunked fallback if unbound), plus optional large email attachments |

## AI Assistant

This fork infuses AI email assistant capabilities inspired by [cloudflare/agentic-inbox](https://github.com/cloudflare/agentic-inbox) directly into OpenInbox's D1 database, multi-user authentication, scheduling, e-signatures, and UI—with **no extra secrets or manual CLI migrations required**.

### Capabilities

- **Collapsible AI Side Panel:** Open the **✨** button next to the search bar or in any thread toolbar to:
  - Summarize the active conversation and extract action items.
  - Search across your own accessible mailboxes with clickable thread results.
  - Inspect upcoming meetings and open slots (`get_upcoming_bookings`, `get_booking_links`) and drop your live `/book/:username/:slug` link straight into a reply draft.
  - List contract templates (`list_signature_templates`) and generate personalized `/sign/:signing_token` NDA/contract links (`create_signature_request`) inserted directly into a reply draft.
  - Generate or refine reply drafts and open them straight into the composer.
- **Opt-In Inbound Auto-Drafting:** Configure per mailbox in **Account menu → Mail settings → AI Assistant** (`/settings/ai-assistant`) or from the **Admin Dashboard** (**Admin → Inboxes → `<inbox>`**):
  - **Auto-draft incoming replies** (`ai_auto_draft_enabled`, default `false`) so Workers AI neurons are only spent on mailboxes you choose.
  - **Custom AI instructions** (`custom_ai_prompt`) for per-mailbox tone, business hours, FAQs, and sign-off rules.
- **Safety & Multi-Tenant Isolation:**
  - **Draft-only:** Auto-drafts and assistant drafts (including booking & NDA signing replies) are saved to OpenInbox's `Drafts` for human review and are never sent automatically.
  - **Prompt-injection protection:** Inbound mail is scanned fail-closed before auto-drafting; bulk mail, mailing lists, and `no-reply` addresses are skipped automatically.
  - **Strict access control:** Every AI route and tool call verifies the signed-in user's session and filters strictly by `user_id` and `mailbox_members`.
- **Multi-Provider AI Integrations & Usage Tracking:** Works out of the box with Cloudflare Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`)—or connect **OpenAI**, **Anthropic**, **Google Gemini**, **OpenRouter**, or any **Custom OpenAI-compatible API** in **Admin → Integrations → AI providers**, with preset model dropdowns (plus custom model IDs), encrypted API keys, fallback order, optional daily/monthly request caps, and live request + token usage meters. You can also change the built-in Workers AI model from **Admin → Settings → AI Assistant** (or the optional `AI_MODEL` Worker variable).

## Calendar & Booking

A native, Cal.com-style scheduling module (`src/booking/*`) running 100% serverlessly on Cloudflare Workers + D1—with zero external servers and self-initializing D1 tables (`booking_event_types`, `booking_availability`, `bookings`, `booking_file_chunks`, plus `domains.bookings_hostname`).

- **Dashboard ("Calendar & Booking" tab — `/calendar`):**
  - Configure weekly working hours (Sun–Sat) and your IANA timezone once across all event types.
  - Create, toggle, and edit Event Types (e.g., *30-Min Intro Call*) tied to any of your business mailboxes, with duration (`15–120 min`), location type (**Video / Custom Link**, **Phone Call**, **In-Person**), and one-click **Copy Booking Link**.
  - **Automatic `bookings.<domain>` Subdomains (Cloudflare Custom Domains):** OpenInbox automatically provisions `bookings.<domain>` on Cloudflare via Workers Custom Domains (with a live status card and one-click **Activate on Cloudflare** button in `/calendar`). Once active, `https://bookings.<domain>/` serves a branded **Public Booking Directory**, `https://bookings.<domain>/<slug>` opens the booking page directly, and `https://bookings.<domain>/cancel/:token` handles cancellation—with legacy `/book/:username/:slug` links always working as a fallback.
  - **Host "Send Booking / Invite" Modal & Personalized Greetings:** Click **Send Booking / Invite** to email one or multiple recipients (up to 20) in two modes: **(a) Send Booking Link** (branded email with clickable booking URL) or **(b) Book & Send Confirmed Invite Now** (creates the confirmed booking and emails the `.ics` invite immediately). Supports structured **Full Name + Email** entries, comma/angle-bracket paste (`John Doe <john@example.com>`), and automatic **`crm_contacts` auto-lookup** (`GET /api/booking/contact-lookup`) so every recipient receives a personal greeting (`"Hi John Doe,"`, falling back cleanly to `"Hi,"`) while the invite body preserves the specific mailbox's display name (e.g., `"Frank Powell invited you to schedule..."`).
  - **Send as User vs. Send as Company Sender Identity:** Choose per Event Type (and override per invite in the **Send Booking / Invite** modal) between **Send as User** (host's mailbox address & name) and **Send as Company** (sends from `booking+invite@<domain>` or a custom prefix, sets the `From` and `.ics` `ORGANIZER` display name to `brand_label` or the capitalized TLD-stripped domain, sets `Reply-To` to the host's real mailbox, and keeps the host mailbox in the `.ics` `ATTENDEE` list so the event appears on the host's calendar).
  - **Rich Text & Raw HTML Description Editor:** Format Event Type descriptions with a full visual toolbar (**Bold**, **Italic**, **Underline**, `H1`–`H6` headings, Font-Size `A↓` / pixel selector `12px–48px` / `A↑`, bullet & numbered lists, and inline hyperlinks) or toggle **Raw HTML (`</>`)** to paste custom HTML directly—preserving safe inline typography styles (`font-size`, `line-height`, `color`, `text-align`, etc.). Content is XSS-sanitized both server-side via Cloudflare `HTMLRewriter` and client-side via `DOMPurify`, rendered cleanly on the public booking page and HTML confirmation email, and automatically converted to URL- & bullet-preserving plain text for `.ics` invites.
  - **Confirmation Email Attachments:** Upload up to **3 static files** per Event Type (PDF, DOCX/DOC, PNG/JPG/WEBP, max **5 MB** total) stored in R2 `DOCS_BUCKET` (with automatic `<1 MB` chunked D1 fallback in `booking_file_chunks`), bundled automatically alongside `invite.ics` when a guest books, and cleanly deleted from R2/D1 when removed or when the Event Type is deleted.
  - **Auto-Generate E-Signature Link on Booking:** Optionally link any saved E-Signature template (`linked_signature_template_id`) to an Event Type. When a guest confirms a booking, OpenInbox automatically creates a personalized `/sign/:signing_token` request pre-filled with the guest's name and email and embeds a prominent **"Review & Sign Document"** callout inside the booking confirmation email, the `.ics` event description, and the Booking Confirmed page.
  - View upcoming and past/cancelled bookings (including additional guests) with `.ics` downloads and one-click host cancellation.
- **Public Booking & Cancellation Pages (no login required):**
  - `https://bookings.<domain>/<slug>` and `/book/:username/:slug` display each domain's uploaded company logo & name (`src/branding/*`), auto-detect the visitor's timezone, compute real-time conflict-free slots, collect Guest Name, Email, Notes, and optional **+ Add Guests** (with optional guest names + CRM fallback for personalized greetings).
  - `/cancel/:cancel_token` and `/book/cancel/:cancel_token` let guests cancel cleanly and immediately free up the slot.
- **Native Multi-Attendee `.ics` Calendar Invites:**
  - Pure TypeScript RFC 5545 `.ics` files (`METHOD:REQUEST` on confirm, `METHOD:CANCEL` on cancel) include all `ATTENDEE` entries and are emailed automatically to the host mailbox, primary guest, and every additional guest with personalized greetings, static attachments, auto-generated signing link, and cancellation link.
- **AI Side Panel Integration:**
  - Strictly scoped to the signed-in `user_id`, the AI tools `get_booking_links` and `get_upcoming_bookings` let you ask *"Draft a reply with my open slots and booking link"* right inside any Mail thread.

## Contracts & E-Sign

A native, DocuSeal-style PDF e-signature and cryptographic sealing module (`src/esign/*`) built with pure-JS edge libraries (`pdf-lib` on the Worker, `pdfjs-dist` in the browser, Web Crypto SHA-256) and self-initializing D1 tables (`signature_templates`, `signature_requests`, `signature_request_signers`, `signature_file_chunks`).

- **Dashboard ("Contracts & E-Sign" tab — `/esign`):**
  - **Visual Multi-Party Template Field Editor:** Upload any PDF (Mutual NDA, Service Agreement, etc.) or generate a ready-to-use **Starter Mutual NDA** (stamped with your domain's uploaded company logo & name), render every page in the browser via `pdfjs-dist`, and click/drag to place **Signature**, **Initials**, **Date**, and **Text** fields assigned to either **Party B (External Recipient)** or **Party A (Internal Countersigner)** with color-coded role badges.
  - **Post-Signing Packet & Chain to Booking:** Attach an optional custom file per template (e.g., *Company Policy*, *Onboarding Guide*, or *Welcome Packet*) stored in R2 (`DOCS_BUCKET` or D1 fallback), choose whether to send it as a **separate email attachment** (`separate_attachment`) or **merge its PDF pages directly before the Audit Certificate** (`merge_into_pdf`), and optionally link any Booking Event Type for a one-click **"Schedule Your Kickoff Call"** CTA upon completion.
  - **Signed PDF Delivery with Automatic BCC:** Set a per-mailbox **Default E-Sign Document BCC** (`mailboxes.default_document_bcc`) in **Mail settings → Signature & Identity** for legal/compliance archiving, and override or add **BCC Recipients (optional)** (`signature_requests.bcc_emails`) on any individual signature request. On completion, the finalized sealed PDF is automatically BCC'd across all configured sending providers (Resend, Brevo, Mailjet, Cloudflare, SMTP).
  - **Single-Signer or Dual-Company Countersigning:** Send single-signer requests or add an internal countersigner with sequential signing order (e.g., External Recipient signs first → automatically emails Internal Countersigner → seals and distributes only after all parties sign), track per-party status pills (`waiting`, `pending`, `viewed`, `signed`, `declined`), copy unique `/sign/:signing_token` links, inspect chronological audit logs + SHA-256 hashes, and download finalized sealed PDFs.
  - **Resend Email & Delivery Failure Alerts:** Click **Resend Email** (`POST /api/esign/requests/:id/resend`) on any `pending` or `viewed` request to re-deliver the signing invite to the currently active signer (single- or two-party), with explicit warning banners and `email_failed` audit trail events whenever a sending provider rejects an invite email.
- **Public Signing Portal (`/sign/:signing_token` — no login required):**
  - Mobile-friendly signing room branded with the sending domain's custom company logo & display name, with a live multi-party progress strip and read-only previews of earlier signers' stamped fields when countersigning.
  - Automatically records `viewed_at`, `CF-Connecting-IP`, and browser `User-Agent` per signer on first open.
  - Signers draw a signature on an HTML5 `<canvas>` or type a stylized signature, fill required Date/Text/Initials fields live over the rendered PDF, consent electronically, and click **"Adopt & Sign"** (or **Decline**). After full completion, the portal displays the sealed download and optional **Chain-to-Booking** CTA button.
- **Server-Side PDF Sealing, SHA-256 Audit Certificate & R2 Storage:**
  - Triggers final sealing only after every required signer has signed, stamping all parties' PNG signatures/initials and text/date values onto their exact coordinates via `pdf-lib`.
  - In `merge_into_pdf` mode, appends the custom packet PDF pages directly after the signed agreement and before the Certificate of Completion page.
  - Appends a branded **Certificate of Completion & Audit Trail** page listing Document ID, Title, all Parties (`Party A` & `Party B`) with individual UTC timestamps (`Viewed`, `Signed`), IPs, User-Agents, post-signing packet metadata, and cryptographic digests, then computes the finalized PDF's **SHA-256 hash** via `crypto.subtle.digest('SHA-256', ...)`.
  - Stores PDFs in Cloudflare R2 (`DOCS_BUCKET` → `openinbox-documents`) with an automatic chunked D1 fallback (up to 1.5 MB) if `DOCS_BUCKET` is not bound yet, and emails the sealed PDF (plus any `separate_attachment` custom packet, booking CTA, and configured BCC recipients) to all signing parties and the sender's business mailbox.
- **AI Side Panel Integration:**
  - Strictly scoped to the signed-in `user_id`, the AI tools `list_signature_templates` and `create_signature_request` (with optional `countersignerName` / `countersignerEmail`) let you ask *"Draft an NDA reply for this lead"* to generate a personalized `/sign/:signing_token` link and insert it straight into your reply draft.

## Activity Center & Proactive Follow-Ups

A unified, 100% serverless real-time Command Center (`src/activity/*`) built on Cloudflare Workers + D1 with zero external messaging dependencies, self-initializing D1 schema (`activity_logs` + `mailboxes.proactive_followup_enabled`), and strict `user_id` multi-tenant isolation.

- **Centralized Event Feed (`src/activity/logger.ts`):**
  - Automatically records background events across all of your accessible business mailboxes—**AI auto-drafts** (`ai.draft_created`), **bookings created & cancelled** (`booking.created`, `booking.cancelled`), **e-signature documents viewed & completed** (`document.viewed`, `document.signed`), and **proactive follow-up nudges** (`followup.nudged`)—wrapped safely so logging never interrupts primary email, booking, or signing flows.
- **Top-Bar Activity Bell & Slide-Over Drawer:**
  - Click the **Activity Bell (`🔔`)** with its live unread count badge in the top navigation bar to open the slide-over **Activity Center** drawer.
  - Filter chronologically by **`All`**, **`AI Drafts`**, **`Bookings`**, **`Signatures`**, or **`Follow-Ups`**, mark individual items or **Mark all as read**, dismiss individual items with the top-right **`×`** button (`DELETE /api/activity/:id`), or click **Clear all** (`DELETE /api/activity/clear`) to empty the feed and reset the unread badge to `0` (while preserving proactive follow-up deduplication). Click any item to mark it read and jump directly to the relevant thread/draft, booking, or contract.
- **Live Pop-Up Toast Banners & Browser Desktop Notifications:**
  - Polls `/api/activity/unread` lightly every 20 seconds while the app is open—and **automatically pauses when the browser tab is hidden** (`document.visibilityState`) to conserve Cloudflare D1 reads.
  - Displays a sleek, dismissible **pop-up banner** in the bottom-right corner with a quick-open button whenever a new unread event arrives, plus an optional **Browser Desktop Notifications** toggle in the drawer header using the native browser `Notification` API so you see OS-level alerts even when minimized.
- **Neuron-Safe Proactive Follow-Up Reminders (Daily Cron + Manual Trigger):**
  - Runs once daily via Cloudflare Cron (`"0 14 * * *"`) or on demand from the drawer's **Check Follow-Ups** button (`POST /api/activity/run-followups`).
  - **Unsigned Contracts (> 48h — 0 AI Neurons):** Pure SQL checks detect `pending`/`viewed` e-signature requests older than 48 hours and log deterministic `followup.nudged` activity items with zero AI token spend.
  - **Unanswered Sent Threads (> 72h — Opt-In & Hard-Capped):** For mailboxes where **Proactive follow-up drafts** (`proactive_followup_enabled`) is turned on in **Mail settings → AI Assistant**, SQL locates sent threads with no reply after 72 hours, drafts a concise check-in using lightweight `@cf/meta/llama-3.1-8b-instruct` (**hard-capped at 3 threads per daily run** to stay comfortably within Workers AI's free tier), saves each follow-up strictly in **Drafts** for human review, and deduplicates so no thread or contract is nudged twice.

## Multi-Business CRM & AI Knowledge Base

Three interconnected multi-business intelligence modules (`src/crm/*`, `src/knowledge/*`) running 100% serverlessly on Cloudflare Workers + D1 with self-initializing tables (`crm_contacts`, `ai_knowledge_snippets`, plus `mailboxes.brand_label` and `mailboxes.brand_color`) and strict `user_id` + `mailbox_id` isolation.

- **Cross-Business Identity Badges & Unified Master View:**
  - Configure a custom **Business Label** (`brand_label`, defaulting to the domain name) and **Badge Color** (`brand_color`) per mailbox under **Mail settings → Signature & Identity**.
  - Use the **All Businesses** / **All Unread** toggle in the left sidebar to monitor every business mailbox in one unified list.
  - **Context-Aware Visibility:** Color-coded business pill badges appear automatically where cross-account context matters—inside **All Businesses** / **All Unread**, the Email Composer (**Sending as…**), and the **Activity Center** feed—while staying hidden in single-mailbox views (`Inbox`, `Sent`, `Drafts`, `Starred`, or a single mailbox's custom folder) to keep your thread list clean.
- **Auto-Enriched CRM Contact Sidebar (`src/crm/*`):**
  - Open any email thread to view the collapsible **Contact & CRM Card** in the right-hand panel for the external sender/recipient.
  - Edit `full_name`, `company`, `phone`, and `tags` (e.g., `VIP, Lead`), plus a debounced auto-saving **Private Notes** field stored in `crm_contacts`.
  - **360° Interaction History:** Automatically aggregates past email threads with that contact, upcoming/past **Bookings** (`bookings`), and sent/signed **Documents & NDAs** (`signature_requests`) directly from D1.
- **Per-Business AI Knowledge Snippets & Neuron-Safe Context Injection (`src/knowledge/*`):**
  - Manage approved FAQ, pricing, retainer, and policy snippets per business mailbox under **Mail settings → Knowledge Base** (`/settings/knowledge`), with optional trigger keywords (`price, cost, quote`) and active/inactive toggles.
  - Before calling Workers AI (or your configured external AI provider), both **inbound auto-drafting** and the **AI side panel** fetch up to the **top 3 matching active snippets** for that mailbox plus any saved **CRM `private_notes` and `tags`** for the sender—grounding replies in approved business facts while keeping prompt tokens and free-tier neuron usage low.

## Custom Folders & Auto-Routing Rules

Organize high-volume multi-business inboxes cleanly with dedicated Custom Folders and zero-neuron deterministic Auto-Routing Rules (`src/folders/*`) backed by self-initializing D1 tables (`custom_folders`, `folder_routing_rules`, and nullable `threads.folder_id`)—fully backwards-compatible with existing Labels, Search, AI, Bookings, and CRM history.

- **Custom Email Folders:**
  - Manage folders directly from the **Folders** section in the left sidebar (above **Labels**) with a **`+`** button to create named, color-coded folders (scoped to a specific business mailbox or global across your mailboxes) and live unread badges per folder.
  - Move individual threads or bulk selections using **Move to Folder** in the thread toolbar (removing them from the main Inbox where `folder_id IS NULL` while keeping all Labels, CRM history, and searchability intact), or click **Move to Inbox** to return them.
  - Deleting a custom folder safely resets all of its threads back to `folder_id = NULL` (returning them to Inbox) without deleting any messages.
- **Zero-Neuron Auto-Routing Folder Rules (`src/folders/routing.ts`):**
  - Manage rules in **Mail settings → Folder Rules** (or via the quick **`⚡`** shortcut next to any folder in the left sidebar).
  - Match incoming mail deterministically in TypeScript (**0 AI neurons**) by `sender_email`, `sender_domain`, `subject`, or `body_or_subject` using `contains`, `equals`, or `ends_with`, scoped to a specific mailbox or all mailboxes, with priority ordering (first match wins) and an optional **Mark as read automatically** toggle.
  - Runs automatically in the inbound Worker alongside Labels, AI auto-drafting, CRM tracking, and Activity Center logging.
  - Click **Run Rules Now** (`POST /api/folders/rules/run`) to scan up to 200 recent unfiled Inbox threads and file all matches immediately.
- **One-Click "Always move from [sender]…" Shortcut (`POST /api/folders/rules/quick`):**
  - Inside any open email thread, click the **`⚡`** quick-rule button (or **Always move from [sender]…** inside the **Move to Folder** / mobile More menu) to open a pre-filled popover.
  - Toggle between matching the **Exact Email** (e.g., `billing@vendor.com`) or the **Entire Domain** (`@vendor.com`), pick an existing custom folder or create a new one inline, optionally check **Mark as read**, and click **Save & Move** to create the permanent routing rule and immediately move the current thread (and any other unfiled Inbox emails from that sender/domain) into the folder.

## Deploy

### Requirements

- A free Cloudflare account, with a domain on Cloudflare's nameservers.
- A GitHub account.
- A free account with a sending provider. This is only needed to send; receiving works without one. To send through Cloudflare itself instead, the account needs the Workers Paid plan.

### Steps

**1. Click Deploy to Cloudflare**, then **Deploy**. The form asks for nothing else. Keep the default names or change them.

**2. Open the Worker's `workers.dev` address.** The setup page asks for a Cloudflare API token, which OpenInbox uses to set up Email Routing and DNS for you. Click **Create token**: Cloudflare opens with every permission filled in, so you only click **Continue to summary → Create Token** and paste the token back. It is stored encrypted.

> [!TIP]
> If the Worker shows no `workers.dev` URL, turn it on in the Worker's **Settings → Domains & Routes**.

> [!IMPORTANT]
> Connecting the token creates your **recovery key** and shows it **once**. Save it in a password manager. You paste it to finish setup, and it is the only way back into the owner account if you lose your password.

**3. Follow the setup page.** It checks the token's permissions, creates your admin account and connects your domain.

**4. Connect a sending provider** in **Admin → Integrations**.

#### Walkthrough

<sub>Each screenshot shows one step of a real deploy. Click one to open it full size.</sub>

<table>
  <tr>
    <td width="25%" align="center"><a href="assets/deployment/deploy-1-button.png"><img src="assets/deployment/deploy-1-button.png" alt="Click Deploy to Cloudflare"></a><br><sub><b>1.</b> Click Deploy to Cloudflare</sub></td>
    <td width="25%" align="center"><a href="assets/deployment/deploy-2-form.png"><img src="assets/deployment/deploy-2-form.png" alt="Deploy form"></a><br><sub><b>2.</b> Keep the defaults, click Deploy</sub></td>
    <td width="25%" align="center"><a href="assets/deployment/deploy-3-token-permissions.png"><img src="assets/deployment/deploy-3-token-permissions.png" alt="Token permissions, pre-filled"></a><br><sub><b>3.</b> Create token: Review token</sub></td>
    <td width="25%" align="center"><a href="assets/deployment/deploy-4-token-review.png"><img src="assets/deployment/deploy-4-token-review.png" alt="Review and create the token"></a><br><sub><b>4.</b> Create token</sub></td>
  </tr>
  <tr>
    <td width="25%" align="center"><a href="assets/deployment/deploy-5-token-created.png"><img src="assets/deployment/deploy-5-token-created.png" alt="Copy the API token"></a><br><sub><b>5.</b> Copy the API token</sub></td>
    <td width="25%" align="center"><a href="assets/deployment/setup-1-connect.png"><img src="assets/deployment/setup-1-connect.png" alt="Setup checks pass"></a><br><sub><b>6.</b> Paste it; checks pass</sub></td>
    <td width="25%" align="center"><a href="assets/deployment/setup-2-account.png"><img src="assets/deployment/setup-2-account.png" alt="Create the admin account"></a><br><sub><b>7.</b> Create your admin email</sub></td>
    <td width="25%" align="center"><a href="assets/deployment/setup-3-done.png"><img src="assets/deployment/setup-3-done.png" alt="Setup complete"></a><br><sub><b>8.</b> Done: mail arrives</sub></td>
  </tr>
</table>

<details>
<summary>The token's permissions (filled in for you by <a href="https://dash.cloudflare.com/?to=/:account/api-tokens&amp;permissionGroupKeys=%5B%7B%22key%22%3A%22c8fed203ed3043cba015a93ad1616f1f%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%224755a26eedb94da69e1066d98aa820be%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%223030687196b94b638145a3953da2b699%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%2279b3ec0d10ce4148a8f8bdc0cc5f97f2%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%2228f4b596e7d643029c524985477ae49a%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%229c88f9c5bce24ce7af9a958ba9c504db%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22e086da7e2179491d91ee5f35b3ca210a%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22e4589eb09e63436686cd64252a3aebeb%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%225df633d6b41c42bcaf5b4a62b9d14b64%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22b89a480218d04ceb98b4fe57ca29dc1f%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22c1fde68c7bcc44588cbb6ddbc16d6480%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22bf7481a1826f439697cb59a20b22293e%22%2C%22type%22%3A%22edit%22%7D%5D&amp;name=OpenInbox">this link</a>)</summary>

| Scope | Permission | Access | |
| --- | --- | --- | --- |
| Zone | Zone | Read | required |
| Zone | DNS | Edit | required |
| Zone | Zone Settings | Edit | required: turn on Email Routing |
| Zone | Email Routing Rules | Edit | required |
| Account | Workers Scripts | Edit | required |
| Account | Account Settings | Read | recommended |
| Zone | Workers Routes | Edit | optional: app on `mail.yourdomain` |
| Zone | Analytics | Read | optional: delivery log |
| Account | Email Routing Addresses | Edit | optional: forwarding |
| Account | Email Sending | Edit | optional: send through Cloudflare |
| Account | Account Analytics | Read | optional: usage on the dashboard |
| Account | Workers R2 Storage | Edit | optional: attachments bucket |

</details>

## Free-tier limits

| What | Free limit |
| --- | --- |
| Worker requests | 100,000 / day per account |
| D1 storage | 500 MB, roughly 50,000–100,000 messages |
| Incoming message size | 25 MB |
| Workers AI | 10,000 Neurons / day per account |
| Sending | Resend 100/day, Brevo 300/day, Mailjet 200/day; Cloudflare 3,000/month on Workers Paid |

Mail is stored text-only by default, and attachments are kept only on messages under 950 KB. To keep every attachment, turn on R2 storage in **Admin → Integrations → Attachments**. R2 has a 10 GB free tier, but Cloudflare requires a payment method on the account first.

## Use it responsibly

> [!CAUTION]
> OpenInbox is for real conversations with people who expect to hear from you. It is **not** a tool for cold outreach, bulk marketing, purchased lists or spam automation, and it must not be used that way.

- **Provider bans.** Resend, Brevo, Mailjet and other providers have strict anti-spam and acceptable-use policies. High bounce or complaint rates, unsolicited mail, or getting around daily limits (for example by opening many free accounts) can get your sending account **suspended or permanently banned**. It can also hurt your domain's reputation, so that even your normal mail lands in spam.
- **Cloudflare's terms apply too.** Abusing Email Routing or Workers can get features or your whole account restricted.
- **Stay within the free tiers.** If you genuinely need more volume, move to a paid plan with your provider rather than stretching free accounts.
- **Follow anti-spam laws** such as CAN-SPAM, GDPR and CASL. Send only to people who agreed to hear from you, and honour unsubscribe requests.

You are responsible for the mail you send. The OpenInbox maintainers accept no liability for suspended accounts, blocked domains or misuse.

## Updating

Updates from upstream [`sums001/OpenInbox`](https://github.com/sums001/OpenInbox) are manual and use a **3-way Git merge** so your AI Assistant features and customizations are never overwritten or deleted.

### Option 1: GitHub Actions (opens a Pull Request)
1. In GitHub, open **Actions → Sync upstream → Run workflow**.
2. Leave `ref` as `main` (or enter a specific tag/branch) and optionally check **dry_run** to preview incoming upstream commits first.
3. When run normally, the workflow creates a `sync/upstream-...` branch, performs a 3-way Git merge, runs `lint`, `typecheck`, `test`, and `build`, and opens a **Pull Request** into `main`.
4. Review and merge the PR — Cloudflare Workers redeploys automatically and applies any new D1 migrations on startup.

*(Note: in **Settings → Actions → General → Workflow permissions**, ensure **Allow GitHub Actions to create and approve pull requests** is enabled.)*

### Option 2: Local Git CLI (also used to resolve merge conflicts)
```bash
# Preview incoming upstream commits without changing branches
npm run sync:upstream -- --check

# Create a sync/upstream-... branch and merge upstream/main (or pass a tag like v1.2.0)
npm run sync:upstream
```
If upstream changed lines that overlap with Oinbox AI edits, Git pauses on the sync branch and prints the exact conflicted files:
```bash
# 1. Resolve the listed files in your editor
# 2. Complete the merge commit and verify
git add -A && git commit
npm run lint && npm run typecheck && npm test && npm run build

# 3. Push the sync branch and open a PR (or merge into main)
git push -u origin HEAD
```

> [!NOTE]
> Don't click the Deploy button again to update. It creates a second, separate instance.

## Troubleshooting

| Problem | What to do |
| --- | --- |
| Mail not arriving or not sending | Start with **Admin → Domains → Check health** and **Admin → Mail flow** |
| No logo next to my mail | Mail apps show a [BIMI](https://bimigroup.org/) logo only when the domain's DMARC policy is `p=quarantine` or `p=reject`; **Admin → Domains → Sender logo** shows what is missing. Gmail and Apple Mail also need a mark certificate (VMC or CMC). Without one, Gmail may show the photo of a Google Account created for that address |
| A forwarding address stays **Pending** | Its owner has to click the link in Cloudflare's verification email. If adding the address fails, the API token needs **Account → Email Routing Addresses → Edit** |
| Locked out of the owner account | On the sign-in page, choose **Owner locked out?** and enter the owner email and your recovery key |
| "A repository with that name already exists" on the Deploy form | An earlier deploy already made that repo. Change **Project name**, or [update](#updating) the existing instance instead |

## Roadmap

These are planned or in progress and are **not available yet**:

- [ ] **Inbox API:** a REST API with per-user API keys to list, read, search and send mail, so apps, scripts and automations can use your mailboxes.
- [x] **AI email assistant** with [Cloudflare Workers AI](https://developers.cloudflare.com/workers-ai/) & multi-provider support: collapsible side panel to summarize threads, search mailboxes, draft/refine replies, check availability, and generate NDA signing links, plus opt-in per-mailbox inbound auto-drafting.
- [x] **Calendar & Booking:** native Cal.com-style weekly availability, Rich Text & Raw HTML descriptions, confirmation email attachments, auto-generated E-Signature links, public `/book/:username/:slug` booking pages, automatic `.ics` invites, and AI scheduling tools.
- [x] **Contracts & E-Sign:** native DocuSeal-style multi-party PDF template field editor (`pdfjs-dist`), public `/sign/:signing_token` portal, `pdf-lib` sealing with SHA-256 Certificate of Completion, post-signing custom packets & chain-to-booking, Resend Email + delivery diagnostics, R2 storage + D1 fallback, and AI contract drafting tools.
- [x] **Activity Center & Proactive Follow-Ups:** top-bar unread bell + slide-over event drawer, visibility-aware live pop-up banners + browser desktop notifications, and neuron-safe daily cron + manual proactive follow-up reminders.
- [x] **Multi-Business CRM, Identity Badges & AI Knowledge Base:** unified All Businesses / All Unread view with context-aware brand badges, auto-enriched Contact & CRM thread sidebar (notes, tags, 360° email/booking/e-sign history), and per-business AI Knowledge Snippets with neuron-safe top-3 prompt injection.
- [x] **Custom Folders & Zero-Neuron Auto-Routing Rules:** left-sidebar Custom Folders above Labels, Move to Folder / Move to Inbox actions, deterministic priority-ordered Folder Rules with one-click **Run Rules Now**, and one-click **"Always move from [sender]…"** shortcut inside open threads.
- [ ] **Webhooks** for incoming mail.

Ideas and pull requests for any of these are welcome.

## Project status

OpenInbox is young and under active development. **It may have bugs and needs extensive testing** across different domains, providers, mail clients and Cloudflare account setups before you rely on it for important mail.

- Try it on a spare domain first.
- Keep your recovery key safe.
- [Open an issue](https://github.com/sums001/OpenInbox/issues) when something breaks.

The project is open for collaboration. Testers, bug reports, fixes, new sending providers and help with the roadmap are all very welcome.

## Contributing

Contributions of every size are welcome: testing on your own domain, bug reports, docs fixes, UI polish, new sending providers (each one is a single adapter in [src/worker/providers/](src/worker/providers/)) or work on the [roadmap](#roadmap).

1. Open an issue to report a bug or discuss a larger change before you start.
2. Fork the repo and set up the development environment below.
3. Before opening a pull request, run `npm run lint && npm run typecheck && npm test && npm run test:e2e`.

### Development setup

```sh
npm ci
# create .dev.vars with the lines below
npm run db:migrate:local
npm run dev:mock                 # terminal 1: mock Cloudflare and provider APIs on :8790
npm run dev                      # terminal 2: app on http://localhost:5173
```

Local `.dev.vars` (never put real credentials here):

```sh
ENCRYPTION_KEY=any-long-random-string-for-local-use
CF_API_TOKEN=dev-token
CF_API_BASE=http://127.0.0.1:8790/cf
RESEND_API_BASE=http://127.0.0.1:8790/resend
BREVO_API_BASE=http://127.0.0.1:8790/brevo
MAILJET_API_BASE=http://127.0.0.1:8790/mailjet
GITHUB_API_BASE=http://127.0.0.1:8790/github
WORKER_NAME=openinbox
```

### Security

we promise to add more updates as times goes on 

Report security issues privately through GitHub's **Security → Report a vulnerability**, not in a public issue.

## License

[MIT](LICENSE)
