import type { OpenAIChat } from "../risuai";

export interface InjectedPrompt {
  id: string;
  position?: string;
  depth?: number;
  role?: string;
  content: string;
  should_scan?: boolean;
}

export interface Injector {
  injectPrompts(prompts: InjectedPrompt[]): void;
  uninjectPrompts(ids: string[]): void;
  /** 把挂起的注入按酒馆 in_chat 语义插进最终 messages（depth 0 = 末尾）。 */
  apply(messages: OpenAIChat[]): OpenAIChat[];
  activeIds(): string[];
}

export function createInjector(): Injector {
  const active = new Map<string, InjectedPrompt>();
  return {
    injectPrompts(prompts) {
      for (const prompt of prompts ?? []) {
        if (!prompt?.id || typeof prompt.content !== "string") continue;
        if (prompt.position && prompt.position !== "in_chat") continue;
        if (!prompt.content.trim()) {
          active.delete(prompt.id);
          continue;
        }
        active.set(prompt.id, prompt);
      }
    },
    uninjectPrompts(ids) {
      for (const id of ids ?? []) active.delete(id);
    },
    apply(messages) {
      const out = [...messages];
      for (const prompt of active.values()) {
        const depth = Math.max(
          0,
          Math.min(out.length, Math.round(prompt.depth ?? 0)),
        );
        const role: OpenAIChat["role"] =
          prompt.role === "user" ? "user" : "system";
        out.splice(out.length - depth, 0, { role, content: prompt.content });
      }
      return out;
    },
    activeIds() {
      return [...active.keys()];
    },
  };
}