import type { ActionCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { documentPage, unavailablePage } from "./markup";

const tokenOf = (url: string) => {
  const path = new URL(url).pathname;
  const token = path.startsWith("/s/") ? path.slice("/s/".length) : "";
  return /^[a-f0-9]{64}$/.test(token) ? token : "";
};

export const renderShare = async (ctx: ActionCtx, request: Request) => {
  const token = tokenOf(request.url);
  const document = token ? await ctx.runQuery(internal.documents.documents.published, { token }) : null;
  const response = document ? await documentPage(document) : await unavailablePage();
  if (request.method === "HEAD") return new Response(null, { status: response.status, headers: response.headers });
  return response;
};
