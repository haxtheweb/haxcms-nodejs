"use strict";

const fs = require("fs-extra");
const path = require("path");

const ALT = "Students measuring a creek";
// help text from the far end of the form: heard only if all of it is read
const FORM = ["Apply a drop shadow"];

module.exports = {
  id: "add-image",
  issueTask: 5,
  title: "Add an image, describe it and save",
  needs: "add-page",
  steps: [
    {
      to: "Blocks region",
      by: "ctrl+shift+4",
      max: 2,
      why: "a new page opens on Blocks or on another panel, and this shortcut closes Blocks when it is already open",
    },
    { to: "Filter Blocks", max: 10 },
    { type: "enhanced" },
    { to: "Enhanced image", max: 15 },
    {
      press: "Return",
      says: ["Enhanced image added"],
      never: FORM,
      why: "says it was added, and doesn't read out the settings form",
    },
    {
      press: "ctrl+shift+5",
      says: ["Enhanced image region"],
      never: FORM,
      why: "names the panel, and doesn't read out the settings form",
    },
    { to: "Alternative text entry", max: 15 },
    { type: ALT },
    { press: "Tab" },
    { press: "ctrl+shift+s", within: 30000, says: ["Page saved"] },
  ],
  async done({ siteDir }) {
    const { items } = await fs.readJson(path.join(siteDir, "site.json"));
    const page = items.find((item) => item.title === "Field trip");
    if (!page) return false;
    const html = await fs.readFile(path.join(siteDir, page.location), "utf8");
    return html.includes(`alt="${ALT}"`);
  },
};
