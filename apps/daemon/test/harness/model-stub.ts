/**
 * A scripted stand-in for a model provider, so Harness tests never call a real model. It speaks
 * the Anthropic Messages API and the OpenAI chat completions API, streamed or not, and the OpenAI
 * Responses API (streamed, as Codex uses it), and records every request.
 */

export interface StubTurn {
  api: "anthropic" | "openai" | "responses";
  /** Request headers (Codex sends its agent path and sandbox mode in them). */
  headers: Record<string, string>;
  /** Tool names offered to the model in this request. */
  tools: string[];
  /** Text of the latest user message, if the latest message is from the user. */
  userText: string;
  /** Content of the latest tool result, if the latest message carries one. */
  toolResult: string | null;
  body: Record<string, unknown>;
}

export interface StubReply {
  text?: string;
  /** `namespace` places a Responses API function call in a tool namespace. */
  tool?: { name: string; input: Record<string, unknown>; namespace?: string };
  /** A Responses API custom tool call, such as Codex's `exec`, whose input is raw text. */
  custom?: { name: string; input: string };
}

export interface CapturedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

/**
 * Default behaviour: "use <tool>" in the user's text makes the model call the offered tool whose
 * name ends with <tool>; a tool result is answered with a short text that quotes its start.
 */
export function defaultScript(turn: StubTurn): StubReply {
  if (turn.toolResult !== null) return { text: `Tool said: ${turn.toolResult.slice(0, 60)}` };
  const m = /\buse (\w+)/.exec(turn.userText);
  const name = m ? turn.tools.find((t) => t.endsWith(m[1] as string)) : undefined;
  if (name) return { tool: { name, input: {} } };
  return { text: "Hello from the stub model." };
}

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === "object" && "text" in b ? String(b.text) : ""))
      .join("");
  }
  return "";
};

function anthropicTurn(body: Record<string, unknown>): StubTurn {
  // Newer clients may end the list with a system-role entry; the turn is the last other message.
  const messages = ((body.messages ?? []) as { role: string; content: unknown }[]).filter(
    (m) => m.role !== "system",
  );
  const last = messages.at(-1);
  let toolResult: string | null = null;
  let userText = "";
  if (last?.role === "user") {
    if (Array.isArray(last.content)) {
      const blocks = last.content as { type: string; content?: unknown; text?: string }[];
      const result = blocks.find((b) => b.type === "tool_result");
      if (result) toolResult = textOf(result.content);
      userText = blocks
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("");
    } else userText = textOf(last.content);
  }
  const tools = ((body.tools ?? []) as { name: string }[]).map((t) => t.name);
  return { api: "anthropic", headers: {}, tools, userText, toolResult, body };
}

function openaiTurn(body: Record<string, unknown>): StubTurn {
  const messages = (body.messages ?? []) as { role: string; content: unknown }[];
  const last = messages.at(-1);
  const tools = ((body.tools ?? []) as { function?: { name: string } }[])
    .map((t) => t.function?.name ?? "")
    .filter(Boolean);
  return {
    api: "openai",
    headers: {},
    tools,
    userText: last?.role === "user" ? textOf(last.content) : "",
    toolResult: last?.role === "tool" ? textOf(last.content) : null,
    body,
  };
}

const sse = (events: [string | null, unknown][]) =>
  events
    .map(
      ([event, data]) =>
        `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`,
    )
    .join("");

function anthropicReply(reply: StubReply, model: string, stream: boolean, n: number): Response {
  const content: Record<string, unknown>[] = [];
  if (reply.text) content.push({ type: "text", text: reply.text });
  if (reply.tool) {
    content.push({
      type: "tool_use",
      id: `toolu_stub${n}`,
      name: reply.tool.name,
      input: reply.tool.input,
    });
  }
  const stopReason = reply.tool ? "tool_use" : "end_turn";
  const usage = { input_tokens: 10, output_tokens: 5 };
  const message = {
    id: `msg_stub${n}`,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage,
  };
  if (!stream) return Response.json(message);
  const events: [string, unknown][] = [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          ...message,
          content: [],
          stop_reason: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      },
    ],
  ];
  content.forEach((block, index) => {
    if (block.type === "text") {
      events.push([
        "content_block_start",
        { type: "content_block_start", index, content_block: { type: "text", text: "" } },
      ]);
      const text = String(block.text);
      const mid = Math.ceil(text.length / 2);
      for (const part of [text.slice(0, mid), text.slice(mid)]) {
        events.push([
          "content_block_delta",
          { type: "content_block_delta", index, delta: { type: "text_delta", text: part } },
        ]);
      }
    } else {
      events.push([
        "content_block_start",
        { type: "content_block_start", index, content_block: { ...block, input: {} } },
      ]);
      events.push([
        "content_block_delta",
        {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
        },
      ]);
    }
    events.push(["content_block_stop", { type: "content_block_stop", index }]);
  });
  events.push([
    "message_delta",
    {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: 5 },
    },
  ]);
  events.push(["message_stop", { type: "message_stop" }]);
  return new Response(sse(events), { headers: { "content-type": "text/event-stream" } });
}

function openaiReply(reply: StubReply, model: string, stream: boolean, n: number): Response {
  const toolCalls = reply.tool
    ? [
        {
          id: `call_stub${n}`,
          type: "function",
          function: { name: reply.tool.name, arguments: JSON.stringify(reply.tool.input) },
        },
      ]
    : undefined;
  const finish = reply.tool ? "tool_calls" : "stop";
  const base = { id: `chatcmpl-stub${n}`, created: 0, model };
  if (!stream) {
    return Response.json({
      ...base,
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: reply.text ?? null,
            ...(toolCalls ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: finish,
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  }
  const chunk = (delta: unknown, finish_reason: string | null = null) =>
    [
      null,
      { ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] },
    ] as [null, unknown];
  const events: [string | null, unknown][] = [chunk({ role: "assistant", content: "" })];
  if (reply.text) {
    const mid = Math.ceil(reply.text.length / 2);
    events.push(
      chunk({ content: reply.text.slice(0, mid) }),
      chunk({ content: reply.text.slice(mid) }),
    );
  }
  if (toolCalls) events.push(chunk({ tool_calls: toolCalls.map((t, index) => ({ index, ...t })) }));
  events.push(chunk({}, finish));
  events.push([
    null,
    {
      ...base,
      object: "chat.completion.chunk",
      choices: [],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    },
  ]);
  events.push([null, "[DONE]"]);
  return new Response(sse(events), { headers: { "content-type": "text/event-stream" } });
}

interface ResponsesTool {
  type: string;
  name?: string;
  tools?: ResponsesTool[];
}

/** Tool names in a Responses request: top-level tools, and namespaced ones as `namespace/name`. */
function responsesTools(body: Record<string, unknown>): string[] {
  const names: string[] = [];
  const add = (list: ResponsesTool[] | undefined, ns: string | null) => {
    for (const t of list ?? []) {
      if (t.type === "namespace") add(t.tools, t.name ?? "");
      else names.push(ns ? `${ns}/${t.name ?? t.type}` : (t.name ?? t.type));
    }
  };
  add(body.tools as ResponsesTool[] | undefined, null);
  for (const item of (body.input ?? []) as { type?: string; tools?: ResponsesTool[] }[]) {
    if (item.type === "additional_tools") add(item.tools, null);
  }
  return names;
}

function responsesTurn(body: Record<string, unknown>, headers: Record<string, string>): StubTurn {
  const input = (body.input ?? []) as {
    type?: string;
    role?: string;
    content?: unknown;
    output?: unknown;
  }[];
  const last = input.at(-1);
  let userText = "";
  let toolResult: string | null = null;
  if (last?.type === "function_call_output" || last?.type === "custom_tool_call_output") {
    toolResult = typeof last.output === "string" ? last.output : JSON.stringify(last.output);
  } else if (last?.type === "message" && last.role === "user") {
    userText = textOf(last.content);
  }
  return { api: "responses", headers, tools: responsesTools(body), userText, toolResult, body };
}

function responsesReply(reply: StubReply, model: string, n: number): Response {
  const id = `resp_stub${n}`;
  const events: [string, unknown][] = [
    [
      "response.created",
      { type: "response.created", response: { id, model, status: "in_progress" } },
    ],
  ];
  let index = 0;
  if (reply.text) {
    const itemId = `msg_stub${n}`;
    events.push([
      "response.output_item.added",
      {
        type: "response.output_item.added",
        output_index: index,
        item: {
          type: "message",
          id: itemId,
          role: "assistant",
          status: "in_progress",
          content: [],
        },
      },
    ]);
    events.push([
      "response.output_text.delta",
      {
        type: "response.output_text.delta",
        item_id: itemId,
        output_index: index,
        content_index: 0,
        delta: reply.text,
      },
    ]);
    events.push([
      "response.output_item.done",
      {
        type: "response.output_item.done",
        output_index: index,
        item: {
          type: "message",
          id: itemId,
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: reply.text, annotations: [] }],
        },
      },
    ]);
    index++;
  }
  if (reply.tool) {
    events.push([
      "response.output_item.done",
      {
        type: "response.output_item.done",
        output_index: index++,
        item: {
          type: "function_call",
          id: `fc_stub${n}`,
          call_id: `call_stub${n}`,
          name: reply.tool.name,
          ...(reply.tool.namespace ? { namespace: reply.tool.namespace } : {}),
          arguments: JSON.stringify(reply.tool.input),
          status: "completed",
        },
      },
    ]);
  }
  if (reply.custom) {
    events.push([
      "response.output_item.done",
      {
        type: "response.output_item.done",
        output_index: index++,
        item: {
          type: "custom_tool_call",
          id: `ctc_stub${n}`,
          call_id: `call_stub${n}`,
          name: reply.custom.name,
          input: reply.custom.input,
          status: "completed",
        },
      },
    ]);
  }
  events.push([
    "response.completed",
    {
      type: "response.completed",
      response: {
        id,
        model,
        status: "completed",
        usage: {
          input_tokens: 10,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 5,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 15,
        },
      },
    },
  ]);
  return new Response(sse(events), { headers: { "content-type": "text/event-stream" } });
}

export interface ModelStub {
  /** Base URL ending in /v1. */
  url: string;
  requests: CapturedRequest[];
  /** Model requests (messages or chat completions) only. */
  turns: StubTurn[];
  stop: () => void;
}

export function startModelStub(script: (turn: StubTurn) => StubReply = defaultScript): ModelStub {
  const requests: CapturedRequest[] = [];
  const turns: StubTurn[] = [];
  let n = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const raw = req.method === "POST" ? await req.text() : "";
      let body: Record<string, unknown> | null = null;
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
      } catch {
        body = null;
      }
      requests.push({
        method: req.method,
        path: url.pathname,
        headers: Object.fromEntries(req.headers),
        body,
      });
      const model = String(body?.model ?? "stub-model");
      if (url.pathname.endsWith("/models")) {
        return Response.json({
          object: "list",
          data: [{ id: "stub-model", object: "model", owned_by: "stub" }],
        });
      }
      if (url.pathname.endsWith("/messages/count_tokens"))
        return Response.json({ input_tokens: 10 });
      if (url.pathname.endsWith("/messages") && body) {
        const turn = anthropicTurn(body);
        turns.push(turn);
        return anthropicReply(script(turn), model, body.stream === true, ++n);
      }
      if (url.pathname.endsWith("/responses") && body) {
        const turn = responsesTurn(body, Object.fromEntries(req.headers));
        turns.push(turn);
        return responsesReply(script(turn), model, ++n);
      }
      if (url.pathname.endsWith("/chat/completions") && body) {
        const turn = openaiTurn(body);
        turns.push(turn);
        return openaiReply(script(turn), model, body.stream === true, ++n);
      }
      return Response.json(
        { error: { message: "not stubbed", type: "invalid_request_error" } },
        { status: 404 },
      );
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    requests,
    turns,
    stop: () => server.stop(true),
  };
}
