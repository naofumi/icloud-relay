/**
 * Shared outbound send path: SMTP deliver, then ensure a Sent copy exists.
 * mail_send and mail_reply mode=send both call sendOutboundMail rather than SMTP alone.
 */

import { ensureSavedToSent, findSentByMessageId, type MailSessionOptions } from "./imap";
import { tryClaimSendConfirm } from "./send-claim";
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

function imapSessionOptions(options: OutboundSendOptions): MailSessionOptions {
	return {
		credentials: options.credentials,
		host: options.imap?.host,
		port: options.imap?.port,
		secure: options.imap?.secure,
		logger: options.imap?.logger,
	};
}

/**
 * Confirm SMTP send, then APPEND to Sent if that Message-ID is absent.
 * When params.messageId is set (confirm path):
 * 1. Refuse if that id is already in Sent (cross-process / restart guard).
 * 2. Atomically claim the Message-ID in-process before SMTP (closes concurrent
 *    double-confirm races; claim stays consumed on unknown SMTP — never auto-retry).
 * Append failures never trigger a resend; unconfirmed SMTP never appends.
 */
export async function sendOutboundMail(
	options: OutboundSendOptions,
	params: SendParams,
): Promise<SendResult> {
	const checkSent = options.saveToSent !== false && Boolean(params.messageId);

	if (checkSent && params.messageId) {
		const prior = await findSentByMessageId(imapSessionOptions(options), params.messageId);
		if (prior.found) {
			throw new Error(
				"already sent: this confirm token's Message-ID is already in Sent. " +
					"Do not retry; the mail was delivered.",
			);
		}
	}

	// Confirm path only (deterministic Message-ID from sendToken nonce).
	if (params.messageId) {
		if (!tryClaimSendConfirm(params.messageId)) {
			throw new Error(
				"send token already used: this confirm token was already claimed for an SMTP attempt. " +
					"Do not retry; the prior attempt may have delivered the mail (including with an unknown SMTP outcome).",
			);
		}
	}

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

	const save = await ensureSavedToSent(imapSessionOptions(options), {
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
