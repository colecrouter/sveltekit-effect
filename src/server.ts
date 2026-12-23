/** Effect execution with explicit provision and SvelteKit-owned request lifetimes. */

import type { RequestEvent } from "@sveltejs/kit";
import { Context, Effect, Layer, ManagedRuntime } from "effect";
import { getRequestEvent } from "$app/server";
import { withSvelteKitTracing } from "./otel.js";
import { traceHandler } from "./handler.js";

/**
 * The part of a Kit event needed to find a request and its tracing parent.
 * Derived remote events must share the original request's `locals` object.
 */
export type ExecutionEvent = Pick<RequestEvent, "locals"> & Partial<Pick<RequestEvent, "tracing">>;

/** Raised when an event has no active request, has been aborted, or its runtime is closing. */
export class BoundaryClosed extends Error {
	constructor() {
		super("The Effect execution boundary is closed");
		this.name = "BoundaryClosed";
	}
}

/**
 * The callable API returned by {@link createIntegration}. For strict handling
 * of expected failures use {@link RequestExecutor}.
 */
export interface EffectRunner<Services = never> {
	<A, E>(program: Effect.Effect<A, E, Services>): Promise<A>;
	/** Bind before awaiting when ambient request context is unavailable. */
	for(event: ExecutionEvent): EffectRunner<Services>;
	/** Derive a runner with additional services while preserving resource ownership. */
	withDefaults<R, E>(layer: Layer.Layer<R, E, never>): EffectRunner<Services | R>;
	/** Capture the request at callback entry and preserve the callback arguments. */
	handler<Args extends ReadonlyArray<unknown>, A, E>(
		callback: (...args: Args) => Effect.Effect<A, E, Services>,
	): (...args: Args) => Promise<A>;
}

/** Application hooks shared by all executors created from one runtime. */
export interface IntegrationOptions {
	/**
	 * Wrap each supplied program before scheduling it, for example to attach log annotations.
	 * Capture ambient values here. An Effect may execute later or be repeated by the wrapper.
	 */
	readonly decorate?: <A, E, R>(program: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

type ExecutionBoundary = {
	readonly controller: AbortController;
	readonly pending: Set<Promise<void>>;
	readonly completion: Promise<void>;
	close(): void;
};

/**
 * Create the original callable runner. Typed failures can reject its Promise.
 * For new code, use {@link RequestRuntime.make} to require explicit handling
 * of expected failures and support generator callbacks.
 */
export function createIntegration(options: IntegrationOptions = {}) {
	// Derived remote events share locals, whereas event object identity changes.
	const boundaries = new WeakMap<object, ExecutionBoundary>();
	const active = new Set<ExecutionBoundary>();
	const memoMap = Layer.makeMemoMapUnsafe();
	const retained = new Set<{ dispose(): Promise<void> }>();
	let closing = false;
	let disposal: Promise<void> | undefined;

	const requireBoundary = (event: ExecutionEvent) => {
		const boundary = boundaries.get(event.locals);
		if (closing || !boundary || boundary.controller.signal.aborted) throw new BoundaryClosed();
		return boundary;
	};

	const makeRunner = <Services>(
		defaults: Layer.Layer<Services, unknown, never>,
		bound?: {
			readonly boundary: ExecutionBoundary;
			readonly event: ExecutionEvent;
		},
	): EffectRunner<Services> => {
		const run = <A, E>(program: Effect.Effect<A, E, Services>): Promise<A> => {
			// Capture ambient SvelteKit and tracing context before Effect schedules work.
			const event = bound?.event ?? getRequestEvent();
			const boundary = bound?.boundary ?? requireBoundary(event);
			if (closing || boundary.controller.signal.aborted)
				return Promise.reject(new BoundaryClosed());
			const supplied = withSvelteKitTracing(Effect.provide(program, defaults), event);
			const decorated = options.decorate ? options.decorate(supplied) : supplied;
			const promise = Effect.runPromise(decorated, {
				signal: boundary.controller.signal,
			});
			// Observe rejection immediately while returning the original Promise to callers.
			const completion = promise.then(
				() => undefined,
				() => undefined,
			);
			boundary.pending.add(completion);
			void completion.then(() => boundary.pending.delete(completion));
			return promise;
		};
		return Object.assign(run, {
			for: (event: ExecutionEvent) =>
				makeRunner(defaults, { boundary: requireBoundary(event), event }),
			withDefaults: <R, E>(layer: Layer.Layer<R, E, never>) =>
				makeRunner(Layer.merge(defaults, layer), bound),
			handler:
				<Args extends ReadonlyArray<unknown>, A, E>(
					callback: (...args: Args) => Effect.Effect<A, E, Services>,
				) =>
				(...args: Args) => {
					const event = bound?.event ?? getRequestEvent();
					const runner = makeRunner(defaults, bound ?? { boundary: requireBoundary(event), event });
					return runner(callback(...args));
				},
		});
	};

	const effect = makeRunner(Layer.empty);

	/** Retain only closed graphs so acquisition cannot capture the first request. */
	const retain = <R, E>(layer: Layer.Layer<R, E, never>): Layer.Layer<R, E, never> => {
		if (closing) throw new BoundaryClosed();
		// Native runtimes own acquisition fibers and finalizers; one memo map shares
		// repeated dependencies between retained graphs, without sharing request inputs.
		const runtime = ManagedRuntime.make(layer, { memoMap });
		retained.add(runtime);
		return Layer.fromBuild(() =>
			Effect.suspend(() => (closing ? Effect.die(new BoundaryClosed()) : runtime.contextEffect)),
		);
	};

	/** Wrap downstream hooks and handlers, including their ordinary awaited Promises. */
	const runRequest = async <A>(
		event: Pick<RequestEvent, "locals" | "request">,
		operation: () => Promise<A>,
	): Promise<A> => {
		if (closing || event.request.signal.aborted) throw new BoundaryClosed();
		if (boundaries.has(event.locals))
			throw new Error("An Effect boundary already owns this request");
		const completion = Promise.withResolvers<void>();
		const controller = new AbortController();
		const boundary: ExecutionBoundary = {
			controller,
			pending: new Set(),
			completion: completion.promise,
			close: () => controller.abort(),
		};
		const abort = () => boundary.close();
		event.request.signal.addEventListener("abort", abort, { once: true });
		boundaries.set(event.locals, boundary);
		active.add(boundary);
		try {
			return await operation();
		} finally {
			// Streaming is deliberately excluded because handler completion interrupts detached work.
			boundary.close();
			event.request.signal.removeEventListener("abort", abort);
			await Promise.all(boundary.pending);
			active.delete(boundary);
			completion.resolve();
		}
	};

	/** Stop admission, drain requests, then release retained resources exactly once. */
	const dispose = (): Promise<void> => {
		if (disposal) return disposal;
		closing = true;
		// Publish the Promise before abort can synchronously reenter disposal.
		const deferred = Promise.withResolvers<void>();
		disposal = deferred.promise;
		const requests = [...active];
		for (const request of requests) request.close();
		void (async () => {
			await Promise.all(requests.map((request) => request.completion));
			// Attempt every release even if a preceding retained graph fails to close.
			const results = await Promise.allSettled(
				[...retained].reverse().map((runtime) => runtime.dispose()),
			);
			const failures = results
				.filter((result) => result.status === "rejected")
				.map((result) => result.reason);
			if (failures.length) throw new AggregateError(failures, "Retained service disposal failed");
		})().then(deferred.resolve, deferred.reject);
		return disposal;
	};

	/** Structural hook typing works across Kit 2 and Kit 3's moved hook types. */
	const handle = ({
		event,
		resolve,
	}: {
		event: RequestEvent;
		resolve: (event: RequestEvent) => Response | Promise<Response>;
	}): Promise<Response> => runRequest(event, () => Promise.resolve(resolve(event)));

	return { effect, retain, runRequest, handle, dispose };
}

/** Request execution accepts only programs whose expected failures have been handled. */
type Program<A, R> = Effect.Effect<A, never, R>;
type Body<A, R> = Program<A, R> | Effect.fn.Return<A, never, R>;

/** A derived executor shares its owner's request admission, cancellation and disposal. */
export interface RequestExecutor<R = never> {
	/**
	 * Execute a program using the current request's cancellation signal and tracing parent.
	 * Handle expected failures first, or use `Effect.result` to return them as data.
	 * Await or return this Promise. Interruption, defects and default Layer acquisition
	 * failures can reject it, as can calling outside a live request.
	 *
	 * @example
	 * ```ts
	 * const result = await program.pipe(Effect.result, Server.runPromise);
	 * ```
	 */
	readonly runPromise: <A>(program: Program<A, R>) => Promise<A>;
	/**
	 * Bind before the first await on platforms without ambient async context.
	 * The executor expires with this request. Binding does not snapshot locals.
	 * @throws {@link BoundaryClosed} if the request is no longer active.
	 */
	for(event: ExecutionEvent): RequestExecutor<R>;
	/**
	 * Supply a closed Layer to each execution on a new executor. Use `retain`
	 * on the owning runtime first to share a resource across requests.
	 */
	withDefaults<S, E>(layer: Layer.Layer<S, E, never>): RequestExecutor<R | S>;
	/**
	 * Project existing middleware values into a Context at the start of each call.
	 * Later projections override earlier ones and defaults. Explicit provision in
	 * the program wins. Layer constructors cannot see these request values.
	 *
	 * @example
	 * ```ts
	 * const server = runtime.withRequestContext(({ locals }) =>
	 *   Context.make(Session, locals.session)
	 * );
	 * ```
	 */
	withRequestContext<S>(
		project: (event: ExecutionEvent) => Context.Context<S>,
	): RequestExecutor<R | S>;
	/**
	 * Adapt an Effect-returning function or generator to a Promise callback.
	 * The request is captured when Kit invokes the callback, so the handler can
	 * be declared at module scope. A repeating decorator runs the callback again.
	 */
	handler<Args extends unknown[], A>(
		body: (...args: Args) => Body<A, R>,
	): (...args: Args) => Promise<A>;
	/**
	 * Adapt a callback and open a child span per invocation when Kit tracing is enabled.
	 * Use a stable operation name without request data. Redirects, validation issues
	 * and HTTP 4xx responses pass through without recording handler exceptions.
	 */
	handler<Args extends unknown[], A>(
		name: string,
		body: (...args: Args) => Body<A, R>,
	): (...args: Args) => Promise<A>;
}

/** Bind the event early, but read middleware values only when an operation starts. */
function executor<D, R>(
	runner: EffectRunner<D>,
	project: (event: ExecutionEvent) => Context.Context<R>,
	bound?: ExecutionEvent,
): RequestExecutor<D | R> {
	const bind = (event: ExecutionEvent) => executor(runner.for(event), project, event);

	// Resolve the event synchronously, even on platforms that lose Kit's
	// ambient context at the first await. Return the runner's observed Promise
	// directly so cancellation cannot leave a second, unobserved rejection.
	const execute = <A>(build: () => Body<A, D | R>, name?: string): Promise<A> => {
		try {
			const event = bound ?? getRequestEvent();
			// A saved callback can outlive its request. Recheck admission before
			// reading locals, opening a span or running application code.
			const run = runner.for(event);
			const invoke = () => {
				const context = project(event);
				// A decorator may repeat the program. Each execution needs a fresh
				// iterator, while all executions share the context captured for this call.
				const program = Effect.suspend(() => {
					const result = build();
					return Effect.isEffect(result) ? result : Effect.gen(() => result);
				});
				// Provide values inside the defaults so retained constructors cannot
				// capture the identity of the first user who touches a service.
				return run(Effect.provide(program, context));
			};
			return name !== undefined && event.tracing?.enabled
				? traceHandler(name, event.tracing.current, invoke)
				: invoke();
		} catch (error) {
			// Lookup and context projection can fail before Effect starts. Keep
			// the same rejection contract as failures during asynchronous execution.
			return Promise.reject(error);
		}
	};

	function handler<Args extends unknown[], A>(
		first: string | ((...args: Args) => Body<A, D | R>),
		second?: (...args: Args) => Body<A, D | R>,
	) {
		const body = typeof first === "string" ? second : first;
		if (!body) throw new TypeError("A named handler requires a callback");
		const name = typeof first === "string" ? first : undefined;
		return (...args: Args) => execute(() => body(...args), name);
	}

	return {
		runPromise: (program) => execute(() => program),
		handler,
		for: bind,
		withDefaults: (layer) => executor(runner.withDefaults(layer), project, bound),
		withRequestContext: (next) =>
			executor(runner, (event) => Context.merge(project(event), next(event)), bound),
	};
}

/**
 * Owns request admission and application resources. Pass derived executors
 * to application modules so only the composition root controls shutdown.
 */
export interface RequestRuntime extends RequestExecutor {
	/**
	 * Install before any hook that starts Effects. The request closes when
	 * downstream work returns a response, before its body finishes streaming.
	 */
	readonly handle: (input: {
		event: RequestEvent;
		resolve: (event: RequestEvent) => Response | Promise<Response>;
	}) => Promise<Response>;
	/**
	 * Open a request for a custom host or test. Each request needs fresh locals.
	 * On completion the runtime interrupts detached work and waits for finalizers.
	 */
	readonly runRequest: <A>(
		event: Pick<RequestEvent, "locals" | "request">,
		operation: () => Promise<A>,
	) => Promise<A>;
	/**
	 * Lazily acquire a closed Layer once per application generation. Shared
	 * dependencies use one memo map and are released when the runtime is disposed.
	 */
	readonly retain: <R, E>(layer: Layer.Layer<R, E, never>) => Layer.Layer<R, E, never>;
	/**
	 * Stop accepting work, interrupt active requests, wait for their callbacks
	 * to finish, then release retained resources. Call from outside a request.
	 * Repeated calls return the same shutdown Promise.
	 */
	readonly dispose: () => Promise<void>;
}

/**
 * Create one runtime per server application generation. Register its `handle`
 * in hooks.server.ts and call `dispose` during host shutdown or HMR.
 *
 * @example
 * ```ts
 * const runtime = RequestRuntime.make();
 * export const handle = runtime.handle;
 * export const Server = runtime.withDefaults(runtime.retain(DatabaseLive));
 * ```
 */
function make(options?: IntegrationOptions): RequestRuntime {
	const { effect, ...owner } = createIntegration(options);
	return { ...owner, ...executor(effect, () => Context.empty()) };
}

/** Create a server runtime with {@link RequestRuntime.make}. */
export const RequestRuntime = {
	/**
	 * Create an application owner and install its `handle` before executing request programs.
	 * Use `withDefaults` to derive a shared executor and `dispose` at shutdown.
	 */
	make,
};
