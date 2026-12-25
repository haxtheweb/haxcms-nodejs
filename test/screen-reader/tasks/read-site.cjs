"use strict";

// A visitor to a published site, not signed in. The other tasks are about
// making a site; this is what everyone else hears.

const fs = require("fs-extra");
const path = require("path");
const { SITE } = require("../lib/session.cjs");

const PAGES = [
  ["Welcome", "<p>Start here.</p>"],
  [
    "Plant quiz",
    `<sorting-question question="How a plant grows">
      <input value="Seed" /><input value="Sprout" /><input value="Flower" />
    </sorting-question>`,
  ],
  [
    "Recording",
    `<audio-player source="files/quiet.wav" media-title="Creek talk"></audio-player>`,
  ],
];
const slugOf = (title) => title.toLowerCase().replace(/ /g, "-");

// five seconds of silence, so the only thing to hear is the screen reader
function quietWav(seconds = 5, rate = 8000) {
  const samples = Buffer.alloc(seconds * rate, 128);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + samples.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34); // 8 bit
  header.write("data", 36);
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}

module.exports = {
  id: "read-site",
  issueTask: 10,
  title: "Read a published site: menu, a question, Next and a recording",
  async setup({ siteDir }) {
    const file = path.join(siteDir, "site.json");
    const site = await fs.readJson(file);
    const [template] = site.items;
    site.items = [];
    for (const [order, [title, html]] of PAGES.entries()) {
      const id = `item-${slugOf(title)}`;
      const location = `pages/${id}/index.html`;
      await fs.outputFile(path.join(siteDir, location), html);
      site.items.push({
        ...template,
        id,
        title,
        slug: slugOf(title),
        location,
        parent: null,
        indent: 0,
        order,
        metadata: { ...template.metadata, published: true },
      });
    }
    await fs.writeJson(file, site);
    await fs.outputFile(path.join(siteDir, "files/quiet.wav"), quietWav());
  },
  steps: [
    { visit: `_sites/${SITE}/welcome` },
    // at the start of a phrase: the menu's own name lists every page
    { to: /(^|\| )plant quiz\b/i },
    { press: "Return", says: ["Plant quiz"], why: "names the page it opened" },
    {
      press: "Tab",
      says: ["How a plant grows"],
      why: "goes on into the new page, not from the menu link",
    },
    {
      to: "move option down",
      says: [/seed|sprout|flower/i],
      why: "says which item the button moves",
    },
    {
      press: "Return",
      says: ["position 2 of 3"],
      why: "says that it moved",
    },
    {
      press: "Return",
      says: ["position 3 of 3"],
      why: "focus stayed with the item, so it moves on",
    },
    { to: "Next: Recording" },
    {
      press: "Return",
      says: ["Recording"],
      why: "names the page it opened",
    },
    {
      press: "Tab",
      says: ["Creek talk"],
      why: "goes on into the new page: Next is at its foot",
    },
    { to: /(^|\| )(clickable )?play\b/i, max: 12 },
    {
      press: "Return",
      says: ["Pause"],
      never: [/\d:\d\d/],
      why: "doesn't read the time out over the recording",
    },
  ],
};
