"use strict";

const fs = require("fs-extra");
const path = require("path");

const TITLE = "Field trip";

module.exports = {
  id: "add-page",
  issueTask: 4,
  title: `Add a page called "${TITLE}"`,
  needs: "open-site",
  steps: [
    { to: "Create a new page", by: "Down", max: 8 },
    { press: "Return", says: ["Page title"] },
    { type: TITLE },
    { press: "Down", says: [`Create ${TITLE}`] },
    {
      press: "Return",
      within: 30000,
      says: [`Page created: ${TITLE}`, "Edit mode"],
    },
  ],
  async done({ siteDir }) {
    const { items } = await fs.readJson(path.join(siteDir, "site.json"));
    return items.some((item) => item.title === TITLE);
  },
};
