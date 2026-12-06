/**
 * Shared outbound send path: SMTP deliver, then ensure a Sent copy exists.
 * mail_send and mail_reply mode=send both call sendOutboundMail rather than SMTP alone.
 */

import { ensureSavedToSent, type MailSessionOptions } from "./imap";
import { smtpDeliver, type SmtpSessionOptions } from "./smtp";
import type { SendParams, SendResult } from "./types";

export type OutboundSendOptions = SmtpSessionOptions & {
	/**
	 * When false, skip the Sent-folder check/APPEND (SMTP-only unit tests).
	 * Default true — production always tries to save.
	 */
	saveToSent?: boolean;
	/** Override IMAP host/port/secure for Sent APPEND (defaults match iCloud). */
	imap?: Omit<MailSessionOptions, "credentials">;
};

/**
 * Confirm SMTP send, then APPEND to Sent if that Message-ID is absent.
 * Append failures never trigger a resend; unconfirmed SMTP never appends.
 */
export async function sendOutboundMail(
	options: OutboundSendOptions,
	params: SendParams,
): Promise<SendResult> {
	const delivered = await smtpDeliver(options, params);

	if (delivered.status === "unknown") {
		return {
			accepted: [],
			messageId: delivered.messageId,
			smtpStatus: "unknown",
			savedToSent: false,
			sentSaveReason: "smtp_unconfirmed",
		};
	}

	if (options.saveToSent === false) {
		return {
			accepted: delivered.accepted,
			messageId: delivered.messageId,
			smtpStatus: "accepted",
			savedToSent: false,
			sentSaveReason: "save_to_sent_disabled",
		};
	}

	const imapOptions: MailSessionOptions = {
		credentials: options.credentials,
		host: options.imap?.host,
		port: options.imap?.port,
		secure: options.imap?.secure,
		logger: options.imap?.logger,
	};

	const save = await ensureSavedToSent(imapOptions, {
		raw: delivered.raw,
		messageId: delivered.messageId,
	});

	return {
		accepted: delivered.accepted,
		messageId: delivered.messageId,
		smtpStatus: "accepted",
		savedToSent: save.savedToSent,
		sentFolder: save.sentFolder,
		sentSaveReason: save.sentSaveReason,
	};
}
