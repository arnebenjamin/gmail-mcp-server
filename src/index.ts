#!/usr/bin/env node
import express, { Request, Response, NextFunction } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { randomBytes } from "crypto";
import { google } from "googleapis";
import { z } from "zod";
import { createHmac, timingSafeEqual } from "node:crypto";
import { Redis } from "@upstash/redis";
import { GmailService } from "./gmail-service.js";
import { TokenStore } from "./token-store.js";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const PORT = parseInt(process.env.PORT || "3000", 10);
const SERVER_URL = process.env.SERVER_URL || `http://localhost:${PORT}`;
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID!;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET!;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD!;
const LOG_LEVEL = (process.env.LOG_LEVEL || "info").toLowerCase();
// The MCP endpoint lives at /mcp/<MCP_SECRET>. Claude custom connectors cannot
// send a header, so the secret in the path is what keeps the mailbox private.
const MCP_SECRET = process.env.MCP_SECRET!;
const SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/userinfo.email",
];

const LOG_LEVELS = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
} as const;

type LogLevel = keyof typeof LOG_LEVELS;
const activeLogLevel: LogLevel = isLogLevel(LOG_LEVEL)
  ? LOG_LEVEL
  : "info";

// ---------------------------------------------------------------------------
// Shared state
// ---------------------------------------------------------------------------

const tokenStore = new TokenStore();
const reviewedDrafts = new Map<
  string,
  {
    account: string;
    draftId: string;
    messageId: string;
    threadId: string;
    createdAt: number;
  }
>();

const DRAFT_REVIEW_TOKEN_TTL_MS = 30 * 60 * 1000;

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

function isLogLevel(value: string): value is LogLevel {
  return value in LOG_LEVELS;
}

function shouldLog(level: Exclude<LogLevel, "silent">): boolean {
  return LOG_LEVELS[activeLogLevel] >= LOG_LEVELS[level];
}

function log(
  level: Exclude<LogLevel, "silent">,
  message: string,
  meta?: Record<string, unknown>
): void {
  if (!shouldLog(level)) return;

  const suffix = meta ? ` ${JSON.stringify(meta)}` : "";
  const line = `[${new Date().toISOString()}] [${level}] ${message}${suffix}`;

  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

function getMcpRequestSummary(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object") {
    return {};
  }

  const request = body as {
    id?: unknown;
    method?: unknown;
    params?: { name?: unknown };
  };

  const summary: Record<string, unknown> = {};
  if (request.id !== undefined) summary.id = request.id;
  if (typeof request.method === "string") summary.method = request.method;
  if (typeof request.params?.name === "string") {
    summary.tool = request.params.name;
  }

  return summary;
}

process.on("uncaughtException", (err) => {
  log("error", "Uncaught exception", {
    message: err.message,
    stack: err.stack,
  });
});

process.on("unhandledRejection", (reason) => {
  const err = reason instanceof Error ? reason : undefined;
  log("error", "Unhandled promise rejection", {
    message: err?.message ?? String(reason),
    stack: err?.stack,
  });
});

// ---------------------------------------------------------------------------
// Gmail service factory — exchanges stored refresh token for access token
// ---------------------------------------------------------------------------

function makeOAuth2Client() {
  return new google.auth.OAuth2(
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    `${SERVER_URL}/oauth/callback`
  );
}

async function getGmailServiceForAccount(email: string): Promise<GmailService> {
  const refreshToken = tokenStore.getRefreshToken(email);
  if (!refreshToken) {
    throw new Error(
      `Account "${email}" is not connected. Use list_accounts to see connected accounts, or add it via the /setup page.`
    );
  }

  const oauth2 = makeOAuth2Client();
  oauth2.setCredentials({ refresh_token: refreshToken });

  const { token } = await oauth2.getAccessToken();
  if (!token) {
    throw new Error(
      `Failed to get access token for "${email}". The account may need to be re-authorized via /setup.`
    );
  }

  return new GmailService(token);
}

function resolveAccounts(account: string): string[] {
  if (account.toLowerCase() === "all") {
    const all = tokenStore.listAccounts().map((a) => a.email);
    if (all.length === 0) {
      throw new Error("No accounts connected. Add accounts via the /setup page.");
    }
    return all;
  }
  if (!tokenStore.hasAccount(account)) {
    const available = tokenStore.listAccounts().map((a) => a.email);
    throw new Error(
      `Account "${account}" is not connected. Available accounts: ${available.join(", ") || "none"}`
    );
  }
  return [account];
}

function createDraftReviewToken(
  account: string,
  draftId: string,
  messageId: string,
  threadId: string
): string {
  const token = randomBytes(24).toString("base64url");
  reviewedDrafts.set(token, {
    account,
    draftId,
    messageId,
    threadId,
    createdAt: Date.now(),
  });
  return token;
}

function verifyDraftReviewToken(
  account: string,
  draftId: string,
  reviewToken: string
): void {
  const reviewed = reviewedDrafts.get(reviewToken);
  if (!reviewed) {
    throw new Error(
      "Refusing to send draft. The draft must be returned to the user first with get_draft, create_draft, or update_draft, then sent with that review_token."
    );
  }

  if (Date.now() - reviewed.createdAt > DRAFT_REVIEW_TOKEN_TTL_MS) {
    reviewedDrafts.delete(reviewToken);
    throw new Error(
      "Refusing to send draft. The review token expired; call get_draft again and ask the user to confirm the returned draft."
    );
  }

  if (reviewed.account !== account || reviewed.draftId !== draftId) {
    throw new Error(
      "Refusing to send draft. The review token does not match this account and draft_id."
    );
  }
}

// ---------------------------------------------------------------------------
// MCP server factory — registers all tools
// ---------------------------------------------------------------------------

function createMcpServer(): McpServer {
  const server = new McpServer({
    name: "gmail-mcp-server",
    version: "1.0.0",
  });

  // ---- list_accounts ----
  server.tool(
    "list_accounts",
    "List all connected Gmail accounts. Use the email addresses returned here as the 'account' parameter in other tools.",
    {},
    async () => {
      const accounts = tokenStore.listAccounts();
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                connected_accounts: accounts,
                usage_hint:
                  "Use any email address as the 'account' parameter, or use 'all' to query every account.",
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // ---- list_emails ----
  server.tool(
    "list_emails",
    "Search and list emails. Supports Gmail search syntax (is:unread, from:, newer_than:7d, etc). Use account='all' to search across all connected accounts.",
    {
      account: z
        .string()
        .describe(
          "Email address of the account to search, or 'all' for every connected account"
        ),
      query: z
        .string()
        .optional()
        .describe(
          "Gmail search query (e.g. 'is:unread', 'from:user@example.com newer_than:2d', 'subject:invoice')"
        ),
      max_results: z
        .number()
        .min(1)
        .max(100)
        .default(20)
        .describe("Maximum number of emails to return per account (1-100)"),
    },
    async ({ account, query, max_results }) => {
      const accounts = resolveAccounts(account);
      const allResults: Array<{ account: string; emails: any[] }> = [];

      for (const email of accounts) {
        try {
          const gmail = await getGmailServiceForAccount(email);
          const emails = await gmail.listEmails(query, max_results);
          allResults.push({ account: email, emails });
        } catch (err: any) {
          allResults.push({
            account: email,
            emails: [],
          });
        }
      }

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(allResults, null, 2),
          },
        ],
      };
    }
  );

  // ---- list_spam_emails ----
  server.tool(
    "list_spam_emails",
    "List emails currently in Gmail Spam. This is equivalent to list_emails with a spam query, but is faster and safer for spam review workflows. Use account='all' to scan all connected accounts.",
    {
      account: z
        .string()
        .describe(
          "Email address of the account to search, or 'all' for every connected account"
        ),
      query: z
        .string()
        .optional()
        .describe(
          "Optional additional Gmail search query to apply within Spam (e.g. 'from:user@example.com', 'newer_than:30d')"
        ),
      max_results: z
        .number()
        .min(1)
        .max(100)
        .default(20)
        .describe("Maximum number of spam emails to return per account (1-100)"),
    },
    async ({ account, query, max_results }) => {
      const accounts = resolveAccounts(account);
      const allResults: Array<{ account: string; emails: any[] }> = [];

      for (const email of accounts) {
        try {
          const gmail = await getGmailServiceForAccount(email);
          const emails = await gmail.listSpamEmails(query, max_results);
          allResults.push({ account: email, emails });
        } catch {
          allResults.push({ account: email, emails: [] });
        }
      }

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                total: allResults.reduce((n, r) => n + r.emails.length, 0),
                query: query ? `in:spam (${query})` : "in:spam",
                results: allResults,
                hint: "Review these messages. If any are not spam, use move_email with destination='inbox'.",
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // ---- list_threads ----
  server.tool(
    "list_threads",
    "List Gmail threads. Supports Gmail search syntax and account='all'. Use get_thread to fetch messages for a returned thread.",
    {
      account: z
        .string()
        .describe(
          "Email address of the account to search, or 'all' for every connected account"
        ),
      query: z
        .string()
        .optional()
        .describe("Optional Gmail search query to match threads"),
      max_results: z
        .number()
        .min(1)
        .max(100)
        .default(20)
        .describe("Maximum number of threads to return per account (1-100)"),
      include_spam_trash: z
        .boolean()
        .default(false)
        .describe("Whether to include Spam and Trash threads in results"),
      label_ids: z
        .array(z.string())
        .optional()
        .describe("Optional Gmail label IDs to require, e.g. INBOX, SPAM, TRASH"),
    },
    async ({ account, query, max_results, include_spam_trash, label_ids }) => {
      const accounts = resolveAccounts(account);
      const results: Array<{ account: string; threads: any }> = [];

      for (const email of accounts) {
        const gmail = await getGmailServiceForAccount(email);
        const threads = await gmail.listThreads(
          query,
          max_results,
          include_spam_trash,
          label_ids
        );
        results.push({ account: email, threads });
      }

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ results }, null, 2),
          },
        ],
      };
    }
  );

  // ---- get_thread ----
  server.tool(
    "get_thread",
    "Get a Gmail thread with full message details for each email in the conversation.",
    {
      account: z
        .string()
        .describe("Email address of the account this thread belongs to"),
      thread_id: z.string().describe("The Gmail thread ID"),
    },
    async ({ account, thread_id }) => {
      const gmail = await getGmailServiceForAccount(account);
      const thread = await gmail.getThread(thread_id);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ account, ...thread }, null, 2),
          },
        ],
      };
    }
  );

  // ---- modify_thread ----
  server.tool(
    "modify_thread",
    "Modify labels on every current message in a Gmail thread. Label names or IDs are accepted. Labels in add_labels are created if needed.",
    {
      account: z
        .string()
        .describe("Email address of the account this thread belongs to"),
      thread_id: z.string().describe("The Gmail thread ID"),
      add_labels: z
        .array(z.string())
        .default([])
        .describe("Label names or IDs to add to the thread"),
      remove_labels: z
        .array(z.string())
        .default([])
        .describe("Existing label names or IDs to remove from the thread"),
    },
    async ({ account, thread_id, add_labels, remove_labels }) => {
      const gmail = await getGmailServiceForAccount(account);
      const thread = await gmail.modifyThread(
        thread_id,
        add_labels,
        remove_labels
      );
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                account,
                success: true,
                thread,
                message: `Thread ${thread_id} labels updated.`,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // ---- trash_thread ----
  server.tool(
    "trash_thread",
    "Move a Gmail thread to Trash. This moves all messages in the thread to Trash and is reversible with untrash_thread. You MUST ask the user for explicit confirmation before calling it.",
    {
      account: z
        .string()
        .describe("Email address of the account this thread belongs to"),
      thread_id: z.string().describe("The Gmail thread ID to move to Trash"),
      confirmation_text: z
        .string()
        .describe(
          "Safety confirmation. Must be exactly TRASH THREAD followed by a space and the thread_id, for example: TRASH THREAD 18c123abc456"
        ),
    },
    async ({ account, thread_id, confirmation_text }) => {
      const expectedConfirmation = `TRASH THREAD ${thread_id}`;
      if (confirmation_text !== expectedConfirmation) {
        throw new Error(
          `Refusing to trash thread. Ask the user to confirm with exactly: ${expectedConfirmation}`
        );
      }

      const gmail = await getGmailServiceForAccount(account);
      const thread = await gmail.trashThread(thread_id);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                account,
                success: true,
                thread,
                message: `Thread ${thread_id} moved to Trash.`,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // ---- untrash_thread ----
  server.tool(
    "untrash_thread",
    "Remove a Gmail thread from Trash. This restores all messages in the thread from Trash.",
    {
      account: z
        .string()
        .describe("Email address of the account this thread belongs to"),
      thread_id: z.string().describe("The Gmail thread ID to restore"),
    },
    async ({ account, thread_id }) => {
      const gmail = await getGmailServiceForAccount(account);
      const thread = await gmail.untrashThread(thread_id);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                account,
                success: true,
                thread,
                message: `Thread ${thread_id} removed from Trash.`,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // ---- get_email ----
  server.tool(
    "get_email",
    "Get the full content of a specific email including body, headers, and any unsubscribe links found.",
    {
      account: z
        .string()
        .describe("Email address of the account this message belongs to"),
      message_id: z.string().describe("The Gmail message ID"),
    },
    async ({ account, message_id }) => {
      const gmail = await getGmailServiceForAccount(account);
      const email = await gmail.getEmail(message_id);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ account, ...email }, null, 2),
          },
        ],
      };
    }
  );

  // ---- archive_email ----
  server.tool(
    "archive_email",
    "Archive an email by removing it from the inbox. The email remains accessible via search or All Mail.",
    {
      account: z
        .string()
        .describe("Email address of the account this message belongs to"),
      message_id: z.string().describe("The Gmail message ID to archive"),
    },
    async ({ account, message_id }) => {
      const gmail = await getGmailServiceForAccount(account);
      const result = await gmail.archiveEmail(message_id);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              account,
              ...result,
              message: `Email ${message_id} archived successfully.`,
            }),
          },
        ],
      };
    }
  );

  // ---- delete_email ----
  server.tool(
    "delete_email",
    "Move an email to Gmail Trash. This is destructive enough that you MUST ask the user for explicit confirmation before calling it. Require confirmation_text to be exactly 'DELETE <message_id>'. This does not permanently delete the email.",
    {
      account: z
        .string()
        .describe("Email address of the account this message belongs to"),
      message_id: z.string().describe("The Gmail message ID to move to Trash"),
      confirmation_text: z
        .string()
        .describe(
          "Safety confirmation. Must be exactly DELETE followed by a space and the message_id, for example: DELETE 18c123abc456"
        ),
    },
    async ({ account, message_id, confirmation_text }) => {
      const expectedConfirmation = `DELETE ${message_id}`;
      if (confirmation_text !== expectedConfirmation) {
        throw new Error(
          `Refusing to delete email. Ask the user to confirm with exactly: ${expectedConfirmation}`
        );
      }

      const gmail = await getGmailServiceForAccount(account);
      const result = await gmail.deleteEmail(message_id);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              account,
              ...result,
              message: `Email ${message_id} moved to Trash. It was not permanently deleted.`,
            }),
          },
        ],
      };
    }
  );

  // ---- empty_spam ----
  server.tool(
    "empty_spam",
    "Move spam emails to Gmail Trash in batches. This is not permanent deletion. You MUST ask the user for explicit confirmation before calling it. Require confirmation_text to be exactly 'EMPTY SPAM <account>'.",
    {
      account: z
        .string()
        .describe(
          "Email address of the account to empty Spam for, or 'all' for every connected account"
        ),
      max_results: z
        .number()
        .min(1)
        .max(500)
        .default(100)
        .describe("Maximum number of spam emails to move to Trash per account (1-500)"),
      confirmation_text: z
        .string()
        .describe(
          "Safety confirmation. Must be exactly EMPTY SPAM followed by a space and the account value, for example: EMPTY SPAM user@gmail.com or EMPTY SPAM all"
        ),
    },
    async ({ account, max_results, confirmation_text }) => {
      const expectedConfirmation = `EMPTY SPAM ${account}`;
      if (confirmation_text !== expectedConfirmation) {
        throw new Error(
          `Refusing to empty Spam. Ask the user to confirm with exactly: ${expectedConfirmation}`
        );
      }

      const accounts = resolveAccounts(account);
      const results: Array<{
        account: string;
        success: boolean;
        processed: number;
        messageIds: string[];
      }> = [];

      for (const email of accounts) {
        const gmail = await getGmailServiceForAccount(email);
        const result = await gmail.emptySpam(max_results);
        results.push({ account: email, ...result });
      }

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                success: true,
                total_processed: results.reduce((n, r) => n + r.processed, 0),
                max_results_per_account: max_results,
                message:
                  "Spam emails moved to Trash. They were not permanently deleted.",
                results,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // ---- move_email ----
  server.tool(
    "move_email",
    "Move an email between safe Gmail destinations: inbox, spam, or archive. Use destination='inbox' to mark a Spam message as not spam. This tool cannot move email to Trash; use delete_email for that.",
    {
      account: z
        .string()
        .describe("Email address of the account this message belongs to"),
      message_id: z.string().describe("The Gmail message ID to move"),
      destination: z
        .enum(["inbox", "spam", "archive"])
        .describe(
          "Where to move the email. Use 'inbox' for not-spam, 'spam' to mark as spam, or 'archive' to remove from Inbox/Spam."
        ),
    },
    async ({ account, message_id, destination }) => {
      const gmail = await getGmailServiceForAccount(account);
      const result = await gmail.moveEmail(message_id, destination);

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              account,
              message_id,
              ...result,
              message: `Email ${message_id} moved to ${destination}.`,
            }),
          },
        ],
      };
    }
  );

  // ---- create_draft ----
  server.tool(
    "create_draft",
    "Create a Gmail draft without sending it. Use this when the user wants an email written or prepared, but not sent.",
    {
      account: z
        .string()
        .describe("Email address of the account to create the draft in"),
      to: z
        .array(z.string())
        .min(1)
        .describe("Recipient email addresses, optionally with display names"),
      cc: z
        .array(z.string())
        .optional()
        .describe("Optional CC recipient email addresses"),
      bcc: z
        .array(z.string())
        .optional()
        .describe("Optional BCC recipient email addresses"),
      subject: z.string().describe("Draft subject"),
      body: z.string().describe("Draft body"),
      body_format: z
        .enum(["text", "html"])
        .default("text")
        .describe("Body format. Use 'text' unless HTML is explicitly needed."),
      thread_id: z
        .string()
        .optional()
        .describe("Optional thread ID to associate the draft with"),
    },
    async ({ account, to, cc, bcc, subject, body, body_format, thread_id }) => {
      const gmail = await getGmailServiceForAccount(account);
      const result = await gmail.createDraft({
        to,
        cc,
        bcc,
        subject,
        body,
        bodyFormat: body_format,
        threadId: thread_id,
      });
      const draft = await gmail.getDraft(result.draftId);
      const reviewToken = createDraftReviewToken(
        account,
        result.draftId,
        result.messageId,
        result.threadId
      );

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                account,
                ...result,
                draft,
                review_token: reviewToken,
                review_token_expires_in_minutes: 30,
                message:
                  "Draft created successfully and returned for review. It has not been sent. To send it exactly as returned, call send_draft with this review_token and confirmation_text.",
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // ---- list_drafts ----
  server.tool(
    "list_drafts",
    "List Gmail drafts in the user's mailbox. Use get_draft to fetch full content for a returned draft ID. Supports account='all'.",
    {
      account: z
        .string()
        .describe(
          "Email address of the account to list drafts for, or 'all' for every connected account"
        ),
      query: z
        .string()
        .optional()
        .describe("Optional Gmail search query to filter drafts"),
      max_results: z
        .number()
        .min(1)
        .max(100)
        .default(20)
        .describe("Maximum number of drafts to return per account (1-100)"),
      include_spam_trash: z
        .boolean()
        .default(false)
        .describe("Whether to include drafts from Spam and Trash"),
    },
    async ({ account, query, max_results, include_spam_trash }) => {
      const accounts = resolveAccounts(account);
      const results: Array<{ account: string; drafts: any }> = [];

      for (const email of accounts) {
        const gmail = await getGmailServiceForAccount(email);
        const drafts = await gmail.listDrafts(
          query,
          max_results,
          include_spam_trash
        );
        results.push({ account: email, drafts });
      }

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ results }, null, 2),
          },
        ],
      };
    }
  );

  // ---- get_draft ----
  server.tool(
    "get_draft",
    "Get a specific Gmail draft by draft ID, including full message content.",
    {
      account: z
        .string()
        .describe("Email address of the account this draft belongs to"),
      draft_id: z.string().describe("The Gmail draft ID"),
    },
    async ({ account, draft_id }) => {
      const gmail = await getGmailServiceForAccount(account);
      const draft = await gmail.getDraft(draft_id);
      const reviewToken = createDraftReviewToken(
        account,
        draft_id,
        draft.message?.id ?? "",
        draft.message?.threadId ?? ""
      );
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                account,
                ...draft,
                review_token: reviewToken,
                review_token_expires_in_minutes: 30,
                message:
                  "Draft returned for review. To send it exactly as returned, call send_draft with this review_token and confirmation_text.",
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // ---- update_draft ----
  server.tool(
    "update_draft",
    "Replace a Gmail draft's content. This updates the existing draft and does not send it.",
    {
      account: z
        .string()
        .describe("Email address of the account this draft belongs to"),
      draft_id: z.string().describe("The Gmail draft ID to update"),
      to: z
        .array(z.string())
        .min(1)
        .describe("Recipient email addresses, optionally with display names"),
      cc: z
        .array(z.string())
        .optional()
        .describe("Optional CC recipient email addresses"),
      bcc: z
        .array(z.string())
        .optional()
        .describe("Optional BCC recipient email addresses"),
      subject: z.string().describe("Draft subject"),
      body: z.string().describe("Draft body"),
      body_format: z
        .enum(["text", "html"])
        .default("text")
        .describe("Body format. Use 'text' unless HTML is explicitly needed."),
      thread_id: z
        .string()
        .optional()
        .describe("Optional thread ID to associate the draft with"),
    },
    async ({
      account,
      draft_id,
      to,
      cc,
      bcc,
      subject,
      body,
      body_format,
      thread_id,
    }) => {
      const gmail = await getGmailServiceForAccount(account);
      const result = await gmail.updateDraft(draft_id, {
        to,
        cc,
        bcc,
        subject,
        body,
        bodyFormat: body_format,
        threadId: thread_id,
      });
      const draft = await gmail.getDraft(result.draftId);
      const reviewToken = createDraftReviewToken(
        account,
        result.draftId,
        result.messageId,
        result.threadId
      );

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                account,
                ...result,
                draft,
                review_token: reviewToken,
                review_token_expires_in_minutes: 30,
                message:
                  "Draft updated successfully and returned for review. It has not been sent. To send it exactly as returned, call send_draft with this review_token and confirmation_text.",
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // ---- delete_draft ----
  server.tool(
    "delete_draft",
    "Delete a Gmail draft. Gmail permanently deletes drafts instead of moving them to Trash, so you MUST ask the user for explicit confirmation before calling it.",
    {
      account: z
        .string()
        .describe("Email address of the account this draft belongs to"),
      draft_id: z.string().describe("The Gmail draft ID to delete"),
      confirmation_text: z
        .string()
        .describe(
          "Safety confirmation. Must be exactly DELETE DRAFT followed by a space and the draft_id, for example: DELETE DRAFT r123456"
        ),
    },
    async ({ account, draft_id, confirmation_text }) => {
      const expectedConfirmation = `DELETE DRAFT ${draft_id}`;
      if (confirmation_text !== expectedConfirmation) {
        throw new Error(
          `Refusing to delete draft. Ask the user to confirm with exactly: ${expectedConfirmation}`
        );
      }

      const gmail = await getGmailServiceForAccount(account);
      const result = await gmail.deleteDraft(draft_id);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              account,
              draft_id,
              ...result,
              message: `Draft ${draft_id} deleted.`,
            }),
          },
        ],
      };
    }
  );

  // ---- send_draft ----
  server.tool(
    "send_draft",
    "Send an existing Gmail draft only after the draft has been returned for user review by get_draft, create_draft, or update_draft. You MUST ask the user to confirm that the returned draft should be sent exactly as shown before calling it.",
    {
      account: z
        .string()
        .describe("Email address of the account this draft belongs to"),
      draft_id: z.string().describe("The Gmail draft ID to send"),
      review_token: z
        .string()
        .describe(
          "Review token returned by get_draft, create_draft, or update_draft after the user saw the draft content"
        ),
      confirmation_text: z
        .string()
        .describe(
          "Safety confirmation from the user. Must be exactly SEND REVIEWED DRAFT followed by a space and the draft_id, for example: SEND REVIEWED DRAFT r123456"
        ),
    },
    async ({ account, draft_id, review_token, confirmation_text }) => {
      const expectedConfirmation = `SEND REVIEWED DRAFT ${draft_id}`;
      if (confirmation_text !== expectedConfirmation) {
        throw new Error(
          `Refusing to send draft. Ask the user to confirm with exactly: ${expectedConfirmation}`
        );
      }
      verifyDraftReviewToken(account, draft_id, review_token);

      const gmail = await getGmailServiceForAccount(account);
      const result = await gmail.sendDraft(draft_id);
      reviewedDrafts.delete(review_token);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              account,
              draft_id,
              ...result,
              message: `Draft ${draft_id} sent.`,
            }),
          },
        ],
      };
    }
  );

  // ---- apply_label ----
  server.tool(
    "apply_label",
    "Apply a label to an email. Creates the label if it does not already exist.",
    {
      account: z
        .string()
        .describe("Email address of the account this message belongs to"),
      message_id: z.string().describe("The Gmail message ID"),
      label_name: z
        .string()
        .describe(
          "Label name to apply (e.g. 'Receipts', 'Follow Up'). Created automatically if it does not exist."
        ),
    },
    async ({ account, message_id, label_name }) => {
      const gmail = await getGmailServiceForAccount(account);
      const result = await gmail.applyLabel(message_id, label_name);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              account,
              ...result,
              message: `Label "${label_name}" applied to email ${message_id}.`,
            }),
          },
        ],
      };
    }
  );

  // ---- unsubscribe_email ----
  server.tool(
    "unsubscribe_email",
    "Unsubscribe from a mailing list. Uses RFC 8058 one-click POST when offered, else sends the List-Unsubscribe mailto from this account. Returns status: confirmed | sent | needs_manual_click (links in manualLinks) | failed. Only confirmed/sent count as done.",
    {
      account: z
        .string()
        .describe("Email address of the account this message belongs to"),
      message_id: z
        .string()
        .describe("The Gmail message ID to unsubscribe from"),
    },
    async ({ account, message_id }) => {
      const gmail = await getGmailServiceForAccount(account);
      const result = await gmail.unsubscribeEmail(message_id);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ account, ...result }, null, 2),
          },
        ],
      };
    }
  );

  // ---- compose fields shared by send_email ----
  const addressList = z
    .array(z.string())
    .optional();
  const composeFields = {
    account: z
      .string()
      .describe("Email address of the connected account to write from (not 'all')"),
    to: addressList.describe(
      "Recipients, e.g. ['jane@example.com', 'Bob <bob@example.com>']. Optional when replying: defaults to the original sender."
    ),
    cc: addressList.describe("Cc recipients"),
    bcc: addressList.describe("Bcc recipients"),
    subject: z
      .string()
      .optional()
      .describe("Subject line. Optional when replying: defaults to 'Re: <original subject>'."),
    body: z.string().describe("Plain text body"),
    html_body: z
      .string()
      .optional()
      .describe("Optional HTML version of the body. The plain text body is still sent as the fallback."),
    reply_to_message_id: z
      .string()
      .optional()
      .describe("Gmail message ID to reply to. Keeps the message in the same thread with proper reply headers."),
    reply_all: z
      .boolean()
      .default(false)
      .describe("When replying without 'to', also include the original To and Cc recipients (except yourself)."),
  };

  const toCompose = (a: any) => ({
    to: a.to,
    cc: a.cc,
    bcc: a.bcc,
    subject: a.subject,
    body: a.body,
    htmlBody: a.html_body,
    replyToMessageId: a.reply_to_message_id,
    replyAll: a.reply_all,
  });

  const singleAccount = (account: string) => {
    if (account.toLowerCase() === "all") {
      throw new Error("Pick one account to write from; 'all' is only for reading.");
    }
    return resolveAccounts(account)[0];
  };

  // ---- send_email ----
  server.tool(
    "send_email",
    "Send an email from a connected Gmail account. This delivers immediately and cannot be undone. Either compose a new message (to, subject, body) or pass draft_id to send an existing draft as saved. Supports replies in a thread via reply_to_message_id.",
    {
      ...composeFields,
      body: z
        .string()
        .optional()
        .describe("Plain text body. Required unless draft_id is given."),
      draft_id: z
        .string()
        .optional()
        .describe("Send this existing draft exactly as saved. When set, all other compose fields must be left out."),
    },
    async (args) => {
      const email = singleAccount(args.account);
      const gmail = await getGmailServiceForAccount(email);
      let sent;
      if (args.draft_id) {
        const composed = ["to", "cc", "bcc", "subject", "body", "html_body", "reply_to_message_id"].filter(
          (k) => (args as any)[k] !== undefined
        );
        if (composed.length) {
          throw new Error(`draft_id sends the draft as saved; remove ${composed.join(", ")} or edit the draft first.`);
        }
        sent = await gmail.sendExistingDraft(args.draft_id);
      } else {
        if (args.body === undefined) throw new Error("body is required when not sending a draft.");
        sent = await gmail.sendEmail(toCompose(args));
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ account: email, status: "sent", ...sent }, null, 2),
          },
        ],
      };
    }
  );

  // ---- batch_process ----
  server.tool(
    "batch_process",
    "Fetch a batch of emails matching a query for triage. Returns structured data so you can decide which actions to take on each email. Use account='all' to scan all accounts.",
    {
      account: z
        .string()
        .describe(
          "Email address of the account to search, or 'all' for every connected account"
        ),
      query: z
        .string()
        .describe(
          "Gmail search query (e.g. 'is:unread category:promotions', 'newer_than:7d')"
        ),
      max_results: z
        .number()
        .min(1)
        .max(100)
        .default(20)
        .describe("Maximum number of emails to fetch per account"),
    },
    async ({ account, query, max_results }) => {
      const accounts = resolveAccounts(account);
      const allResults: Array<{ account: string; emails: any[] }> = [];

      for (const email of accounts) {
        try {
          const gmail = await getGmailServiceForAccount(email);
          const emails = await gmail.batchProcess(query, max_results);
          allResults.push({ account: email, emails });
        } catch (err: any) {
          allResults.push({ account: email, emails: [] });
        }
      }

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                total: allResults.reduce((n, r) => n + r.emails.length, 0),
                query,
                results: allResults,
                hint: "Review each email and decide whether to archive, label, unsubscribe, or skip. Use the individual tools with the correct account parameter.",
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  return server;
}

// ---------------------------------------------------------------------------
// Express app
// ---------------------------------------------------------------------------

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use((req: Request, res: Response, next: NextFunction) => {
  const startedAt = Date.now();
  const requestId = randomBytes(6).toString("hex");

  res.locals.requestId = requestId;

  log("info", "HTTP request started", {
    requestId,
    method: req.method,
    path: req.originalUrl,
  });

  res.on("finish", () => {
    log("info", "HTTP request completed", {
      requestId,
      method: req.method,
      path: req.originalUrl,
      statusCode: res.statusCode,
      durationMs: Date.now() - startedAt,
    });
  });

  res.on("close", () => {
    if (!res.writableEnded) {
      log("warn", "HTTP request closed before response completed", {
        requestId,
        method: req.method,
        path: req.originalUrl,
        durationMs: Date.now() - startedAt,
      });
    }
  });

  next();
});

// Serverless instances do not share memory, so read the accounts fresh.
app.use(async (_req, _res, next) => {
  try {
    await tokenStore.refresh();
    next();
  } catch (err) {
    next(err);
  }
});

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function secretMatches(given: string | undefined): boolean {
  if (!MCP_SECRET || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(MCP_SECRET);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// Admin auth middleware for /setup routes
// ---------------------------------------------------------------------------

// The password is posted once and never travels in a URL again (URLs land in
// browser history and Vercel's request logs). A signed cookie carries the
// session; five wrong passwords in an hour lock the login for that hour.
const SESSION_MS = 12 * 60 * 60 * 1000;
const MAX_ADMIN_FAILS = 5;
const sign = (v: string) => createHmac("sha256", `${ADMIN_PASSWORD}|${MCP_SECRET}`).update(v).digest("hex");
const makeSigned = (v: string) => `${v}.${sign(v)}`;
function readSigned(token: string | undefined): string | null {
  const i = (token || "").lastIndexOf(".");
  if (i < 1) return null;
  const v = token!.slice(0, i), sig = token!.slice(i + 1), want = sign(v);
  return sig.length === want.length && timingSafeEqual(Buffer.from(sig), Buffer.from(want)) ? v : null;
}
const sessionOk = (req: Request) => {
  const m = /(?:^|; )ymail_admin=([^;]+)/.exec(req.headers.cookie || "");
  const v = readSigned(m ? decodeURIComponent(m[1]) : undefined);
  return !!v && Number(v) > Date.now();
};
const lockRedis = (() => {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? new Redis({ url, token }) : null;
})();
let memFails = 0;
async function adminFails(add: boolean): Promise<number> {
  if (!lockRedis) return add ? ++memFails : memFails;
  if (!add) return Number((await lockRedis.get("gmail-mcp:admin-fails")) || 0);
  const n = await lockRedis.incr("gmail-mcp:admin-fails");
  if (n === 1) await lockRedis.expire("gmail-mcp:admin-fails", 3600);
  return n;
}
const sameSecret = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function loginPage(res: Response, status: number, note = ""): void {
  res.status(status).send(`
      <html><body style="font-family:system-ui;max-width:400px;margin:80px auto;text-align:center">
        <h2>Admin Login</h2>
        ${note ? `<p style="color:#c00">${escapeHtml(note)}</p>` : ""}
        <form method="POST" action="/setup/login">
          <input type="password" name="key" placeholder="Admin password" autofocus style="padding:8px;width:100%;box-sizing:border-box;margin-bottom:12px" />
          <button type="submit" style="padding:8px 24px">Login</button>
        </form>
      </body></html>
    `);
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers["x-admin-key"] as string | undefined;
  if (sessionOk(req) || (header && sameSecret(header, ADMIN_PASSWORD))) return next();
  loginPage(res, 401);
}

app.post("/setup/login", async (req: Request, res: Response) => {
  try {
    if ((await adminFails(false)) >= MAX_ADMIN_FAILS) return loginPage(res, 423, "Too many wrong passwords. Try again in an hour.");
    const given = String(req.body?.key ?? "");
    if (!sameSecret(given, ADMIN_PASSWORD)) {
      await adminFails(true);
      await new Promise((r) => setTimeout(r, 800));
      return loginPage(res, 401, "Wrong password.");
    }
  } catch (err) {
    console.error("[setup/login] lock check failed:", err);
    return loginPage(res, 503, "Login is unavailable right now.");
  }
  const token = makeSigned(String(Date.now() + SESSION_MS));
  res.setHeader("Set-Cookie", `ymail_admin=${encodeURIComponent(token)}; Path=/; Max-Age=${SESSION_MS / 1000}; HttpOnly; Secure; SameSite=Lax`);
  res.redirect("/setup");
});

// ---------------------------------------------------------------------------
// Setup page — manage connected Gmail accounts
// ---------------------------------------------------------------------------

app.get("/setup", requireAdmin, (_req: Request, res: Response) => {
  const accounts = tokenStore.listAccounts();
  const message = _req.query.message as string | undefined;

  const accountRows = accounts.length > 0
    ? accounts
        .map(
          (a) => `
        <tr>
          <td>${a.email}</td>
          <td>${new Date(a.addedAt).toLocaleDateString()}</td>
          <td>
            <form method="POST" action="/setup/remove" style="display:inline">
              <input type="hidden" name="email" value="${a.email}" />
              <button type="submit" onclick="return confirm('Remove ${a.email}?')" style="color:red;background:none;border:1px solid red;padding:4px 12px;cursor:pointer">Remove</button>
            </form>
          </td>
        </tr>`
        )
        .join("")
    : `<tr><td colspan="3" style="text-align:center;color:#888">No accounts connected yet</td></tr>`;

  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <title>Gmail MCP — Setup</title>
      <style>
        body { font-family: system-ui, sans-serif; max-width: 600px; margin: 40px auto; padding: 0 20px; }
        h1 { font-size: 1.5rem; }
        table { width: 100%; border-collapse: collapse; margin: 20px 0; }
        th, td { text-align: left; padding: 10px; border-bottom: 1px solid #eee; }
        th { font-weight: 600; border-bottom: 2px solid #ddd; }
        .btn { display: inline-block; padding: 10px 24px; background: #4285f4; color: white; text-decoration: none; border-radius: 6px; font-size: 14px; }
        .btn:hover { background: #3367d6; }
        .msg { padding: 12px; background: #e8f5e9; border-radius: 6px; margin-bottom: 16px; }
        .msg.error { background: #fce4ec; }
      </style>
    </head>
    <body>
      <h1>Gmail MCP Server — Setup</h1>
      ${message ? `<div class="msg">${escapeHtml(message)}</div>` : ""}
      <table>
        <thead><tr><th>Account</th><th>Added</th><th></th></tr></thead>
        <tbody>${accountRows}</tbody>
      </table>
      <a class="btn" href="/oauth/start">+ Add Gmail Account</a>
      <hr style="margin-top:40px;border:none;border-top:1px solid #eee" />
      <p style="color:#888;font-size:13px">
        MCP endpoint: <code>${SERVER_URL}/mcp/${MCP_SECRET}</code><br/>
        Connected accounts: ${accounts.length}
      </p>
    </body>
    </html>
  `);
});

app.post("/setup/remove", requireAdmin, async (req: Request, res: Response) => {
  const email = req.body.email;
  if (email && tokenStore.hasAccount(email)) {
    await tokenStore.removeAccount(email);
    res.redirect(`/setup?message=${encodeURIComponent(`Removed ${email}`)}`);
  } else {
    res.redirect(`/setup?message=${encodeURIComponent("Account not found")}`);
  }
});

// ---------------------------------------------------------------------------
// OAuth flow — server-managed Google auth
// ---------------------------------------------------------------------------

app.get("/oauth/start", requireAdmin, (_req: Request, res: Response) => {

  const oauth2 = makeOAuth2Client();
  const url = oauth2.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: SCOPES,
    // A signed, short-lived state (never the password): the callback adds an
    // account only for a flow this admin session started.
    state: makeSigned(String(Date.now() + 10 * 60 * 1000)),
  });

  res.redirect(url);
});

app.get("/oauth/callback", async (req: Request, res: Response) => {
  const code = req.query.code as string;
  const state = req.query.state as string;
  const error = req.query.error as string;
  const exp = readSigned(state);
  if (!exp || Number(exp) < Date.now()) {
    res.status(400).send("This sign-in link has expired. Start again from /setup.");
    return;
  }

  if (error) {
    res.redirect(
      `/setup?message=${encodeURIComponent(`OAuth error: ${error}`)}`
    );
    return;
  }

  if (!code) {
    res.redirect(
      `/setup?message=${encodeURIComponent("No authorization code received")}`
    );
    return;
  }

  try {
    const oauth2 = makeOAuth2Client();
    const { tokens } = await oauth2.getToken(code);

    if (!tokens.refresh_token) {
      res.redirect(
        `/setup?message=${encodeURIComponent("No refresh token received. Try removing the app from your Google account permissions and re-adding.")}`
      );
      return;
    }

    // Get the user's email address
    oauth2.setCredentials(tokens);
    const oauth2Api = google.oauth2({ version: "v2", auth: oauth2 });
    const userInfo = await oauth2Api.userinfo.get();
    const email = userInfo.data.email;

    if (!email) {
      res.redirect(
        `/setup?message=${encodeURIComponent("Could not determine email address")}`
      );
      return;
    }

    await tokenStore.addAccount(email, tokens.refresh_token);

    res.redirect(
      `/setup?message=${encodeURIComponent(`Successfully connected ${email}`)}`
    );
  } catch (err: any) {
    log("error", "OAuth callback failed", {
      message: err.message,
      stack: err.stack,
    });
    res.redirect(
      `/setup?message=${encodeURIComponent(`Error: ${err.message}`)}`
    );
  }
});

// ---------------------------------------------------------------------------
// Health check
// ---------------------------------------------------------------------------

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    accounts: tokenStore.size,
  });
});

// ---------------------------------------------------------------------------
// MCP transport — Streamable HTTP (stateless: each request gets a fresh server)
// ---------------------------------------------------------------------------

app.post("/mcp/:secret", async (req: Request, res: Response) => {
  if (!secretMatches(req.params.secret as string)) {
    res.status(404).send("Not found");
    return;
  }
  const mcpSummary = getMcpRequestSummary(req.body);
  log("info", "MCP request received", {
    requestId: res.locals.requestId,
    ...mcpSummary,
  });
  try {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless — no session tracking
    });

    const mcpServer = createMcpServer();
    await mcpServer.connect(transport);
    log("debug", "MCP transport connected", {
      requestId: res.locals.requestId,
      ...mcpSummary,
    });

    await transport.handleRequest(req, res, req.body);
    log("debug", "MCP request handed to transport", {
      requestId: res.locals.requestId,
      ...mcpSummary,
    });

    // Clean up after response is sent
    res.on("close", () => {
      log("debug", "MCP request cleanup", {
        requestId: res.locals.requestId,
        ...mcpSummary,
      });
      mcpServer.close().catch(() => {});
      transport.close().catch(() => {});
    });
  } catch (err: any) {
    log("error", "MCP request failed", {
      requestId: res.locals.requestId,
      message: err.message,
      stack: err.stack,
      ...mcpSummary,
    });
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: err.message },
        id: null,
      });
    }
  }
});

app.get("/mcp/:secret", async (req: Request, res: Response) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "SSE streams not supported in stateless mode. Use POST." },
    id: null,
  });
});

app.delete("/mcp/:secret", async (req: Request, res: Response) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Session management not used in stateless mode." },
    id: null,
  });
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

export default app;

// Vercel imports the app; anywhere else, listen as before.
if (!process.env.VERCEL) app.listen(PORT, () => {
  log("info", "Gmail MCP server started", {
    port: PORT,
    serverUrl: SERVER_URL,
    mcpEndpoint: `${SERVER_URL}/mcp/<MCP_SECRET>`,
    setupPage: `${SERVER_URL}/setup`,
    healthCheck: `${SERVER_URL}/health`,
    accounts: tokenStore.size,
    logLevel: activeLogLevel,
  });
});
