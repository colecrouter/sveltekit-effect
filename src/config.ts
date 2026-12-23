/** Bridge raw environment strings without replacing Kit 3's typed configuration. */
import { ConfigProvider, Layer, Redacted } from "effect";

/**
 * Read raw environment strings immediately, omitting undefined entries.
 * Use {@link configLayer} when private values become available only at startup.
 */
export function configProvider(read: () => Record<string, string | undefined>) {
	return ConfigProvider.fromEnv({
		env: Object.fromEntries(
			Object.entries(read()).filter((entry): entry is [string, string] => entry[1] !== undefined),
		),
	});
}

/**
 * Defer reading raw environment strings until Layer acquisition.
 * Retaining this Layer fixes its values for the lifetime of the runtime.
 */
export function configLayer(read: () => Record<string, string | undefined>) {
	return Layer.suspend(() => ConfigProvider.layer(configProvider(read)));
}

/** Preserve optionality and preexisting Redacted values while wrapping defined inputs. */
export type PrivateEnvironment<T extends Record<string, unknown>> = {
	readonly [K in keyof T]: T[K] extends infer V
		? V extends undefined
			? undefined
			: V extends Redacted.Redacted<unknown>
				? V
				: Redacted.Redacted<V>
		: never;
};

/**
 * Read a private environment snapshot and redact each defined value.
 * Parsed Kit values keep their original types. Existing redactions pass through
 * unchanged. Call only from server code and keep secrets out of page data.
 */
export function privateEnv<T extends Record<string, unknown>>(
	read: () => T,
): PrivateEnvironment<T> {
	// Read at consumption, not module import: dynamic private variables can be
	// initialized by the adapter later. Keep absence distinct from a wrapped value.
	const entries = Object.entries(read()).map(([key, value]) => [
		key,
		value === undefined || Redacted.isRedacted(value) ? value : Redacted.make(value),
	]);
	// The mapping preserves the supplied env object's string keys and optionality;
	// TypeScript cannot infer that relationship through Object.fromEntries.
	return Object.fromEntries(entries) as PrivateEnvironment<T>;
}
