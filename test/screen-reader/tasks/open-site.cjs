"use strict";

const { SITE } = require("../lib/session.cjs");

module.exports = {
  id: "open-site",
  issueTask: 2,
  title: "Find a site on the workbench and open it",
  needs: "sign-in",
  steps: [
    { to: `Open ${SITE}` },
    {
      press: "Return",
      within: 45000,
      says: [`Welcome to ${SITE}`, "Filter commands"],
    },
  ],
};
