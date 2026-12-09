export interface Illustration {
  at: string;
  offset: number;
  size?: string;
  summary: string;
  prompt: string;
}
export interface Source {
  character: string;
  chat: string;
  characterId: string;
  chatId: string;
  characterIndex: number;
  chatIndex: number;
}
export interface Pair {
  userMessage: string;
  assistantMessage: string;
  /** Original committed reply, before statusData is removed. */
  rawAssistantMessage?: string;
}
export interface Message {
  role: string;
  data: string;
  chatId?: string;
  name?: string;
  disabled?: boolean;
  isComment?: boolean;
}
export interface Chat {
  id: string;
  name: string;
  message: Message[];
}
export interface Character {
  chaId: string;
  name: string;
  chats: Chat[];
}
export interface OutputEvent {
  char: Character;
  chat: Chat;
  characterIndex: number;
  chatIndex: number;
  messageIndex: number;
}
export type JobState =
  | "pending"
  | "preparing"
  | "ready"
  | "submitting"
  | "uncertain"
  | "complete"
  | "error";
export interface ImageFile {
  filename: string;
  subfolder: string;
  type: string;
}
export interface GenerationJob {
  id: string;
  eventKey: string;
  /** Asked for by hand: it is planned and drawn without a wait, whether or not automatic illustration is on. */
  manual: boolean;
  planOnly?: boolean;
  retryOf?: string;
  createdAt: number;
  state: JobState;
  drawProtocol?: "inbox" | "legacy-result";
  drawAccepted?: boolean;
  source: Source;
  pair: Pair;
  /** Status blocks of the latest earlier reply that carries any, for the planner. */
  statusBefore?: string;
  messageIndex: number;
  messageId: string;
  illustration?: Illustration;
  illustrationBatch?: string;
  illustrationOrder?: number;
  noIllustrations?: boolean;
  replacesImageId?: string;
  replaceReplyImages?: boolean;
  files: ImageFile[];
  serviceImageId?: string;
  modelRequestState?: "started" | "complete";
  modelCallCount?: number;
  /** Answers a reply's own planning did not get; it is asked again a set number of times. */
  planAttempts?: number;
  /** Not before this moment is a reply's own planning asked again after a failed answer. */
  planNotBefore?: number;
  error?: string;
  completedAt?: number;
  attachmentState?: string;
  /** A plan made for a reply on its own waits for a click before any of its pictures is drawn. */
  awaitingClick?: boolean;
  autoDraw?: boolean;
  summaryAttached?: boolean;
  attachmentError?: string;
  attachedAt?: number;
  imageAssets?: string[];
  supersededBy?: string;
  replacementCleanupError?: string;
}
export interface GenerationState {
  paintboxConnection?: { url: string; token: string };
  /** Mirror of the service's automatic-illustration switch. */
  enabled: boolean;
  jobs: GenerationJob[];
  working: boolean;
  composing: boolean;
  painting: boolean;
  busy: boolean;
  preview: { illustrations: Illustration[] } | null;
  inlineWorking: Set<string>;
  enqueueWrites: Promise<unknown>;
  autoWrites: Promise<void>;
}
export interface CapturedReply {
  source: Source;
  pair: Pair;
  statusBefore?: string;
  index: number;
  messageId: string;
  mode?: string;
  imageId?: string;
}
export interface ImageRequest {
  source: Source;
  pair: Pair;
  messageIndex: number;
  messageId: string;
  mode?: string;
  imageId?: string;
}
export interface Accepted {
  accepted: boolean;
  jobId?: string;
  reason?: string;
}
