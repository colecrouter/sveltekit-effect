/** The part of Vite's hot module API needed for development cleanup. */
export interface HotLifecycle {
	/** Register cleanup for the current module generation. */
	dispose(callback: () => void | Promise<void>): void;
}

/**
 * Release the runtime when Vite replaces its owning module.
 * Pass `import.meta.hot` from the module that creates the runtime.
 * An undefined hot API is safe in production and registers no callback.
 */
export function registerDevelopmentLifecycle(
	hot: HotLifecycle | undefined,
	owner: { dispose(): Promise<void> },
): void {
	hot?.dispose(() => owner.dispose());
}
