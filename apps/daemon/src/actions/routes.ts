import { AppError, PendingActionStatus, Recipient } from "@epu-chain/shared";
import { z } from "zod";
import { type App, sourceOf } from "../app.ts";
import { json, type Route, readJson } from "../http.ts";
import { approve, reject } from "./runner.ts";

export function actionRoutes(app: App): Route[] {
  return [
    {
      method: "GET",
      path: "/api/owner/actions",
      auth: "owner",
      handler: ({ url }) => {
        const status = url.searchParams
          .getAll("status")
          .filter((s) => PendingActionStatus.safeParse(s).success);
        return json(app.store.listActions(status as PendingActionStatus[]));
      },
    },
    {
      method: "GET",
      path: "/api/owner/actions/:id",
      auth: "owner",
      handler: ({ params }) => {
        const action = app.store.getAction(params.id ?? "");
        if (!action) throw new AppError("BadRequest", "no such action");
        return json(action);
      },
    },
    {
      method: "POST",
      path: "/api/owner/actions/:id/approve",
      auth: "owner",
      handler: async ({ req, params }) => {
        const { password, ...opts } = await readJson(
          req,
          z.object({
            password: z.string().min(1).optional(),
            remember: z.boolean().optional(),
            recipientLabel: Recipient.shape.label.optional(),
          }),
        );
        const { action, done } = await approve(app, params.id ?? "", password, sourceOf(req), opts);
        done.catch(() => undefined);
        return json(action, 202);
      },
    },
    {
      method: "POST",
      path: "/api/actions/:id/reject",
      auth: "none",
      handler: ({ req, params }) => json(reject(app, params.id ?? "", sourceOf(req))),
    },
  ];
}
