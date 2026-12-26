"use strict";

// A stand-in plugin that writes files into a site, and declares some it must
// never be given: core's own, private, uploaded and page files.
const fs = require("fs-extra");
const path = require("path");

const MANIFEST = [
  'specVersion: "0.1.0"',
  "id: day-feed",
  "uuid: 5c2e9f10-7b3a-4d58-9e61-2a7c4b8d0f13",
  "title: Day feed",
  "description: Writes a calendar file.",
  "version: 0.1.0",
  "category: content",
  "icon: icons:event",
  "license: Apache-2.0",
  "runtimes: [nodejs, php]",
  "entry:",
  "  nodejs: src/nodejs/index.js",
  "  php: src/php/Plugin.php",
  "staticCapable: true",
  'capabilities: ["output:managedFiles"]',
  "managedFiles:",
  "  - { path: day.ics, title: Days, type: text/calendar }",
  "  - day-*.json",
  "  - feeds/week.ics",
  '  - "rss.xml"',
  '  - "site.json"',
  '  - "page.html"',
  '  - "_config/*.json"',
  '  - "files/*.txt"',
  '  - ".git/config"',
  "hooks:",
  "  - name: rebuild.after",
  "",
];
const ENTRY =
  'export default { hooks: { "rebuild.after": async (ctx) => { await ctx.files.writeManaged("day.ics", "BEGIN:VCALENDAR\\nEND:VCALENDAR\\n"); await ctx.files.writeManaged("day-1.json", "{}"); await ctx.files.writeManaged("feeds/week.ics", "WEEK"); return ctx.subject; } } };\n';

/** Install it in <root>/_plugins, before anything reads that folder. */
function installDayFeed(root) {
  const folder = path.join(root, "_plugins", "day-feed");
  fs.outputFileSync(path.join(folder, "plugin.yaml"), MANIFEST.join("\n"));
  fs.outputFileSync(path.join(folder, "src", "nodejs", "index.js"), ENTRY);
  fs.outputFileSync(path.join(folder, "src", "php", "Plugin.php"), "<?php\n");
}

module.exports = { installDayFeed };
