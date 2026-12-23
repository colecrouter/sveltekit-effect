import { context, isSpanContextValid, SpanStatusCode, trace, type Span } from "@opentelemetry/api";
import { isHttpError, isRedirect, isValidationError } from "@sveltejs/kit";

/**
 * Wrap the whole callback in a host span so Kit can handle redirects and
 * validation errors without reporting an exception on this span. Effect
 * spans inside the callback still describe their own execution.
 */
export function traceHandler<A>(name: string, current: Span, invoke: () => Promise<A>): Promise<A> {
	// Direct SSR calls may have a Kit parent without an active OTel context.
	const active = context.active();
	const candidate = trace.getSpanContext(active);
	const parent =
		candidate && isSpanContextValid(candidate) ? active : trace.setSpan(active, current);
	return trace.getTracer("sveltekit-effect").startActiveSpan(name, {}, parent, async (span) => {
		try {
			return await invoke();
		} catch (error) {
			// Preserve the exact object Kit needs for redirects, field issues and HTTP responses.
			if (
				!isRedirect(error) &&
				!isValidationError(error) &&
				!(isHttpError(error) && error.status < 500)
			) {
				span.setStatus({ code: SpanStatusCode.ERROR });
				if (error instanceof Error) span.recordException(error);
			}
			throw error;
		} finally {
			span.end();
		}
	});
}
