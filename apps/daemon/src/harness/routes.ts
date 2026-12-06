import {
  AppError,
  ConversationCreateRequest,
  HarnessId,
  MessageSendRequest,
  OpenAICompatibleEndpoint,
  SignInRequest,
  toJson,
} from "@epu-chain/shared";
import { z } from "zod";
import type { App, AppEvent } from "../app.ts";
import { json, type Route, readJson } from "../http.ts";
import type { Conversations } from "./conversations.ts";

const HEARTBEAT_MS = 15_000;

/** Server-sent events for the UI: chat deltas, tool records, actions, activity and status. */
export function eventStream(app: App, signal: AbortSignal): Response {
  const encoder = new TextEncoder();
  let stop: () => void = () => undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          stop();
        }
      };
      const unsubscribe = app.subscribe((e: AppEvent) => {
        send(`data: ${toJson(e)}\n\n`);
        if (e.type === "status" && app.wallet.state === "sealed") stop();
      });
      const timer = setInterval(() => send(": ping\n\n"), HEARTBEAT_MS);
      stop = () => {
        clearInterval(timer);
        unsubscribe();
        try {
          controller.close();
        } catch {
          // already closed
        }
      };
      signal.addEventListener("abort", () => stop());
      send(`data: ${toJson({ type: "status" })}\n\n`);
    },
    cancel() {
      stop();
    },
  });
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
    },
  });
}

export function conversationRoutes(app: App, conversations: Conversations): Route[] {
  const signIn = (harness: string | undefined) => {
    const h = HarnessId.safeParse(harness);
    if (!h.success) throw new AppError("BadRequest", "unknown harness");
    return conversations.signIn(h.data);
  };
  return [
    {
      method: "GET",
      path: "/api/owner/events",
      auth: "owner",
      handler: ({ req }) => eventStream(app, req.signal),
    },
    {
      method: "GET",
      path: "/api/owner/connections",
      auth: "owner",
      handler: async () => json(await conversations.connections()),
    },
    // A Harness's own sign-in (Req 7.8): the UI starts it, shows where to finish it, and asks how
    // it went until the CLI is done.
    {
      method: "GET",
      path: "/api/owner/sign-in/:harness",
      auth: "owner",
      handler: ({ params }) => json(signIn(params.harness).state()),
    },
    {
      method: "POST",
      path: "/api/owner/sign-in/:harness",
      auth: "owner",
      handler: async ({ req, params }) => {
        const s = signIn(params.harness);
        const { method } = await readJson(req, SignInRequest);
        return json(await s.start(method));
      },
    },
    {
      method: "DELETE",
      path: "/api/owner/sign-in/:harness",
      auth: "owner",
      handler: ({ params }) => {
        const s = signIn(params.harness);
        s.cancel();
        return json(s.state());
      },
    },
    {
      method: "GET",
      path: "/api/owner/local-models",
      auth: "owner",
      handler: async () => json(await conversations.localModels()),
    },
    {
      method: "GET",
      path: "/api/owner/endpoints",
      auth: "owner",
      handler: () => json(conversations.endpoints()),
    },
    {
      method: "PUT",
      path: "/api/owner/endpoints/:id",
      auth: "owner",
      handler: async ({ req, params }) => {
        const body = await readJson(req, z.object({ label: z.string(), baseUrl: z.string() }));
        const parsed = OpenAICompatibleEndpoint.safeParse({ ...body, sourceId: params.id });
        if (!parsed.success)
          throw new AppError("BadRequest", "give a short id, a label and an http(s) base URL");
        conversations.saveEndpoint(parsed.data);
        return json(conversations.endpoints());
      },
    },
    {
      method: "DELETE",
      path: "/api/owner/endpoints/:id",
      auth: "owner",
      handler: ({ params }) => {
        conversations.removeEndpoint(params.id ?? "");
        return json(conversations.endpoints());
      },
    },
    {
      method: "GET",
      path: "/api/owner/conversations",
      auth: "owner",
      handler: () => json(app.store.listConversations()),
    },
    {
      method: "POST",
      path: "/api/owner/conversations",
      auth: "owner",
      handler: async ({ req }) => {
        const { source } = await readJson(req, ConversationCreateRequest);
        return json(conversations.create(source), 201);
      },
    },
    {
      method: "GET",
      path: "/api/owner/conversations/:id",
      auth: "owner",
      handler: ({ params }) => json(conversations.transcript(params.id ?? "")),
    },
    {
      method: "POST",
      path: "/api/owner/conversations/:id/messages",
      auth: "owner",
      handler: async ({ req, params }) => {
        const { text } = await readJson(req, MessageSendRequest);
        await conversations.send(params.id ?? "", text);
        return json({ accepted: true }, 202);
      },
    },
    {
      method: "POST",
      path: "/api/owner/conversations/:id/interrupt",
      auth: "owner",
      handler: async ({ params }) => {
        await conversations.interrupt(params.id ?? "");
        return json({ accepted: true }, 202);
      },
    },
  ];
}
