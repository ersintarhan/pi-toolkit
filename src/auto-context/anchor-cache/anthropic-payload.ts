/**
 * Anthropic Messages API payload introspection + cache_control patching.
 *
 * Payload shape (what pi-ai's anthropic provider builds, see
 * @earendil-works/pi-ai/dist/providers/anthropic.js):
 *
 *   {
 *     model: string,
 *     system?: Array<{ type: "text", text: string, cache_control?: {...} }>,
 *     tools?: Array<{ name, description, input_schema, cache_control?: {...} }>,
 *     messages: Array<{
 *       role: "user" | "assistant",
 *       content: string | Array<TextBlock | ToolUseBlock | ToolResultBlock | ImageBlock>
 *     }>,
 *     ...
 *   }
 *
 * Cache_control marker budget is 4 per request (Anthropic hard limit; 5+ → 400).
 * Lookback window is 20 blocks per breakpoint, counted across tools+system+messages.
 *
 * We treat the payload as a tagged union by structural duck-typing; we never
 * import @earendil-works/pi-ai types because that pulls in a hard peer dep
 * for an extension that should no-op on non-anthropic providers.
 */

export interface CacheControl {
	type: "ephemeral";
	ttl?: "5m" | "1h";
}

export interface AnthropicPayload {
	model?: string;
	system?: Array<{ type: string; text?: string; cache_control?: CacheControl }>;
	tools?: Array<{ name?: string; cache_control?: CacheControl }>;
	messages?: Array<{
		role: "user" | "assistant";
		content: string | Array<any>;
	}>;
}

/**
 * Defensive purge of any leftover `_anchorCacheOwner` fields that 0.2.0 may
 * have stamped onto blocks. Anthropic's API strictly rejects unknown fields
 * ("Extra inputs are not permitted"). Idempotent.
 *
 * 0.2.0 wrote the owner tag directly onto the block, which works locally but
 * Anthropic validates the payload server-side. 0.2.1 moved to a WeakMap, but
 * resumed sessions or replayed payloads may still carry the stale field.
 */
export function purgeLegacyOwnerFields(payload: AnthropicPayload): void {
	const strip = (b: any) => { if (b && typeof b === "object" && "_anchorCacheOwner" in b) delete b._anchorCacheOwner; };
	payload.system?.forEach(strip);
	payload.tools?.forEach(strip);
	payload.messages?.forEach(m => Array.isArray(m.content) && m.content.forEach(strip));
}

/**
 * Structural check: is this an Anthropic Messages API payload?
 *
 * We require `messages` array AND either `system` or `tools` to be present —
 * OpenAI's chat/completions payload also has `messages` but differs in the
 * `tools` shape (function wrapper) and lacks the top-level `system` field.
 */
export function isAnthropicPayload(payload: unknown): payload is AnthropicPayload {
	if (!payload || typeof payload !== "object") return false;
	const p = payload as any;
	if (!Array.isArray(p.messages)) return false;
	// system: array of {type:"text", text} — OpenAI uses a message with role="system" inside `messages`
	if (Array.isArray(p.system) && p.system.length > 0) {
		const first = p.system[0];
		if (first && typeof first === "object" && first.type === "text") return true;
	}
	// tools: Anthropic tools have `input_schema` at top level, OpenAI wraps in `function`
	if (Array.isArray(p.tools) && p.tools.length > 0) {
		const first = p.tools[0];
		if (first && typeof first === "object" && "input_schema" in first) return true;
	}
	return false;
}

/** Count blocks in `system` + `tools`; used for lookback-budget decisions. */
/** Return all cache_control markers in the payload, in render order (system → tools → messages). */
export interface MarkerRef {
	section: "system" | "tools" | "messages";
	/** Index within its containing array. For messages, this is the message index. */
	idx: number;
	/** For messages: index of the block inside content[] that carries the marker. */
	blockIdx?: number;
	control: CacheControl;
	/** Free-form tag we set when we own the marker so we can preserve it. */
	owner?: string;
}

/**
 * Ownership tracking lives in a WeakMap, NOT on the block itself.
 *
 * Anthropic's API strictly validates the payload schema and rejects any extra
 * field on tool_result / text / tool_use blocks (e.g. `_anchorCacheOwner: Extra
 * inputs are not permitted`). Tagging via WeakMap keeps the block shape pure
 * and is naturally scoped to the current request — the next call gets a fresh
 * payload from pi-ai so we never accumulate stale tags.
 */
const MARKER_OWNERS = new WeakMap<object, string>();

function getOwner(block: unknown): string | undefined {
	return typeof block === "object" && block !== null ? MARKER_OWNERS.get(block) : undefined;
}

function setOwner(block: unknown, owner: string): void {
	if (typeof block === "object" && block !== null) MARKER_OWNERS.set(block, owner);
}

function clearOwner(block: unknown): void {
	if (typeof block === "object" && block !== null) MARKER_OWNERS.delete(block);
}

export function listMarkers(payload: AnthropicPayload): MarkerRef[] {
	const out: MarkerRef[] = [];
	if (payload.system) {
		for (let i = 0; i < payload.system.length; i++) {
			const b = payload.system[i];
			if (b?.cache_control) out.push({ section: "system", idx: i, control: b.cache_control, owner: getOwner(b) });
		}
	}
	if (payload.tools) {
		for (let i = 0; i < payload.tools.length; i++) {
			const t = payload.tools[i];
			if (t?.cache_control) out.push({ section: "tools", idx: i, control: t.cache_control, owner: getOwner(t) });
		}
	}
	if (payload.messages) {
		for (let i = 0; i < payload.messages.length; i++) {
			const m = payload.messages[i];
			if (!Array.isArray(m.content)) continue;
			for (let j = 0; j < m.content.length; j++) {
				const block = m.content[j];
				if (block?.cache_control) out.push({ section: "messages", idx: i, blockIdx: j, control: block.cache_control, owner: getOwner(block) });
			}
		}
	}
	return out;
}

/**
 * Find the message + block within `payload.messages` that contains a tool_result
 * with the given tool_use_id. Returns null if not found.
 *
 * The Anthropic provider packs consecutive toolResult AgentMessages into a single
 * user message with content=[tool_result, tool_result, ...], so we must scan
 * each block, not just per-message.
 */
export function findToolResultBlock(
	payload: AnthropicPayload,
	toolUseId: string,
): { msgIdx: number; blockIdx: number } | null {
	if (!payload.messages) return null;
	for (let i = 0; i < payload.messages.length; i++) {
		const m = payload.messages[i];
		if (m.role !== "user" || !Array.isArray(m.content)) continue;
		for (let j = 0; j < m.content.length; j++) {
			const block = m.content[j];
			if (block?.type === "tool_result" && block?.tool_use_id === toolUseId) {
				return { msgIdx: i, blockIdx: j };
			}
		}
	}
	return null;
}

/** Apply cache_control to a specific block; tag with owner so listMarkers can identify it later. */
export function setMessageMarker(
	payload: AnthropicPayload,
	msgIdx: number,
	blockIdx: number,
	control: CacheControl,
	owner: string,
): void {
	const block = payload.messages?.[msgIdx]?.content;
	if (!Array.isArray(block)) return;
	const target = block[blockIdx];
	if (!target) return;
	target.cache_control = control;
	setOwner(target, owner);
}

export function dropMessageMarker(payload: AnthropicPayload, msgIdx: number, blockIdx: number): void {
	const block = payload.messages?.[msgIdx]?.content;
	if (!Array.isArray(block)) return;
	const target = block[blockIdx];
	if (!target) return;
	delete target.cache_control;
	clearOwner(target);
}

export function dropSystemMarker(payload: AnthropicPayload, idx: number): void {
	const b = payload.system?.[idx];
	if (!b) return;
	delete b.cache_control;
	clearOwner(b);
}

export function dropToolsMarker(payload: AnthropicPayload, idx: number): void {
	const t = payload.tools?.[idx];
	if (!t) return;
	delete t.cache_control;
	clearOwner(t);
}

type CacheMarkerBlock = { cache_control?: CacheControl; content?: unknown };

function forEachCacheMarker(payload: AnthropicPayload, visit: (block: CacheMarkerBlock) => void): void {
	const visitBlock = (block: unknown, nested: boolean): void => {
		if (!block || typeof block !== "object") return;
		const candidate = block as CacheMarkerBlock;
		if (candidate.cache_control && typeof candidate.cache_control === "object") visit(candidate);
		if (nested && Array.isArray(candidate.content)) {
			for (const child of candidate.content) visitBlock(child, true);
		}
	};
	for (const block of payload.system ?? []) visitBlock(block, false);
	for (const block of payload.tools ?? []) visitBlock(block, false);
	for (const message of payload.messages ?? []) {
		if (Array.isArray(message.content)) {
			for (const block of message.content) visitBlock(block, true);
		}
	}
}

/** Select the native payload TTL, with canonical and legacy env overrides. */
export function resolveAnchorCacheTTL(
	payload: AnthropicPayload,
	env: Record<string, string | undefined> = process.env,
): "5m" | "1h" | null {
	let markerCount = 0;
	let hasLongMarker = false;
	forEachCacheMarker(payload, (block) => {
		markerCount++;
		if (block.cache_control?.ttl === "1h") hasLongMarker = true;
	});
	if (markerCount === 0 || env.PI_CACHE_RETENTION === "none") return null;
	if (env.PI_CACHE_RETENTION === "long") return "1h";
	if (env.PI_CACHE_RETENTION === "short") return "5m";
	if (env.PI_ANCHOR_CACHE_TTL === "1h" || env.PI_ANCHOR_CACHE_TTL === "5m") return env.PI_ANCHOR_CACHE_TTL;
	return hasLongMarker ? "1h" : "5m";
}

export function normalizeCacheMarkerTTLs(payload: AnthropicPayload, ttl: "5m" | "1h"): void {
	forEachCacheMarker(payload, (block) => {
		block.cache_control!.ttl = ttl;
	});
}

/**
 * Clamp post-anchor rolling message markers to short (5m) TTL: they restart
 * every turn, so keeping them on 1h would pay the doubled write premium per
 * turn instead of once per anchor. Stable-prefix markers (system/tools) keep
 * the anchor TTL — they are rewritten rarely.
 */
export function clampPostAnchorMarkerTTLs(payload: AnthropicPayload, anchorMsgIdx: number): void {
	// pi-ai reuses ONE cache_control object across tools/system/message markers
	// (anthropic-messages.js assigns the same `cacheControl` reference). Mutating
	// it in place would flip system/tools TTLs to 5m too, leaving a 1h anchor
	// marker after a 5m block — Anthropic hard-rejects that ordering. Replace
	// with a fresh object so only the rolling message marker changes.
	if (!payload.messages) return;
	for (let i = anchorMsgIdx + 1; i < payload.messages.length; i++) {
		const m = payload.messages[i];
		if (!Array.isArray(m.content)) continue;
		for (const block of m.content) {
			const cc = block?.cache_control;
			if (cc && cc.ttl !== "5m") block.cache_control = { ...cc, ttl: "5m" };
		}
	}
}

/**
 * Keep a breakpoint on the anchor before the last one. A new anchor clears the
 * results between the two, so the last entry that still matches was written at
 * the previous anchor, usually more than 20 blocks behind the new one. Without
 * a breakpoint there the lookback misses it and the whole prefix is rewritten.
 */
export function keepPreviousAnchor(
	payload: AnthropicPayload,
	toolUseId: string,
	control: CacheControl,
	max = 4,
): void {
	const loc = findToolResultBlock(payload, toolUseId);
	if (!loc) return;
	setMessageMarker(payload, loc.msgIdx, loc.blockIdx, control, "previous_anchor");
	// Tools come before the system prompt, so its breakpoint covers them too.
	if (!payload.tools || countMarkersRaw(payload) <= max || !payload.system?.some((b) => b.cache_control)) return;
	payload.tools.forEach((_, i) => dropToolsMarker(payload, i));
}

/** Count markers only in Anthropic-supported cache breakpoint locations. */
export function countMarkersRaw(payload: AnthropicPayload): number {
	let count = 0;
	forEachCacheMarker(payload, () => count++);
	return count;
}

/**
 * Enforce the 4-marker hard limit using all structurally valid marker locations.
 *
 * Phase 1 (preferred): use listMarkers + structured eviction tiers:
 *   1. redundant system markers before the last system marker, NOT owned by us
 *   2. message-level markers NOT owned by us (rolling foreign markers)
 *   3. tools markers NOT owned by us
 *   4. remaining system markers NOT owned by us
 *   Our own markers (last_anchor) are protected.
 *
 * Phase 2 (fallback): if the structural count is still > max after Phase 1,
 * a nested content marker is not represented by listMarkers(). Delete the
 * first non-owned marker from structurally valid content locations, scanning
 * sections in order: messages → tools → system (matches Anthropic processing
 * order, so we drop the latest/rolling markers first while preserving the
 * cacheable static prefix).
 *
 * Returns the number of markers dropped.
 */
export function enforceMarkerLimit(payload: AnthropicPayload, max = 4): number {
	let dropped = 0;

	// Phase 1: structured eviction
	let markers = listMarkers(payload);
	while (markers.length > max) {
		const candidate = pickEvictionTarget(markers);
		if (!candidate) break;
		switch (candidate.section) {
			case "messages": dropMessageMarker(payload, candidate.idx, candidate.blockIdx!); break;
			case "tools":    dropToolsMarker(payload, candidate.idx); break;
			case "system":   dropSystemMarker(payload, candidate.idx); break;
		}
		dropped++;
		markers = listMarkers(payload);
	}

	// Phase 2 handles valid nested content markers that listMarkers omits.
	while (countMarkersRaw(payload) > max) {
		const removed = bruteForceDropForeignMarker(payload);
		if (!removed) break; // only our own markers remain, can't drop more without losing anchor cache
		dropped++;
	}

	return dropped;
}

/**
 * Walk the payload and delete the first cache_control marker we find that is
 * not owned by us. Sections scanned in Anthropic processing order so we drop
 * later (rolling) markers before earlier (stable prefix) markers when foreign:
 * messages → tools → system. Returns true if a marker was dropped.
 */
function bruteForceDropForeignMarker(payload: AnthropicPayload): boolean {
	const tryDrop = (containerArrays: any[][]): boolean => {
		for (const arr of containerArrays) {
			for (const block of arr) {
				if (!block || typeof block !== "object") continue;
				if (block.cache_control && getOwner(block) === undefined) {
					delete block.cache_control;
					return true;
				}
				// Recurse into known content arrays (message.content, tool_result.content)
				if (Array.isArray(block.content) && tryDrop([block.content])) return true;
			}
		}
		return false;
	};

	// messages first (newest → oldest), then tools, then system
	if (payload.messages) {
		for (let i = payload.messages.length - 1; i >= 0; i--) {
			const m = payload.messages[i];
			if (Array.isArray(m.content) && tryDrop([m.content])) return true;
		}
	}
	if (payload.tools && tryDrop([payload.tools])) return true;
	if (payload.system && tryDrop([payload.system])) return true;

	return false;
}



function pickEvictionTarget(markers: MarkerRef[]): MarkerRef | null {
	// Native OAuth marks identity and prompt separately; keep the rolling tail over the redundant identity breakpoint.
	const systemMarkers = markers.filter(m => m.section === "system");
	const redundantSystem = systemMarkers.slice(0, -1).find(m => !m.owner);
	if (redundantSystem) return redundantSystem;

	// Foreign message markers, oldest first
	const foreignMessages = markers.filter(m => m.section === "messages" && !m.owner);
	if (foreignMessages.length > 0) return foreignMessages[0];
	// tier 2: foreign tools markers
	const foreignTools = markers.filter(m => m.section === "tools" && !m.owner);
	if (foreignTools.length > 0) return foreignTools[0];
	// tier 3: foreign system markers
	const foreignSystem = markers.filter(m => m.section === "system" && !m.owner);
	if (foreignSystem.length > 0) return foreignSystem[0];
	return null;
}
