/** Values persisted in replay state or carried over the wire must be plain JSON. */
export type Json = null | boolean | number | string | Json[] | { [name: string]: Json };
export type Awaitable<T> = T | Promise<T>;
export interface Frame { event: string; data: string; id?: string; retry?: number }
export interface RequestPlan {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
}
export interface Route {
  id: string;
  url: string;
  protocol: string;
  name?: string;
  model?: string;
  module?: string;
  scope?: string;
  tokenEnv?: string;
  headerEnv?: Record<string, string>;
  history?: 'full' | 'delta';
  replyUrl?: string;
  cancelUrl?: string;
  allowTools?: string[];
  images?: boolean;
  includeContext?: boolean;
  contextWindow?: number;
  efforts?: string[];
  timeoutMs?: number;
  maxEventBytes?: number;
  unknown?: 'record' | 'card' | 'error';
  mapping?: { request: RequestPlan; events: Record<string, unknown>; eventKey?: string; raw?: boolean; doneData?: string };
  [option: string]: unknown;
}
export interface AgentInput {
  sessionId: string;
  remoteSessionId?: string;
  runId: string;
  model?: string;
  messages: {
    id?: string;
    role: 'user' | 'assistant' | 'tool' | 'system' | 'developer';
    content: ({ type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string } |
      { type: 'tool-call'; id: string; name: string; arguments: string })[];
    toolCallId?: string;
    isError?: boolean;
  }[];
  tools: { name: string; description: string; parameters: object }[];
  reasoningEffort?: string;
  maxTokens?: number;
  temperature?: number;
  stop?: string[];
}
export interface Question {
  id: string;
  question: string;
  header?: string;
  options?: { label: string; description?: string }[];
  multiSelect?: boolean;
}
export type AgentEvent =
  | { type: 'text' | 'reasoning'; text: string }
  | { type: 'session'; id: string }
  | { type: 'heartbeat' | 'cancelled' | 'error' }
  | { type: 'usage'; usage: { inputTokens: number; outputTokens: number; totalTokens?: number;
      cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number } }
  | { type: 'done'; reason?: 'stop' | 'max-tokens' }
  | { type: 'tool.start'; id: string; name: string; kind?: string; input?: Json }
  | { type: 'tool.delta'; id: string; text: string }
  | { type: 'tool.result'; id: string; name?: string; output?: Json; isError?: boolean }
  | { type: 'tool.call' | 'tool.request'; id: string; name: string; arguments: string | Record<string, Json> }
  | { type: 'question'; id: string; questions: Question[] }
  | { type: 'permission'; id: string; reason: string }
  | { type: 'progress' | 'plan' | 'artifact' | 'citation' | 'subagent' | 'diff' | 'terminal' |
      'command' | 'task' | 'handoff' | 'state'; title?: string; data: Json }
  | { type: 'extension'; name: string; data: Json };
export interface StreamApi {
  signal: AbortSignal;
  json(plan: RequestPlan): Promise<unknown>;
  started(): void;
}
export interface Control {
  sessionId: string;
  runId: string;
  remoteSessionId?: string;
  lastEventId?: string;
}
export type Reply = Control & { id: string } & (
  { type: 'permission.result'; approved: boolean } |
  { type: 'question.result'; answers: { id: string; selected: string[]; custom?: string }[] } |
  { type: 'tool.result'; isError: boolean; content: { type: 'text'; text: string }[] }
);
export interface Codec {
  request(input: AgentInput, api: StreamApi): Awaitable<RequestPlan>;
  decode(frame: Frame, api: StreamApi): Awaitable<AgentEvent[]>;
  end?(api: StreamApi): Awaitable<AgentEvent[]>;
  restore?(state: Json): Awaitable<void>;
  checkpoint?(): Json | undefined;
  reply?(reply: Reply): Awaitable<RequestPlan & { url: string }>;
  cancel?(control: Control): Awaitable<RequestPlan & { url: string }>;
  resume?(control: Control, api: StreamApi): Awaitable<RequestPlan & { method: 'GET'; url: string }>;
  extensions?: Record<string, (data: Json, ctx: { name: string; input: AgentInput; signal: AbortSignal }) => Awaitable<AgentEvent[]>>;
}
export type Factory = (route: Route, base?: (route: Route) => Codec) => Awaitable<Codec>;
export function parseSSE(body: ReadableStream<Uint8Array>, options?: { signal?: AbortSignal; maxEventBytes?: number }): AsyncGenerator<Frame>;
export function project(template: unknown, source: unknown): unknown;
export function createCodec(route: Route): Promise<Codec>;
export function agentV1(): Codec;
export function mapped(route: Route): Codec;
export function openaiChat(): Codec;
export function openaiResponses(): Codec;
export function agUI(): Codec;
export function a2a(): Codec;
export function anthropic(): Codec;
export const protocols: Readonly<Record<'agent-v1' | 'mapped' | 'ag-ui' | 'a2a' | 'openai-chat' | 'openai-responses' | 'anthropic', (route: Route) => Codec>>;
