// What is worth a tracker item: one wording for the tracker_file tool, the handler's brief (src/server/tracker/engine.mjs) and the
// sorter (batch.mjs). It lives here because the plugin folder is copied to the box on its own and can't import the server's files.

export const WORTH_AN_ITEM = "An item is worth it only when the work is worth its added complexity now, given how the product is really used today: complete beats perfect. A security, privacy, money or data-loss problem reachable today always is.";

export const FILING_RULE = [
  WORTH_AN_ITEM,
  "What isn't worth an item gets one line in your report, or is fixed on the spot when it is a line or two inside your task.",
  "Before filing, look for an open item it belongs to (tracker_read) and add a line there (tracker_suggest's note): a new item is the exception.",
].join(" ");
