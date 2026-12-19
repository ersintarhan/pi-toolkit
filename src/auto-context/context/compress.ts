import { compact, estimateTokens, type ExtensionAPI, type ExtensionContext, type SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { isAnchorEntry } from "./anchors.js";

type Preparation = SessionBeforeCompactEvent["preparation"];

/** Context fill (percent of window) that triggers anchor compaction. */
export const COMPACT_PERCENT = 70;
/** Skip the anchor cut when the kept tail alone would exceed this share of the window. */
const MAX_KEPT_SHARE = 0.45;
/**
 * pi's compact() sets no output limit and its update prompt keeps every past item, so
 * summaries grow with each compaction (seen: 270K chars). A prompt cap is the only lever.
 */
export const SUMMARY_CAP_INSTRUCTIONS =
	"Keep the whole summary under about 6,000 words. Rewrite it, do not append: list only outcomes the next steps still depend on, as short bullets; drop finished work that no longer matters, superseded decisions and resolved issues. Keep exact file paths, commands, error messages and open decisions.";

/** User /compact instructions first, then the size cap. */
export const withSummaryCap = (custom?: string) => (custom ? `${custom}\n\n${SUMMARY_CAP_INSTRUCTIONS}` : SUMMARY_CAP_INSTRUCTIONS);

export interface AnchorCut {
	firstKeptEntryId: string;
	messagesToSummarize: any[];
}

/**
 * Cut at the second-to-last anchor: everything before its toolCall entry is summarized,
 * the last two anchor segments stay raw. Undefined when there are <2 anchors, nothing
 * new to summarize, or the kept tail is too large to bring the context down.
 */
export function planAnchorCut(projection: { entries: any[] }, branch: any[], contextWindow: number): AnchorCut | undefined {
	const anchors = branch.filter(isAnchorEntry);
	if (anchors.length < 2) return undefined;
	// The anchor toolResult's parent is the assistant message holding the toolCall: a valid cut point.
	const cutId = anchors.at(-2).parentId;
	const entries = projection.entries;
	const cutIdx = entries.findIndex((e) => e.sourceEntry.id === cutId && e.messages.some((m: any) => m.role === "assistant"));
	// Same boundary rule as pi's prepareCompaction: the newest compaction is projected first.
	const start = entries.findIndex((e) => e.sourceEntry.type === "compaction" && e.messages.length > 0) + 1;
	if (cutIdx <= start) return undefined;

	const kept = entries.slice(cutIdx).flatMap((e) => e.messages).reduce((n, m) => n + estimateTokens(m), 0);
	if (contextWindow > 0 && kept > contextWindow * MAX_KEPT_SHARE) return undefined;

	const messagesToSummarize = entries
		.slice(start, cutIdx)
		.flatMap((e) => (e.sourceEntry.type === "compaction" ? [] : e.messages.filter((m: any) => m.role !== "system")));
	if (messagesToSummarize.length === 0) return undefined;
	return { firstKeptEntryId: cutId, messagesToSummarize };
}

export function applyCut(prep: Preparation, cut: AnchorCut): Preparation {
	// shortcut: prep.fileOps comes from pi's own (later) cut, so file lists may name files the kept tail touched; harmless superset.
	return { ...prep, firstKeptEntryId: cut.firstKeptEntryId, messagesToSummarize: cut.messagesToSummarize, turnPrefixMessages: [], isSplitTurn: false };
}

/** Splits on the first "/": model ids may contain slashes themselves. */
export function parseModelRef(ref: string | undefined): [string, string] | undefined {
	const i = ref?.indexOf("/") ?? -1;
	if (!ref || i <= 0 || i === ref.length - 1) return undefined;
	return [ref.slice(0, i), ref.slice(i + 1)];
}

/** Summary models in order: PI_TOOLKIT_DIGEST_MODEL ("provider/model"), then the session model. */
function summaryModels(ctx: ExtensionContext, warn: (m: string) => void) {
	const raw = process.env.PI_TOOLKIT_DIGEST_MODEL;
	const ref = parseModelRef(raw);
	const digest = ref && ctx.modelRegistry.find(...ref);
	if (raw && !digest) warn(`PI_TOOLKIT_DIGEST_MODEL=${raw} not found, using session model`);
	return [digest, ctx.model].filter((m, i, all): m is NonNullable<typeof m> => !!m && all.indexOf(m) === i);
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function registerAnchorCompaction(pi: ExtensionAPI, deps: { compact: typeof compact } = { compact }): void {
	pi.on("session_before_compact", async (event, ctx) => {
		const warn = (m: string) => ctx.hasUI && ctx.ui.notify(`anchor-compact: ${m}`, "warning");
		const cut = planAnchorCut(ctx.sessionManager.buildSessionProjection(), event.branchEntries, ctx.model?.contextWindow ?? 0);
		// No early return without a cut: native-cut compactions still need the summary cap.
		const preparation = cut ? applyCut(event.preparation, cut) : event.preparation;

		// Digest model first; on failure (e.g. its window is smaller than the history) retry with the session model, same cut.
		for (const model of summaryModels(ctx, warn)) {
			const name = `${model.provider}/${model.id}`;
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
			if (!auth.ok) {
				warn(`${name}: ${auth.error}`);
				continue;
			}
			const headers = auth.headers
				? Object.fromEntries(Object.entries(auth.headers).filter((h): h is [string, string] => h[1] !== null))
				: undefined;
			try {
				const result = await deps.compact(
					preparation,
					auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model,
					auth.apiKey,
					headers,
					withSummaryCap(event.customInstructions),
					event.signal,
					undefined,
					undefined,
					auth.env,
				);
				return { compaction: result };
			} catch (e) {
				if (event.signal.aborted) return;
				warn(`${name} summary failed (${errMsg(e)})`);
			}
		}
		// Every model failed: pi runs its native compaction.
	});

	let compacting = false;
	let nudged = false;
	pi.on("session_compact", () => {
		nudged = false;
	});
	pi.on("agent_settled", (_event, ctx) => {
		if (compacting || !ctx.isIdle() || ctx.hasPendingMessages()) return;
		const percent = ctx.getContextUsage()?.percent;
		if (percent == null || percent < COMPACT_PERCENT) {
			nudged = false;
			return;
		}
		const cut = planAnchorCut(ctx.sessionManager.buildSessionProjection(), ctx.sessionManager.getBranch(), ctx.model?.contextWindow ?? 0);
		if (!cut) {
			if (nudged) return;
			nudged = true;
			pi.sendMessage(
				{
					customType: "anchor-compact-nudge",
					content: `[context ${Math.round(percent)}%] Not enough anchors to compress older history. At the next task boundary call context(action="anchor") so everything before the second-to-last anchor can be summarized.`,
					display: true,
				},
				{ deliverAs: "nextTurn" },
			);
			return;
		}
		// shortcut: a failing compaction is retried on every settle; add a cooldown if that gets noisy.
		compacting = true;
		ctx.compact({
			onComplete: () => {
				compacting = false;
			},
			onError: (e) => {
				compacting = false;
				if (ctx.hasUI) ctx.ui.notify(`anchor-compact failed: ${e.message}`, "warning");
			},
		});
	});
}
