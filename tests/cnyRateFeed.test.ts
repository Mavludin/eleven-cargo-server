import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { findLatestCnyRate } from "../src/cnyRateFeed";

const emoji = (symbol: string) =>
  `<tg-emoji emoji-id="1"><i class="emoji" style="background-image:url('//telegram.org/img/emoji/40/1.png')"><b>${symbol}</b></i></tg-emoji>`;

const rateText = (date: string, rateLine: string) =>
  `${emoji("❕")} <b>${date}</b> ${emoji("🇨🇳")}<br/>  <br/>${emoji("💸")}${rateLine}<br/>${emoji("💵")}1 USDT<b> - 6.55¥</b><br/><br/>Наше карго от 1.2&#036;<br/>`;

const channelRateText = (date: string, rate: string) =>
  rateText(date, `от 1.000¥ - <b>${rate}₽ </b><i>(до 1000¥ - 13,90₽)</i>`);

const pinnedNotice = `📌 Самый выгодный курс - при оплате наличными.<br/><br/>Если вы приносите рубли - курс будет лучше.`;

const post = (postNumber: number, textHtml: string) =>
  `<div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message text_not_supported_wrap js-widget_message" data-post="elvnpay/${postNumber}" data-view="x"><div class="tgme_widget_message_bubble"><div class="tgme_widget_message_text js-message_text" dir="auto">${textHtml}</div><div class="tgme_widget_message_footer compact js-message_footer"><a class="tgme_widget_message_date" href="https://t.me/elvnpay/${postNumber}"><time datetime="2026-12-09T07:21:52+00:00" class="time">07:21</time></a></div></div></div></div>`;

const feed = (...posts: string[]) =>
  `<html><body><section class="tgme_channel_history js-message_history">${posts.join("")}</section></body></html>`;

describe("findLatestCnyRate", () => {
  test("takes the rate from 1 000 ¥ in the post with the latest date", () => {
    const html = feed(
      post(2242, channelRateText("06.12.2026", "13.60")),
      post(2243, pinnedNotice),
      post(2244, channelRateText("09.12.2026", "13.70")),
    );

    assert.deepEqual(findLatestCnyRate(html), { rate: 13.7, rateDate: "2026-12-09", postUrl: "https://t.me/elvnpay/2244" });
  });

  test("prefers a later rate date over a later post number", () => {
    const html = feed(post(2244, channelRateText("09.12.2026", "13.70")), post(2245, channelRateText("08.12.2026", "13.60")));

    assert.equal(findLatestCnyRate(html)?.postUrl, "https://t.me/elvnpay/2244");
  });

  test("takes the later post for the same rate date", () => {
    const html = feed(post(2244, channelRateText("09.12.2026", "13.70")), post(2245, channelRateText("09.12.2026", "13.75")));

    assert.deepEqual(findLatestCnyRate(html), { rate: 13.75, rateDate: "2026-12-09", postUrl: "https://t.me/elvnpay/2245" });
  });

  test("reads a comma decimal, a non-breaking space in 1 000 and a dash variant", () => {
    const html = feed(post(2244, rateText("09.12.2026", "от 1&nbsp;000 ¥ — 13,5 ₽")));

    assert.equal(findLatestCnyRate(html)?.rate, 13.5);
  });

  test("skips a post with an impossible date", () => {
    const html = feed(post(2244, channelRateText("09.12.2026", "13.70")), post(2245, channelRateText("31.02.2026", "13.75")));

    assert.equal(findLatestCnyRate(html)?.postUrl, "https://t.me/elvnpay/2244");
  });

  test("returns nothing when no post has a date and a rate from 1 000 ¥", () => {
    assert.equal(findLatestCnyRate(feed(post(2243, pinnedNotice))), undefined);
    assert.equal(findLatestCnyRate(feed(post(2244, rateText("09.12.2026", "до 1000¥ - 13,90₽")))), undefined);
    assert.equal(findLatestCnyRate(""), undefined);
  });
});
