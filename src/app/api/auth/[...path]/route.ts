import { auth } from "@/lib/auth/server";
import { isAnonymousSessionRequest } from "@/lib/auth/anonymous";

const handler = auth.handler();
export const { POST, PUT, DELETE, PATCH } = handler;

export const GET: typeof handler.GET = async (request, context) =>
  isAnonymousSessionRequest(request, (await context.params).path)
    ? Response.json(null, { headers: { "Cache-Control": "private, no-store" } })
    : handler.GET(request, context);
