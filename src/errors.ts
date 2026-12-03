import { t } from "./i18n";

export function toErrorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

export function mapHaErrorToUserMessage(raw: string): string {
  const text = raw.toLowerCase();
  const status = Number(/\bhttp (\d{3})\b/.exec(text)?.[1] ?? 0);
  if (status === 401) return t("error.tokenInvalid");
  if (status === 403) return t("error.noPermission");
  if (status === 404) return t("error.apiNotFound");
  // HA rejected the call itself (e.g. a value out of range); its own message is the most useful thing to show.
  if (status === 400) {
    const detail = raw.split(/HTTP 400:?/i)[1]?.trim();
    return detail ? detail.slice(0, 60) : t("error.generic");
  }
  // Nabu Casa answers 502/503/504 when the home instance is offline or not connected to the cloud.
  if (status === 502 || status === 503 || status === 504) return t("error.cloudUnavailable");
  if (text.includes("abort") || text.includes("timeout")) return t("error.timeout");
  if (text.includes("failed to fetch") || text.includes("networkerror") || text.includes("load failed") || text.includes("econn") || text.includes("enotfound")) {
    return t("error.unreachable");
  }
  return t("error.generic");
}

// "HTTP 400: <HA's message>" when HA explains the failure, otherwise "HTTP <status>".
export async function describeHttpError(response: Response): Promise<string> {
  let detail = "";
  try {
    const body = (await response.text()).trim();
    try {
      const parsed = JSON.parse(body) as { message?: unknown };
      detail = typeof parsed.message === "string" ? parsed.message : "";
    } catch {
      detail = body.length <= 200 ? body : "";
    }
  } catch {
    // body unreadable
  }
  return detail ? `HTTP ${response.status}: ${detail}` : `HTTP ${response.status}`;
}
