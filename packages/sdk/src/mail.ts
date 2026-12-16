// Reads email over IMAP through the Hobwork host. Hob VMs only reach the
// network over HTTP(S), so a handler cannot open an IMAP connection itself:
// the host does, with the login from a secret assigned to the hob, and only to
// a server that secret is bound to. Reading never changes the mailbox.

export {
  MAIL_DEFAULT_LIMIT,
  MAIL_DEFAULT_PORT,
  MAIL_MAX_LIMIT,
  MAIL_MAX_MESSAGE_BYTES,
  MAIL_MAX_TEXT_CHARS,
  MAIL_TIMEOUT_MS,
} from './runner/protocol.ts'
export { MailError } from './runner/mail-client.ts'

export type MailErrorCode =
  // No secret with that env name is assigned to the hob.
  | 'no_login'
  // The secret is not a username and password.
  | 'bad_login'
  // The secret is not bound to that server.
  | 'not_allowed'
  // The server refused the username or password.
  | 'login_failed'
  | 'mailbox_not_found'
  | 'connect_failed'
  | 'timeout'
  // The server answered something the host could not use.
  | 'imap_error'
  | 'bad_request'
  // Called from a workspace, where the host does not read mail.
  | 'not_available'
  // The host could not answer at all.
  | 'host_error'

export type MailFetchOptions = {
  // Env name of the secret with the login, e.g. 'MAIL_LOGIN' (not
  // ctx.secrets.MAIL_LOGIN, which is only a placeholder). Save it in Hobwork
  // as a login (username and password; for Gmail and iCloud an app password),
  // bound to the IMAP server.
  login: string
  // The IMAP server, e.g. 'imap.gmail.com' or 'imap.mail.me.com'. Always TLS.
  host: string
  // Default 993.
  port?: number
  // Default 'INBOX'. Gmail's every-message folder is '[Gmail]/All Mail'.
  mailbox?: string
  // Only messages after this UID, oldest first, so a cron can carry on where
  // it stopped. Pass the uidValidity it came with.
  afterUid?: number
  // From the last result. When the mailbox's differs, UIDs were renumbered:
  // afterUid is ignored and the result has reset: true.
  uidValidity?: number
  // Messages on or after this day (the server compares dates, not times).
  since?: Date | string
  // Text the From header contains, e.g. 'bathandbodyworks'. ASCII only.
  from?: string
  // Text the Subject contains. ASCII only.
  subject?: string
  // How many messages, from 1 to MAIL_MAX_LIMIT. Default MAIL_DEFAULT_LIMIT.
  // Without afterUid you get the newest ones.
  limit?: number
}

export type MailAddress = { name: string; address: string }

export type MailAttachment = { filename: string; type: string; size: number }

export type MailMessage = {
  uid: number
  // When the server received it, ISO 8601.
  receivedAt: string
  // The Date header as sent, ISO 8601, or null when missing or unreadable.
  date: string | null
  messageId: string | null
  subject: string
  from: MailAddress[]
  to: MailAddress[]
  // The plain text part, or text made from the HTML when there is none.
  text: string
  // The HTML part, or '' when there is none.
  html: string
  attachments: MailAttachment[]
  // Bytes on the server.
  size: number
  // True when the message was larger than MAIL_MAX_MESSAGE_BYTES and only its
  // start was read, or text or HTML was cut at MAIL_MAX_TEXT_CHARS.
  truncated: boolean
}

export type MailFetchResult = {
  mailbox: string
  uidValidity: number
  // Oldest first.
  messages: MailMessage[]
  // More messages match than limit returned.
  more: boolean
  // uidValidity differed from the one passed, so afterUid was ignored.
  reset: boolean
}

export type Mail = {
  fetch(options: MailFetchOptions): Promise<MailFetchResult>
}
