/** Optional adapter-node shutdown registration; production Workers need no Node host. */
import process from "node:process";

/**
 * Dispose a server runtime when adapter-node emits `sveltekit:shutdown`.
 * Register once per application generation.
 * @returns A function that removes the listener without disposing the runtime.
 */
export function registerNodeLifecycle(owner: { dispose(): Promise<void> }): () => void {
	const shutdown = () => owner.dispose();
	process.on("sveltekit:shutdown", shutdown);
	return () => process.off("sveltekit:shutdown", shutdown);
}
