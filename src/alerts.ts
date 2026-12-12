import { env } from "./config";
import { isTelegramSuccess } from "./utils";

const ALERT_TIMEOUT_MS = 15_000;
const MAX_LOGGED_RESPONSE_LENGTH = 500;

type AlertPayload = {
  title: string;
  description?: string;
};

export const sendAlert = async ({ title, description }: AlertPayload) => {
  const text = [title, description].filter(Boolean).join("\n");

  if (!env.ALERT_TELEGRAM_BOT_TOKEN || !env.ALERT_TELEGRAM_CHAT_ID) {
    console.error(`[ALERT] ${text}`);
    return;
  }

  const url = `${env.ALERT_TELEGRAM_API_URL}/bot${env.ALERT_TELEGRAM_BOT_TOKEN}/sendMessage`;

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: env.ALERT_TELEGRAM_CHAT_ID,
        text,
      }),
      signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
    });

    const responseText = await response.text();

    if (!isTelegramSuccess(responseText)) {
      const loggedResponse = responseText.slice(0, MAX_LOGGED_RESPONSE_LENGTH);
      console.error(`[ALERT] Telegram responded ${response.status}: ${loggedResponse}\n${text}`);
    }
  } catch (error) {
    console.error(`[ALERT] Telegram is unreachable, alert not sent:\n${text}`, error);
  }
};
