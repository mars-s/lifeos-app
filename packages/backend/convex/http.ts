import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { CALLBACK_PATH, finishConnect } from "./health/oura";
import { renderShare } from "./documents/page";
import { mcp } from "./mcp";

const http = httpRouter();
mcp.registerRoutes(http);

const bounceToApp = httpAction(async (_ctx, request) =>
  Response.redirect(`lifeos://auth${new URL(request.url).search}`, 302),
);

for (const path of ["/auth/iphone", "/auth/mac"]) http.route({ path, method: "GET", handler: bounceToApp });

http.route({ path: CALLBACK_PATH, method: "GET", handler: httpAction(finishConnect) });
http.route({ pathPrefix: "/s/", method: "GET", handler: httpAction(renderShare) });

export default http;
