const CHANNEL_FEED_URL = "https://t.me/s/elvnpay";
const TELEGRAM_API_URL = "https://api.telegram.org";

function doGet() {
  const feed = UrlFetchApp.fetch(CHANNEL_FEED_URL);

  return ContentService.createTextOutput(feed.getContentText("UTF-8"));
}

function doPost(event) {
  const botToken = PropertiesService.getScriptProperties().getProperty("BOT_TOKEN");
  const sendMessagePath = `/bot${botToken}/sendMessage`;

  if (!botToken || event.parameter.path !== sendMessagePath) {
    return ContentService.createTextOutput("Not found");
  }

  const response = UrlFetchApp.fetch(`${TELEGRAM_API_URL}${sendMessagePath}`, {
    method: "post",
    contentType: "application/json",
    payload: event.postData.contents,
    muteHttpExceptions: true,
  });

  return ContentService.createTextOutput(response.getContentText("UTF-8"));
}
