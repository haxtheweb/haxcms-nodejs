"use strict";

const { SITE } = require("../lib/session.cjs");

// the request for the list of sites, and nothing under it
const SITES = /\/system\/api\/v1\/sites(\?|$)/;

module.exports = {
  id: "sites-fail",
  issueTask: 2,
  title: "The list of sites doesn't load; try again",
  needs: "sign-in",
  steps: [
    {
      before: ({ chrome }) => chrome.refuse(SITES),
      reload: true,
      within: 30000,
      says: ["could not be loaded"],
      why: "says so, instead of a workbench with nothing on it",
    },
    { to: "Try again", max: 30 },
    {
      press: "Return",
      says: ["could not be loaded"],
      why: "a second failure is heard too",
    },
    {
      before: ({ chrome }) => chrome.refuse(),
      press: "Return",
      says: ["Site results"],
      why: "the button is gone: focus goes to the list it brought",
    },
    { to: `Open ${SITE}` },
  ],
  // the next task needs the list, also when this one lost its way
  async after({ chrome, reader }) {
    await chrome.refuse();
    await chrome.reload();
    await reader.settle();
  },
};
