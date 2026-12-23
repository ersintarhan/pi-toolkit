import { isAnchorToolResult } from "./anchors.js";

/** Old intercom messages longer than this keep only their head and tail. */
const INTERCOM_LIMIT = 900;
const INTERCOM_HEAD = 600;
const INTERCOM_TAIL = 200;

/** Shorter results stay whole: cutting them saves next to nothing and hides confirmations. */
const RESULT_LIMIT = 200;
const RESULT_HEAD = 20;

/**
 * The note has to say in plain words that the model did read this. Shown only a
 * cut marker, models took their own past results for unseen, distrusted correct
 * anchors and read everything again.
 */
function clearResultText(text: string): string {
	if (text.length <= RESULT_LIMIT) return text;
	return `${text.slice(0, RESULT_HEAD)}… [You already read this in full. The rest was cleared after you saved an anchor.]`;
}

function trimIntercomText(text: string): string {
	if (text.length <= INTERCOM_LIMIT) return text;
	const dropped = text.length - INTERCOM_HEAD - INTERCOM_TAIL;
	return `${text.slice(0, INTERCOM_HEAD)}…[✂ ${dropped} chars trimmed from history]\n${text.slice(-INTERCOM_TAIL)}`;
}

/**
 * Thin out everything before the last anchor, in place.
 *
 * Only entries ahead of the anchor are touched, so the live tool-use loop and
 * the reasoning attached to it are never disturbed. Returns true when anything
 * changed.
 *
 * Three kinds of residue, handled differently:
 *
 * - **Tool results** are truncated to a stub that says the model read them. Short
 *   ones stay.
 * - **Assistant thinking** is dropped whole. It is the noisiest thing left in
 *   the window: high volume, in the model's own voice, and full of the dead ends
 *   it already abandoned. Anthropic only requires a thinking block on the
 *   *final* assistant message, ahead of the lastmost tool_use/tool_result pair;
 *   earlier ones are recommended, not required. Removal is the only safe edit —
 *   the signature authenticates the block, so a rewritten one is rejected while
 *   an absent one is fine.
 * - **Intercom messages** keep their head (sender, reply instructions, start of
 *   the request) and tail.
 *
 * Tool-call arguments are left whole on purpose: they are the model's own calls,
 * and models shown shortened ones copied the marker into new files.
 */
export function thinBeforeLastAnchor(messages: any[]): boolean {
	if (!messages || messages.length === 0) return false;

	let lastAnchorIdx = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (isAnchorToolResult(messages[i])) {
			lastAnchorIdx = i;
			break;
		}
	}
	if (lastAnchorIdx <= 0) return false;

	// Results of the anchor's own batch arrived after the model wrote the summary,
	// so it has not read them yet.
	let batchStart = lastAnchorIdx;
	while (batchStart > 0 && messages[batchStart - 1]?.role === "toolResult") batchStart--;

	let modified = false;
	for (let i = 0; i < lastAnchorIdx; i++) {
		const m = messages[i];
		if (m?.role === "toolResult" && !isAnchorToolResult(m)) {
			if (i >= batchStart) continue;
			if (typeof m.content === "string") {
				const next = clearResultText(m.content);
				if (next !== m.content) {
					m.content = next;
					modified = true;
				}
			} else if (Array.isArray(m.content)) {
				for (const part of m.content) {
					if (part?.type !== "text" || typeof part.text !== "string") continue;
					const next = clearResultText(part.text);
					if (next !== part.text) {
						part.text = next;
						modified = true;
					}
				}
			}
		} else if (m?.role === "assistant" && Array.isArray(m.content)) {
			const kept = m.content.filter((part: any) => part?.type !== "thinking");
			// Never empty a message: a content-less assistant turn is invalid.
			if (kept.length !== m.content.length && kept.length > 0) {
				m.content = kept;
				modified = true;
			}
		} else if (m?.role === "custom" && m.customType === "intercom_message") {
			if (typeof m.content === "string") {
				const next = trimIntercomText(m.content);
				if (next !== m.content) {
					m.content = next;
					modified = true;
				}
			} else if (Array.isArray(m.content)) {
				for (const part of m.content) {
					if (part?.type !== "text" || typeof part.text !== "string") continue;
					const next = trimIntercomText(part.text);
					if (next !== part.text) {
						part.text = next;
						modified = true;
					}
				}
			}
		}
	}
	return modified;
}
