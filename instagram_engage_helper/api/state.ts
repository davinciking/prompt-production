import { loadConfig } from "../lib/config.js";
import { isAuthorized, unauthorizedResponse } from "../lib/security.js";
import { buildDashboardState, createStore } from "../lib/store.js";

export async function GET(request: Request): Promise<Response> {
  const config = loadConfig();
  if (!isAuthorized(request, config)) {
    return unauthorizedResponse();
  }
  const store = createStore(config);
  const state = await buildDashboardState(store, config);
  return Response.json(state, { headers: { "Cache-Control": "no-store" } });
}
