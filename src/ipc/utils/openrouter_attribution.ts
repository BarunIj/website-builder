import { APP_DISPLAY_NAME, REPOSITORY_URL } from "@/shared/standalone_config";

export const OPENROUTER_APP_REFERER = REPOSITORY_URL;
export const OPENROUTER_APP_TITLE = APP_DISPLAY_NAME;
export const OPENROUTER_APP_CATEGORIES = "native-app-builder,programming-app";

export function getOpenRouterAppAttributionHeaders(): Record<string, string> {
  return {
    "HTTP-Referer": OPENROUTER_APP_REFERER,
    "X-OpenRouter-Title": OPENROUTER_APP_TITLE,
    "X-OpenRouter-Categories": OPENROUTER_APP_CATEGORIES,
  };
}
