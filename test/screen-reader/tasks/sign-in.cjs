"use strict";

const { E2E_USER_NAME, E2E_USER_PASSWORD } = require("../../e2e/helpers");

module.exports = {
  id: "sign-in",
  issueTask: 1,
  title: "Sign in, after getting the password wrong once",
  steps: [
    {
      fromStart: true,
      within: 45000,
      says: ["Login to HAX", "Username"],
      never: ["No Kits available", "No results", "Failed to load"],
      why: "the dialog, and not the workbench behind it",
    },
    { type: E2E_USER_NAME },
    { press: "Return", says: ["Password"] },
    { type: "not-the-password" },
    {
      press: "Return",
      says: ["Invalid Username or Password", /username (entry|edit)/i],
      why: "the error puts focus back in Username, and says so",
    },
    // round the dialog and back, so what follows doesn't hang on the above
    { to: /username (entry|edit)/i, max: 6 },
    { type: E2E_USER_NAME },
    { press: "Return", says: ["Password"] },
    { type: () => E2E_USER_PASSWORD, as: "the password" },
    {
      press: "Return",
      within: 30000,
      says: ["Welcome", "Getting started"],
      never: ["Failed to load", "No Kits available", "OpenDocument"],
      why: "a welcome, not every card and file type on the page",
    },
    {
      press: "Escape",
      says: [/main (content|landmark)/i],
      why: "closes the tour",
    },
  ],
};
