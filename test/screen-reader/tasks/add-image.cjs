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
      press: "ctrl+shift+4",
      says: [/blocks (region|heading)/i],
      why: "goes to Blocks, also when the new page already opened it",
    },
    { to: "Filter Blocks", max: 10 },
    {
      type: "enhanced",
      says: ["Blocks shown"],
      why: "says how many are left",
    },
    { to: "Enhanced image", max: 15 },
    {
      press: "Return",
      says: ["Enhanced image added"],
      never: FORM,
      why: "says it was added, and doesn't read out the settings form",
    },
    {
      press: "ctrl+shift+5",
      says: [/enhanced image (region|heading)/i],
      never: FORM,
      why: "names the panel, and doesn't read out the settings form",
    },
    { to: /alternative text (entry|edit)/i, max: 15 },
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
