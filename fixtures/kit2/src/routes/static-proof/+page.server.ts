import { Server, read } from "../../effect.server";

// Kit runs the handle hook during prerendering, so static pages can borrow
// the same retained service and request context as a live server load.
export const prerender = true;
export const load = Server.handler(function* () {
	return { identity: yield* read };
});
