// Cloudflare Worker entrypoint: AnyJob API on Workers + D1.
import { createHandler } from "./app.js";

export default {
  async fetch(request, env) {
    const handler = createHandler(env);
    return handler(request);
  },
};
