import Anthropic from "@anthropic-ai/sdk";
import type { ApiClient } from "../api/client";

/**
 * Claude'a giden tek istek. Model ve beta ayarları istemciye göre eklenir.
 * Anthropic anahtarı ve model sunucuda (panel) durur; exe lisans token'ıyla sunucuya gider.
 */
export interface LlmRequest {
  system: string;
  messages: Anthropic.Beta.BetaMessageParam[];
  tools: Anthropic.Beta.BetaTool[];
  conversationId: string;
  /** true ise Claude araç çağıramaz, elindekiyle cevap yazar (son adım). */
  noTools?: boolean;
}

export interface LlmClient {
  readonly label: string;
  create(req: LlmRequest): Promise<Anthropic.Beta.BetaMessage>;
}

const MAX_TOKENS = 3000;

export class ProxyLlm implements LlmClient {
  readonly label = "sunucu üzerinden";
  constructor(private api: ApiClient) {}

  create(req: LlmRequest) {
    return this.api.claudeMessages<Anthropic.Beta.BetaMessage>({
      system: req.system,
      messages: req.messages,
      tools: req.tools,
      tool_choice: { type: req.noTools ? "none" : "auto" },
      max_tokens: MAX_TOKENS,
      // Otomatik önbellek: şema ve konuşmanın tekrar eden kısmı ~%90 ucuz okunur.
      cache_control: { type: "ephemeral" },
      metadata: { conversationId: req.conversationId, requestKind: "chat" },
    });
  }
}

/** Kullanıcıya gösterilecek kısa hata metni. */
export function llmErrorText(e: unknown): string {
  if (e instanceof Anthropic.AuthenticationError) return "Claude API anahtarı geçersiz.";
  if (e instanceof Anthropic.RateLimitError) return "Claude şu an yoğun, biraz sonra tekrar dene.";
  if (e instanceof Anthropic.APIError) return `Claude hatası (${e.status ?? "?"}).`;
  const code = (e as { code?: string }).code;
  if (code === "QUOTA_EXCEEDED") return "Aylık kullanım limiti doldu.";
  return `Claude'a ulaşılamadı: ${(e as Error).message}`;
}
