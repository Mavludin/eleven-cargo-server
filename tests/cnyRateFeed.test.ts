import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  ensureRateChangeWithinLimit,
  findLatestCnyRate,
  loadFeedWithPosts,
  RateChangeTooLargeError,
} from "../src/cnyRateFeed";

const TODAY = "2026-12-09";

const emoji = (symbol: string) =>
  `<tg-emoji emoji-id="1"><i class="emoji" style="background-image:url('//telegram.org/img/emoji/40/1.png')"><b>${symbol}</b></i></tg-emoji>`;

const rateText = (date: string, rateLine: string) =>
  `${emoji("❕")} <b>${date}</b> ${emoji("🇨🇳")}<br/>  <br/>${emoji("💸")}${rateLine}<br/>${emoji("💵")}1 USDT<b> - 6.55¥</b><br/><br/>Наше карго от 1.2&#036;<br/>`;

const channelRateText = (date: string, rate: string) =>
  rateText(date, `от 1.000¥ - <b>${rate}₽ </b><i>(до 1000¥ - 13,90₽)</i>`);

const pinnedNotice = `📌 Самый выгодный курс - при оплате наличными.<br/><br/>Если вы приносите рубли - курс будет лучше.`;

const replyQuote = (postNumber: number, quotedTextHtml: string) =>
  `<a class="tgme_widget_message_reply user-color-12 js-message_emoji_bg" href="https://t.me/elvnpay/${postNumber}"><div class="tgme_widget_message_author accent_color"><span class="tgme_widget_message_author_name">ELEVEN PAY</span></div><div class="tgme_widget_message_text js-message_reply_text" dir="auto">${quotedTextHtml}</div></a>`;

const post = (postNumber: number, textHtml: string, quoteHtml = "") =>
  `<div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message text_not_supported_wrap js-widget_message" data-post="elvnpay/${postNumber}" data-view="x"><div class="tgme_widget_message_bubble">${quoteHtml}<div class="tgme_widget_message_text js-message_text" dir="auto">${textHtml}</div><div class="tgme_widget_message_footer compact js-message_footer"><a class="tgme_widget_message_date" href="https://t.me/elvnpay/${postNumber}"><time datetime="2026-12-09T07:21:52+00:00" class="time">07:21</time></a></div></div></div></div>`;

const feed = (...posts: string[]) =>
  `<html><body><section class="tgme_channel_history js-message_history">${posts.join("")}</section></body></html>`;

describe("findLatestCnyRate", () => {
  test("takes the rate from 1 000 ¥ in the post with the latest date", () => {
    const html = feed(
      post(2242, channelRateText("06.12.2026", "13.60")),
      post(2243, pinnedNotice),
      post(2244, channelRateText("09.12.2026", "13.70")),
    );

    assert.deepEqual(findLatestCnyRate(html, TODAY), { rate: 13.7, rateDate: "2026-12-09", postUrl: "https://t.me/elvnpay/2244" });
  });

  test("prefers a later rate date over a later post number", () => {
    const html = feed(post(2244, channelRateText("09.12.2026", "13.70")), post(2245, channelRateText("08.12.2026", "13.60")));

    assert.equal(findLatestCnyRate(html, TODAY)?.postUrl, "https://t.me/elvnpay/2244");
  });

  test("takes the later post for the same rate date", () => {
    const html = feed(post(2244, channelRateText("09.12.2026", "13.70")), post(2245, channelRateText("09.12.2026", "13.75")));

    assert.deepEqual(findLatestCnyRate(html, TODAY), { rate: 13.75, rateDate: "2026-12-09", postUrl: "https://t.me/elvnpay/2245" });
  });

  test("reads a comma decimal, a non-breaking space in 1 000 and a dash variant", () => {
    const html = feed(post(2244, rateText("09.12.2026", "от 1&nbsp;000 ¥ — 13,5 ₽")));

    assert.equal(findLatestCnyRate(html, TODAY)?.rate, 13.5);
  });

  test("skips a post with an impossible date", () => {
    const html = feed(post(2244, channelRateText("09.12.2026", "13.70")), post(2245, channelRateText("31.02.2026", "13.75")));

    assert.equal(findLatestCnyRate(html, TODAY)?.postUrl, "https://t.me/elvnpay/2244");
  });

  test("returns nothing when no post has a date and a rate from 1 000 ¥", () => {
    assert.equal(findLatestCnyRate(feed(post(2243, pinnedNotice)), TODAY), undefined);
    assert.equal(findLatestCnyRate(feed(post(2244, rateText("09.12.2026", "до 1000¥ - 13,90₽"))), TODAY), undefined);
    assert.equal(findLatestCnyRate("", TODAY), undefined);
  });

  test("reads the post itself, not the quote of the post it replies to", () => {
    const html = feed(
      post(2244, channelRateText("09.12.2026", "13.60")),
      post(2245, channelRateText("09.12.2026", "13.70")),
      post(2246, "Курс выше обновлён", replyQuote(2244, channelRateText("09.12.2026", "13.60"))),
    );

    assert.deepEqual(findLatestCnyRate(html, TODAY), { rate: 13.7, rateDate: "2026-12-09", postUrl: "https://t.me/elvnpay/2245" });
  });

  test("skips a post dated after today", () => {
    const html = feed(post(2244, channelRateText("09.12.2026", "13.70")), post(2245, channelRateText("10.12.2026", "13.75")));

    assert.equal(findLatestCnyRate(html, TODAY)?.postUrl, "https://t.me/elvnpay/2244");
  });
});

describe("loadFeedWithPosts", () => {
  const feedHtml = feed(post(2244, channelRateText("09.12.2026", "13.70")));
  const errorPage = `<html><head><title>Error</title><style>body { margin: 0 }</style><script>var id = 1;</script></head><body><div>Exception: Request failed for https://t.me returned code 502 &amp; stopped</div></body></html>`;
  const noDelays = [0, 0, 0];

  const respondWith = (...pages: string[]) => {
    const requests = { count: 0 };
    const fetchHtml = async () => pages[Math.min(requests.count++, pages.length - 1)];
    return { requests, fetchHtml };
  };

  test("does not repeat the request when the feed has posts", async () => {
    const { requests, fetchHtml } = respondWith(feedHtml);

    assert.equal(await loadFeedWithPosts(fetchHtml, noDelays), feedHtml);
    assert.equal(requests.count, 1);
  });

  test("repeats the request while the response has no posts", async () => {
    const { requests, fetchHtml } = respondWith(errorPage, "", feedHtml);

    assert.equal(await loadFeedWithPosts(fetchHtml, noDelays), feedHtml);
    assert.equal(requests.count, 3);
  });

  test("accepts the feed from the last repeated request", async () => {
    const { requests, fetchHtml } = respondWith(errorPage, errorPage, errorPage, feedHtml);

    assert.equal(await loadFeedWithPosts(fetchHtml, noDelays), feedHtml);
    assert.equal(requests.count, 4);
  });

  test("gives up after the last repeat and quotes the visible text of the response", async () => {
    const { requests, fetchHtml } = respondWith(errorPage);

    await assert.rejects(loadFeedWithPosts(fetchHtml, noDelays), {
      message:
        "Лента канала не открылась: в ответе нет ни одного поста. Ответ: Error Exception: Request failed for https://t.me returned code 502 & stopped",
    });
    assert.equal(requests.count, 4);
  });

  test("names an empty response", async () => {
    await assert.rejects(loadFeedWithPosts(respondWith("").fetchHtml, []), { message: /Ответ: пустой$/ });
  });

  test("does not cut an emoji in half when shortening the response", async () => {
    const { fetchHtml } = respondWith(`${"a".repeat(299)}🔐 Telegram`);

    await assert.rejects(loadFeedWithPosts(fetchHtml, []), { message: /Ответ: a{299}🔐$/ });
  });

  test("returns a feed whose posts have no rate, without repeating the request", async () => {
    const feedWithoutRate = feed(post(2243, pinnedNotice));
    const { requests, fetchHtml } = respondWith(feedWithoutRate);

    assert.equal(await loadFeedWithPosts(fetchHtml, noDelays), feedWithoutRate);
    assert.equal(requests.count, 1);
  });
});

describe("ensureRateChangeWithinLimit", () => {
  const previous = { rate: 13.7, rateDate: "2026-12-08", postUrl: "https://t.me/elvnpay/2243" };
  const next = (rate: number) => ({ rate, rateDate: "2026-12-09", postUrl: "https://t.me/elvnpay/2244" });

  test("accepts a usual daily change", () => {
    assert.doesNotThrow(() => ensureRateChangeWithinLimit(previous, next(13.6), 10));
  });

  test("accepts a change of exactly the limit", () => {
    assert.doesNotThrow(() => ensureRateChangeWithinLimit({ ...previous, rate: 13.6 }, next(14.96), 10));
  });

  test("rejects a jump over the limit and names the value that lets it through", () => {
    assert.throws(
      () => ensureRateChangeWithinLimit(previous, next(18.7), 10),
      (error) => error instanceof RateChangeTooLargeError && /maxRateChangePercent=37\b/.test(error.message),
    );
  });

  test("accepts the jump with a raised limit", () => {
    assert.doesNotThrow(() => ensureRateChangeWithinLimit(previous, next(18.7), 37));
  });

  test("lets a new rate replace a stored rate that is not positive", () => {
    assert.doesNotThrow(() => ensureRateChangeWithinLimit({ ...previous, rate: 0 }, next(13.7), 10));
  });
});
