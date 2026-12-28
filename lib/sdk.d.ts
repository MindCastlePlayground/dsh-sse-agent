/** Values persisted in replay state or carried over the wire must be plain JSON. */
export type Json = null | boolean | number | string | Json[] | { [name: string]: Json };
export type Awaitable<T> = T | Promise<T>;
export interface Frame { event: string; data: string; id?: string; retry?: number }
export interface RequestPlan {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  /** Mutually exclusive with body. Forwarded directly to fetch. */
  rawBody?: string | Uint8Array | URLSearchParams | FormData | Blob;
}
export interface AgentDefinition {
  id: string;
  url: string;
  protocol?: string;
  use?: string[];
  name?: string;
  description?: string;
  model?: string;
  module?: string;
  scope?: string;
  tokenEnv?: string;
  headerEnv?: Record<string, string>;
  history?: 'full' | 'delta';
  /** A stateful agent receiving only fresh, authored input and correlated tool results. */
  delivery?: 'direct';
  /** Explicitly share the host session's directory with a trusted direct agent. */
  workspace?: 'session';
  replyUrl?: string;
  cancelUrl?: string;
  allowTools?: string[];
  images?: boolean;
  includeContext?: boolean;
  contextWindow?: number;
  efforts?: string[];
  defaultEffort?: string;
  defaultMaxTokens?: number;
  timeoutMs?: number;
  maxEventBytes?: number;
  unknown?: 'record' | 'card' | 'error';
  mapping?: { request: RequestPlan; events: Record<string, unknown>; eventKey?: string; raw?: boolean; doneData?: string };
  [option: string]: unknown;
}
export interface Route extends AgentDefinition { protocol: string }
export interface AgentInput {
  sessionId: string;
  workspace?: string;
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
  detail?: string;
  intent?: { kind: 'plan-review'; approve: string } | { kind: 'approval'; approve: string; reject: string };
  options?: { label: string; description?: string }[];
  multiSelect?: boolean;
}
export type AgentEvent =
  | { type: 'text' | 'reasoning'; text: string }
  | { type: 'session'; id: string }
  | { type: 'heartbeat' | 'cancelled' | 'error' }
  | { type: 'usage'; usage: { inputTokens: number; outputTokens: number; totalTokens?: number;
      cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number } }
  | { type: 'done'; reason?: 'stop' | 'max-tokens'; requestId?: string; traceId?: string }
  | { type: 'tool.start'; id: string; name: string; kind?: string; input?: Json }
  | { type: 'tool.delta'; id: string; text: string }
  | { type: 'tool.result'; id: string; name?: string; output?: Json; isError?: boolean }
  | { type: 'tool.call' | 'tool.request'; id: string; name: string; arguments: string | Record<string, Json> }
  | { type: 'question'; id: string; questions: Question[] }
  | { type: 'permission'; id: string; reason: string }
  | { type: 'card'; kind: string; title?: string; data: Json }
  | { type: 'progress' | 'plan' | 'artifact' | 'citation' | 'subagent' | 'diff' | 'terminal' |
      'command' | 'task' | 'handoff' | 'state'; title?: string; data: Json }
  | { type: 'extension'; name: string; data: Json };
export interface StreamApi {
  signal: AbortSignal;
  json(plan: RequestPlan): Promise<unknown>;
  send(plan: RequestPlan): Promise<void>;
  frames(plan: RequestPlan, onOpen?: () => Awaitable<void>): AsyncGenerator<Frame>;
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
  { type: 'extension.result'; name: string; data: Json } |
  { type: 'question.result'; answers: { id: string; selected: string[]; custom?: string }[] } |
  { type: 'tool.result'; isError: boolean; content: { type: 'text'; text: string }[] }
);
export interface ExtensionContext {
  name: string;
  input: AgentInput;
  signal: AbortSignal;
  reply(id: string, data: Json): Promise<void>;
}
export interface Lifecycle {
  /** Verification only. Read visible messages from a dedicated native test conversation. */
  readSession?(remoteSessionId: string, io: Pick<StreamApi, 'json' | 'signal'>):
    Awaitable<Array<{ role: 'user' | 'assistant'; text: string }>>;
  restore?(state: Json): Awaitable<void>;
  checkpoint?(): Json | undefined;
  reply?(reply: Reply): Awaitable<RequestPlan & { url: string }>;
  /** Return null only when there is no longer an owned task to interrupt. */
  cancel?(control: Control): Awaitable<(RequestPlan & { url: string }) | null>;
  extensions?: Record<string, (data: Json, ctx: ExtensionContext) => Awaitable<AgentEvent[]>>;
}
export interface Codec extends Lifecycle {
  request(input: AgentInput, api: StreamApi): Awaitable<RequestPlan>;
  decode(frame: Frame, api: StreamApi): Awaitable<AgentEvent[]>;
  end?(api: StreamApi): Awaitable<AgentEvent[]>;
  resume?(control: Control, api: StreamApi): Awaitable<RequestPlan & { method: 'GET'; url: string }>;
}
export interface StreamCodec extends Lifecycle {
  stream(input: AgentInput, api: StreamApi): Awaitable<AsyncIterable<AgentEvent>>;
}
export type AnyCodec = Codec | StreamCodec;
export type Protocol = (route: Route) => Awaitable<AnyCodec>;
export type Factory = (route: Route, base?: Protocol) => Awaitable<AnyCodec>;
export type Decorator = (codec: AnyCodec, route: Route) => Awaitable<AnyCodec>;
export interface AdapterApi {
  readonly apiVersion: 1;
  readonly builtins: typeof protocols;
  readonly project: typeof project;
  readonly parseSSE: typeof parseSSE;
  readonly userText: typeof userText;
  protocol(name: string, factory: Protocol, validate?: (route: Route) => Awaitable<void>): void;
  decorate(name: string, wrap: Decorator): void;
  extend(id: string, names: string[]): void;
  agent(entry: AgentDefinition): void;
}
export type Register = (api: AdapterApi) => Awaitable<void>;
export const apiVersion: 1;
export function loadCatalog(config?: { agents?: AgentDefinition[]; adapterDirs?: string[] },
  env?: Record<string, string | undefined>): Promise<Map<string, Route>>;
export function parseSSE(body: ReadableStream<Uint8Array>, options?: { signal?: AbortSignal; maxEventBytes?: number }): AsyncGenerator<Frame>;
export function project(template: unknown, source: unknown): unknown;
export function userText(input: AgentInput): string;
export function createCodec(route: Route): Promise<AnyCodec>;
export function agentV1(): Codec;
export function mapped(route: Route): Codec;
export function openaiChat(): Codec;
export function openaiResponses(): Codec;
export function agUI(route?: Route): Codec;
export function a2a(route?: Route): Codec;
export function anthropic(): Codec;
export const protocols: Readonly<Record<'agent-v1' | 'mapped' | 'ag-ui' | 'a2a' | 'openai-chat' | 'openai-responses' | 'anthropic', (route: Route) => Codec>>;
