"use strict";

const fs = require("fs-extra");
const path = require("path");

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

module.exports = {
  id: "restore-edits",
  issueTask: 6,
  title: "Lose the page with unsaved words in it, and get them back",
  needs: "add-page",
  async setup({ siteDir }) {
    const { items } = await fs.readJson(path.join(siteDir, "site.json"));
    const page = items.find((item) => item.title === "Field trip");
    await fs.writeFile(
      path.join(siteDir, page.location),
      "<p>Meet at the creek.</p>",
    );
  },
  steps: [
    { reload: true, says: ["Field trip"] },
    // `done` checks that the words went into the text, not into the void
    { press: "ctrl+shift+e", says: ["Edit mode"] },
    { type: "Bring boots. " },
    {
      // unsaved words are kept in the browser a moment after typing stops
      before: () => wait(4000),
      reload: true,
      says: ["Field trip"],
    },
    { press: "ctrl+shift+e", says: ["Restore unsaved edits"] },
    { to: "Restore edits", max: 4 },
    {
      press: "Return",
      says: ["Restored unsaved edits"],
      why: "and the next words go into the text that came back",
    },
    { type: "Pack lunch. " },
    { press: "ctrl+shift+s", within: 30000, says: ["Page saved"] },
  ],
  async done({ siteDir }) {
    const { items } = await fs.readJson(path.join(siteDir, "site.json"));
    const page = items.find((item) => item.title === "Field trip");
    const html = await fs.readFile(path.join(siteDir, page.location), "utf8");
    return ["Bring boots", "Pack lunch", "Meet at the creek"].every((words) =>
      html.replace(/&nbsp;/g, " ").includes(words),
    );
  },
};
