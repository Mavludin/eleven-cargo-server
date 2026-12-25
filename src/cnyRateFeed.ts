import { setTimeout as delay } from "node:timers/promises";

const POST_MARKER = 'data-post="';
const POST_ID_PATTERN = /^([\w]+)\/(\d+)"/;
const MESSAGE_TEXT_PATTERN = /<div class="tgme_widget_message_text[^"]*\bjs-message_text\b[^"]*"[^>]*>([\s\S]*?)<\/div>/;
const RATE_DATE_PATTERN = /(\d{2})\.(\d{2})\.(\d{4})/;
const FROM_1000_RATE_PATTERN = /от\s*1[.\s ]?000\s*¥\s*[-–—]\s*(\d{1,3}(?:[.,]\d{1,4})?)\s*₽/i;
const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

const FEED_RETRY_DELAYS_MS = [5_000, 10_000, 20_000];
const MAX_FEED_EXCERPT_LENGTH = 300;

export const DEFAULT_MAX_RATE_CHANGE_PERCENT = 10;

export type CnyRate = {
  rate: number;
  rateDate: string;
  postUrl: string;
};

type CnyRatePost = CnyRate & {
  postNumber: number;
};

const decodeHtmlEntities = (text: string) => {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, code: string) => {
    if (code.startsWith("#x") || code.startsWith("#X")) return String.fromCodePoint(Number.parseInt(code.slice(2), 16));
    if (code.startsWith("#")) return String.fromCodePoint(Number.parseInt(code.slice(1), 10));
    return HTML_ENTITIES[code.toLowerCase()] ?? entity;
  });
};

const toPlainText = (html: string) => {
  return decodeHtmlEntities(html.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, ""));
};

const toRateDate = (day: string, month: string, year: string) => {
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  const isValidDate =
    date.getUTCFullYear() === Number(year) &&
    date.getUTCMonth() === Number(month) - 1 &&
    date.getUTCDate() === Number(day);

  return isValidDate ? `${year}-${month}-${day}` : undefined;
};

const parsePost = (chunk: string): CnyRatePost | undefined => {
  const postId = POST_ID_PATTERN.exec(chunk);
  const messageHtml = MESSAGE_TEXT_PATTERN.exec(chunk)?.[1];
  if (!postId || messageHtml === undefined) return undefined;

  const text = toPlainText(messageHtml);
  const dateParts = RATE_DATE_PATTERN.exec(text);
  const rateText = FROM_1000_RATE_PATTERN.exec(text)?.[1];
  if (!dateParts || !rateText) return undefined;

  const rateDate = toRateDate(dateParts[1], dateParts[2], dateParts[3]);
  if (!rateDate) return undefined;

  const [, channel, postNumber] = postId;

  return {
    rate: Number(rateText.replace(",", ".")),
    rateDate,
    postUrl: `https://t.me/${channel}/${postNumber}`,
    postNumber: Number(postNumber),
  };
};

const isNewerPost = (post: CnyRatePost, other: CnyRatePost) => {
  if (post.rateDate !== other.rateDate) return post.rateDate > other.rateDate;
  return post.postNumber > other.postNumber;
};

export const findLatestCnyRate = (html: string, today: string): CnyRate | undefined => {
  const latest = html
    .split(POST_MARKER)
    .slice(1)
    .map(parsePost)
    .reduce<CnyRatePost | undefined>((newest, post) => {
      if (!post || post.rateDate > today) return newest;
      return !newest || isNewerPost(post, newest) ? post : newest;
    }, undefined);

  if (!latest) return undefined;

  return { rate: latest.rate, rateDate: latest.rateDate, postUrl: latest.postUrl };
};

const describeFeedWithoutPosts = (html: string) => {
  const visibleHtml = html.replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ");
  const visibleText = decodeHtmlEntities(visibleHtml).replace(/\s+/g, " ").trim();
  const excerpt = Array.from(visibleText).slice(0, MAX_FEED_EXCERPT_LENGTH).join("");

  return `Лента канала не открылась: в ответе нет ни одного поста. Ответ: ${excerpt || "пустой"}`;
};

export const loadFeedWithPosts = async (fetchHtml: () => Promise<string>, retryDelaysMs = FEED_RETRY_DELAYS_MS) => {
  let html = await fetchHtml();

  for (const retryDelayMs of retryDelaysMs) {
    if (html.includes(POST_MARKER)) return html;
    await delay(retryDelayMs);
    html = await fetchHtml();
  }

  if (!html.includes(POST_MARKER)) throw new Error(describeFeedWithoutPosts(html));
  return html;
};

export class RateChangeTooLargeError extends Error {}

export const ensureRateChangeWithinLimit = (previous: CnyRate, next: CnyRate, maxChangePercent: number) => {
  if (!(previous.rate > 0)) return;

  const changePercent = Math.round((Math.abs(next.rate - previous.rate) / previous.rate) * 1000) / 10;
  if (changePercent <= maxChangePercent) return;

  throw new RateChangeTooLargeError(
    `Курс ${next.rate} ₽ (${next.postUrl}) не записан: он отличается от прошлого ${previous.rate} ₽ на ${changePercent.toFixed(1)}% (порог ${maxChangePercent}%). ` +
      `Если курс верный - запустите обновление вручную с maxRateChangePercent=${Math.ceil(changePercent)}.`,
  );
};
