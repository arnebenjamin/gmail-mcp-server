import { google, gmail_v1 } from "googleapis";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EmailSummary {
  id: string;
  threadId: string;
  subject: string;
  from: string;
  date: string;
  snippet: string;
  labelIds: string[];
}

export interface EmailDetail {
  id: string;
  threadId: string;
  subject: string;
  from: string;
  to: string;
  date: string;
  snippet: string;
  body: string;
  labelIds: string[];
  headers: Record<string, string>;
  unsubscribeLinks: string[];
}

export interface UnsubscribeResult {
  success: boolean;
  method: "header-mailto" | "header-http" | "body-link" | "none";
  detail: string;
}

export interface CreateDraftInput {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  bodyFormat: "text" | "html";
  threadId?: string;
}

export interface CreateDraftResult {
  success: boolean;
  draftId: string;
  messageId: string;
  threadId: string;
}

export type MoveDestination = "inbox" | "spam" | "archive";

export interface MoveEmailResult {
  success: boolean;
  destination: MoveDestination;
  labelIds: string[];
}

export interface EmptySpamResult {
  success: boolean;
  processed: number;
  messageIds: string[];
}

export interface ThreadListResult {
  threads: gmail_v1.Schema$Thread[];
  resultSizeEstimate: number;
  nextPageToken?: string;
}

export interface DraftListResult {
  drafts: gmail_v1.Schema$Draft[];
  resultSizeEstimate: number;
  nextPageToken?: string;
}

// ---------------------------------------------------------------------------
// Gmail Service — one instance per access token (per session)
// ---------------------------------------------------------------------------

export class GmailService {
  private gmail: gmail_v1.Gmail;

  constructor(accessToken: string) {
    const auth = new google.auth.OAuth2();
    auth.setCredentials({ access_token: accessToken });
    this.gmail = google.gmail({ version: "v1", auth });
  }

  // -----------------------------------------------------------------------
  // list_emails
  // -----------------------------------------------------------------------

  async listEmails(
    query?: string,
    maxResults: number = 20
  ): Promise<EmailSummary[]> {
    const res = await this.gmail.users.messages.list({
      userId: "me",
      q: query || undefined,
      maxResults: Math.min(maxResults, 100),
    });

    const messageIds = res.data.messages ?? [];
    if (messageIds.length === 0) return [];

    // Fetch headers for each message in parallel (batched)
    const summaries = await Promise.all(
      messageIds.map((m) => this.getEmailSummary(m.id!))
    );

    return summaries;
  }

  async listSpamEmails(
    query?: string,
    maxResults: number = 20
  ): Promise<EmailSummary[]> {
    return this.listEmails(this.buildSpamQuery(query), maxResults);
  }

  private async listMessageIds(
    query: string,
    maxResults: number
  ): Promise<string[]> {
    const remaining = Math.min(maxResults, 500);
    const res = await this.gmail.users.messages.list({
      userId: "me",
      q: query,
      maxResults: remaining,
    });

    return (res.data.messages ?? []).map((m) => m.id!).filter(Boolean);
  }

  private async getEmailSummary(messageId: string): Promise<EmailSummary> {
    const res = await this.gmail.users.messages.get({
      userId: "me",
      id: messageId,
      format: "metadata",
      metadataHeaders: ["Subject", "From", "Date"],
    });

    const headers = res.data.payload?.headers ?? [];
    const hdr = (name: string) =>
      headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())
        ?.value ?? "";

    return {
      id: res.data.id!,
      threadId: res.data.threadId!,
      subject: hdr("Subject"),
      from: hdr("From"),
      date: hdr("Date"),
      snippet: res.data.snippet ?? "",
      labelIds: res.data.labelIds ?? [],
    };
  }

  // -----------------------------------------------------------------------
  // get_email
  // -----------------------------------------------------------------------

  async getEmail(messageId: string): Promise<EmailDetail> {
    const res = await this.gmail.users.messages.get({
      userId: "me",
      id: messageId,
      format: "full",
    });

    return this.messageToEmailDetail(res.data);
  }

  // -----------------------------------------------------------------------
  // archive_email — remove INBOX label
  // -----------------------------------------------------------------------

  async archiveEmail(messageId: string): Promise<{ success: boolean }> {
    await this.gmail.users.messages.modify({
      userId: "me",
      id: messageId,
      requestBody: {
        removeLabelIds: ["INBOX"],
      },
    });
    return { success: true };
  }

  // -----------------------------------------------------------------------
  // delete_email — move to Trash, not permanent delete
  // -----------------------------------------------------------------------

  async deleteEmail(messageId: string): Promise<{ success: boolean }> {
    await this.gmail.users.messages.trash({
      userId: "me",
      id: messageId,
    });
    return { success: true };
  }

  async emptySpam(maxResults: number = 100): Promise<EmptySpamResult> {
    const messageIds = await this.listMessageIds(
      this.buildSpamQuery(),
      Math.min(maxResults, 500)
    );

    for (const messageId of messageIds) {
      await this.deleteEmail(messageId);
    }

    return {
      success: true,
      processed: messageIds.length,
      messageIds,
    };
  }

  async moveEmail(
    messageId: string,
    destination: MoveDestination
  ): Promise<MoveEmailResult> {
    const requestBody = this.getMoveRequestBody(destination);

    const res = await this.gmail.users.messages.modify({
      userId: "me",
      id: messageId,
      requestBody,
    });

    return {
      success: true,
      destination,
      labelIds: res.data.labelIds ?? [],
    };
  }

  // -----------------------------------------------------------------------
  // create_draft — create a Gmail draft without sending it
  // -----------------------------------------------------------------------

  async createDraft(input: CreateDraftInput): Promise<CreateDraftResult> {
    const raw = this.buildRawMessage(input);

    const res = await this.gmail.users.drafts.create({
      userId: "me",
      requestBody: {
        message: { raw, threadId: input.threadId },
      },
    });

    return {
      success: true,
      draftId: res.data.id!,
      messageId: res.data.message?.id ?? "",
      threadId: res.data.message?.threadId ?? "",
    };
  }

  async listDrafts(
    query?: string,
    maxResults: number = 20,
    includeSpamTrash: boolean = false
  ): Promise<DraftListResult> {
    const res = await this.gmail.users.drafts.list({
      userId: "me",
      q: query || undefined,
      maxResults: Math.min(maxResults, 100),
      includeSpamTrash,
    });

    return {
      drafts: res.data.drafts ?? [],
      resultSizeEstimate: res.data.resultSizeEstimate ?? 0,
      nextPageToken: res.data.nextPageToken ?? undefined,
    };
  }

  async getDraft(draftId: string): Promise<{
    id: string;
    message?: EmailDetail;
  }> {
    const res = await this.gmail.users.drafts.get({
      userId: "me",
      id: draftId,
      format: "full",
    });

    return {
      id: res.data.id!,
      message: res.data.message
        ? this.messageToEmailDetail(res.data.message)
        : undefined,
    };
  }

  async updateDraft(
    draftId: string,
    input: CreateDraftInput
  ): Promise<CreateDraftResult> {
    const raw = this.buildRawMessage(input);

    const res = await this.gmail.users.drafts.update({
      userId: "me",
      id: draftId,
      requestBody: {
        id: draftId,
        message: { raw, threadId: input.threadId },
      },
    });

    return {
      success: true,
      draftId: res.data.id!,
      messageId: res.data.message?.id ?? "",
      threadId: res.data.message?.threadId ?? "",
    };
  }

  async deleteDraft(draftId: string): Promise<{ success: boolean }> {
    await this.gmail.users.drafts.delete({
      userId: "me",
      id: draftId,
    });
    return { success: true };
  }

  async sendDraft(draftId: string): Promise<{
    success: boolean;
    messageId: string;
    threadId: string;
    labelIds: string[];
  }> {
    const res = await this.gmail.users.drafts.send({
      userId: "me",
      requestBody: {
        id: draftId,
      },
    });

    return {
      success: true,
      messageId: res.data.id ?? "",
      threadId: res.data.threadId ?? "",
      labelIds: res.data.labelIds ?? [],
    };
  }

  // -----------------------------------------------------------------------
  // thread tools
  // -----------------------------------------------------------------------

  async listThreads(
    query?: string,
    maxResults: number = 20,
    includeSpamTrash: boolean = false,
    labelIds?: string[]
  ): Promise<ThreadListResult> {
    const res = await this.gmail.users.threads.list({
      userId: "me",
      q: query || undefined,
      maxResults: Math.min(maxResults, 100),
      includeSpamTrash,
      labelIds,
    });

    return {
      threads: res.data.threads ?? [],
      resultSizeEstimate: res.data.resultSizeEstimate ?? 0,
      nextPageToken: res.data.nextPageToken ?? undefined,
    };
  }

  async getThread(threadId: string): Promise<{
    id: string;
    historyId?: string | null;
    messages: EmailDetail[];
  }> {
    const res = await this.gmail.users.threads.get({
      userId: "me",
      id: threadId,
      format: "full",
    });

    return {
      id: res.data.id!,
      historyId: res.data.historyId,
      messages: (res.data.messages ?? []).map((m) =>
        this.messageToEmailDetail(m)
      ),
    };
  }

  async modifyThread(
    threadId: string,
    addLabels: string[] = [],
    removeLabels: string[] = []
  ): Promise<gmail_v1.Schema$Thread> {
    const addLabelIds = await this.resolveLabelIds(addLabels, true);
    const removeLabelIds = await this.resolveLabelIds(removeLabels, false);

    const res = await this.gmail.users.threads.modify({
      userId: "me",
      id: threadId,
      requestBody: {
        addLabelIds,
        removeLabelIds,
      },
    });

    return res.data;
  }

  async trashThread(threadId: string): Promise<gmail_v1.Schema$Thread> {
    const res = await this.gmail.users.threads.trash({
      userId: "me",
      id: threadId,
    });
    return res.data;
  }

  async untrashThread(threadId: string): Promise<gmail_v1.Schema$Thread> {
    const res = await this.gmail.users.threads.untrash({
      userId: "me",
      id: threadId,
    });
    return res.data;
  }

  // -----------------------------------------------------------------------
  // apply_label — create if needed, then apply
  // -----------------------------------------------------------------------

  async applyLabel(
    messageId: string,
    labelName: string
  ): Promise<{ success: boolean; labelId: string }> {
    const labelId = await this.getOrCreateLabel(labelName);

    await this.gmail.users.messages.modify({
      userId: "me",
      id: messageId,
      requestBody: {
        addLabelIds: [labelId],
      },
    });

    return { success: true, labelId };
  }

  private async getOrCreateLabel(labelName: string): Promise<string> {
    // Check existing labels
    const res = await this.gmail.users.labels.list({ userId: "me" });
    const existing = (res.data.labels ?? []).find(
      (l) => l.name?.toLowerCase() === labelName.toLowerCase()
    );
    if (existing) return existing.id!;

    // Create new label
    const created = await this.gmail.users.labels.create({
      userId: "me",
      requestBody: {
        name: labelName,
        labelListVisibility: "labelShow",
        messageListVisibility: "show",
      },
    });
    return created.data.id!;
  }

  private async resolveLabelIds(
    labels: string[],
    createIfMissing: boolean
  ): Promise<string[]> {
    const values = labels.map((l) => l.trim()).filter(Boolean);
    if (values.length === 0) return [];

    const res = await this.gmail.users.labels.list({ userId: "me" });
    const existing = res.data.labels ?? [];
    const ids: string[] = [];

    for (const value of values) {
      const label = existing.find(
        (l) =>
          l.id?.toLowerCase() === value.toLowerCase() ||
          l.name?.toLowerCase() === value.toLowerCase()
      );

      if (label?.id) {
        ids.push(label.id);
        continue;
      }

      if (createIfMissing) {
        ids.push(await this.getOrCreateLabel(value));
        continue;
      }

      throw new Error(`Label "${value}" does not exist.`);
    }

    return [...new Set(ids)];
  }

  // -----------------------------------------------------------------------
  // unsubscribe_email
  // -----------------------------------------------------------------------

  async unsubscribeEmail(messageId: string): Promise<UnsubscribeResult> {
    const email = await this.getEmail(messageId);
    const listUnsubscribe = email.headers["List-Unsubscribe"] ?? "";

    // 1. Try HTTP link from List-Unsubscribe header
    const httpLinks = this.extractHttpLinks(listUnsubscribe);
    for (const link of httpLinks) {
      try {
        const resp = await fetch(link, {
          method: "GET",
          redirect: "follow",
          signal: AbortSignal.timeout(10000),
        });
        if (resp.ok) {
          return {
            success: true,
            method: "header-http",
            detail: `Successfully requested unsubscribe via header link: ${link}`,
          };
        }
      } catch {
        // Try next link
      }
    }

    // 2. Try POST to List-Unsubscribe with List-Unsubscribe-Post header
    const postHeader = email.headers["List-Unsubscribe-Post"];
    if (postHeader && httpLinks.length > 0) {
      for (const link of httpLinks) {
        try {
          const resp = await fetch(link, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: postHeader,
            redirect: "follow",
            signal: AbortSignal.timeout(10000),
          });
          if (resp.ok) {
            return {
              success: true,
              method: "header-http",
              detail: `Successfully POSTed unsubscribe via RFC 8058: ${link}`,
            };
          }
        } catch {
          // Try next
        }
      }
    }

    // 3. Try mailto from List-Unsubscribe header
    const mailtoMatch = listUnsubscribe.match(/mailto:([^>,\s]+)/i);
    if (mailtoMatch) {
      const mailtoAddr = mailtoMatch[1];
      try {
        await this.sendUnsubscribeMail(mailtoAddr);
        return {
          success: true,
          method: "header-mailto",
          detail: `Sent unsubscribe email to ${mailtoAddr}`,
        };
      } catch (err) {
        // Fall through
      }
    }

    // 4. Scan body for unsubscribe links
    const bodyLinks = this.extractUnsubscribeLinksFromBody(email.body);
    for (const link of bodyLinks) {
      try {
        const resp = await fetch(link, {
          method: "GET",
          redirect: "follow",
          signal: AbortSignal.timeout(10000),
        });
        if (resp.ok) {
          return {
            success: true,
            method: "body-link",
            detail: `Visited unsubscribe link found in email body: ${link}`,
          };
        }
      } catch {
        // Try next
      }
    }

    // 5. Nothing worked — return the links we found so Claude can inform the user
    const allLinks = [...httpLinks, ...bodyLinks];
    return {
      success: false,
      method: "none",
      detail:
        allLinks.length > 0
          ? `Could not auto-unsubscribe. Found these links the user can try manually:\n${allLinks.join("\n")}`
          : "No unsubscribe mechanism found in this email.",
    };
  }

  private async sendUnsubscribeMail(toAddress: string): Promise<void> {
    // Compose a minimal unsubscribe email
    const raw = Buffer.from(
      [
        `To: ${toAddress}`,
        `Subject: Unsubscribe`,
        `Content-Type: text/plain; charset="UTF-8"`,
        "",
        "Unsubscribe",
      ].join("\r\n")
    )
      .toString("base64url");

    await this.gmail.users.messages.send({
      userId: "me",
      requestBody: { raw },
    });
  }

  // -----------------------------------------------------------------------
  // batch_process — fetch structured data for Claude to decide on
  // -----------------------------------------------------------------------

  async batchProcess(
    query: string,
    maxResults: number = 20
  ): Promise<EmailSummary[]> {
    return this.listEmails(query, maxResults);
  }

  // -----------------------------------------------------------------------
  // Helpers
  // -----------------------------------------------------------------------

  private extractBody(payload: gmail_v1.Schema$MessagePart): string {
    // Prefer text/plain, fall back to text/html
    if (payload.mimeType === "text/plain" && payload.body?.data) {
      return Buffer.from(payload.body.data, "base64url").toString("utf-8");
    }

    if (payload.mimeType === "text/html" && payload.body?.data) {
      return Buffer.from(payload.body.data, "base64url").toString("utf-8");
    }

    // Multipart: recurse
    if (payload.parts) {
      // Try text/plain first
      for (const part of payload.parts) {
        if (part.mimeType === "text/plain" && part.body?.data) {
          return Buffer.from(part.body.data, "base64url").toString("utf-8");
        }
      }
      // Fall back to text/html
      for (const part of payload.parts) {
        if (part.mimeType === "text/html" && part.body?.data) {
          return Buffer.from(part.body.data, "base64url").toString("utf-8");
        }
      }
      // Recurse into nested multipart
      for (const part of payload.parts) {
        const result = this.extractBody(part);
        if (result) return result;
      }
    }

    return "";
  }

  private messageToEmailDetail(message: gmail_v1.Schema$Message): EmailDetail {
    const headers = message.payload?.headers ?? [];
    const hdr = (name: string) =>
      headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())
        ?.value ?? "";

    const headersMap: Record<string, string> = {};
    for (const h of headers) {
      if (h.name && h.value) headersMap[h.name] = h.value;
    }

    const body = this.extractBody(message.payload ?? {});
    const unsubscribeLinks = this.parseUnsubscribeLinks(headersMap, body);

    return {
      id: message.id!,
      threadId: message.threadId!,
      subject: hdr("Subject"),
      from: hdr("From"),
      to: hdr("To"),
      date: hdr("Date"),
      snippet: message.snippet ?? "",
      body,
      labelIds: message.labelIds ?? [],
      headers: headersMap,
      unsubscribeLinks,
    };
  }

  private parseUnsubscribeLinks(
    headers: Record<string, string>,
    body: string
  ): string[] {
    const links: string[] = [];

    // From List-Unsubscribe header
    const listUnsub = headers["List-Unsubscribe"] ?? "";
    links.push(...this.extractHttpLinks(listUnsub));

    const mailtoMatch = listUnsub.match(/mailto:([^>,\s]+)/i);
    if (mailtoMatch) links.push(`mailto:${mailtoMatch[1]}`);

    // From body
    links.push(...this.extractUnsubscribeLinksFromBody(body));

    return [...new Set(links)];
  }

  private extractHttpLinks(text: string): string[] {
    const matches = text.match(/https?:\/\/[^>,\s<]+/gi);
    return matches ?? [];
  }

  private buildSpamQuery(query?: string): string {
    const trimmed = query?.trim();
    return trimmed ? `in:spam (${trimmed})` : "in:spam";
  }

  private getMoveRequestBody(
    destination: MoveDestination
  ): { addLabelIds?: string[]; removeLabelIds?: string[] } {
    switch (destination) {
      case "inbox":
        return {
          addLabelIds: ["INBOX"],
          removeLabelIds: ["SPAM", "TRASH"],
        };
      case "spam":
        return {
          addLabelIds: ["SPAM"],
          removeLabelIds: ["INBOX"],
        };
      case "archive":
        return {
          removeLabelIds: ["INBOX", "SPAM"],
        };
    }
  }

  private extractUnsubscribeLinksFromBody(body: string): string[] {
    const links: string[] = [];
    // Match href links near "unsubscribe" text
    const hrefPattern =
      /href\s*=\s*["']?(https?:\/\/[^"'\s>]+(?:unsubscribe|opt.?out|remove|manage.?preferences)[^"'\s>]*)["']?/gi;
    let match;
    while ((match = hrefPattern.exec(body)) !== null) {
      links.push(match[1]);
    }
    // Also match plain URLs with unsubscribe keywords
    const urlPattern =
      /(https?:\/\/\S+(?:unsubscribe|opt.?out|remove|manage.?preferences)\S*)/gi;
    while ((match = urlPattern.exec(body)) !== null) {
      if (!links.includes(match[1])) {
        links.push(match[1]);
      }
    }
    return [...new Set(links)];
  }

  private buildRawMessage(input: CreateDraftInput): string {
    const contentType =
      input.bodyFormat === "html"
        ? 'text/html; charset="UTF-8"'
        : 'text/plain; charset="UTF-8"';

    const headers: string[] = [
      `To: ${this.formatRecipients("to", input.to)}`,
      `Subject: ${this.encodeHeader("subject", input.subject)}`,
      "MIME-Version: 1.0",
      `Content-Type: ${contentType}`,
      "Content-Transfer-Encoding: 8bit",
    ];

    if (input.cc?.length) {
      headers.splice(1, 0, `Cc: ${this.formatRecipients("cc", input.cc)}`);
    }
    if (input.bcc?.length) {
      headers.splice(1, 0, `Bcc: ${this.formatRecipients("bcc", input.bcc)}`);
    }

    const rawMessage = [...headers, "", input.body].join("\r\n");
    return Buffer.from(rawMessage).toString("base64url");
  }

  private formatRecipients(field: string, recipients: string[]): string {
    const values = recipients.map((r) => r.trim()).filter(Boolean);
    if (values.length === 0) {
      throw new Error(`At least one ${field} recipient is required.`);
    }

    for (const value of values) {
      this.assertSafeHeaderValue(field, value);
    }

    return values.join(", ");
  }

  private encodeHeader(field: string, value: string): string {
    const trimmed = value.trim();
    this.assertSafeHeaderValue(field, trimmed);

    if (/^[\x20-\x7E]*$/.test(trimmed)) {
      return trimmed;
    }

    return `=?UTF-8?B?${Buffer.from(trimmed, "utf-8").toString("base64")}?=`;
  }

  private assertSafeHeaderValue(field: string, value: string): void {
    if (/[\r\n]/.test(value)) {
      throw new Error(`${field} must not contain newline characters.`);
    }
  }
}
