# Gmail MCP Server

### Multi-Account Gmail for AI Agents & Assistants

An open-source [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server that gives AI agents and assistants full read and write access to Gmail. Connect multiple Gmail accounts, search emails and threads, review Spam, manage drafts, archive, label, delete to Trash, and auto-unsubscribe. All through one server.

![Gmail MCP Server Banner](banner.png)

Works with **Claude**, **OpenClaw**, **Cursor**, **Windsurf**, **Cline**, **Continue**, and any MCP-compatible client.

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/new/template?template=https://github.com/navbuildz/gmail-mcp-server)

---

## Why This Exists

Most AI tools ship with a Gmail integration that can only read emails from a single account. No archiving. No labeling. No unsubscribing. And if you use multiple Gmail accounts? You're out of luck.

This MCP server fixes that. One server, all your accounts, full read and write access.

## Gmail MCP Server vs Built-in Connectors

| Feature | Built-in Gmail (Claude) | Gmail MCP Server |
|---|---|---|
| Read emails | Yes | Yes |
| Write / modify emails | No | **Yes** |
| Multiple Gmail accounts | No | **Yes** |
| Archive emails | No | **Yes** |
| Apply labels | No | **Yes** |
| Manage drafts | No | **Yes** |
| Manage threads | No | **Yes** |
| Delete emails to Trash | No | **Yes** |
| Review and empty Spam | No | **Yes** |
| Auto-unsubscribe | No | **Yes** |
| Works with OpenClaw | No | **Yes** |
| Works with Cursor | No | **Yes** |
| Works with Windsurf | No | **Yes** |
| Works with Cline | No | **Yes** |
| Open source | No | **Yes** |

---

## What is an MCP Server?

[Model Context Protocol (MCP)](https://modelcontextprotocol.io) is an open standard that lets AI agents and assistants connect to external tools and data sources. An MCP server exposes tools that any compatible client can call. Think of it as a plugin system for AI.

This Gmail MCP server turns any MCP-compatible AI client into a full-featured email agent.

---

## Gmail MCP Server Features

- **Multi-account support.** Connect multiple Gmail accounts and switch between them, or query all at once.
- **Full read and write access.** Not just reading emails. Archive, label, draft, delete to Trash, modify, and unsubscribe.
- **Gmail search syntax.** Use Gmail's query language: `is:unread`, `from:`, `newer_than:7d`, `has:attachment`, and more.
- **Auto-unsubscribe.** Finds and triggers unsubscribe links automatically. Supports List-Unsubscribe headers, mailto links, and body link scanning.
- **Draft management.** List, inspect, create, update, delete, and send Gmail drafts with explicit confirmation for sending.
- **Thread management.** List, inspect, label, trash, and untrash full Gmail conversations.
- **Guarded deletion.** Move email to Gmail Trash only after an explicit confirmation phrase.
- **Spam review workflow.** List Spam, move false positives back to Inbox, or batch-move Spam to Trash with confirmation.
- **Batch operations.** Fetch batches of emails for AI-powered triage and bulk actions.
- **Secure by design.** OAuth 2.0 authentication, AES-256-GCM encrypted token storage, minimal Gmail scopes.
- **Deploy anywhere.** Railway, Docker, or your own server.

---

## Available Tools

### Account

| Tool | Description |
|---|---|
| `list_accounts` | List all connected Gmail accounts |

### Search and Reading

| Tool | Description |
|---|---|
| `list_emails` | Search and list emails using Gmail query syntax. Supports `account="all"` |
| `get_email` | Get full email content, headers, and parsed unsubscribe links |

### Threads

| Tool | Description |
|---|---|
| `list_threads` | Search and list Gmail threads. Supports `account="all"` |
| `get_thread` | Get a thread with full message details |
| `modify_thread` | Add or remove labels on a thread |
| `trash_thread` | Move a thread and all its messages to Trash after explicit confirmation |
| `untrash_thread` | Restore a thread and all its messages from Trash |

### Message Actions

| Tool | Description |
|---|---|
| `archive_email` | Archive an email by removing it from the inbox |
| `delete_email` | Move an email to Gmail Trash after explicit confirmation |
| `move_email` | Move an email to `inbox`, `spam`, or `archive` |
| `apply_label` | Apply a label to an email. Creates the label if it doesn't exist |

### Drafts

| Tool | Description |
|---|---|
| `create_draft` | Create a Gmail draft without sending it |
| `list_drafts` | List Gmail drafts. Supports `account="all"` |
| `get_draft` | Get a specific draft by ID |
| `update_draft` | Replace an existing draft's content without sending |
| `delete_draft` | Delete a draft after explicit confirmation |
| `send_draft` | Send an existing draft only after review-token and explicit confirmation |

### Spam and Unsubscribe

| Tool | Description |
|---|---|
| `list_spam_emails` | List emails in Spam. Supports optional extra query and `account="all"` |
| `empty_spam` | Batch-move Spam emails to Trash after explicit confirmation |
| `unsubscribe_email` | Auto-unsubscribe from mailing lists and newsletters |

### Batch and Triage

| Tool | Description |
|---|---|
| `batch_process` | Fetch a batch of emails for triage. Supports `account="all"` |

---

## Setup Guide: Deploy in 5 Minutes

### Prerequisites

1. A [Google Cloud](https://console.cloud.google.com) project with the **Gmail API** enabled
2. OAuth 2.0 credentials (Web application type)
3. A hosting platform ([Railway](https://railway.app), your own server, or Docker)

### Step 1: Google Cloud Setup

1. Go to [Google Cloud Console](https://console.cloud.google.com) and create a new project
2. Enable the **Gmail API** (APIs & Services → Library → search "Gmail API" → Enable)
3. Configure the **OAuth consent screen**:
   - User type: External
   - Add scopes: `gmail.readonly`, `gmail.modify`
   - Add your Gmail addresses as test users
4. Create **OAuth credentials**:
   - APIs & Services → Credentials → Create Credentials → OAuth client ID
   - Application type: Web application
   - Authorized redirect URI: `https://your-server-url/oauth/callback`
   - Save the **Client ID** and **Client Secret**

### Step 2: Deploy

#### Option A: Deploy to Railway (Recommended)

1. Click the Deploy button above, or create a new project on [Railway](https://railway.app) connected to this repo
2. Add these environment variables:

| Variable | Value |
|---|---|
| `GOOGLE_CLIENT_ID` | Your OAuth Client ID |
| `GOOGLE_CLIENT_SECRET` | Your OAuth Client Secret |
| `ENCRYPTION_KEY` | Any random string (32+ characters) |
| `ADMIN_PASSWORD` | Password for the setup page |
| `SERVER_URL` | Your Railway app URL (e.g., `https://your-app.railway.app`) |
| `PORT` | `3000` |
| `LOG_LEVEL` | Optional. `info` by default. Use `warn`, `error`, or `silent` for less logging, or `debug` for more |

3. Generate a domain in Railway (Service → Settings → Networking → Generate Domain)
4. Update `SERVER_URL` with the generated domain
5. Update the **Authorized redirect URI** in Google Cloud Console to `https://your-domain.railway.app/oauth/callback`

#### Option B: Self-Host

```bash
git clone https://github.com/navbuildz/gmail-mcp-server.git
cd gmail-mcp-server
npm install
cp .env.example .env
# Edit .env with your values
npm run build
npm start
```

#### Option C: Docker

```bash
docker build -t gmail-mcp-server .
docker run -p 3000:3000 \
  -e GOOGLE_CLIENT_ID=your-client-id \
  -e GOOGLE_CLIENT_SECRET=your-client-secret \
  -e ENCRYPTION_KEY=your-random-string \
  -e ADMIN_PASSWORD=your-password \
  -e SERVER_URL=https://your-domain.com \
  -e LOG_LEVEL=info \
  gmail-mcp-server
```

### Step 3: Connect Gmail Accounts

1. Visit `https://your-server-url/setup`
2. Enter your admin password
3. Click **+ Add Gmail Account**
4. Sign in with Google and grant permissions
5. Repeat for each Gmail account you want to connect

> **Railway users:** After adding accounts, copy the `TOKENS_DATA` value shown on the setup page and add it as an environment variable in Railway. This keeps your accounts connected across redeploys.

---

## How to Connect Gmail MCP Server to Claude

1. Go to [Claude](https://claude.ai) → Settings → Connectors
2. Click **+** → Add custom connector
3. Fill in:
   - **Name**: `Gmail` (or any name you prefer)
   - **Remote MCP server URL**: `https://your-server-url/mcp`
   - Leave OAuth fields blank
4. Click **Add**
5. Start a new conversation and try: *"List my connected Gmail accounts"*

---

## How to Connect Gmail MCP Server to Cursor

Add to your Cursor MCP settings (`.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "gmail": {
      "url": "https://your-server-url/mcp"
    }
  }
}
```

---

## How to Connect Gmail MCP Server to Windsurf

Add to your Windsurf MCP configuration:

```json
{
  "mcpServers": {
    "gmail": {
      "serverUrl": "https://your-server-url/mcp"
    }
  }
}
```

---

## Multi-Account Gmail Setup

Connect as many Gmail accounts as you need. Every tool accepts an `account` parameter:

- Use a specific email: `"account": "user@gmail.com"`
- Query all accounts at once: `"account": "all"`

**Example prompts you can try:**
- *"Show me unread emails from the last 2 days across all accounts"*
- *"Archive all promotional emails in user@gmail.com"*
- *"Draft a reply to this email but do not send it"*
- *"Show me this Gmail thread and summarize the conversation"*
- *"Show me spam emails so I can check for false positives"*
- *"Unsubscribe from newsletters in all accounts"*
- *"Find emails with attachments from the last week in work@gmail.com"*

Deletion safety: `delete_email` moves a message to Gmail Trash, not permanent deletion. Before calling it, the agent should ask the user to confirm with `DELETE <message_id>`, and the tool refuses to run unless that exact confirmation is provided.

Spam safety: `list_spam_emails` is a convenience wrapper around Gmail search for `in:spam`. `empty_spam` moves matching Spam messages to Trash in batches, not permanent deletion, and requires confirmation with `EMPTY SPAM <account>`. Use `move_email` with `destination="inbox"` to mark a Spam message as not spam.

Thread safety: thread deletion is intentionally modeled as `trash_thread`, not permanent deletion. `trash_thread` requires confirmation with `TRASH THREAD <thread_id>`, and `untrash_thread` can restore it.

Draft safety: `create_draft`, `get_draft`, and `update_draft` return the draft content plus a 30-minute `review_token`. `send_draft` refuses to send unless that exact draft was returned for review first and the user confirms with `SEND REVIEWED DRAFT <draft_id>`. Gmail permanently deletes drafts, so `delete_draft` requires confirmation with `DELETE DRAFT <draft_id>`.

---

## Auto-Unsubscribe from Newsletters with AI

The `unsubscribe_email` tool handles the entire unsubscribe process:

1. Checks the `List-Unsubscribe` header (RFC 8058 one-click POST)
2. Tries HTTP unsubscribe links from the header
3. Sends an unsubscribe email via `mailto:` links
4. Scans the email body for unsubscribe URLs
5. Returns manual links if automatic unsubscribe isn't possible

Try it: *"Find newsletters from the last month and unsubscribe from all of them"*

---

## Supported MCP Clients

| Client | Status | Configuration |
|---|---|---|
| [Claude](https://claude.ai) (Web, Desktop, Code) | Supported | Custom connector → Remote MCP server URL |
| [OpenClaw](https://openclaw.com) | Supported | MCP configuration |
| [Cursor](https://cursor.com) | Supported | `.cursor/mcp.json` |
| [Windsurf](https://codeium.com/windsurf) | Supported | MCP configuration |
| [Cline](https://github.com/cline/cline) | Supported | MCP settings |
| [Continue](https://continue.dev) | Supported | MCP configuration |
| Any MCP-compatible client | Supported | Point to the `/mcp` endpoint |

---

## Architecture

```
AI Agent / Assistant (Claude, OpenClaw, Cursor, Windsurf, Cline)
  ↓ MCP Protocol (Streamable HTTP)
Gmail MCP Server (Railway / Self-hosted / Docker)
  ├── /mcp             MCP endpoint (tools)
  ├── /setup           Admin page (add/remove accounts)
  ├── /oauth/callback  Google OAuth callback
  └── Token Store      Encrypted refresh tokens
        ↓
Gmail API (per-account OAuth tokens)
```

---

## Security

- **OAuth 2.0** for authentication with Google
- **AES-256-GCM** encrypted refresh token storage
- **Minimal scopes** using only `gmail.readonly` and `gmail.modify`
- **No passwords stored.** Your Gmail password never touches the server
- **Password-protected setup.** The `/setup` page requires admin authentication
- **Revocable anytime** from [Google Account Permissions](https://myaccount.google.com/permissions)

---

## Gmail Search Query Examples

The `list_emails` and `batch_process` tools accept Gmail's full search syntax:

| Query | What it finds |
|---|---|
| `is:unread` | Unread emails |
| `is:unread newer_than:2d` | Unread emails from the last 2 days |
| `from:user@example.com` | Emails from a specific sender |
| `subject:invoice` | Emails with "invoice" in the subject |
| `has:attachment` | Emails with attachments |
| `category:promotions` | Promotional emails |
| `newer_than:7d` | Emails from the last week |
| `after:2025/01/01 before:2025/02/01` | Emails in a date range |
| `label:important is:unread` | Unread important emails |
| `larger:5M` | Emails larger than 5MB |

---

## Contributing

Want to help make this better? Here are some open ideas:

- [x] Add `create_draft` tool for composing emails without sending them
- [x] Add full draft management tools
- [x] Add thread management tools
- [ ] Add `reply_to_email` tool
- [ ] Add email attachment download support
- [x] Add `delete_email` tool
- [x] Add spam review and empty-spam tools
- [ ] Add `mark_as_read` / `mark_as_unread` tools
- [ ] Add `remove_label` tool
- [ ] Add support for Google Workspace accounts

PRs are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

---

## Tech Stack

- **Runtime**: Node.js 20+
- **Language**: TypeScript
- **MCP SDK**: [@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/typescript-sdk)
- **Gmail API**: [googleapis](https://github.com/googleapis/google-api-nodejs-client)
- **HTTP**: Express 5
- **Auth**: Google OAuth 2.0

---

## License

[MIT](LICENSE)

---

If this project is useful to you, give it a star. It helps others find it.
