import { APP_VERSION } from "../version";
import { machineId, machineName } from "../util/machine";

/**
 * wpotomasyon.tunahansirin.com sunucusunun istemcisi.
 * Sözleşme: docs/api-sozlesmesi.md
 */

export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

export interface LicenseInfo {
  customerName: string;
  plan: string;
  expiresAt: string;
  limits: { monthlyRequests: number; monthlyTokens: number };
}

export interface HeartbeatResponse {
  active: boolean;
  message: string | null;
  usage: { monthRequests: number; monthTokens: number };
  latest: { stable?: string; test?: string };
}

export interface UpdateInfo {
  version: string;
  url: string;
  sha256: string;
  notes: string;
}

export interface CloudEvent {
  type: "message";
  id: string;
  from: string;
  name?: string;
  text: string;
  timestamp: string;
}

export class ApiClient {
  private token: string | null = null;
  private tokenExpiresAt = 0;
  public license: LicenseInfo | null = null;

  constructor(
    private baseUrl: string,
    private licenseKey: string,
    private channel: "stable" | "test",
  ) {}

  private async request<T>(method: string, path: string, body?: unknown, auth = true, timeoutMs = 30_000): Promise<T> {
    if (auth) await this.ensureToken();
    const res = await fetch(this.baseUrl.replace(/\/$/, "") + path, {
      method,
      headers: {
        "content-type": "application/json",
        "user-agent": `wpotomasyon/${APP_VERSION}`,
        ...(auth && this.token ? { authorization: `Bearer ${this.token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: { code: string; message: string } };
    if (!res.ok || json.ok === false) {
      const err = json.error ?? { code: "HTTP_" + res.status, message: res.statusText };
      if (res.status === 401) this.token = null;
      throw new ApiError(err.code, err.message, res.status);
    }
    return json as T;
  }

  async activate(): Promise<LicenseInfo> {
    const r = await this.request<{ token: string; tokenExpiresAt: string; license: LicenseInfo }>(
      "POST",
      "/license/activate",
      {
        licenseKey: this.licenseKey,
        machineId: machineId(),
        hostname: machineName(),
        appVersion: APP_VERSION,
        channel: this.channel,
      },
      false,
    );
    this.token = r.token;
    this.tokenExpiresAt = Date.parse(r.tokenExpiresAt);
    this.license = r.license;
    return r.license;
  }

  /** Token yoksa veya 10 dakika içinde dolacaksa yeniler. */
  private async ensureToken() {
    if (!this.token || Date.now() > this.tokenExpiresAt - 10 * 60_000) await this.activate();
  }

  heartbeat(status: Record<string, unknown>) {
    return this.request<HeartbeatResponse>("POST", "/license/heartbeat", {
      appVersion: APP_VERSION,
      channel: this.channel,
      status,
    });
  }

  /** Anthropic Messages API gövdesi (model hariç). Cevap Anthropic'in cevabıdır. */
  claudeMessages<T = unknown>(body: Record<string, unknown>) {
    return this.request<T>("POST", "/claude/messages", body, true, 120_000);
  }

  /** Business Cloud API: sunucuda bekleyen gelen mesajlar (uzun bekleme). */
  whatsappEvents(cursor: string | null, waitSec = 25) {
    const q = new URLSearchParams({ wait: String(waitSec) });
    if (cursor) q.set("after", cursor);
    return this.request<{ cursor: string | null; events: CloudEvent[] }>(
      "GET",
      `/whatsapp/events?${q}`,
      undefined,
      true,
      (waitSec + 15) * 1000,
    );
  }

  whatsappSend(to: string, text: string) {
    return this.request<{ messageId: string }>("POST", "/whatsapp/send", { to, text });
  }

  whatsappTyping(messageId: string) {
    return this.request<{ ok: true }>("POST", "/whatsapp/typing", { messageId });
  }

  whatsappInfo() {
    return this.request<{
      configured: boolean;
      displayPhoneNumber?: string;
      verifiedName?: string;
      qualityRating?: string;
    }>("GET", "/whatsapp/info");
  }

  latestUpdate() {
    return this.request<UpdateInfo>("GET", `/updates/latest?channel=${this.channel}`);
  }
}
