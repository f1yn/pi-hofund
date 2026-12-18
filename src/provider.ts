/**
 * Bifrost model provider.
 *
 * The factory only wires things up: it registers the `bifrost` provider from
 * the rich catalog, exposes a wrapped API that applies per-upstream overrides,
 * and owns the refresh lifecycle. All network work happens in `refreshModels`
 * (TTL-checked, coalesced) and session-start syncs — never in the request path.
 */
import {
	type Api,
	type ApiKeyCredential,
	type AssistantMessageEventStream,
	type Model,
	type Provider,
	type ProviderStreams,
	type RefreshModelsContext,
	type SimpleStreamOptions,
	type StreamOptions,
	createProvider,
	openAICompletionsApi,
} from "@earendil-works/pi-ai/compat";
import { type BifrostProviderModel, fetchCatalog } from "./catalog.ts";
import { BIFROST_PROVIDER_ID } from "./models.ts";
import {
	type DiscoveryNotifier,
	type HofundConfig,
	type ReadyHofundConfig,
	bifrostHeaders,
	normalizeBifrostUrl,
	writeStoredCredential,
} from "./config.ts";
import {
	type UpstreamOverride,
	createUpstreamDispatch,
	wrapIncomingStream,
	wrapUpstreamFetch,
} from "./providers/registry.ts";

export type { DiscoveryNotifier } from "./config.ts";

// Placeholder key so Pi never injects a foreign Authorization header.
const PLACEHOLDER_API_KEY = "pi-hofund-keyless";

type BifrostRuntimeModel = Model<"openai-completions">;

// The normalized request context the API streams receive (Pi's TranscriptContext).
type StreamContext = Parameters<ProviderStreams["stream"]>[1];

function nonEmpty(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isBifrostRuntimeModel(model: unknown): model is BifrostRuntimeModel {
	const candidate = model as { provider?: string; api?: string } | undefined;
	return candidate?.provider === "bifrost" && candidate.api === "openai-completions";
}

// Attach the provider/api/baseUrl fields Pi's runtime models require.
function runtimeModels(
	models: readonly BifrostProviderModel[],
	baseUrl: string,
): BifrostRuntimeModel[] {
	return models.map((model) => ({
		...model,
		provider: "bifrost",
		api: "openai-completions",
		baseUrl,
	}));
}

// Effective config for a credential. A credential that carries its own URL (from
// `/login`) owns its config; otherwise the ambient config is used.
function credentialConfig(
	credential: ApiKeyCredential | undefined,
	ambient: HofundConfig,
): ReadyHofundConfig | undefined {
	const credentialUrl = nonEmpty(credential?.env?.BIFROST_URL);
	const credentialVirtualKey = nonEmpty(credential?.env?.BIFROST_VIRTUAL_KEY);
	const url = credentialUrl ? normalizeBifrostUrl(credentialUrl) : ambient.url;
	const virtualKey = credentialVirtualKey ?? ambient.virtualKey;
	if (!url || !virtualKey) return undefined;
	return { ...ambient, url, virtualKey };
}

// Wrap the openai-completions API so overrides see outgoing/incoming traffic.
function wrapApi(
	base: ProviderStreams,
	dispatch: ReturnType<typeof createUpstreamDispatch>,
): ProviderStreams {
	function withFetch<T extends StreamOptions>(
		options: T | undefined,
		model: Model<"openai-completions">,
	): T {
		return {
			...options,
			fetch: wrapUpstreamFetch(options?.fetch, dispatch, model, options?.sessionId),
		} as T;
	}

	function stream(
		model: Model<Api>,
		context: StreamContext,
		options?: StreamOptions,
	): AssistantMessageEventStream {
		const typed = model as Model<"openai-completions">;
		return wrapIncomingStream(
			base.stream(model, context, withFetch(options, typed)),
			dispatch,
			typed,
			options?.sessionId,
		);
	}

	function streamSimple(
		model: Model<Api>,
		context: StreamContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream {
		const typed = model as Model<"openai-completions">;
		return wrapIncomingStream(
			base.streamSimple(model, context, withFetch(options, typed)),
			dispatch,
			typed,
			options?.sessionId,
		);
	}

	return { ...base, stream, streamSimple };
}

/** Options for {@link createBifrostProvider}. */
export interface CreateBifrostProviderOptions {
	/** Where discovery notices go; see {@link DiscoveryNotifier}. */
	notify?: DiscoveryNotifier;
	/** Custom fetch implementation for catalog discovery. */
	fetch?: typeof fetch;
	/** Per-upstream override hooks; see `src/providers/`. */
	overrides?: ReadonlyMap<string, UpstreamOverride>;
	/** Agent directory holding `auth.json`; defaults to Pi's agent directory. */
	credentialDir?: string;
}

/**
 * Create the native `bifrost` provider, including its `/login` flow.
 *
 * @param config - Resolved configuration supplying the base URL.
 * @param options - Optional overrides, custom fetch, and notice sink.
 * @returns The provider plus its TTL-checked `refreshModels` lifecycle.
 */
export function createBifrostProvider(
	config: HofundConfig,
	options: CreateBifrostProviderOptions = {},
): Provider<"openai-completions"> & {
	refreshModels(context: RefreshModelsContext): Promise<void>;
} {
	// createProvider captures this array by reference, so updates splice in place.
	const catalog: BifrostRuntimeModel[] = [];
	function replaceCatalog(models: readonly BifrostRuntimeModel[]): void {
		catalog.splice(0, catalog.length, ...models);
	}

	const dispatch = createUpstreamDispatch(options.overrides ?? new Map(), options.notify);
	const api = wrapApi(openAICompletionsApi(), dispatch);

	let lastFetchAt: number | undefined;
	let inFlight: { promise: Promise<void>; signal: AbortSignal } | undefined;

	async function refreshModels(context: RefreshModelsContext): Promise<void> {
		// 1. Offline-safe restore of the persisted catalog first.
		const storedModels = context.stored?.models;
		if (storedModels?.length) {
			const restored = storedModels.filter(isBifrostRuntimeModel);
			if (restored.length > 0) {
				const published = await context.publish({ update: () => replaceCatalog(restored) });
				if (!published) return;
			}
		}
		if (!context.allowNetwork || context.signal.aborted) return;

		// 2. Respect the freshness TTL unless a forced refresh is requested.
		if (
			!context.force &&
			lastFetchAt !== undefined &&
			Date.now() - lastFetchAt < config.modelTtlMs
		) {
			return;
		}
		// 3. Coalesce concurrent refreshes only while the active request has not been
		// superseded/aborted by a newer host refresh generation.
		if (inFlight && !inFlight.signal.aborted) return inFlight.promise;

		const currentSignal = context.signal;
		const promise = (async function fetchAndPublish(): Promise<void> {
			try {
				const credential = context.credential?.type === "api_key" ? context.credential : undefined;
				const effective = credentialConfig(credential, config);
				if (!effective) throw new Error("no Bifrost credential resolved");
				const discovered = runtimeModels(
					await fetchCatalog(effective, { fetch: options.fetch, signal: context.signal }),
					effective.url,
				);
				await context.publish({
					persist: { models: discovered, checkedAt: Date.now() },
					update: () => replaceCatalog(discovered),
				});
				lastFetchAt = Date.now();
			} catch (error) {
				// Retain the previous catalog on failure; a later refresh retries.
				if (!currentSignal.aborted) {
					options.notify?.(`Bifrost catalog refresh failed: ${message(error)}`, "warning");
				}
			} finally {
				if (inFlight?.signal === currentSignal) inFlight = undefined;
			}
		})();

		inFlight = { promise, signal: currentSignal };
		await promise;
	}

	const base = createProvider({
		id: BIFROST_PROVIDER_ID,
		name: "Bifrost AI Gateway",
		baseUrl: config.url,
		api,
		models: catalog,
		auth: {
			apiKey: {
				name: "Bifrost connection",
				async login(interaction) {
					interaction.notify({
						type: "info",
						message: "Configure the Bifrost gateway. The virtual key is required.",
					});
					const url = normalizeBifrostUrl(
						await interaction.prompt({
							type: "text",
							message: "Bifrost URL (required)",
							placeholder: config.url,
						}),
					);
					const virtualKey = nonEmpty(
						await interaction.prompt({ type: "secret", message: "Virtual key (required)" }),
					);
					if (!virtualKey) throw new Error("pi-hofund: a virtual key is required");
					const credential: ApiKeyCredential = {
						type: "api_key",
						key: PLACEHOLDER_API_KEY,
						env: { BIFROST_URL: url, BIFROST_VIRTUAL_KEY: virtualKey },
					};
					// Make the stored shape authoritative. Pi's generic api-key path writes
					// `{ type, key }` with no `env`, which carries no virtual key and would
					// leave this extension unconfigured after the next restart.
					try {
						await writeStoredCredential(credential, { dir: options.credentialDir });
					} catch (error) {
						interaction.notify({
							type: "info",
							message: `pi-hofund could not write auth.json: ${message(error)}`,
						});
					}
					// Force the next refreshModels call to fetch from the new credential.
					lastFetchAt = undefined;
					return credential;
				},
				async resolve({ credential }) {
					const effective = credentialConfig(credential, config);
					if (!effective) return undefined;
					return {
						auth: {
							apiKey: effective.apiKey ?? PLACEHOLDER_API_KEY,
							baseUrl: effective.url,
							headers: bifrostHeaders(effective),
						},
						env: { BIFROST_URL: effective.url, BIFROST_VIRTUAL_KEY: effective.virtualKey },
						source: credential ? "stored Bifrost connection" : "settings/env",
					};
				},
			},
		},
	});

	return {
		...base,
		getModels: function () {
			return [...catalog];
		},
		getAllModels: function () {
			return [...catalog];
		},
		refreshModels,
	};
}
